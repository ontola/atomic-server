# Atomic tasks for Wear OS

Add the **Atomic tasks** tile to see two open tasks at a time with a swipe
from your watch face. The arrows below the tasks show the previous or next
pair. Tap the circle to the left of a title to check off that task. Tap a
title to open the task, or **All tasks** for the scrollable watch list. The
watch keeps the list itself, so all of this also works without the phone.

A task's own screen shows its whole title and has buttons for Done, a day
later, a week later and **Open on phone**. In the watch list, swipe a row to
the left to put it off by a day: past half way the button stays visible, past
three quarters it is done, with four seconds to undo it. A repeating task has
no date to move, so there both become **Skip this time**. Practice tasks can't
be put off.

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
   assigned to yourself.
2. On a Galaxy Watch, swipe left to **Add tiles** and choose **Atomic tasks
   (debug)**. On a Dutch watch the debug build appears as **Atomic-taken
   (debug)**. The app list also opens the full task list directly.
3. Tap the checkbox beside your task. Check the updated list on both
   devices. A routine can stay open until it reaches its goal.
4. Swipe a task to the left, undo it, and swipe again. Swiping to the right
   should still close the app. Check the new date on the phone.
5. Open a task and tap **Open on phone**. The phone should show that task. Try
   it also with another build of the phone app installed, and with the phone
   out of reach.
6. Put the watch in flight mode, check off another task and reopen the list:
   the task is gone and the list says "1 waiting for your phone". Turn flight
   mode off with the phone app open. The line disappears once the phone has
   recorded the check.
7. Sign out on the phone. The watch asks you to open the phone app.

## How it works

The phone and the watch share a few items in the
[Wearable Data Layer](https://developer.android.com/training/wearables/data/data-items).
Play services stores them on both devices and syncs them when the devices are
connected. The watch has no login, database or sync engine of its own.

- `/atomic/tasks/list`, written by the phone: the agent, the number of open
  tasks and up to 200 rows (subject, title, due date, progress, whether it
  repeats). A row without the last can't be put off. An item holds at most
  100 KB, so very long lists are cut at the end.
- `/atomic/tasks/check/<key>`, written by the watch for each tap: the row as it
  was shown, the time of the tap and a random id. The key is a hash of that
  row, so tapping an old tile again adds nothing. `action` says what the tap
  was: `done` (also when it is missing), `snooze` with the new `date`, or
  `skip`.

The watch shows the list with its own checks applied
([`TaskStore.kt`](app/src/main/kotlin/io/ontola/atomic/wear/TaskStore.kt)). A
check that matches no row changes nothing.

The dates of a snooze are those of the web app (`dateChoices` in
`TaskSchedule.tsx`), counted from the day of the tap. The phone moves the date
only when it is still the one the watch showed: otherwise someone moved the
task since, and that stays. A skip counts for the period of the tap. A swipe is
only written once the time to undo it is over, or at once when you leave the
list.

**Open on phone** opens the task's `did:` or `atomic:` link with
`RemoteActivityHelper`. The phone app opens it only when it is one of your own
tasks. The link names the package of this build, but the system's companion app
decides what it does with that: with several builds installed the phone can ask
which one to use.

The phone applies the checks, publishes the new list and only then removes the
checks ([`watch_tasks.dart`](../lib/atomic/watch_tasks.dart)). A check counts at
the time of the tap: yesterday's check of a daily routine leaves today's open.
Its id becomes the id in the routine's log, so a check that is applied twice
counts once. Checks of another account wait until that account signs in, for at
most 30 days.

This happens when the app starts or resumes, when tasks change or a check
arrives while it runs, and in the background sync (about every 15 minutes when
the phone is online and its battery is not low). The app opts in with
`ATOMIC_WEAR`. Its native half is the plugin [`wear_sync`](../wear_sync), so
that the background sync, which has no activity, can use it too.

The watch does not calculate when a routine repeats. A new day's routine
appears once the phone has published that day's list.

## Tests

```sh
flutter test test/watch_tasks_test.dart test/background_sync_test.dart
./android/gradlew -p wear :app:testDebugUnitTest :app:lintDebug
```

For round screenshots from the Android view tests, pass
`-PwearScreenshots=/absolute/existing/directory` to the Gradle test command.
Use a directory outside the repository. The tests use example tasks. After a
tile layout change, copy `preview-en.png` and `preview-nl.png` to
`app/src/main/res/drawable-round-nodpi/tile_preview.png` and
`app/src/main/res/drawable-nl-round-nodpi/tile_preview.png` respectively.
For the corresponding `-square.png` files, omit `-round` from the directory names. The
400 × 400 previews use the tile renderer with the same atomic.place icon
as the phone, generated by `brand/generate.mjs`.
