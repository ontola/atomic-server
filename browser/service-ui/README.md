# @tomic/service-ui

Shared Cloud Vault / Cloud Server presentation for the SaaS portal and Sync page.
Owns product copy, service icons, row/body/title/description layout and group
surface; buttons come from `@tomic/ui`. Import `@tomic/service-ui/styles.css` once per host.
Hosts map their theme to the `--service-*` variables; `themeVars` from
`@tomic/ui/globalStyles` does that.

This package has no account, billing, routing, or cryptography dependencies.
Hosts supply real state and actions. The portal must link to Sync for operations
requiring the local drive and keys; it must not pretend to run a local backup.
Canonical copy lives here instead of separate product-name constants per app.

Build before building either consumer: `pnpm --dir browser/service-ui build`.
The workspace build does this in dependency order. The paired SaaS checkout uses
a file dependency, like its existing `@tomic/lib` and `@tomic/edit-mode` dependencies.

`AccountSignIn` is every way into an Atomic account (Google, passkey, email
link), used by the portal's sign-in page, its homepage signup panel and the
app's sign-in and restore steps, so no screen offers a different set. Hosts
pass the actions; `--service-on-accent`, `--service-border`,
`--service-input-bg` and `--service-radius` theme it further.
