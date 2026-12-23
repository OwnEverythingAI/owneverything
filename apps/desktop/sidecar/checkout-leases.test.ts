import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { CheckoutLeaseManager } from "./checkout-leases.ts";

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CheckoutLeaseManager (ADR 0101)", () => {
  it("serializes parent folder and child repo checkouts and allows disjoint repos concurrently", async () => {
    const base = makeDir("oe-lease-");
    const parent = path.join(base, "stack");
    const repoA = path.join(parent, "repo-a");
    const repoB = path.join(parent, "repo-b");
    const repoC = path.join(base, "external-c");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(repoC, { recursive: true });

    const leases = new CheckoutLeaseManager();
    const order: string[] = [];

    const releaseParent = await leases.acquire([parent]);
    order.push("parent-acquired");

    // Disjoint external repo C acquires immediately while parent is held
    const releaseC = await leases.acquire([repoC]);
    order.push("c-acquired");
    releaseC();

    // Child repo A waits until parent releases
    let childResolved = false;
    const childPromise = leases.acquire([repoA]).then((rel) => {
      childResolved = true;
      order.push("a-acquired");
      return rel;
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(childResolved, false);
    assert.equal(leases.pendingWaiterCount, 1);

    releaseParent();
    const releaseA = await childPromise;
    assert.equal(childResolved, true);
    releaseA();
    assert.equal(leases.activeLeaseCount, 0);
    assert.deepEqual(order, ["parent-acquired", "c-acquired", "a-acquired"]);
  });

  it("enforces FIFO fairness so a parent-folder waiter is not starved by later child waiters", async () => {
    const base = makeDir("oe-lease-fifo-");
    const parent = path.join(base, "stack");
    const repoA = path.join(parent, "repo-a");
    const repoB = path.join(parent, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const leases = new CheckoutLeaseManager();
    const order: string[] = [];

    const releaseA = await leases.acquire([repoA]);
    order.push("a1-start");

    // Parent queues behind A
    const parentPromise = leases.acquire([parent]).then((rel) => {
      order.push("parent-start");
      return rel;
    });

    // Repo B arrives AFTER parent; even though B doesn't conflict with A,
    // B conflicts with earlier waiter `parent`, so B MUST wait for parent!
    let bResolved = false;
    const bPromise = leases.acquire([repoB]).then((rel) => {
      bResolved = true;
      order.push("b-start");
      return rel;
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(bResolved, false);

    releaseA();
    const releaseParent = await parentPromise;
    assert.equal(bResolved, false);

    releaseParent();
    const releaseB = await bPromise;
    releaseB();

    assert.deepEqual(order, ["a1-start", "parent-start", "b-start"]);
  });

  it("cancels aborted waiters cleanly and unblocks subsequent waiters", async () => {
    const base = makeDir("oe-lease-abort-");
    const repoA = path.join(base, "repo-a");
    fs.mkdirSync(repoA, { recursive: true });

    const leases = new CheckoutLeaseManager();
    const releaseFirst = await leases.acquire([repoA]);

    const ac = new AbortController();
    const abortedWaiter = leases.acquire([repoA], ac.signal);
    const nextWaiter = leases.acquire([repoA]);

    ac.abort();
    await assert.rejects(abortedWaiter, /Aborted/);

    releaseFirst();
    const releaseNext = await nextWaiter;
    releaseNext();
    assert.equal(leases.activeLeaseCount, 0);
    assert.equal(leases.pendingWaiterCount, 0);
  });
});
