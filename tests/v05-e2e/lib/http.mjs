import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";

export class HttpClient {
  constructor(baseUrl, { secretRegistry = null } = {}) {
    this.baseUrl = new URL(baseUrl).origin;
    this.cookies = new Map();
    this.secretRegistry = secretRegistry;
    this.capturedBodies = [];
  }

  _updateCookies(headers) {
    const setCookies =
      typeof headers.getSetCookie === "function"
        ? headers.getSetCookie()
        : headers.get("set-cookie")
          ? [headers.get("set-cookie")]
          : [];
    for (const raw of setCookies) {
      const pair = raw.split(";")[0];
      const eqIdx = pair.indexOf("=");
      if (eqIdx > 0) {
        const name = pair.slice(0, eqIdx).trim();
        const value = pair.slice(eqIdx + 1).trim();
        if (!value || value === "deleted") this.cookies.delete(name);
        else this.cookies.set(name, value);
      }
    }
  }

  cookieHeader() {
    if (this.cookies.size === 0) return "";
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  cloneAnonymous() {
    return new HttpClient(this.baseUrl, {
      secretRegistry: this.secretRegistry,
    });
  }

  async request(
    path,
    {
      method = "GET",
      headers = {},
      body = undefined,
      includeOrigin = false,
      originOverride = undefined,
      includeCookies = true,
      redirect = "manual",
      transformCapturedBody = null,
    } = {},
  ) {
    const reqHeaders = new Headers(headers);
    if (includeOrigin && !reqHeaders.has("origin")) {
      reqHeaders.set("origin", originOverride ?? this.baseUrl);
    } else if (originOverride !== undefined) {
      reqHeaders.set("origin", originOverride);
    }
    if (includeCookies) {
      const cookie = this.cookieHeader();
      if (cookie && !reqHeaders.has("cookie")) {
        reqHeaders.set("cookie", cookie);
      }
    }

    let payload = body;
    if (
      body !== undefined &&
      body !== null &&
      typeof body === "object" &&
      !(body instanceof Uint8Array) &&
      !(typeof body === "string")
    ) {
      if (!reqHeaders.has("content-type")) {
        reqHeaders.set("content-type", "application/json");
      }
      payload = JSON.stringify(body);
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: payload,
      redirect,
    });
    if (includeCookies) this._updateCookies(res.headers);

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    this.capturedBodies.push(
      transformCapturedBody ? transformCapturedBody(text, json, res.status) : text,
    );
    return {
      status: res.status,
      headers: res.headers,
      text,
      json,
    };
  }

  async health() {
    return this.request("/api/health", { includeCookies: false });
  }

  async setupWorkspace({ code, name, email, password }) {
    if (this.secretRegistry) {
      this.secretRegistry.add("setup_code", code);
      this.secretRegistry.add("owner_password", password);
    }
    return this.request("/api/setup", {
      method: "POST",
      includeOrigin: true,
      includeCookies: false,
      body: { code, name, email, password },
    });
  }

  async signIn(email, password) {
    if (this.secretRegistry) {
      this.secretRegistry.add(`pw:${email}`, password);
    }
    return this.request("/api/auth/sign-in/email", {
      method: "POST",
      includeOrigin: true,
      body: { email, password },
    });
  }

  async signOut() {
    const res = await this.request("/api/auth/sign-out", {
      method: "POST",
      includeOrigin: true,
      body: {},
    });
    this.cookies.clear();
    return res;
  }

  async actionRaw(action, input = {}, { idempotencyKey = randomUUID(), origin = undefined, files = false } = {}) {
    const endpoint = files ? "/api/document-files" : "/api/actions";
    const oneTimeSecretField =
      action === "workspace.agentCredential.issue"
        ? "secret"
        : action === "workspace.externalApp.install" ||
            action === "workspace.externalApp.rotateWebhookSecret"
          ? "webhookSecret"
          : null;
    return this.request(endpoint, {
      method: "POST",
      includeOrigin: origin === undefined,
      originOverride: origin,
      body: { action, input, idempotencyKey },
      transformCapturedBody: oneTimeSecretField
        ? (text, json, status) => {
            if (
              status === 200 &&
              json?.result &&
              typeof json.result === "object" &&
              typeof json.result[oneTimeSecretField] === "string"
            ) {
              const cloned = structuredClone(json);
              cloned.result[oneTimeSecretField] = "[REDACTED_ONE_TIME_SECRET]";
              return JSON.stringify(cloned);
            }
            return text;
          }
        : null,
    });
  }

  async action(action, input = {}, opts = {}) {
    const res = await this.actionRaw(action, input, opts);
    assert.equal(
      res.status,
      200,
      `Expected 200 from action ${action}, got ${res.status}: ${res.text}`,
    );
    return res.json?.result;
  }

  async acceptInvitation({ token, email, name, password }) {
    if (this.secretRegistry) {
      this.secretRegistry.add(`invite_token:${email}`, token);
      if (password) this.secretRegistry.add(`pw:${email}`, password);
    }
    return this.request("/api/invitations", {
      method: "POST",
      includeOrigin: true,
      body: { token, email, name, password },
    });
  }

  async inviteAndAccept(email, role, { name, password }) {
    const token = randomBytes(32).toString("hex");
    const invite = await this.action("team.invitation.create", {
      email,
      role,
      token,
    });
    const memberClient = this.cloneAnonymous();
    const accepted = await memberClient.acceptInvitation({
      token,
      email,
      name,
      password,
    });
    assert.equal(
      accepted.status,
      200,
      `Invitation acceptance failed for ${email}: ${accepted.status} ${accepted.text}`,
    );
    const signedIn = await memberClient.signIn(email, password);
    assert.equal(
      signedIn.status,
      200,
      `Sign-in failed for invited user ${email}: ${signedIn.status} ${signedIn.text}`,
    );
    return {
      userId: accepted.json?.result?.id,
      invite,
      client: memberClient,
      email,
      password,
      role,
    };
  }

  async sendGitHubWebhook({ secret, event, deliveryId = randomUUID(), payload, signatureOverride = null }) {
    const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload);
    const sig =
      signatureOverride ??
      `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    return this.request("/api/github/events", {
      method: "POST",
      includeCookies: false,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
        "x-github-event": event,
        "x-github-delivery": deliveryId,
      },
      body: rawBody,
    });
  }

  async sendSlackWebhook({ signingSecret, payload, timestamp = Math.floor(Date.now() / 1000), signatureOverride = null }) {
    const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload);
    const ts = String(timestamp);
    const sig =
      signatureOverride ??
      `v0=${createHmac("sha256", signingSecret).update(`v0:${ts}:`).update(rawBody).digest("hex")}`;
    return this.request("/api/slack/events", {
      method: "POST",
      includeCookies: false,
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": ts,
        "x-slack-signature": sig,
      },
      body: rawBody,
    });
  }
}

export function loadPluginApiSnapshot(pluginApiPath) {
  if (!fs.existsSync(pluginApiPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pluginApiPath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Resolves a contractual Phase 2 action across explicit expected candidate names
 * using plugin-api.json and/or live /api/actions / MCP probing.
 * Fails loudly via AssertionError if none of the expected contract actions are available.
 */
export async function resolveContractAction(
  client,
  candidates,
  { pluginApiPath = null, probeInput = {}, description = "contract action" } = {},
) {
  const api = pluginApiPath ? loadPluginApiSnapshot(pluginApiPath) : null;
  if (api?.actions) {
    for (const candidate of candidates) {
      if (Object.hasOwn(api.actions, candidate)) {
        return candidate;
      }
    }
  }

  // Probe live server: any status other than 404 "Unknown action" indicates the action is registered
  for (const candidate of candidates) {
    const res = await client.actionRaw(candidate, probeInput);
    if (res.status !== 404 && !/unknown action/i.test(res.text)) {
      return candidate;
    }
  }

  assert.fail(
    `Phase 2 contract missing (${description}): none of [${candidates.join(", ")}] are registered on the target OwnEverything server.`,
  );
}
