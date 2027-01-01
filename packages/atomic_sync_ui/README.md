# atomic_sync_ui

The user panel (identity, workspaces, devices, servers) extracted from the Atomic app. Both
the app and Atomic Audio use `AtomicUserPanel` with a host backend.

```dart
await showAtomicUserDialog(context, backend: settingsBackend);
```

Implement `AtomicSettingsBackend` using your Atomic client. The host owns
identity storage, native bindings, pairing, drive persistence and application
state transitions. The package owns the panel and Devices UI: the app shows `AtomicUserPanel` as
a page, other apps open it with `showAtomicUserDialog`. Secrets are fetched only
when asked for. `servers`, `signOut`, `signInWithSecret`, `inviteLink` and
`watchActiveAgent` are optional capabilities; their rows appear only when
supplied. The app adds what only it has through the panel's builders (account,
this device, profile page).
`switchDrive` must persist selection and switch the host's project state before
returning. Failures must throw, not be swallowed by the host.

The package uses Flutter only, with no native bridge or app import. It is on
pub.dev (`flutter pub add atomic_sync_ui`), released together with
`atomic_sync` and `atomic_sync_flutter`, which depends on it; use a local path
during development.

The app's adapter is `flutter/lib/atomic/settings_backend.dart`. Pairing and
secure sign-in remain host adapters in this first extraction. A future package
can extract those implementations without coupling this UI to a native ABI.

`AppColors` (`context.appColors`) holds the color tokens of the Atomic apps as
a `ThemeExtension`; register `AppColors.light` or `AppColors.dark` in the
theme. The assistant screens built on this package live in
`packages/atomic_chat`.

Run `flutter analyze` and `flutter test` in this directory.

## Translations

Like the web app, the English sentence in the code is the key: `t('Cancel')`,
`t('{what} copied', {'what': label})`, with `final t = tOf(context)` (the locale
of the context; nl, de, fr, es and id, English for the rest, or
`AtomicLocale.override = 'nl'`). The sentences live in `locales/*.po` and are
compiled into the committed `lib/src/translations.g.dart`; after adding or
changing one, run `node tools/flutter-i18n.mjs` from the repository root
(`--check` in CI). Missing translations stay English; Dutch never uses dashes.

## Hosted accounts

`AtomicAccountClient` implements the provider device-code flow, origin-bound
bearer sessions, account/device/hosting discovery, and AES-GCM assisted recovery.
It has no default provider and makes no request until called. The host owns
credential storage and must verify the recovered subject against the key before
installing it. Secrets are never part of an approval URL.

`AtomicAccountLinkDialog` signs in with a code from an email, in the system
browser or on another device, one step at a time, and requests nothing before the
person picks one. Supply a URL launcher that throws when nothing opened, and an
installation callback. `SignInOptions` and `SignInEmailSent` are the same steps for
a sign-in screen of your own. `AtomicSettingsBackend.signInWithAccount`,
`accountStatus`, `syncAccount`, and `useLocalProjects` expose this in the shared
user dialog. Existing manual-secret and peer-only hosts remain supported.

A provider session alone does not prove a workspace is synced. This package does
not implement Cloud Vault transport; hosts must connect their Atomic runtime to
the discovered Cloud Server or peer and verify received data.
