import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseAllowedPrivateHosts,
  safeOutboundFetch,
  scrubSecrets,
  validateOutboundTarget,
  validateOutboundUrl,
  validateOutboundUrlSyntax,
} from "./outbound.ts";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

test("validateOutboundUrl strict mode blocks loopback, RFC1918, metadata, credentials, and DNS rebinding", async () => {
  const blocked = [
    "http://127.0.0.1:8080/hook",
    "http://localhost:11434/v1",
    "http://sub.localhost/test",
    "http://[::1]:3000/api",
    "https://10.0.0.5/secret",
    "https://172.16.0.1/internal",
    "https://192.168.1.10/admin",
    "https://100.64.0.1/cgnat",
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://0.0.0.0:8000/",
    "http://[::]/",
    "https://user:pass@example.com/resource",
    "file:///etc/passwd",
  ];
  for (const url of blocked) {
    await assert.rejects(
      () => validateOutboundUrl(url, { resolveDns: publicDns }),
      `Expected strict SSRF check to reject ${url}`,
    );
  }

  // DNS rebinding to metadata or loopback IP must be blocked.
  await assert.rejects(() =>
    validateOutboundUrl("https://evil.example.test/data", {
      resolveDns: async () => [{ address: "169.254.169.254", family: 4 }],
    }),
  );
  await assert.rejects(() =>
    validateOutboundUrl("https://evil.example.test/data", {
      resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
    }),
  );

  const ok = await validateOutboundUrl("https://api.example.com/v1/items", {
    resolveDns: publicDns,
  });
  assert.equal(ok.hostname, "api.example.com");
});

test("validateOutboundUrl owner-configured mode allows local Ollama/webhooks while still blocking cloud metadata", async () => {
  const opts = {
    allowLoopbackHttp: true,
    allowPrivateNetwork: true,
    allowHttp: true,
    resolveDns: publicDns,
  };
  const ollama = await validateOutboundUrl("http://127.0.0.1:11434/v1", opts);
  assert.equal(ollama.hostname, "127.0.0.1");
  const localHook = await validateOutboundUrl("http://localhost:9000/hook", {
    ...opts,
    resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  assert.equal(localHook.hostname, "localhost");

  for (const url of [
    "http://169.254.169.254/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/",
    "http://0.0.0.0:8080/",
    "https://user:pass@localhost:11434/v1",
    "file:///etc/passwd",
  ]) {
    await assert.rejects(() => validateOutboundUrl(url, opts), `Expected ${url} to be blocked`);
  }
});

test("scrubSecrets redacts OwnEverything tokens, API keys, auth headers, and custom secrets", () => {
  const input =
    "Authorization: Bearer super-secret-jwt oe_agent_abcdefghijklmnopqrstuvwxyz12345678901234567 oe_run_abcdefghijklmnopqrstuvwxyz12345678901234567 sk-ant-secret1234567890 x-api-key: myvendorsecret custom-secret-val";
  const cleaned = scrubSecrets(input, ["custom-secret-val"]);
  assert.doesNotMatch(cleaned, /super-secret-jwt/);
  assert.doesNotMatch(cleaned, /abcdefghijklmnopqrstuvwxyz/);
  assert.doesNotMatch(cleaned, /sk-ant-secret1234567890/);
  assert.doesNotMatch(cleaned, /myvendorsecret/);
  assert.doesNotMatch(cleaned, /custom-secret-val/);
  assert.match(cleaned, /\[REDACTED\]/);
});

test("validateOutboundUrl unwraps NAT64, 6to4, Teredo, and 192.0.0.0/24 SSRF bypass vectors", async () => {
  const bypasses = [
    "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
    "http://[64:ff9b::127.0.0.1]/",
    "http://[64:ff9b::10.0.0.1]/",
    "http://[64:ff9b:1::169.254.169.254]/",
    "http://[64:ff9b:1::127.0.0.1]/",
    "http://[2002:a9fe:a9fe::1]/",
    "http://[2002:7f00:0001::1]/",
    "http://[2001:0000:4136:e378:8000:63bf:5601:5601]/",
    "http://192.0.0.1/",
  ];
  for (const url of bypasses) {
    await assert.rejects(
      () => validateOutboundUrl(url, { resolveDns: publicDns }),
      `Expected ${url} to be blocked`,
    );
  }
  // Even in owner-configured mode, metadata via NAT64 / 6to4 must remain blocked.
  for (const url of [
    "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
    "http://[64:ff9b:1::169.254.169.254]/",
    "http://[2002:a9fe:a9fe::1]/",
    "http://192.0.0.1/",
  ]) {
    await assert.rejects(
      () =>
        validateOutboundUrl(url, {
          allowLoopbackHttp: true,
          allowPrivateNetwork: true,
          allowHttp: true,
          resolveDns: publicDns,
        }),
      `Expected owner-configured mode to still block ${url}`,
    );
  }
});

test("validateOutboundUrlSyntax validates URLs synchronously without DNS I/O", () => {
  const ok = validateOutboundUrlSyntax("https://hooks.example.test/webhook", {
    allowLoopbackHttp: true,
    allowPrivateNetwork: true,
    allowHttp: true,
  });
  assert.equal(ok.hostname, "hooks.example.test");
  assert.equal(ok.ipAddress, null);

  for (const bad of [
    "http://169.254.169.254/latest/meta-data",
    "http://[64:ff9b::169.254.169.254]/",
    "http://metadata.google.internal/",
    "https://user:pass@example.com/",
    "ftp://example.com/file",
  ]) {
    assert.throws(() =>
      validateOutboundUrlSyntax(bad, {
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
        allowHttp: true,
      }),
    );
  }
});

test("validateOutboundTarget returns pinned DNS addresses and safeOutboundFetch respects pre-aborted signal", async () => {
  const target = await validateOutboundTarget("https://rebind.example.test/hook", {
    resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(target.url.hostname, "rebind.example.test");
  assert.deepEqual(target.addresses, [{ address: "93.184.216.34", family: 4 }]);

  const ac = new AbortController();
  ac.abort();
  let dnsCalled = false;
  await assert.rejects(
    () =>
      safeOutboundFetch(
        "https://api.example.com/test",
        { signal: ac.signal },
        {
          resolveDns: async () => {
            dnsCalled = true;
            return [{ address: "93.184.216.34", family: 4 }];
          },
        },
      ),
    /aborted/i,
  );
  assert.equal(dnsCalled, false);
});

test("parseAllowedPrivateHosts normalizes exact host:port entries and rejects wildcards, schemes, paths, metadata, and *.internal", () => {
  assert.deepEqual(parseAllowedPrivateHosts(undefined), []);
  assert.deepEqual(parseAllowedPrivateHosts(""), []);
  assert.deepEqual(
    parseAllowedPrivateHosts(
      "Documenso:3000, calcom:3001, documenso:3000, 10.0.0.5:8080, [fd12::1]:9000, [::1]:11434",
    ),
    [
      "documenso:3000",
      "calcom:3001",
      "10.0.0.5:8080",
      "[fd12::1]:9000",
      "[::1]:11434",
    ],
  );

  // All invalid, wildcard, scheme, path, missing/bad port, metadata, *.internal,
  // and unconditionally blocked IPs must be rejected.
  const rejected = [
    "",
    "   ",
    "*:3000",
    "*.local:3000",
    "documenso:*",
    "documenso",
    "documenso:0",
    "documenso:65536",
    "documenso:080",
    "documenso:abc",
    "http://documenso:3000",
    "https://documenso:3000",
    "documenso:3000/api",
    "documenso:3000?a=1",
    "user@documenso:3000",
    "metadata:80",
    "metadata.google.internal:80",
    "metadata.goog:80",
    "metadata.aws.local:80",
    "instance-data:80",
    "my-app.internal:8080",
    "db.fly.internal:5432",
    "169.254.169.254:80",
    "0.0.0.0:8080",
    "224.0.0.1:80",
    "[::]:8080",
    "[fe80::1]:80",
    "[fd00:ec2::254]:80",
    "[fdaa::1]:8080",
    "[ff02::1]:80",
  ];
  assert.deepEqual(parseAllowedPrivateHosts(rejected.join(",")), []);
});

test("allowedPrivateHosts permits exact host:port private targets while blocking port mismatches, wildcards, Fly 6PN mesh, *.internal, and metadata", async () => {
  const privateDns = async () => [{ address: "172.18.0.5", family: 4 }];
  const ulaDns = async () => [{ address: "fd12:3456::10", family: 6 }];
  const cgnatDns = async () => [{ address: "100.64.0.12", family: 4 }];

  // Exact host:port match allows RFC1918, ULA, CGNAT, loopback, and http: even when allowHttp is false.
  const documenso = await validateOutboundUrl("http://documenso:3000/api/v1/docs", {
    allowHttp: false,
    allowedPrivateHosts: ["documenso:3000"],
    resolveDns: privateDns,
  });
  assert.equal(documenso.hostname, "documenso");

  const ulaTarget = await validateOutboundUrl("http://calcom:80/api", {
    allowHttp: false,
    allowedPrivateHosts: ["calcom:80"],
    resolveDns: ulaDns,
  });
  assert.equal(ulaTarget.hostname, "calcom");

  // Default port 80 / 443 matching when omitted in URL
  const defaultHttp = await validateOutboundUrl("http://calcom/api", {
    allowHttp: false,
    allowedPrivateHosts: ["calcom:80"],
    resolveDns: cgnatDns,
  });
  assert.equal(defaultHttp.hostname, "calcom");

  const defaultHttps = await validateOutboundUrl("https://listmonk/api", {
    allowHttp: false,
    allowedPrivateHosts: ["listmonk:443"],
    resolveDns: privateDns,
  });
  assert.equal(defaultHttps.hostname, "listmonk");

  const loopback = await validateOutboundUrl("http://127.0.0.1:9999/health", {
    allowHttp: false,
    allowedPrivateHosts: ["127.0.0.1:9999"],
    resolveDns: publicDns,
  });
  assert.equal(loopback.port, "9999");

  // Port mismatch must be rejected
  await assert.rejects(() =>
    validateOutboundUrl("http://documenso:3001/api", {
      allowedPrivateHosts: ["documenso:3000"],
      resolveDns: privateDns,
    }),
  );

  // Wildcard in allowedPrivateHosts must be rejected
  await assert.rejects(() =>
    validateOutboundUrl("http://documenso:3000/api", {
      allowedPrivateHosts: ["*:3000", "*.local:3000", "documenso:*"],
      resolveDns: privateDns,
    }),
  );

  // Unconditionally blocked targets even when allowPrivateNetwork OR allowedPrivateHosts is set:
  // Fly 6PN internal mesh fdaa::/16, *.internal hostnames, metadata, link-local, unspecified, multicast.
  const unconditionallyBlockedUrls = [
    "http://[fdaa:0:1234::1]:8080/internal",
    "http://my-service.internal:8080/api",
    "http://db.fly.internal:5432/",
    "http://metadata.google.internal:80/computeMetadata/v1/",
    "http://metadata.example.com:80/latest",
    "http://169.254.169.254:80/latest/meta-data/",
    "http://[fd00:ec2::254]:80/latest/meta-data/",
    "http://[fe80::1]:80/",
    "http://0.0.0.0:8080/",
    "http://[::]:8080/",
    "http://224.0.0.1:80/",
    "http://[ff02::1]:80/",
  ];
  for (const url of unconditionallyBlockedUrls) {
    await assert.rejects(
      () =>
        validateOutboundUrl(url, {
          allowLoopbackHttp: true,
          allowPrivateNetwork: true,
          allowHttp: true,
          allowedPrivateHosts: [
            "[fdaa:0:1234::1]:8080",
            "my-service.internal:8080",
            "db.fly.internal:5432",
            "metadata.google.internal:80",
            "metadata.example.com:80",
            "169.254.169.254:80",
            "[fd00:ec2::254]:80",
            "[fe80::1]:80",
            "0.0.0.0:8080",
            "[::]:8080",
            "224.0.0.1:80",
            "[ff02::1]:80",
          ],
          resolveDns: privateDns,
        }),
      `Expected ${url} to be unconditionally blocked`,
    );
  }

  // Even an allowlisted hostname resolving to Fly 6PN mesh, link-local, metadata, or multicast must be blocked.
  for (const badRecord of [
    { address: "fdaa:0:abcd::2", family: 6 },
    { address: "169.254.169.254", family: 4 },
    { address: "fd00:ec2::254", family: 6 },
    { address: "fe80::1", family: 6 },
    { address: "0.0.0.0", family: 4 },
    { address: "::", family: 6 },
    { address: "224.0.0.1", family: 4 },
    { address: "ff02::1", family: 6 },
  ]) {
    await assert.rejects(
      () =>
        validateOutboundUrl("http://documenso:3000/api", {
          allowedPrivateHosts: ["documenso:3000"],
          resolveDns: async () => [badRecord],
        }),
      `Expected DNS target ${badRecord.address} to remain blocked`,
    );
  }
});

test("useEnvAllowedPrivateHosts reads OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS only when opted in", async () => {
  const prev = process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
  process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = "posthog:8000, n8n:5678";
  try {
    const privateDns = async () => [{ address: "10.10.0.5", family: 4 }];
    // Not opted in -> rejected
    await assert.rejects(() =>
      validateOutboundUrl("http://posthog:8000/api/projects", {
        resolveDns: privateDns,
      }),
    );
    // Opted in -> allowed for exact host:port
    const ok = await validateOutboundUrl("http://posthog:8000/api/projects", {
      useEnvAllowedPrivateHosts: true,
      allowHttp: false,
      resolveDns: privateDns,
    });
    assert.equal(ok.hostname, "posthog");
    // Opted in -> still rejected on wrong port
    await assert.rejects(() =>
      validateOutboundUrl("http://posthog:8001/api/projects", {
        useEnvAllowedPrivateHosts: true,
        resolveDns: privateDns,
      }),
    );
  } finally {
    if (prev === undefined) {
      delete process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
    } else {
      process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = prev;
    }
  }
});

test("safeOutboundFetch blocks HTTP redirects by default (redirect: 'error')", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(302, {
      Location: "http://169.254.169.254/latest/meta-data/",
    });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        safeOutboundFetch(
          `http://127.0.0.1:${port}/redirect`,
          {},
          { allowedPrivateHosts: [`127.0.0.1:${port}`] },
        ),
      /redirect blocked/i,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
