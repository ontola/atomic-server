# atomic.place TestFlight

App name: **atomic.place**. Bundle ID: **io.ontola.atomic**.
App Store Connect Apple ID: **6824840977**.
The Android application ID is the same. These are the main product's identities,
independent of Flutter or any future implementation.

`.github/workflows/flutter-testflight.yml` builds the renderer and Rust-backed
Flutter app on macOS. It runs from a passing current `develop` tip and supports
[manual runs](https://github.com/ontola/atomic-server/actions/workflows/flutter-testflight.yml).
See [internal error reporting](../android/PLAY.md#flutter-error-reports-for-internal-distribution)
for Sentry configuration and the device smoke test.
Without credentials it produces an unsigned iOS build. With all three
repository secrets below, it builds an IPA and uploads to TestFlight:

- `APP_STORE_CONNECT_KEY_ID`
- `APP_STORE_CONNECT_ISSUER_ID`
- `APP_STORE_CONNECT_PRIVATE_KEY` (the P8 contents)

Use an App Store Connect API key authorized to manage this app's signing. Keep
its P8 in the password manager; never commit it. `testflight.py` creates a
Distribution certificate once and reuses it: its private key is derived from the
P8, so nothing is stored between runs, and `testflight.py` only deletes the run's
own provisioning profile. It never revokes the certificate, because every revoke
makes Apple email the account owner. A new P8, or another `pycryptodome` version
than `testflight-requirements.txt` pins, gives a new key and so a new certificate.
Apple allows only a few: if it refuses, revoke the certificate of the old key by
hand (the job log lists them). Other apps' certificates are untouched.

The version comes from pubspec.yaml; the monotonically increasing build number
comes from github.run_number. Keep the workflow identity when shipping later
builds, or override the numbering strategy to stay above the last Apple upload.

A successful upload still requires Apple processing and any export-compliance
answers before testers can install it. Verify these in App Store Connect.

The Flutter Rust crate no longer vendors netdev: iroh 1.x pulls netdev 0.48,
which supports iOS natively (its SCNetworkInterface calls are macOS-only). CI uses
`ATOMIC_CARGO_TARGET_DIR` to keep Cargokit's actual Rust artifacts in the cached
`packages/atomic_sync_flutter/rust/target` directory, including after a failed Xcode build.

Signing is not tied to GitHub. The same `testflight.py prepare DIR`, Flutter
IPA build, and `xcrun altool` upload commands in the workflow can run on another
macOS CI provider or locally. Preserve the Apple API key/issuer and bundle ID,
and keep build numbers above the last uploaded build. The P8 backup is needed;
GitHub does not reveal stored Actions secret values.

The app version follows the repository version (`flutter/pubspec.yaml`, set by
`scripts/bump-version.mjs`); CI overrides the build number. The initial distribution is
the owner's internal TestFlight group, **Atomic Internal**.

This app contains third-party cryptography (TLS/QUIC, Ed25519, X25519 and
ChaCha-based encrypted storage/chat). It does not merely use Apple's OS crypto.
The build's export-compliance answer is scoped to this internal beta with no
French App Store distribution. Do not copy it blindly to a worldwide App Store
release: reassess the French declaration requirements before that release.
`ITSAppUsesNonExemptEncryption` is deliberately absent from Info.plist: with it set to
true, Apple rejects every upload (error 90592) until an approved encryption
document's `ITSEncryptionExportComplianceCode` is also set. Add both together once
Apple shows the Key under App Encryption Documentation.

### Selecting an App Store version

For a review candidate, enter the version shown in the editable App Store
record in `ios_version` when running the workflow manually. For example, enter
`1.0` for the first 1.0 record. The build number stays automatic and Android
is unchanged. An empty field preserves the ordinary TestFlight version.
Check the version and build in App Store Connect after processing.
