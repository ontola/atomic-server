# Build apps for atomic.place

Atomic Plugins are applications that can run inside of an Atomic Server.
They enhance the functionality of an Atomic Server by extending one or more classes.

For example they can be used to create more restrictive requirements for classes, like requiring names to start with an uppercase letter.
They can also add dynamic properties to classes that get populated each time the resource is fetched.

Plugins can be created in any programming language that compiles to Wasm, or written in JavaScript in the browser.
For more information on how to create a plugin, see [Creating Plugins](plugins/creating-plugins.md).

## Releases, Listings and Installations

Three classes describe a plugin's life on a server:

- A **Release** is an immutable, content-addressed package: JS source (`atomic-js/1`) or a WASM zip (`wasip2/1`), its manifest, and a `releaseId` (`blake3:…` over every field). It lives at `<server>/releases/<id>` on the server it was published to, and can be fetched from any other server.
- A **Listing** is a marketplace entry pointing at a Release: name, emoji, description, domains, standards. Every Listing the public can read on a server is part of that server's Store; `GET /plugin-catalog` returns them. Any drive of Listings is a marketplace.
- An **Installation** is one installed Release on one Drive. It pins the `release` URL and its `releaseId`, holds the `grants` you approved, your `config`, and an `installationStatus` (`draft`, `active`, `paused`, `revoked`). Committing it as `active` is the single install trigger for both runtimes; `paused` stops the plugin without uninstalling it, keeping its files, its config and the agent it signs as; `revoked` or destroying the resource uninstalls it and retires that agent. Updating a plugin means pointing the same Installation at a newer Release, which keeps everything the plugin already owns.

The Apps page accepts `/plugin-catalog` as either an array of Listings or an
object with an `entries` array and optional `hostFeatures` metadata. It displays
the entries using the same normalization and search rules for both formats.
Malformed catalog responses show a catalog error while the Apps page stays usable.

## Apps that use a drive

A native app that has its own repository and writes its own classes into a drive (a Flutter council app, say) is not a plugin and is never run by the server, so it leaves no trace in the drive by itself. It records itself as an **ExternalApp** (`https://atomicdata.dev/classes/ExternalApp`), a child of the drive. Required: `name` and `homepage`. Recommended: `emoji`, `description`, `openUrlTemplate` (a URL containing `{subject}`, replaced by the URL-encoded subject of a resource) and `handlesClasses` (the class URLs the app can open).

The web app lists the ExternalApps under 'Apps in this drive' in the drive settings, and adds 'Open in <app>' to the menu of a resource whose class is in `handlesClasses`. Nothing is activated or granted: it is a label, not an Installation. In Dart, `store.registerApp(...)` from `atomic_sync` creates or updates it, and is safe to call on every start.

## Built-in Sync apps

Built-in service apps use the shared Data Browser iframe bridge. Their Sync
code imports `syncables/browser` from the pinned `syncables` npm dependency.
The browser build bundles that reader with the Atomic app into one
`builtin-syncables.js` module, which Atomic Server embeds and serves inside
an opaque iframe. No executable module is downloaded from the integration
proxy at runtime.

Opening a drive or an ordinary table defers execution of the Syncables table
controls until a saved Sync view or a table with Syncables metadata needs them.
A drive with an installed provider can load its metadata reader to hide the
setup App from the drive tree. The installed web app precaches the host modules
so they are available on a first offline visit. The embedded provider UI still
needs the server to serve its iframe, and provider operations need connectivity.

Connecting a provider creates one ordinary App resource per authenticated
principal in the selected drive; Public has its own App. Item-type collections
sit directly under that App, and saved filters retain the API discovery path.
Its name and icon come from the proxy's public OpenAPI metadata;
the `info.x-logo.url` image is resized and uploaded as an Atomic File beneath
the App. An existing icon is preserved. Opening an older installation explicitly
from Apps upgrades its root resource in place, retaining the App subject and
stable source identities rather than creating another installation.
Apps or collections beneath Trash cannot run Sync or account setup. Existing
identities remain reserved and are only reactivated by an explicit restore.

When the user requests a refresh, the host loads the configured proxy's
composed OpenAPI document and catalog query defaults. Standard OpenAPI
Overlays, CRUD Causality and Pagination Schemes describe the available
collections and their reads. The app uses `resolveAuthenticatedPrincipal`, `describeCollections`,
`relatedCollectionReads`, `resolveCollectionNavigation` and `readBoundCollection`.
CRUD references and standard OpenAPI response Links supply parent/child
relationships. The shared library handles selected-instance binding, typed
projection, pagination, read budgets and partial snapshots.

Atomic-specific code maps those snapshots into stable drive resources and
typed rows, provides the UI, and enforces permissions through the existing
bridge. Writes stay within the selected table and its children, using the
person's existing rights. Provider credentials remain at the proxy, and
browser connection keys stay outside the iframe. Catalog metadata does not
expand host permissions.
Nested source keys hash the logical parent identity to stay within existing
bridge limits. The host verifies that digest against the complete saved parent
binding before allowing navigation reads.

New installations use the [versioned Syncables vocabulary](https://ontola.github.io/atomic-plugins/ontology/syncables/v1/index.json)
for supported resources. Each resource has its own Ontology and Class. For
example, GitHub issue and user IDs have distinct hash-identified Properties.
The app loads the provider's bundled JSON-AD definitions on demand. A catalog
that disagrees with the published field types or requirements stops setup.
Existing installations retain their local bindings so saved rows, custom
requirements and column choices keep working. Providers outside the published
catalog still use an app-local Ontology.

To refresh the bundles, run `node scripts/import-syncable-schemas.mjs /path/to/atomic-plugins`
from `browser/data-browser` with a reviewed atomic-plugins checkout. Update the
source revision in the script and review the generated changes together.

**Syncable Collection** is a generic native table view, installed with **+**.
During explicit discovery, the Sync app saves a versioned collection descriptor
with its real row-class subject, column property bindings, labels, value formats
and an optional property holding each row's saved child-table target. Titles
and enum labels come from ordinary OpenAPI schema fields; the Atomic storage
adapter supplies the bindings to stored Atomic properties. The descriptor is
declarative data, not executable UI code or a separate provider view registry.

The native view renders these saved values and offers **Open**. It never mounts
an iframe, refreshes a provider or creates missing collections. Navigation
rechecks the row, direct child target and selected drive. Missing or invalid
values remain unknown. Legacy GitHub Organizations and Repositories view kinds
resolve to this generic view. The Sync app is provider-independent: schema and
relationships come from the catalog, while Atomic provisioning, reconciliation
and UI stay here. The migration adapter uses catalog evidence to adopt existing
v2 Syncables resources and retain their identities. See
[Apps](app/apps.md#import-github-issues) for the user flow.

## Installing a plugin

You need write access to the drive the plugin will be installed on. Two ways in, one review:

- **From the Store**: open the Store, pick a Listing and click 'Install'.
- **From a zip**: on the drive, choose 'Upload plugin' and select the zip. The server publishes it as a private Release on this server first.

Both end in the Installation review: the release's manifest, every capability it declares with the reason its author gave, the origins it may reach, and a config field. The server only activates an Installation whose `grants` equal exactly the set of capabilities the manifest declares, so nothing is approved by omission. You can change the config at any time once the plugin is installed; changing it does not reinstall anything.

Pausing an Installation keeps its files and identity; resuming the same release does not extract or compile it again. Revoking or deleting it removes the plugin's files, its class extender and its agent.

Servers that still have plugins installed the old way (a `Plugin` resource with a `pluginFile`) migrate them on startup: the zip becomes a Release, and the same resource becomes an active Installation pinned to it, without touching what is on disk.

## Giving your plugin access to resources

By default plugins do not have access to any resources unless they have the `full-drive-access` capability.
To add access to specific resources (and their children) navigate to the Installation page and add the resource in the 'Assign Rights' section.

<!-- ## Hooks

### BeforeCommit

Is run before a Commit is applied.
Useful for performing authorization or data shape checks.

## Wasm class extenders

Atomic Server can load class extenders that are compiled to WASM + WASI Preview 2 (aka wasip2).
Every extender implements the [`class-extender.wit`](../../lib/wit/class-extender.wit) world and exports:

- `class-url` – the Subject URL of the class to extend
- `on-resource-get`
- `before-commit`
- `after-commit`

Handlers receive JSON-AD payloads that describe the Resource or Commit they should work with and can return an updated JSON-AD document. See the WIT file for the exact record layouts.

### Installing a WASM class extender

1. Build a component that targets `wasm32-wasip2`. Use `wit-bindgen` or `cargo component` to satisfy the interface defined in `lib/wit/class-extender.wit`.
2. Copy the resulting `.wasm` file into the `plugins/class-extenders/global/` directory inside your Atomic data directory (next to the `atomic.redb` store).
3. Restart `atomic-server` (or recreate the `Db`) so it scans the folder and instantiates your component.

All `.wasm` files in that folder are loaded on startup. Errors are logged but do not prevent the server from running, making it safe to iterate on plugins.

### Sample Wasm extender

See `wasm-plugins/examples/random-folder-extender` for a minimal Rust project that implements the `class-extender` WIT interface. It appends a random suffix to the `name` property of every `https://atomicdata.dev/classes/Folder` resource whenever it is fetched. Build it with `cargo component build --release -p random-folder-extender --target wasm32-wasip2` and copy the resulting `.wasm` into your `wasm-class-extenders/` directory to try it out. -->



## Integration discovery preferences

Open **Settings → Integration** to choose which plugins appear on the
**Integrations** page:

- **Show experimental plugins** displays the catalog's experimental entries and
  unverified community plugins.

Which plugins exist, and which category each belongs to, comes from the remote
plugin catalog. The default is
`https://ontola.github.io/atomic-plugins/integrations/catalog.json`, published
from [atomic-plugins](https://github.com/ontola/atomic-plugins); you can change
it in **Settings → Integration**. Proxy-backed
experimental plugins require both options to be enabled. Other experimental
plugins only require **Show experimental plugins**.

Both options are unchecked by default. When a category
is hidden, the Integrations page links to Settings so you can consider enabling
it. Hidden catalogs are not fetched.

These preferences are saved as boolean properties on your private Atomic drive,
using its ontology, and follow that drive through normal Atomic sync. They are
personal preferences, not settings on the currently open shared workspace.
Turning them off hides discovery listings; it does not remove existing
connections or stop their automations. Enabling a category does not certify its
plugins or grant permission to run them.
