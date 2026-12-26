# Stage and release Desktop for Apple Silicon

[Stage Desktop for macOS](../.github/workflows/desktop-macos.yml) builds a signed, notarized
DMG for macOS 14 or later. It runs only by manual dispatch from `main` and has read-only
repository permissions. The output is an Actions artifact. People with repository read
access can download artifacts, so only stage code that is already public.

## Configure signing once

Create a GitHub environment named `desktop-macos`. Restrict it to `main` and configure
release reviewers. Keep these values in that environment so the build job has no access
to the signing credentials.

| Environment setting | Value |
| --- | --- |
| Secret `APPLE_CERTIFICATE_BASE64` | Base64 of the Developer ID Application certificate and private key exported together as a password-protected `.p12` |
| Secret `APPLE_CERTIFICATE_PASSWORD` | Password for that export |
| Variable `APPLE_SIGNING_IDENTITY` | Exact certificate name, including `Developer ID Application: ` and the team ID |
| Secret `APPLE_API_KEY_BASE64` | Base64 of a team App Store Connect API key (`.p8`) authorized for notarization |
| Variables `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` | Key ID and issuer UUID for that team key |

See [GitHub’s certificate guide](https://docs.github.com/en/actions/how-tos/deploy/deploy-to-third-party-platforms/sign-xcode-applications)
and [Apple’s notarization guide](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow).

## Stage and test

1. From Actions, choose **Stage Desktop for macOS**, **Run workflow**, branch `main`.
   Enter an existing stable product tag such as `vX.Y.Z`. Check the release commit and
   Desktop CI results before approving the signing job. The job signs the tested app on a
   fresh runner and submits the disk image to Apple.
2. Download the **Desktop-macOS-vX.Y.Z-aarch64** artifact. Extract it and compare
   `source.txt` and the SHA-256 digest with the run summary. In the extracted folder run
   `shasum -a 256 -c *.dmg.sha256` and `xcrun stapler validate *.dmg` on a Mac with Xcode tools.
3. On a clean Apple Silicon Mac without Node, Postgres or Docker, download the same
   artifact through a browser. Open the DMG and drag the app to Applications. Launch it
   normally with Gatekeeper enabled. Start Local Mode, create a project and task, quit,
   reopen, and verify both records. Confirm the signed app uses the macOS Keychain.
   Record the OS version, tag, commit, digest and results with the release review.
4. If a check fails, withhold the installer. Review the job log and Apple submission ID.
   Fix the product in a new release, or correct the signing configuration and rerun staging.

## Publish separately

After release approval, run the following from the tested artifact folder with a clean
checkout of this repository at `$REPO`. Fetch the current tag and compare it to the
staged commit. Use the exact tested DMG. An existing asset with the same name should
stop the upload.

```bash
(
  set -eu
  read -r tag commit < source.txt
  git -C "$REPO" fetch origin "refs/tags/$tag"
  test "$(git -C "$REPO" rev-parse 'FETCH_HEAD^{commit}')" = "$commit"
  dmg="OwnEverything-Desktop-${tag#v}-aarch64.dmg"
  shasum -a 256 -c "$dmg.sha256"
  gh release upload "$tag" "$dmg" "$dmg.sha256" --repo OwnEverythingAI/owneverything
)
```

Compare the published asset digest with the tested checksum. Enable the website link
only after both match. To withdraw the download, remove website approval and redeploy
before withdrawing the GitHub asset.
