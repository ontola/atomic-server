# Atomic tasks for Wear OS

Add the **Atomic tasks** tile to see the first two open tasks with a swipe
from your watch face. Tap the square to the left of a title to check off
that task. Tap the count to refresh, or **All tasks** to open the scrollable
watch list. Touching a title or scrolling leaves the task unchanged.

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
2. On a Galaxy Watch, swipe left to **Add tiles** and choose **Atomic tasks
   (debug)**. On a Dutch watch the debug build appears as **Atomic-taken
   (debug)**. The app list also opens the full task list directly.
3. Tap the checkbox beside your task. Check the updated list on both
   devices. A routine can stay open until it reaches its goal.
4. Disconnect the phone or sign out and refresh. Reconnect and refresh
   before trying another change if the result was uncertain.

## How it works

The Android app opts in with `ATOMIC_WEAR`. It registers a Google Play services
Wearable Data Layer RPC handler while the signed-in Flutter engine is alive.
The watch needs that process to answer. There is no independent watch login,
background worker or offline write queue.

The phone uses the local Atomic store and normal sync, including the same
routine check-in path as My Tasks.
The list sends pages of 24 titles and due dates with opaque one-use actions.
The tile requests a refresh after four minutes. If a list has expired,
refresh and check the title before tapping again.
Each action expires after five minutes, at midnight or on a session change.
The phone checks the account, requesting device and current open task before
writing. A failed response is never automatically retried.

## Tests

```sh
flutter test test/watch_task_session_test.dart
./android/gradlew -p wear :app:testDebugUnitTest :app:lintDebug
```

For round screenshots from the Android view tests, pass
`-PwearScreenshots=/absolute/existing/directory` to the Gradle test command.
Use a directory outside the repository. The tests use example tasks.
