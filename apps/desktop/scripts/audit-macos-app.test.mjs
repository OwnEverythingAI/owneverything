import assert from "node:assert/strict";
import test from "node:test";
import {
  compareDotVersions,
  parseCodesignInfo,
  parseOtoolMinosAndRpaths,
  parseXmlPlist,
  validateProvisioningProfileObject,
} from "./audit-macos-app.mjs";
import { buildReleaseAppEntitlementsPlist } from "./sign-macos-app.mjs";
import { buildReleaseTauriConfig } from "./prepare-release-bundle.mjs";

test("parseOtoolMinosAndRpaths extracts LC_BUILD_VERSION, LC_VERSION_MIN_MACOSX, and LC_RPATH", () => {
  const sample = [
    "Load command 9",
    "      cmd LC_BUILD_VERSION",
    "  cmdsize 32",
    " platform 1",
    "    minos 15.0",
    "      sdk 15.4",
    "Load command 10",
    "          cmd LC_RPATH",
    "      cmdsize 40",
    "         path @loader_path/../Frameworks (offset 12)",
    "Load command 11",
    "      cmd LC_VERSION_MIN_MACOSX",
    "  cmdsize 16",
    "  version 13.0",
  ].join("\n");

  const parsed = parseOtoolMinosAndRpaths(sample);
  assert.deepEqual(parsed.minosVersions, ["15.0", "13.0"]);
  assert.deepEqual(parsed.rpaths, ["@loader_path/../Frameworks"]);
  assert.equal(compareDotVersions("15.0", "15.0"), 0);
  assert.ok(compareDotVersions("15.1", "15.0") > 0);
  assert.ok(compareDotVersions("14.0", "15.0") < 0);
});

test("parseCodesignInfo parses Developer ID, Hardened Runtime, TeamIdentifier, and Timestamp", () => {
  const signedSample = [
    "Executable=/tmp/OwnEverything Desktop.app/Contents/MacOS/owneverything-desktop",
    "Identifier=com.owneverything.desktop",
    "CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=12+3 location=embedded",
    "Authority=Developer ID Application: Example Corp (ABCDE12345)",
    "Authority=Developer ID Certification Authority",
    "Authority=Apple Root CA",
    "Timestamp=Dec 26, 2026 at 12:00:00 PM",
    "TeamIdentifier=ABCDE12345",
  ].join("\n");

  const info = parseCodesignInfo(signedSample);
  assert.equal(info.isAdhoc, false);
  assert.equal(info.hasHardenedRuntime, true);
  assert.equal(info.teamIdentifier, "ABCDE12345");
  assert.equal(info.timestamp, "Dec 26, 2026 at 12:00:00 PM");
  assert.equal(
    info.authorities[0],
    "Developer ID Application: Example Corp (ABCDE12345)",
  );

  const adhocSample = [
    "Identifier=postgres",
    "CodeDirectory v=20400 size=500 flags=0x2(adhoc) hashes=10+2",
    "Signature=adhoc",
    "TeamIdentifier=not set",
  ].join("\n");

  const adhoc = parseCodesignInfo(adhocSample);
  assert.equal(adhoc.isAdhoc, true);
  assert.equal(adhoc.hasHardenedRuntime, false);
  assert.equal(adhoc.teamIdentifier, null);
  assert.equal(adhoc.timestamp, null);
});

test("validateProvisioningProfileObject accepts valid Developer ID Mac profile and rejects Dev/expired/wrong-team profiles", () => {
  const now = new Date("2026-12-26T00:00:00Z");
  const validProfile = {
    ProvisionsAllDevices: true,
    Platform: ["OSX"],
    ExpirationDate: "2040-01-01T00:00:00Z",
    TeamIdentifier: ["ABCDE12345"],
    Entitlements: {
      "com.apple.application-identifier": "ABCDE12345.com.owneverything.desktop",
      "com.apple.developer.team-identifier": "ABCDE12345",
      "keychain-access-groups": ["ABCDE12345.*"],
    },
  };
  assert.deepEqual(
    validateProvisioningProfileObject(validProfile, {
      teamId: "ABCDE12345",
      bundleId: "com.owneverything.desktop",
      now,
    }),
    [],
  );

  const badProfile = {
    ProvisionsAllDevices: false,
    Platform: ["iOS"],
    ExpirationDate: "2025-01-01T00:00:00Z",
    TeamIdentifier: ["WRONG99999"],
    Entitlements: {
      "com.apple.application-identifier": "WRONG99999.com.example.other",
    },
  };
  const errors = validateProvisioningProfileObject(badProfile, {
    teamId: "ABCDE12345",
    bundleId: "com.owneverything.desktop",
    now,
  });
  assert.ok(errors.some((e) => e.includes("ProvisionsAllDevices")));
  assert.ok(errors.some((e) => e.includes("Platform")));
  assert.ok(errors.some((e) => e.includes("expired")));
  assert.ok(errors.some((e) => e.includes("TeamIdentifier")));
  assert.ok(errors.some((e) => e.includes("com.apple.application-identifier")));
});

test("buildReleaseAppEntitlementsPlist generates minimal Tier 2 or Tier 3 entitlements without JIT", () => {
  const tier2 = buildReleaseAppEntitlementsPlist({ tier3: false });
  assert.ok(tier2.includes("<dict/>"));
  assert.equal(tier2.includes("allow-jit"), false);
  assert.equal(tier2.includes("keychain-access-groups"), false);

  const tier3 = buildReleaseAppEntitlementsPlist({
    teamId: "ABCDE12345",
    bundleId: "com.owneverything.desktop",
    tier3: true,
  });
  assert.ok(tier3.includes("<string>ABCDE12345.com.owneverything.desktop</string>"));
  assert.ok(tier3.includes("<key>keychain-access-groups</key>"));
  assert.equal(tier3.includes("allow-jit"), false);
  assert.equal(tier3.includes("disable-library-validation"), false);

  assert.throws(
    () => buildReleaseAppEntitlementsPlist({ teamId: "bad", tier3: true }),
    /10-character Apple Team ID/,
  );
});

test("buildReleaseTauriConfig clears beforeBuildCommand and conditionally configures updater & Windows signing", () => {
  const noUpdater = buildReleaseTauriConfig();
  assert.equal(noUpdater.build.beforeBuildCommand, "");
  assert.equal(noUpdater.bundle.createUpdaterArtifacts, false);
  assert.equal(noUpdater.plugins, undefined);

  const withUpdaterAndWin = buildReleaseTauriConfig({
    updaterPubkey: "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXkK",
    updaterEndpoint: "https://github.com/OwnEverythingAI/owneverything/releases/latest/download/latest.json",
    createUpdaterArtifacts: true,
    windowsSignScript: "C:\\repo\\apps\\desktop\\scripts\\sign-windows-artifact.ps1",
  });
  assert.equal(withUpdaterAndWin.build.beforeBuildCommand, "");
  assert.equal(withUpdaterAndWin.bundle.createUpdaterArtifacts, true);
  assert.deepEqual(withUpdaterAndWin.bundle.windows.signCommand, {
    cmd: "powershell.exe",
    args: [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\repo\\apps\\desktop\\scripts\\sign-windows-artifact.ps1",
      "%1",
    ],
  });
  assert.equal(
    withUpdaterAndWin.plugins.updater.pubkey,
    "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXkK",
  );
});

test("parseXmlPlist decodes Apple Developer ID provisioning profile XML with date and data elements", () => {
  const sampleCmsXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>AppIDName</key>",
    "  <string>OwnEverything &amp; Desktop</string>",
    "  <key>CreationDate</key>",
    "  <date>2026-12-31T17:40:00Z</date>",
    "  <key>DeveloperCertificates</key>",
    "  <array>",
    "    <data>",
    "      MIIF1jCCBL6gAwIBAgII",
    "      AQIDBAUGBwgJ",
    "    </data>",
    "  </array>",
    "  <key>Entitlements</key>",
    "  <dict>",
    "    <key>com.apple.application-identifier</key>",
    "    <string>ABCDE12345.com.owneverything.desktop</string>",
    "    <key>com.apple.developer.team-identifier</key>",
    "    <string>ABCDE12345</string>",
    "    <key>keychain-access-groups</key>",
    "    <array>",
    "      <string>ABCDE12345.*</string>",
    "    </array>",
    "  </dict>",
    "  <key>ExpirationDate</key>",
    "  <date>2040-12-31T17:40:00Z</date>",
    "  <key>IsXcodeManaged</key>",
    "  <false/>",
    "  <key>Platform</key>",
    "  <array>",
    "    <string>OSX</string>",
    "  </array>",
    "  <key>ProvisionsAllDevices</key>",
    "  <true/>",
    "  <key>TeamIdentifier</key>",
    "  <array>",
    "    <string>ABCDE12345</string>",
    "  </array>",
    "  <key>TimeToLive</key>",
    "  <integer>5110</integer>",
    "  <key>EmptyDict</key>",
    "  <dict/>",
    "  <key>EmptyArray</key>",
    "  <array/>",
    "</dict>",
    "</plist>",
  ].join("\n");

  const parsed = parseXmlPlist(sampleCmsXml);
  assert.equal(parsed.AppIDName, "OwnEverything & Desktop");
  assert.equal(parsed.ExpirationDate, "2040-12-31T17:40:00Z");
  assert.equal(parsed.DeveloperCertificates[0], "MIIF1jCCBL6gAwIBAgIIAQIDBAUGBwgJ");
  assert.equal(parsed.IsXcodeManaged, false);
  assert.equal(parsed.ProvisionsAllDevices, true);
  assert.equal(parsed.TimeToLive, 5110);
  assert.deepEqual(parsed.EmptyDict, {});
  assert.deepEqual(parsed.EmptyArray, []);
  assert.deepEqual(
    validateProvisioningProfileObject(parsed, {
      teamId: "ABCDE12345",
      bundleId: "com.owneverything.desktop",
      now: new Date("2026-12-31T18:00:00Z"),
    }),
    [],
  );
});
