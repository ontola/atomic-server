## Unreleased

* **Changed:** `AtomicAccountClient.unreachable` no longer puts the exception's
  class name in its message. It goes to the debug log.
* `DriveSyncStatus.devicesOnly`: of a drive that is `unreachable`, nothing but the
  person's other devices could not be reached. False unless the host says so.
* `DriveSyncStatus.source` (`DriveSource`): a drive that is not on the device yet
  can say that it comes from Cloud Vault, at once or on wifi. Without it the text
  is as before. `withSource` sets it.
* **Changed:** `AtomicAccountLinkDialog` shows one step at a time: an email
  address or the browser, with another device and a secret key under "More
  options". It asks the provider nothing before one is picked, and the browser
  then opens by itself. When `openInBrowser` throws, the dialog shows the address,
  so let it throw. `save` can now also get the session of an emailed code.
  Pass `agent` when the app keeps its own identity, so that an account made with
  the email knows it. `initialStep` skips the choice, also in `signInWithAccountProvider`.
* `SignInOptions` and `SignInEmailSent`: the same steps for a sign-in screen of
  your own. `AtomicAccountClient.recoverForHandback` keeps the identity for
  `takeHandedBackIdentity` after a sign-in that gives only a session.
* `AtomicUserPanel`: the account is one card of rows, with a card to sign in
  while no account is linked. The key is shown and copied under "Secret key", and
  the name opens the profile.
* `AtomicVaultClient.accountAgents` also counts the identity that an account was made
  with, as the web app does. Cloud Vault no longer calls such an account someone else's.
* `showAtomicDialog`: `showDialog` that keeps the buttons of the system bars readable
  on the dark scrim. Show `AtomicAccountLinkDialog` with it.
* The Sync widgets use the main colour of an app that registers no `AppColors`.
* `DriveSyncState.connected`: syncing live with a device that does not tell when
  it is up to date, such as a browser. A connected device without a node ID is
  shown as "Another device". **Changed:** a `switch` over all values needs a case
  for it.
* **Changed:** `AtomicServerBackend.discoverServers` only returns the servers it
  found, and no longer adds them to the known ones. `ServerSettingsSection` shows
  them as not in use while it is open; choosing one is `moveDriveTo`.
* `AtomicAccountClient.requestEmailCode` and `loginWithEmailCode`: sign in with
  the 6-digit code in the sign-in email, next to its link. `EmailCodeField` is
  the field for it. `requestEmailSignIn` still asks for an email with only the
  link, so an app without the field needs no change.
* "Open an invite" says that it is busy while it looks for the other device.
* Removing an account from the device says that its data stays there.
* `AtomicUserPanel.addAccount`: "Add account", below the accounts of the
  device, which now show their picture (`AccountRow`, `SyncRow.leading`) or,
  without a name, their ID. `onAccountSwitched` is for a host that starts over as
  the other account. A second tap while switching does nothing, and accounts that
  cannot be read no longer hide the rest of the panel.
* `AtomicUserPanel.driveSync`: how the sync of each drive stands
  (`DriveSyncStatus`), on the row of the drive in use and under "Other drives".
  `DriveSyncState.notTaken` is for a device that has changes this one did not
  take.
* `KeyValueRow`: the label of a `stacked` row wraps, and a trailing control
  wider than 48 dp (a switch) gets the room it needs.
* Checkboxes look the same as in the web app and on the watch: `withCalmInteraction`
  makes every `Checkbox` a rounded square in the main colour, and
  `atomicCheckboxTheme(theme, task: true)` is the round, green one that
  completes a task.
* `AtomicSecretSignIn`: the field and button that sign in with a secret key, for
  an app's own sign-in screen. `AtomicUserPanel` uses it too.
* `AtomicVaultClient`: the portal's Cloud Vault requests (enrolling, the wrapped
  key, signed uploads and downloads, checkpoints) for an account session.
* Renamed from `atomic_flutter` to `atomic_sync_ui` and published on pub.dev.
  Change `package:atomic_flutter/atomic_flutter.dart` to
  `package:atomic_sync_ui/atomic_sync_ui.dart`.
* Replace `AtomicStrings` with `t('English sentence')` and `locales/*.po` catalogs (nl, de, fr, es, id; see the README). `AtomicStrings.override` is now `AtomicLocale.override`, a language code.

* `signInWithAccountProvider` also offers a secret key (`offerSecret`, on by default); the identity it returns then has an empty `address`. `AtomicAccountLinkDialog.onSecret` and `parsePastedSecret` are the parts.
* `ServerSettingsSection` has two groups: the server of the open drive, and the paired devices. "In use" is `AtomicServerBackend.driveServer`, by default the `activeServer`; `hasOtherDrives` and `changes` are optional too.
* A recommended hosting service among the servers: `hostingProvider`, `driveHosting` and `moveDriveTo` of `AtomicServerBackend`, all optional, and `openHostingProvider` of `AtomicUserPanel` and `ServerSettingsSection`. Its servers show as one card on top, with one button to switch to it; other servers are called self-hosted. **Switch to this** on any other server calls `moveDriveTo` too, by default `switchTo`.
* `AtomicSystemBars` for `MaterialApp.builder`: readable system bars in light and dark, edge to edge.
* The user panel lists the other accounts of the device (`otherAccounts`, `switchAccount`, `forgetAccount`, `createAccount`, `signOutAndKeep` of `AtomicSettingsBackend`, all optional) and an app's demo (`openDemo`). `showAtomicUserDialog` closes after signing out.

## 0.1.0

* Extract the app's user panel (`AtomicUserPanel`, `showAtomicUserDialog`) and ServerSettingsSection.
* Add backend interfaces for identities, devices, drives and optional servers.
* Keep the app consuming the shared package through its existing entry points.
