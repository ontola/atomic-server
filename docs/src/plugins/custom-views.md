# Custom Views

Along with a Wasm class extender, plugins can also include a JavaScript bundle to add custom views to the AtomicServer Data Browser.

To enable a custom view, include the `custom-view` permission in your plugin manifest.

## How Custom Views Are Loaded

When a user navigates to a resource whose class is handled by your plugin, the Data Browser renders the custom view inside a **sandboxed, null-origin `<iframe>`**. This means your plugin UI runs in complete isolation from the parent page — it cannot access the parent's DOM, storage, or JavaScript context.

The iframe receives a generated HTML document that:

1. Loads a reset stylesheet.
2. Optionally loads your `ui.css` file.
3. Injects the current theme as CSS custom properties via a `<style>` block: colours such as `--t-color-bg`, `--t-color-text`, `--t-color-main`, `--t-color-alert`, `--t-color-warning` and `--t-color-success`, plus `color-scheme: light` or `dark` on `:root`. The theme message (`{ type: '__atomic_style', css, colorScheme }`, `ThemeMessage` in `@tomic/plugin`) also names `colorScheme: 'light' | 'dark'`, taken from the host's own setting, so a view does not have to guess dark mode from the background colour.
4. Loads your `ui.js` as a `<script type="module">`.

A strict Content Security Policy is applied: only scripts and styles with the correct nonce are allowed to run. External scripts or inline scripts without the nonce will be blocked.

## Bundle Requirements

Because the view is loaded as a single HTML document inside an iframe, **code splitting is not supported**. Your build must produce:

- `ui.js` — a single JavaScript file (no chunks). This file is required.
- `ui.css` — an optional single CSS file.

> [!IMPORTANT]
> It is currently not possible to include external assets (images, fonts, etc.) in your plugin UI. Any assets must be inlined into `ui.js` or `ui.css` (e.g. base64-encoded data URIs).

Configure your bundler to disable code splitting. For example, with Vite + Rolldown:

```ts
// vite.config.ts
export default {
  build: {
    assetsDir: '',
    rolldownOptions: {
      output: {
        codeSplitting: false,
        assetFileNames: 'ui.[ext]',
        entryFileNames: 'ui.js',
      },
    },
  },
};
```

When configured like this, you can still make as many js and css files as you want and they will then be bundled into a single js and css file.

## Choosing a UI Framework

Because the plugin JS bundle must be self-contained and small, **prefer a lightweight framework like [SolidJS](https://www.solidjs.com/)** over React. React (and ReactDOM) add ~130 kB to your bundle, whereas SolidJS compiles away to vanilla DOM operations and adds only a few kilobytes.

The test plugin uses SolidJS with the `vite-plugin-solid` plugin as a reference implementation.

## Communicating with the Data Browser

Since the plugin runs in a sandboxed iframe, it cannot call the Atomic Store or make authenticated requests itself. It asks the Data Browser over `postMessage`, through the `store` object from `@tomic/plugin`.

`store` is shaped after `Store` and `Resource` from [`@tomic/lib`](../js-lib/store.md): if you know how to write `store.getResource(...)`, `resource.set(...)` and `await resource.save()` there, you know how to write a plugin view. Drive apps (views a model writes for you) get the very same object, so the API below covers both kinds of view.

```bash
npm install @tomic/plugin
```

```ts
import { store } from '@tomic/plugin';

const { subject } = await store.getContext();
const page = await store.getResource(subject);

page.set('https://atomicdata.dev/properties/name', 'New name');
await page.save();
```

### Data

| Call | Returns | Notes |
| --- | --- | --- |
| `store.getContext()` | `{ subject, agent? }` | The resource this view shows, and the signed-in agent. |
| `store.getResource(subject)` | `ViewResource` | Asks the person first when it is outside this view's scope (see below). |
| `store.newResource({ parent?, isA?, propVals? })` | `ViewResource` | Created and saved. `parent` defaults to the current page (to the app, for a drive app). |
| `store.query({ property?, value?, filters?, sortBy?, sortDesc?, pageSize?, page? })` | `string[]` | The subjects of a [collection](../schema/collections.md), not resources: `getMany` reads those, and `getRows` gives all rows of a table. Needs a `property` or a filter. A `value` that is `undefined` is refused: leave it out to find every resource with the `property`. Without `page`: every member, at most 500. A `page` with a `pageSize` above 100 asks the host several times (AtomicServer v0.42.6 and older refuses that), `filters` at most 10 `{ property, value }` pairs. |
| `store.search(text, { isA?, parents?, limit? })` | `string[]` | Full-text search, `limit` 1 to 50 (default 20). `isA` is one class, or a list to find resources of any of them. |
| `store.subscribe(subject, resource => ...)` | unsubscribe function | Called with the fresh resource on every change. In a drive app, that of a table is also called when a row in it is added, changed or deleted. |

| `store.apply(intents)` | `{ subjects }` | Several writes as one change. See below. |
| `store.undo()` | `true`, or `false` when there is nothing to undo | Reverts this view's latest `apply`. |

A `ViewResource` has `subject` (in an app also as `['@id']`), `title`, `props`, `get(property)`, `set(property, value)`, `remove(property)`, `getClasses()`, `hasClasses(...classes)`, `save()` and `destroy()`. Like in `@tomic/lib`, `set` and `remove` only stage a change; `save()` sends what changed since the last save.

`query` and `search` leave out anything this view may not read: a list of subjects already says what exists.

### Several writes as one change

A form builder adds a question by creating a Property, adding it to a class and placing it on a page. Saved one by one, a failure halfway leaves a broken form. `store.apply` takes them together, in the same intent format a plugin's `run()` returns:

```ts
const { subjects } = await store.apply([
  { op: 'create', localId: 'q', parent: ontology, isA: [PROPERTY], set: { [SHORTNAME]: 'age', [DATATYPE]: INTEGER } },
  { op: 'set', subject: rowClass, set: { [RECOMMENDS]: [...current, 'local:q'] } },
]);
subjects.q; // the new Property
```

- **Checked first.** Every value is checked against its property, and every write against this view's access, before anything is written. A problem anywhere means nothing is written.
- **Rolled back.** If a write still fails (the network, the server), the writes before it are reverted and the call rejects.
- **Undoable.** `store.undo()` reverts the latest `apply` as one step, up to 20 back. It refuses, changing nothing, when someone changed those values since.
- **Limits.** At most 200 intents. `destroy` intents run last and are not rolled back; an `apply` that deletes something cannot be undone.

Refer to a resource created in the same call as `local:<localId>`.

### Access control

The plugin can read a resource without any user interaction if any of the following conditions are true:

- The resource is the current page resource (the one the plugin view is rendering).
- The resource's parent is the current page resource.
- Any ancestor of the resource satisfies either of the above.
- The plugin's agent is listed in the resource's (or any ancestor's) `read` or `write` rights.

If none of these conditions are met, the user is shown a **Read Request** dialog asking them to allow or deny access to that specific resource. The user can also check "Allow all reads done by this plugin" to permanently grant the plugin blanket read access. Previously granted permissions are persisted, so the dialog will not appear again for the same resource. If the user denies the request, the promise rejects with an error.

Writes (`save`, `destroy`, `newResource`) follow the same rules for write access, with a **Write Request** dialog when they are not met. Writes are signed by the person's agent.

> [!NOTE]
> Writes that target plugin resources are always blocked, regardless of permissions. A plugin cannot modify itself or any other plugin resource.

A plugin whose view edits schema (a form builder, a table editor) can declare the `edit-schema` capability next to `custom-view`. Once granted at install, its view may write the classes of the resource it shows (and, for a table, the class of its rows), the properties those classes list, and anything in their ontology, without a Write Request each time. A class that sits directly in a drive grants only itself and its properties, never the drive.

#### Drive apps

A drive app (see [App frames](#app-frames)) writes only under its own app resource or where a resource's rights name the app's agent, signed by the app's own agent. It reads, without a question:

- its own app resource and everything below it;
- the table it is a tab of, or the resource it is the page of, with everything below it;
- what the rights of a resource, or of an ancestor, let the app's agent read;
- what is public;
- by its subject: classes, properties, tags, ontologies and agents. An app needs those to show a row. A query does not list them.

For anything else the person gets the **Read Request** dialog. It asks about a whole place: the table the resource is in, or the resource itself when it is in no table. Once allowed, the app can read that place and everything in it, on this device. What the person picks with `store.ui.pickResource()` or `store.ui.pickFile()` is allowed at once. There is no "allow all" for a drive app.

A view gets what a resource stores, not what the server computes when it answers: the members and totals of a Collection, and the submission summary of a Form, are left out. Use `store.query` to list resources.

- `store.ui.form` for a resource, or for a new row in a table, asks to read that first. The app hears only the subject of what was saved, never the values.
- A refused read rejects with the code `forbidden`. The person is not asked about the same place again until the app is opened again, and after three refusals not about any other place either.
- `store.query` with a `parent` asks about that parent. Any other query, and `store.search`, leave out what the app may not read, without a question. The console then says so once. Pages are counted before that, so a page can hold fewer results than you asked for.
- `store.callExport` needs the whole drive, as an export can answer with anything in it.
- `store.subscribe` stops telling about changes once the app may no longer read the resource.

An app can also change the rows of a table outside it, in the same drive. Don't build a question for that into the app: just write the row. The first time, the Data Browser asks the person, outside your frame, whether the app may add, change and delete rows in that table. The write waits for the answer. If the app may not read the table yet, the same question says that a yes gives it that too. An app that a check or a try saw changing a table gets that one question as soon as it reads the table.

- **Yes** puts the app's agent on the table's `write` rights, which include reading. The write goes through and that table is not asked about again, on any device.
- **No** rejects the write with an error whose `code` is `'forbidden'`. The person is asked again only after they open the app again.

The question is only asked for an app the person made in that drive, themselves or with the assistant, and only if they may edit the table. When someone else made the app, or they may not edit the table, they are told so and the write is refused. An app from a catalog gets no question.

Adding an app as a tab on a table gives the same right without a question; removing the table's last tab of that app takes it back.

With this right an app changes rows. The table itself, its columns, its other views, and the `read`, `write` and `parent` of anything outside the app stay refused.

What an app may read and change stands in one list under **What it can read and change** in the menu of the app. The person takes it back there; that ends both.

#### Other servers

The person is also asked before an app makes Atomic contact a server that is not their own: the drive's server and the one the Data Browser uses. The question names the host, and is asked once for each host. It comes before anything is fetched, for:

- a resource with an `http(s):` subject on another server, in any call that takes a subject, and also when it is named as a parent, a class or a property
- `store.files.importFromUrl`
- saving the address of a file (`downloadURL`), an icon, a picture or a cover, as Atomic loads those wherever it shows the resource
- saving a relation (a value of the datatype `atomicURL` or `resourceArray`) to a resource on another server, as Atomic looks up its title, and the `value` of a collection
- saving Markdown with a picture on another server, or a mention of a resource there: in a value, or with `store.documents.setMarkdown`

An ordinary link needs no question: in Markdown, in a text or in a `uri` value it is only shown. A value of a property that cannot be found is treated as a relation and as Markdown. When the person refuses, nothing of that call is saved.

There is no question for a resource that is already on the device, for an `atomic:` or `did:ad:` subject, or for the classes, properties, datatypes and column formats that ship with Atomic. Any other subject on `atomicdata.dev` is asked about like the rest. A refusal rejects with the code `forbidden`, counts among the three above, and is taken back in the same menu.

### Host UI

Some things a frame cannot do well on its own: a menu is cut off at the frame's edge, and a share dialog or a confirmation should look like the rest of Atomic. `store.ui` asks the Data Browser to draw them with its own components. Each one names your plugin to the person, so a prompt can never pass as the Data Browser's own. One question is open at a time: asking a new one answers the open one as cancelled.

| Call | Returns |
| --- | --- |
| `store.ui.confirm({ title, body?, confirmLabel?, danger? })` | `true` or `false` |
| `store.ui.toast(text, { kind? })` | `kind` is `'info'`, `'success'` or `'error'` |
| `store.ui.menu({ at, items })` | The chosen item's `id`, or `null`. `at` is a `MouseEvent` or `{ x, y }` in your frame; `items` are `{ id, label, disabled? }` or `'divider'`, at most 50. |
| `store.ui.resourceMenu(subject, { at })` | Atomic's own menu for a resource: open, share, delete. |
| `store.ui.share(subject)` | Atomic's share dialog. Resolves when it closes. |
| `store.ui.openResource(subject)` | Leaves this view for `subject`. |
| `store.ui.openExternal(url)` | The host shows the full HTTP(S) destination. Opens it in a new tab if the person confirms and returns `true`. Cancelling returns `false`. |
| `store.ui.getAppLaunchInfo()` | For an installed app, the canonical host URL and the allowlisted `url`, `title`, `description`, and `note` inputs from this app's current launch. Treat the inputs as untrusted. |
| `store.ui.getPreferences()` | Browser-local preferences for the current Atomic account and installed app, as an object by key. |
| `store.ui.setPreference(key, value)` | Stores a browser-local preference: text, a number, `true`, `false`, a list or an object, of at most 16,384 characters. `getPreferences` gives it back as it was. Pass `null` to remove it. Preferences are limited to 64 entries and 64 KiB of serialized text. AtomicServer v0.42.4 and older only takes text. |
| `store.files.upload(file)` | Uploads a browser `File` under this app's write root and gives its subject. For a file the app makes itself too: `new File([blob], 'drawing.png', { type: 'image/png' })`. |
| `store.files.read(subject)` | Reads an Atomic File as a `Blob` when its bytes are available to the signed-in user. |
| `store.files.importFromUrl({ url, parent?, filename?, mimeType? })` | Has the drive's server download a public `https:` URL into a new File. Resolves to `{ subject }`. See [Documents and files from elsewhere](#documents-and-files-from-elsewhere). |
| `store.documents.getMarkdown(subject)` | The rich-text body of a document as Markdown, or `''` when it has none. |
| `store.documents.read(subject)` | `{ markdown, version }`: the body and a version of it, for `ifVersion`. |
| `store.documents.setMarkdown(subject, markdown, { ifVersion }?)` | Replaces the whole rich-text body of a document with Markdown. With `ifVersion`, only when the body is still the one that was read. |
| `store.ui.fetchPublicDocument(url)` | Confirms an import in Atomic and returns public HTML as `{text, url}`, with a 2 MiB response limit. Returns `null` on cancellation. |
| `store.ui.download(blob, name)` | Confirms and saves a browser-generated file of at most 50 MB. |
| `store.ui.replaceAppRoute({note})` | Updates the `note` launch parameter on the current app page. Pass `null` to remove it. |
| `store.ui.pickResource({ isA?, title? })` | The chosen subject, or `null`. |
| `store.ui.pickFile({ accept? })` | A file's subject, or `null`. The person can upload one; `accept` lists MIME types. |
| `store.ui.form({ class, parent?, propVals? })` | Atomic's own form for a new resource of `class`: a field for each of its columns, saved by the person. The new subject, or `null`. `propVals` fills fields in, and a value that is no column gets a field too; a property without a field (rights, place, `localId`, a calculated column) is refused. `parent` is somewhere this view may write, or a table with rows of that class, which the form then names. In a drive app it is by default the app's table with such rows. |
| `store.ui.form({ subject })` | The same form to change a resource: one this view may write, or a row of a table. Its subject, or `null` when cancelled, which leaves it as it was. |
| `store.ui.environment()` | `{ locale, placement }` |

Drive-app file uploads and reads are limited to 50 MB (50,000,000 bytes). Reads
prefer bytes already stored on the device. When those are unavailable, the host
can read only the connected Atomic node's content-addressed file download route;
it does not follow arbitrary download URLs or redirects. Unavailable bytes
return `undefined`, and refused or oversized reads reject the promise. File
operations use the host bridge, so the frame gains no direct network access.

Import and generated-file export consent belongs to the requesting iframe.
Reloading or navigating that iframe cancels pending consent and invalidates an
import still being signed. These two operations fail closed on any later iframe
load; an app that asks before its initial load finishes may need to ask again.
Request them after the view has loaded, ideally from a person's action.

Calls that wait on the person (`confirm`, `menu`, `share`, the pickers, `form`,
`openExternal`, `fetchPublicDocument`, `download`) have no timeout. Every other call fails after 60 seconds without an answer.

### Documents and files from elsewhere

A view that brings content in from another service (an importer, a sync) needs two things a frame cannot do by itself: write the rich-text body of a document, and fetch a file. The drive's server does both. Detect them first, since an older host has neither:

```js
if (store.documents?.setMarkdown) {
  await store.documents.setMarkdown(page.subject, '# Notes\n\nFrom **elsewhere**.');
}

if (store.files?.importFromUrl) {
  const { subject } = await store.files.importFromUrl({
    url: 'https://files.example.com/photo.png',
    parent: page.subject,
    filename: 'photo.png',
  });
}
```

**`store.documents.getMarkdown(subject)`** resolves to the body as Markdown, for anything the app may read. **`store.documents.setMarkdown(subject, markdown)`** replaces the body, with the same rights as `save` on that resource, and is signed by the app's agent. It is one edit on top of the existing document, so the history keeps the earlier body and an open editor updates in place. At most 2 MiB of Markdown per call.

`setMarkdown` replaces the whole body: what someone typed since you read it is gone from the page (the history still has it). When that matters, read with **`store.documents.read(subject)`**, which resolves to `{ markdown, version }`, and write with `setMarkdown(subject, markdown, { ifVersion: version })`. The server compares and writes under the resource's lock; when the body changed in between, nothing is written and the call fails with the code `conflict`. Read again and decide what to do with the newer text. The version follows the body only, not the resource's other properties. A write refused by the write rate limit fails with `rate-limited`.

The Data Browser shows the body of a [Document](https://atomicdata.dev/classes/DocumentV2) or a Meeting. `setMarkdown` writes the body of any resource, but a resource of another class does not show it; give the resource the Document class when the body should be visible.

Both directions understand:

| Markdown | In the document |
| --- | --- |
| `#` to `######`, paragraphs, `---` | Headings, paragraphs, rules |
| ```` ``` ```` fences with a language | Code blocks |
| `>` | Block quotes |
| `-`, `1.`, `- [ ]`, nested by indentation | Bullet, numbered and task lists |
| `**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, `[text](url)`, `<br>` | Marks and hard breaks |
| `![alt](src "title")` | An image. `src` can be the download URL of an Atomic File. |
| GFM pipe tables | Tables. The first row is the header row. |
| `> [!NOTE]` as the first line of a quote | A note block |

This is CommonMark with GFM tables and GitHub's `> [!NOTE]`, and no service's dialect. Any other tag (`<callout>`, `<toggle>`, `<table>`, `<span color="red">`) stays in the body as the text it is, so nothing is lost, and reads back the same. A plugin that gets another dialect from a service turns it into plain Markdown before it calls `setMarkdown`.

Not kept when reading a body back: text alignment, underline and colours, image size and float, a table's column widths, more than one line of text in a table cell, and blank paragraphs. A table without a header row gets its first row as one. A mention of a resource is read as a link to it, and written back as a link. An image inside a heading, a list item or a table cell is written as a link to the image.

**`store.files.importFromUrl({ url, parent?, filename?, mimeType? })`** downloads `url` on the server and stores it as an Atomic File under `parent` (your app when left out). `parent` must be somewhere your view may create resources, checked before anything is fetched. `filename` defaults to the last part of the URL's path and `mimeType` to the response's `Content-Type`, or else to a guess from the filename. Limits:

- `https:` only, on the default port, without credentials in the URL, at most 4096 characters.
- Every address the host resolves to must be public: loopback, private, link-local, carrier-grade NAT and cloud metadata addresses are refused, also after each redirect (at most four).
- At most 50 MB (50,000,000 bytes) and 45 seconds per file. A larger or slower download fails; nothing is stored.
- Imports count towards the server's per-account write rate limit, like uploads.
- The person is asked about the host first (see [Other servers](#other-servers)). A redirect is only followed to the same host, or to one the person allowed this app too. Otherwise the import fails with an error that names the host: import the file from its address there instead.

The request carries no cookies or credentials, so a URL has to be readable by anyone who has it, such as a signed download link. Import it soon after you get it: such links usually expire.

All three need a drive that is hosted on a server. On a drive that is only on the person's devices they reject with the code `unsupported`.

### Integration proxy

A view can call third-party APIs through the [integration proxy](../app/apps.md) the person uses. The frame never gets the person's credentials: the host checks each call and adds a short-lived capability.

| Call | Resolves to | Notes |
| --- | --- | --- |
| `store.proxy.connections({ platform })` | `[{ connectionId, platform }]` | Connections for `platform` delegated to this app. |
| `store.proxy.connect({ platform })` | `{ status, connectionId?, platform? }` | Asks the person to connect, in the host's own UI. |
| `store.proxy.request({ platform, connectionId, path, method?, query?, body?, ifMatch? })` | `{ status, headers, body }` | One provider call. `body` is parsed when it is JSON. |
| `store.proxy.platforms()` | `{ origin, platforms: [{ id, name, description?, icon? }] }` | The proxy in use and the services it offers, from its `/catalog/apps` index (or the ids in `/catalog` on an older proxy). Needs no connection. |
| `store.proxy.document({ platform })` | `{ text, selection? }` | The proxy's public OpenAPI document for `platform` as YAML text, and its optional query selection as JSON text. Needs no connection. `platform` is a catalog id such as `github`. |

### Keyboard

Keys your view does not handle are passed to the Data Browser, so its shortcuts (search, Escape to close) keep working while focus is in your view. Only Escape and keys held with Ctrl, Cmd or Alt are passed on, and never the text editing ones (select all, copy, paste, cut, undo, redo). Call `event.preventDefault()` on a key your view handles itself and the Data Browser will not see it.

### How this compares to a phone

The contract borrows from how Android and iOS let apps use what the system offers:

- **System pickers instead of broad access.** Like Android's document picker or iOS's photo picker, `store.ui.pickResource` and `pickFile` let the person choose one thing, without the plugin being able to list everything.
- **Asking at the moment of use.** Reading or writing outside the plugin's scope asks the person then, like a runtime permission, and they can make it permanent.
- **System sheets for system actions.** `share`, `resourceMenu` and `confirm` are the Data Browser's own, like a share sheet or an action sheet, so they behave the same in every plugin.
- **Declared capabilities.** A plugin declares what it will use in its manifest (`custom-view`, `edit-schema`), as an Android manifest or iOS entitlements do, and the person approves it once at install.

### Legacy `RPCClient`

Plugins written before `store` use `new RPCClient()` with `getPageContext`, `getResource`, `commit`, `subscribe`, `navigate`, `pickResource` and `pickFile`. It keeps working, and `rpc.ui` is the same object as `store.ui`, but new plugins should use `store`.

## App frames

A drive app's view (an app made with `createApp`, or an Installation's app) runs from the source in the drive and gets a `store` from the page (`viewClient.js`, also at `/plugin-ui?format=client`) instead of an `RPCClient`. It speaks the same versioned wire protocol (`atomic.view.request` / `atomic.view.response`, the `ViewOperation`s in `@tomic/plugin`). Besides the shared `store` calls above, it has these:

#### `store.getMany(subjects): Promise<Array<Resource | { subject, error }>>`

Reads up to 100 resources in one round trip to the host, instead of one `getResource` per row. Each subject is read exactly as `getResource` reads it, within [what the app may read](#drive-apps), and includes the person's own writes. The array is in the order asked. A subject that cannot be read is `{ subject, error }` in its place, so one missing row does not fail the rest. More than 100 subjects are refused, so ask in batches.

```js
const subjects = await store.query({ property: PARENT, value: folder, page: 0 });
const rows = await store.getMany(subjects);
for (const row of rows) if (!row.error) render(row.get(NAME));
```

#### `store.getColumns(rowClass)` and `store.getRows({ table, rowClass })`

What `getData()` names for a table, read in one call. Use `getRows` for rows, not a query on the table as parent: the saved views of a table are children of it too, so that query gives them as well. `getColumns` gives the property of each column by its shortname, and `getRows` every row, without the table's views. A row or column that cannot be read is left out. The name a column shows works as well, as in `column['Hourly rate']`, but only the shortnames are listed by `Object.keys` and `for...in`. A column is the subject of its property, a text; `column.rate.property` gives that same text, for code that expects an object. A name that no column has gives `undefined`, so you can test for a column. Setting a value by it is refused, with an error that names the columns there are, and the table that does have it. Reading a value by it (`row.get`, `row.text`) logs the same, and fails the check of an app. An app from a marketplace can [declare its columns](publishing-apps.md#give-the-rows-columns).

A relation column that holds several resources has an array of subjects. A select column holds an array with the subjects of the chosen options.

To show a value, use `row.text(column)`. It gives the text a person reads, for every kind of column: the names of the chosen options or of the linked resources, a date or a number in their language, yes or no, and `''` when there is none. It answers at once, as `getRows`, `getMany` and `getResource` read those names along with the resource. A linked resource that the app may not read has no name there, and the console says so once: read it with `getMany` to ask the person. The `title` of a row without a name is the name of its class.

```js
const { table, rowClass } = await store.getData();
const column = await store.getColumns(rowClass);
const rows = await store.getRows({ table, rowClass });
rows.forEach(row => render(row.text(column.amount)));
```

An app finds each of its own tables in `tables`, by a key made from the table's name: `const { table, rowClass, columns, options } = (await store.getData()).tables['played-games']`. `columns` is what `getColumns(rowClass)` gives, and stands next to the main `table` too, for that table alone. `options` has the options of each select column, by the same names: `options.status` is `[{ subject, title }, …]`, to fill a `<select>` with. For a text column with a few texts to choose from, both are that text. AtomicServer v0.42.6 and older has no `options` and no `row.text`. AtomicServer v0.42.5 and older leaves out `columns`, and `tables` when there is one table.

#### `store.ui.list({ root, … })`

The rows of a table as a list, with buttons to add, edit and delete one. Adding and editing opens Atomic's own form (`store.ui.form`), deleting asks first, and the list draws itself again when a row changes, also from elsewhere. This is a complete app:

```js
export async function view({ root, store }) {
  await store.ui.list({ root });
}
```

| Option | |
| --- | --- |
| `root` | The element to draw it in. A second list in the same element takes the place of the first. |
| `table`, `rowClass` | Which table. The app's own when left out, or `...tables.items` for another one from `getData()`. |
| `propVals` | Only the rows that have these values, which a new row gets too: `{ [columns.Recipe]: recipe.subject }` for the ingredients of one recipe. |
| `filter(row)`, `sort(a, b)` | Which rows, and in what order. By default the newest first by the first date column, or else by name. |
| `render(row)` | An element or text in the place of the name and the values of a row. |
| `title` | The heading, by default the name of the table. `''` for none. |
| `add` | `false` for rows that the app makes itself, such as scores. |
| `onChange(rows)` | Called each time it was drawn, for a total or a chart. At the start twice with the same rows: before `list` resolves, and once the code after it has run. |

It resolves to `{ refresh }` once it is drawn. Call `refresh()` when what `filter` looks at changed.

#### How plain HTML looks

With the class `atomic-ui` on an element, the plain `button`, input, `select`, `textarea`, `table`, `form` and `article` (a card) in it look like Atomic, in light and dark. Put it on `root` for the whole app. An app without any `<style>` gets this by itself, but for the elements it gives a `style` attribute. These styles have no specificity (`:where()`), so any style of the app wins. `atomic-button` is the class of the main button.

A `<style>` that the app puts in `root` stays when the app draws over it, as with `root.innerHTML = '<style>…'` and later `root.innerHTML = '<h1>…'`. The frame moves it to `document.head`, until the app puts a style in `root` again. A style element that the app removes by itself is gone.

#### `store.getTheme(): { colorScheme: 'light' | 'dark' }` and `store.onThemeChange(handler)`

Whether the host is drawn light or dark, from the host's actual setting. `onThemeChange` calls back with `{ colorScheme }` when the person switches, and returns a function that stops it. For colours, use the `--t-color-*` CSS variables. They change with the theme, so CSS that uses them needs no JavaScript.

```js
const { colorScheme } = store.getTheme();
chart.setDark(colorScheme === 'dark');
store.onThemeChange(({ colorScheme }) => chart.setDark(colorScheme === 'dark'));
```

```css
.saved { color: var(--t-color-success); }
```

#### Forms

The sandbox of the frame blocks forms, so nothing is ever sent. `store` makes the `submit` event work all the same: a click on a submit button, or Enter in a field, checks the fields (`required` and the like) and sends `submit` to the `<form>`. Save the values in its handler. `form.requestSubmit()` does nothing.

#### Values

What `propVals`, `set` and `apply` take, by the datatype of the column. A value of another kind is refused, with what the column takes.

| Datatype | Value |
| --- | --- |
| String, Markdown | `'Oma'` |
| Integer, Float | `5`, `2.5` |
| Boolean | `true` |
| Date | `'2026-12-26'` |
| Timestamp | Milliseconds: `Date.now()` |
| AtomicURL (a relation to one resource) | The subject: `'<subject>'` |
| ResourceArray (a relation to several, or a select) | `['<subject>', '<subject>']` |

One subject is fine for a ResourceArray too, and a list of one for an AtomicURL. In a select column, the name of an option works as well as its subject, if no other option has that name: `propVals: { [columns.status]: 'Done' }`.

#### The check of an app the assistant makes

When the assistant in the Data Browser writes or changes an app, the app is run once, out of sight, before the assistant hears that it is saved. The app is opened, and its visible buttons are pressed once each (at most twenty). What it throws goes back to the assistant with the name of the button, together with the text the app shows. It also hears of a value that was set on a resource but never saved, and of a subject that the app shows where a person needs a name. When every style rule needs a class that no element has, the check fails and names the class. It also fails when the app reads a column that the table does not have.

Nobody has read the code at that point, so the app does not get your data. In the check, `store` knows the app's name, where its tables are, and how their rows are defined: row classes, columns and the options of a select column. The app's own tables have no rows. A table outside the app, whose subject is in the code, has three made-up rows: "Example 1", 1, a date, the first option of a select column. They come from the definitions of the columns, never from your rows, and what the app saves in it changes only those. If the person will be asked about that table, the assistant hears so. If the app may not write there, saving is refused as it is for real. Other resources, files and services are refused. What the app creates, changes or deletes stays in the memory of the check. Questions, menus and pickers are answered without showing them.

Handlers in HTML (`<button onclick="…">`) never run, as the frame allows no inline scripts: use `button.onclick = fn` or `addEventListener`.

`app check` for [connected AI agents](../app/connect-ai-agents.md) runs on the server with the same `store`. It opens the app in a stand-in for a web page and presses no buttons.

## As a table tab

A packaged plugin's view can also be a tab on a table. A View in the table's `table-views` whose `view-kind` is the subject of the plugin's Installation renders that Installation's `ui.js` in the same frame drive apps use, with the same `store` (including `store.getData()` for the table, and `store.proxy`). The module exports `view({ root, store })`. Every Installation of a Release shares that Release's `ui.js`, so installing the plugin in many drives does not copy its code into each one.

Such a view writes as the Installation's own agent, within the Installation's write scope, and integration-proxy connections are delegated to that agent.

## Catalog collection views

The Table page can open a catalog module as a collection view. A bundle has a
version, a URL on the configured catalog origin, and the SHA-256 digest of the
JavaScript bytes. The browser verifies the digest before handing the module to
a sandboxed AppFrame. Collection frames are available on lightweight server
builds as well. The module exports `async function view({ root, store })`.
Keep it self-contained, including any dependencies.

The parent page owns saved views, their property bindings, sorting, filters and
schema setup. A collection renderer works through `store.collection`:

| Method | Result or effect |
| --- | --- |
| `snapshot()` | The table and saved view subjects, class, bound property roles, visible columns, schema fields, row defaults, options, permissions, and current rows. |
| `subscribe(listener)` | An unsubscribe function. On notification, request another snapshot. |
| `create(props)` | Creates a row in the active table and returns `{ subject }`. A property set to `null` suppresses its default. |
| `patch(subject, props)` | Updates a visible row. A value of `null` removes the property. |
| `sort(property)` | Cycles the host's sort for a visible property. |
| `open(subject)` | Opens the host's resource editor for a row in this view. |
| `navigate(subject)` | Opens that row's page in the host. |
| `openMenu(subject, at)` | Opens the host's resource menu for a row, at a `MouseEvent` or `{ x, y }` in the frame. Only honoured right after a user interaction (a click or key in the frame), so call it from an event handler. A right-click on an element with `data-atomic-subject` does this without any code (`data-kanban-card-subject` is a legacy fallback for the published Kanban view; mark rows with `data-atomic-subject`); a view that handles the right-click itself calls `preventDefault()`. |
| `setDefault(property, value)` | Sets a bound select property's default; pass `null` to clear it. |
| `setPresence(subject, dragging)` | Announces an active row when the host supplies presence; pass `null` to clear it. |

Property keys are full Atomic property identifiers. The host resolves membership
against the current collection, checks table and row scope, and checks the signed-in
person's write permissions. A collection renderer cannot accept arbitrary table or
class targets. The installed app Store methods do not apply to this profile.

Bundle integrity verifies consistency with the configured catalog. Only configure
catalogs whose publishers you trust. The frame has an opaque origin, restrictive
CSP, and a private message connection for its scoped API. The browser still allows
a frame to navigate itself. The application preserves a native fallback for the
built-in view kinds when a bundle or catalog becomes unavailable.

## Related resources in a catalog collection view

A catalog-distributed collection view declares inverse relations for its rows under `bundle.related`. This declaration lets a view read Messages that point to an active row.

```json
{
  "related": {
    "comments": {
      "property": "https://atomicdata.dev/properties/about",
      "class": "https://atomicdata.dev/classes/Message",
      "fields": ["https://atomicdata.dev/properties/description"]
    }
  }
}
```

The relation name is local to the release. The related resource must have the declared class and point back to a row of the active collection through the declared property, which must be an Atomic URL or resource array. Atomic checks read permissions for the row and its related resources in the table's drive. The table's resolved class and filters set the scope of source rows.

Call `store.collection.related(name, rowSubject, { limit, cursor })` for a page of up to 50 related resources. A result includes `items`, each with `subject`, `createdAt`, and the declared `props`, and a `nextCursor` when there is another page. Restart from the first page if a cursor expires after a deletion.

Use `store.collection.relatedSummary(name, rowSubjects)` for counts across up to 32 rows at a time. The logical `Message` relation on `about` merges legacy messages with entries in ChatLog resources and includes the same unread indicator as the native comments panel. Subscribe with `store.collection.subscribe` to refresh on changes.
