## Unreleased

* `AtomicSecretSignIn`: the field and button that sign in with a secret key, for
  an app's own sign-in screen. `AtomicUserPanel` uses it too.
* `AtomicVaultClient`: the portal's Cloud Vault requests (enrolling, the wrapped
  key, signed uploads and downloads, checkpoints) for an account session.
* Renamed from `atomic_flutter` to `atomic_sync_ui` and published on pub.dev.
  Change `package:atomic_flutter/atomic_flutter.dart` to
  `package:atomic_sync_ui/atomic_sync_ui.dart`.
* Replace `AtomicStrings` with `t('English sentence')` and `locales/*.po` catalogs (nl, de, fr, es, id; see the README). `AtomicStrings.override` is now `AtomicLocale.override`, a language code.

* `signInWithAccountProvider` also offers a secret key (`offerSecret`, on by default); the identity it returns then has an empty `address`. `AtomicAccountLinkDialog.onSecret` and `parsePastedSecret` are the parts.

## 0.1.0

* Extract the app's user panel (`AtomicUserPanel`, `showAtomicUserDialog`) and ServerSettingsSection.
* Add backend interfaces for identities, devices, drives and optional servers.
* Keep the app consuming the shared package through its existing entry points.
