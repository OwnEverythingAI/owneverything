import { test } from "node:test";
import assert from "node:assert/strict";
import { isApprovedRedirectUri } from "./oauth.ts";

const loopback = ["http://localhost/callback", "http://127.0.0.1/callback"];

test("exact redirect URI matches are approved", () => {
  assert.equal(
    isApprovedRedirectUri(["https://client.example/cb"], "https://client.example/cb"),
    true,
  );
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost/callback"), true);
});

test("loopback redirect URIs may use any port", () => {
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost:54321/callback"), true);
  assert.equal(isApprovedRedirectUri(loopback, "http://127.0.0.1:8123/callback"), true);
  assert.equal(
    isApprovedRedirectUri(["http://localhost:3000/callback"], "http://localhost:4000/callback"),
    true,
  );
  assert.equal(
    isApprovedRedirectUri(["http://[::1]/callback"], "http://[::1]:9999/callback"),
    true,
  );
});

test("loopback port flexibility does not relax host, path, query, or scheme", () => {
  assert.equal(
    isApprovedRedirectUri(["http://localhost/callback"], "http://127.0.0.1:5000/callback"),
    false,
  );
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost:5000/other"), false);
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost:5000/callback?x=1"), false);
  assert.equal(isApprovedRedirectUri(loopback, "https://localhost:5000/callback"), false);
  assert.equal(isApprovedRedirectUri(loopback, "http://localhost:5000/callback#frag"), false);
  assert.equal(
    isApprovedRedirectUri(loopback, "http://user@localhost:5000/callback"),
    false,
  );
  assert.equal(
    isApprovedRedirectUri(loopback, "http://localhost.evil.example:5000/callback"),
    false,
  );
});

test("non-loopback redirect URIs still require an exact match", () => {
  const registered = ["https://client.example/cb"];
  assert.equal(isApprovedRedirectUri(registered, "https://client.example:8443/cb"), false);
  assert.equal(isApprovedRedirectUri(registered, "https://client.example/cb/"), false);
  assert.equal(isApprovedRedirectUri(registered, "https://other.example/cb"), false);
  assert.equal(isApprovedRedirectUri(registered, "not a url"), false);
  assert.equal(isApprovedRedirectUri([], "http://localhost:5000/callback"), false);
});
