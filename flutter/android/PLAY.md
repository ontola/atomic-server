# atomic.place on Google Play

Permanent application ID: `io.ontola.atomic`. Display name: `atomic.place`.
The Flutter app stays on `codex/atomic-flutter-testflight` while development continues.

Run **Atomic Flutter Android** on that branch to produce `atomic-place-aab`.
The workflow builds the embedded renderer, compiles the arm64 Rust/Flutter app,
uses the existing Atomic PKCS12 upload key, and checks every native ELF library
for 16 KB page alignment. The Android version code is the number of minutes since 1970.
Initial distribution is Google Play **internal testing**.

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

## Watch app

The same workflow builds the Wear OS app in [`wear`](../wear/README.md) and
attaches it as `atomic-tasks-wear-aab`. It has the same application ID and
upload key as the phone app, but its own track: `wear:qa`, internal testing for
Wear OS.

Google allows each version code only once per application ID. The phone app
uses the minutes since 1970 (about 30 million), the watch app 100,000,000 plus
that number.

The `wear:qa` track exists only after Wear OS has been added to the app in
the Play Console. So the first time:

1. Add the Wear OS form factor in the Play Console.
2. Download `atomic-tasks-wear-aab` from a workflow run and upload it by hand
   to the internal testing track for Wear OS.
3. Set the repository variable `PLAY_WEAR_UPLOAD` to `true`. From then on the
   workflow uploads the watch app itself, after the phone app.

If the watch app fails to build or upload, the run turns red, but the phone app
has already been uploaded.

The phone app talks to the watch only when it is built with
`--dart-define=ATOMIC_WEAR=true`. The workflow does this. Add it yourself to a
release you build outside GitHub.

## Push messages

The app gets push messages through Firebase when it is built with the values in
`flutter/push.json`. The workflow does this. Add it yourself to a build you make
outside GitHub, also to a debug build:

```
flutter build apk --debug --dart-define-from-file=push.json
```

Without it the app builds and runs too, and looks for news every 15 minutes at
most. The values identify the Firebase project and are in every app we publish,
so they are no secret. The secret is the service account key, which only the
server has. For a Firebase project of your own, `lib/atomic/push_config.dart`
says where in `google-services.json` each value is.

`PUSH_GATEWAY` is the server that hands messages to Firebase, by default
`https://node1.atomic.place`. That server needs `--push-fcm-credentials` of the
same Firebase project.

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

## Live voice calls

The app has a foreground service of type microphone (`LiveCallService`): it
keeps a voice call with the assistant going with the screen off. Play Console
asks for a declaration of it (App content, Foreground service permissions) with
a short video, before a bundle with it can be released.

Until Google has approved that, a store build (`-Patomic.storeRelease=true`)
leaves the service and its permission out
(`app/src/store/AndroidManifest.xml`). A call then keeps the screen on, and ends
when the person leaves the app or turns the screen off (`LiveCallInFront.kt`).
Other builds have the service.

- **A bundle for the declaration:** add `-Patomic.liveCallService=true` to the
  workflow's `flutter build appbundle` command, and upload the bundle by hand.
- **After approval, delete:** `app/src/store/`, the `if` in `sourceSets` in
  `app/build.gradle`, `LiveCallInFront.kt` with its uses (`inFront`) in
  `LiveAudio.kt`, and this part of PLAY.md. Then the changelog can say that a
  call goes on with the screen off in the Play version too.

The Data safety form has to name the audio. During a call it goes to OpenAI:
with an account through atomic.place, straight from there to OpenAI; with the
person's own key through OpenRouter.
