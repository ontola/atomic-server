# Atomic tasks for Wear OS

The watch shows the first item from My Tasks on a tile. Tap the task to
check it off, or choose **All tasks** to browse the list. Add **Atomic tasks**
to a short-text slot on an existing watch face for the open count. An icon
slot offers the same shortcut without a count. Tapping either opens the list.

## Try it on a paired phone and watch

Use the [Android build prerequisites](../README.md#building-the-android-app)
and an Android SDK with platform 36, JDK 17 and a paired Wear OS watch
(API 30 or later). Build both debug apps with the same debug key and
application ID. From the `flutter` directory, after preparing the normal
Flutter app and its embedded assets, run

```sh
flutter pub get
flutter build apk --debug --target-platform android-arm64 --dart-define=ATOMIC_WEAR=true
./android/gradlew -p wear :app:assembleDebug
adb -s PHONE_SERIAL install -r build/app/outputs/flutter-apk/app-debug.apk
adb -s WATCH_SERIAL install -r wear/app/build/outputs/apk/debug/app-debug.apk
```

On Windows use `android\gradlew.bat`. The ID is `io.ontola.atomic.debug`.
These builds can update a debug installation signed with the same key.
Keep existing app data if Android reports a signing conflict.

1. Open **atomic.place (debug)** on the phone and sign in. Use a test task
   assigned to yourself. For the first test leave the phone app open.
2. On the watch, add **Atomic tasks** in the tile picker. Choose the same
   provider in a compatible watch face slot.
3. Check off the task on the tile. The new count and next task come from
   the phone. Open the shortcut to verify that the task is gone. For a
   routine with multiple required check-ins, it can remain until its goal.
4. Disconnect the phone or sign out and refresh. Reconnect and refresh
   before trying another change if the result was uncertain.

## How it works

The Android app opts in with `ATOMIC_WEAR`. It registers a Google Play services
Wearable Data Layer RPC handler while the signed-in Flutter engine is alive.
The watch needs that process to answer. There is no independent watch login,
background worker or offline write queue. The app can show a previously
rendered tile until Wear OS refreshes it.

The phone uses the local Atomic store and normal sync, including the same
routine check-in path as My Tasks. The shortcut requests only the count.
The list sends pages of 24 titles and due dates with opaque one-use actions.
Each action expires after five minutes, at midnight or on a session change.
The phone checks the account, requesting device and current open task before
writing. A failed response is never automatically retried. The shortcut
requests periodic updates every 30 minutes and when the watch changes a task.

## Tests

```sh
flutter test test/watch_task_session_test.dart
./android/gradlew -p wear :app:testDebugUnitTest :app:lintDebug
```

For round screenshots from the AndroidX renderer, pass
`-PwearScreenshots=/absolute/existing/directory` to the Gradle test command.
Use a directory outside the repository. The tests use example tasks.
