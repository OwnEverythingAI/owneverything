import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  advanceToSendWindow,
  computeJitterMs,
  computeNextMailboxEligibleAt,
  computeNextSendAt,
  dailyCapForRampStage,
  evaluateCircuitBreaker,
  evaluateCircuitBreakerWindow,
  evaluateRampProgression,
  interpolateTemplate,
  isMailboxPacingReady,
  isWithinSendWindow,
  renderEmailTemplate,
  utcDayKey,
  validateRenderedSubject,
} from "./pacing.ts";

describe("outbound pacing & ramp-up", () => {
  it("maps ramp stages to [10, 20, 35, 50] daily caps and progresses monotonically", () => {
    assert.equal(dailyCapForRampStage(1), 10);
    assert.equal(dailyCapForRampStage(2), 20);
    assert.equal(dailyCapForRampStage(3), 35);
    assert.equal(dailyCapForRampStage(4), 50);
    assert.equal(dailyCapForRampStage(99), 50);

    assert.deepEqual(evaluateRampProgression(1, 0), { rampStage: 1, dailyCap: 10 });
    assert.deepEqual(evaluateRampProgression(1, 25), { rampStage: 2, dailyCap: 20 });
    assert.deepEqual(evaluateRampProgression(2, 100), { rampStage: 3, dailyCap: 35 });
    assert.deepEqual(evaluateRampProgression(3, 250), { rampStage: 4, dailyCap: 50 });
    // Never regresses below currentStage
    assert.deepEqual(evaluateRampProgression(3, 5), { rampStage: 3, dailyCap: 35 });
  });

  it("normalizes UTC day keys", () => {
    assert.equal(utcDayKey(new Date("2026-05-01T23:59:59.999Z")), "2026-05-01");
    assert.equal(utcDayKey(new Date("2026-05-02T00:00:00.000Z")), "2026-05-02");
  });

  it("computes deterministic jitter within bounds", () => {
    assert.equal(computeJitterMs(30, 30, () => 0.9), 30_000);
    assert.equal(computeJitterMs(30, 240, () => 0), 30_000);
    const mid = computeJitterMs(30, 240, () => 0.5);
    assert.equal(mid, 135_000);
  });

  it("advances timestamps outside the send window in IANA timezones (including DST)", () => {
    // 06:15 UTC is before [8, 18) UTC -> 08:00 UTC same day
    const beforeWindow = advanceToSendWindow(
      new Date("2026-05-01T06:15:00.000Z"),
      8,
      18,
      "UTC",
    );
    assert.equal(beforeWindow.toISOString(), "2026-05-01T08:00:00.000Z");

    // 19:00 UTC is after [8, 18) UTC -> 08:00 UTC next day
    const afterWindow = advanceToSendWindow(
      new Date("2026-05-01T19:00:00.000Z"),
      8,
      18,
      "UTC",
    );
    assert.equal(afterWindow.toISOString(), "2026-05-02T08:00:00.000Z");

    // America/New_York during EDT (UTC-4): 11:00Z is 07:00 EDT -> advances to 08:00 EDT (12:00Z)
    const nyBefore = advanceToSendWindow(
      new Date("2026-06-01T11:00:00.000Z"),
      8,
      18,
      "America/New_York",
    );
    assert.equal(nyBefore.toISOString(), "2026-06-01T12:00:00.000Z");
    assert.equal(isWithinSendWindow(nyBefore, 8, 18, "America/New_York"), true);
  });

  it("computes nextSendAt with delayDays, delayHours, jitter, and send window", () => {
    const baseTime = new Date("2026-06-01T14:00:00.000Z");
    const next = computeNextSendAt({
      baseTime,
      delayDays: 2,
      delayHours: 3,
      minJitterSeconds: 30,
      maxJitterSeconds: 90,
      sendWindowStartHour: 8,
      sendWindowEndHour: 18,
      sendWindowTz: "UTC",
      rng: () => 0.5,
    });
    // 2026-06-01T14:00Z + 51h = 2026-06-03T17:00Z + 60s = 17:01:00Z (inside [8, 18))
    assert.equal(next.toISOString(), "2026-06-03T17:01:00.000Z");
  });

  it("enforces persisted mailbox lastSentAt + minSpacingSeconds + jitter across restarts", () => {
    const now = new Date("2026-06-01T12:00:00.000Z");
    const nextEligible = computeNextMailboxEligibleAt({
      now,
      lastSentAt: now,
      minSpacingSeconds: 180,
      minJitterSeconds: 30,
      maxJitterSeconds: 30,
      rng: () => 0,
    });
    assert.equal(nextEligible.toISOString(), "2026-06-01T12:03:30.000Z");

    // Restarted process 60s later is STILL blocked by persisted timestamps
    assert.equal(
      isMailboxPacingReady({
        now: new Date("2026-06-01T12:01:00.000Z"),
        lastSentAt: now,
        nextEligibleSendAt: nextEligible,
        minSpacingSeconds: 180,
      }),
      false,
    );

    // Ready once both minSpacingSeconds and nextEligibleSendAt have elapsed
    assert.equal(
      isMailboxPacingReady({
        now: new Date("2026-06-01T12:03:30.000Z"),
        lastSentAt: now,
        nextEligibleSendAt: nextEligible,
        minSpacingSeconds: 180,
      }),
      true,
    );
  });
});

describe("outbound circuit breaker evaluator", () => {
  it("does not trip below 20 sends", () => {
    const res = evaluateCircuitBreakerWindow({
      sends: 19,
      bounces: 5,
      complaints: 1,
    });
    assert.equal(res.tripped, false);
  });

  it("trips on >3% bounce rate or >0.1% complaint rate once >=20 sends", () => {
    const bounceTrip = evaluateCircuitBreakerWindow({
      sends: 100,
      bounces: 4,
      complaints: 0,
    });
    assert.equal(bounceTrip.tripped, true);
    assert.match(bounceTrip.reason ?? "", /bounce_rate_exceeded/);

    const complaintTrip = evaluateCircuitBreakerWindow({
      sends: 1000,
      bounces: 0,
      complaints: 2,
    });
    assert.equal(complaintTrip.tripped, true);
    assert.match(complaintTrip.reason ?? "", /complaint_rate_exceeded/);
  });

  it("trips on 7-day rolling spike even when cumulative lifetime rate is diluted", () => {
    const res = evaluateCircuitBreaker({
      sinceReset: { sends: 5000, bounces: 5, complaints: 0 },
      rolling7d: { sends: 25, bounces: 2, complaints: 0 },
    });
    assert.equal(res.tripped, true);
    assert.equal(res.triggerWindow, "rolling_7d");
  });
});

describe("outbound template interpolation & CRLF hygiene", () => {
  it("strips CR, LF, and control characters from interpolated variables", () => {
    const rendered = interpolateTemplate("Hi {{ firstName }} at {{companyName}}", {
      firstName: "Ada\r\nBcc: attacker@evil.test",
      companyName: "Acme\u0007 Corp\nInc",
    });
    assert.equal(rendered, "Hi AdaBcc: attacker@evil.test at Acme CorpInc");
  });

  it("rejects subjects with CRLF or length > 998 chars", () => {
    assert.throws(() => validateRenderedSubject("Line 1\r\nLine 2"), /single-line/);
    assert.throws(() => validateRenderedSubject("a".repeat(999)), /998/);
    assert.equal(validateRenderedSubject("  Hello world  "), "Hello world");
  });

  it("renders plain-text subject and body safely without allowing header injection", () => {
    const out = renderEmailTemplate({
      subjectTemplate: "Question for {{firstName}}",
      bodyTemplate: "Hi {{firstName}},\n\nChecking in from {{companyName}}.",
      variables: {
        firstName: "Grace\r\nSubject: Injected",
        companyName: "Analytical Engines",
      },
    });
    assert.equal(out.subject, "Question for GraceSubject: Injected");
    assert.equal(out.body, "Hi GraceSubject: Injected,\n\nChecking in from Analytical Engines.");
  });
});
