# Publishing an app

You built an app in your drive, with AI or by hand. This page explains how to
get it in front of other people. Pick the route that matches who should have it.

## 1. Share it with one drive or one person

Open the app and use **Share**. Members of the drive see it in their sidebar.
For someone outside the drive, share the app's link or QR code; they review what
it asks for and install it themselves. Nothing is published anywhere.

## 2. Run your own marketplace

A marketplace is a `catalog.json` on an HTTPS URL. Anyone can host one, for a
school, a company or a community.

1. Build the app and package it as a drive app: one ES module that exports
   `view({ root, store })`.
2. Host the built module at a stable URL per version, and add a catalog entry
   with `shortname`, `name`, `description`, `version`, `app-module` (the module
   URL) and `app-module-integrity` (its `sha384-` hash). A version that is
   published is never changed afterwards, a new version gets a new URL.
3. Publish `catalog.json` on an HTTPS URL.
4. Tell people to add it under **Settings > Integration > Marketplaces**, or
   give them the link `https://<your-atomic>/app/apps?marketplace=<catalog url>`.
   Atomic asks before it adds the marketplace, because apps from it can be
   installed into their drives.

### Declare your tables

Without a manifest an app gets one table, and a row in it has only a name.
Declare what else there is instead of storing JSON in one text field. The
person then sees real tables and columns, and can sort, filter and edit them,
and two people who change different fields of one row both keep their change.

Publish the manifest as a JSON file next to the module, so that the tables and
the code that uses them are one release:

```json
{
  "schemaVersion": 1,
  "tables": {
    "tasks": {
      "name": "Tasks",
      "rowClass": "https://atomicdata.dev/planner/v1/class/task"
    },
    "lists": {
      "name": "Lists",
      "rowClass": "https://atomicdata.dev/planner/v1/class/list"
    }
  }
}
```

`rowClass` is the URL of the class of the rows. The table's columns are the
properties that the class requires and recommends. Then link to the manifest
from the catalog entry, next to the module:

```json
"https://atomicdata.dev/integrations/properties/app-manifest": "https://example.com/planner/0.2.0/app.json",
"https://atomicdata.dev/integrations/properties/app-manifest-integrity": "sha384-…"
```

Installing makes every table under the app. The app finds them by key. A
property has the same URL in every drive, so write that in your code:

```js
const NAME = 'https://atomicdata.dev/properties/name';
const LIST = 'https://atomicdata.dev/planner/v1/property/list';
const DUE = 'https://atomicdata.dev/task/v1/due-date';

const { tables } = await store.getData();
const { tasks, lists } = tables;
if (!tasks || !lists) {
  root.textContent = 'This app needs a newer version of Atomic.';
  return;
}
const list = await store.newResource({
  parent: lists.table,
  isA: [lists.rowClass],
  propVals: { [NAME]: 'Garden' },
});
await store.newResource({
  parent: tasks.table,
  isA: [tasks.rowClass],
  propVals: { [NAME]: 'Plant beans', [LIST]: list.subject, [DUE]: '2027-03-01' },
});
```

Check that a table is there, as above. An Atomic from before app manifests
ignores the file and makes one table without columns.

- One to eight tables, and at most 64 KiB. A key starts with a lower-case letter
  and has only letters and digits.
- The first table is the main one: `table` and `rowClass` of `getData()`. Keep
  it first in every version.
- Take `rowClass` from `getData()`, not from your manifest. In an app that was
  installed without a manifest, the table it has becomes the first one, and
  keeps its class and rows. An update adds the columns of your class to it, and
  requires none of them.
- A new version can add tables. They are made when a person updates the app.
  Leaving a table out does not remove it.
- An app whose manifest is invalid, or does not match its hash, is not
  installed, and the person sees why.

#### Use types that exist, and publish the ones that don't

An app never makes types of its own in a drive. They would have other URLs in
each drive, so the same app in two drives would have two types of rows, and no
other app could read either.

First look for a class or property that exists, such as
`https://atomicdata.dev/class/Bookmark` or the due date of
`https://atomicdata.dev/task/v1`. A class of your own can list properties of
others.

Publish what is missing before the app, on an https URL that anyone can read
from a browser (with an `Access-Control-Allow-Origin` header), and that will
stay. An app in the default marketplace brings its types in the same pull
request, and merging publishes them on `https://atomicdata.dev`.

- When a class or one of its properties can't be read, the app is not installed
  or updated. The person reads that its types are not available yet.
- Atomic keeps a type once it has read it. So never change or remove one that is
  published. Publish a new one instead.
- Require only what every row needs: a row without a value for it is not saved.

A packaged plugin (a zip with `plugin.json`, `ui.js` and maybe
`plugin.wasm`, see [Creating plugins](creating-plugins.md)) gets an entry the
same way, with `plugin-package` (the zip's URL) and
`plugin-package-integrity` (its `sha384-` hash) instead of the module fields.
Unlike a drive app, whose source is copied into every install, a packaged
plugin is published to the node once per version: every drive's Installation
of that version uses the same Release. Installing shows the plugin's
permissions for review first, and an update to a newer version shows them
again.

An entry with `listed: false` is never shown as a card on the Apps page. It
is for a plugin that something else installs by its id, such as the plugin
behind a service's Connect button, which a person should not install by hand.
`listed` defaults to true.

An entry can also name a `service-class`: the class of the resource a
service's **Connect** button makes. The Apps page lists the services the
integration proxy offers only when an enabled packaged plugin in the catalog
has one. Connect then installs that plugin (with the usual review), or reuses
the drive's Installation, and adds one resource for the service to the drive
root: of that class, with the service's id as `shortname`, its name and
description, and the Installation's agent in `write`. The plugin's default
view for the class (`viewClasses` in its `plugin.json`) takes over from there.

When two marketplaces offer an app with the same name, the one listed first
wins.

## 3. The community marketplace

The default marketplace is built from the
[atomic-plugins](https://github.com/ontola/atomic-plugins) repository. To get an
app in, open a pull request that adds the app under `integrations/<id>/app/`
and its entry in `integrations/catalog.json`. Follow "Publishing a drive app" in
`integrations/README.md` there: bump the version, run
`node integrations/tooling/apps.mjs write <id>`, and commit the built
`apps/<id>/<version>/ui.js` with the catalog change. New apps start as
experimental and only show up for people who turned on **Show experimental
apps**, until they are certified.

## Selling an app

Not available yet. The plan is that a marketplace entry can carry an offer and
that you grant buyers access with a signed entitlement. See
`planning/app-marketplace.md`.
