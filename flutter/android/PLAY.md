# atomic.place on Google Play

Permanent application ID: `io.ontola.atomic`. Display name: `atomic.place`.
[Apps from green develop](../../.github/workflows/flutter-develop.yml) checks
that a passing commit is still the tip of `develop` before calling the Android
and iOS workflows. To run just Android, use [Atomic Flutter Android](https://github.com/ontola/atomic-server/actions/workflows/flutter-play.yml)
on the reviewed `develop` commit. The build number is minutes since the Unix
epoch. Avoid two submissions in the same minute.

The workflow builds the embedded renderer and arm64 Rust/Flutter app, signs
the bundle and checks native page alignment. With `PLAY_SERVICE_ACCOUNT_JSON`
set, it publishes to internal testing. Without that secret, check the AAB
artifact and the skipped upload in the summary. Production stays manual.

Signing uses existing repository secrets `ANDROID_KEYSTORE_BASE64`,
`ANDROID_KEYSTORE_PASSWORD`, and `ANDROID_KEY_ALIAS`. PKCS12 uses the store
password for the private key too. No signing material is committed or included
in artifacts. Release builds no longer fall back to the debug key.

For releases outside GitHub, restore the same upload keystore from its backup,
write ignored `android/key.properties` with storeFile, storePassword, keyAlias,
and keyPassword, build the renderer, then run:

```sh
flutter pub get
flutter build appbundle --release --target-platform android-arm64 --build-number=<unused-increasing-code>
```

Upload `build/app/outputs/bundle/release/app-release.aab` to Play Console.

## First build

Version 1.0.0 (1), CI run 39424359675, artifact `atomic-place-aab`
(ID 12266865399), built and verified successfully. Manifest identity is
`io.ontola.atomic`, label `atomic.place`, arm64-v8a only.

SHA-256: `82a8d7fbff6caff2929c266a1a9483e8893943e9ecb209c2e03976eb9717ba89`.

Uploaded and published to internal testing on 20 October 2026 at 16:25
Europe/Amsterdam. Play Console reports Available to internal testers.
Atomic Internal is selected with the two approved owner accounts. The track is
Active and the tester configuration has been saved and verified.
Opt-in: https://play.google.com/apps/internaltest/4700697182889756841

Google temporarily displays `io.ontola.atomic (unreviewed)` until the store
setup and app review are complete.

App dashboard:
https://play.google.com/console/u/1/developers/6245351578543299123/app/4973792617288465041/app-dashboard

## Flutter error reports for internal distribution

Set the repository Actions variable `MOBILE_SENTRY_DSN` to this app's public
HTTPS project DSN after checking the privacy notice and both store disclosures.
Use an app-specific project and configure alerts for new and regressed issues.
A blank variable disables the integration. A configuration change requires a
new binary. Do not put an API token or private key in a Dart define.

The signed mobile build sends error types and up to twelve in-package source
locations, app ID, OS, timestamp and build number. The endpoint also sees the
source IP. Check IP handling and retention in Sentry. The reporter omits the
exception text, raw stack, IDs of people or devices, logs, attachments and
screens. It keeps no queue and allows at most ten events per launch, at least
five seconds apart. It covers Flutter framework and uncaught main-isolate
errors. Native crashes, background isolates and browser errors are outside
its scope.

For a smoke test, use a throwaway release build on a test device, add
`captureMobileError(StateError('probe'), StackTrace.current);` immediately
after installation of the handlers and run once. Confirm the event in the
intended project, environment `internal`, release `io.ontola.atomic@<build>` and the
team's notification. Check that the text of the probe is absent. Never ship
the probe. A successful upload alone does not verify receipt of errors.
