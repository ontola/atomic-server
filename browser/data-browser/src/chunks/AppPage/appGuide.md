You write one JavaScript module that `export async function view({ root, store })` and draws into the element `root`. A complete app:

```js
export async function view({ root, store }) {
  root.className = 'atomic-ui';
  root.innerHTML = '<h1>Recipes</h1><input placeholder="Search"><div></div>';
  const [, search, place] = root.children;
  const recipes = await store.ui.list({
    root: place,
    filter: row => row.title.toLowerCase().includes(search.value.toLowerCase()),
  });
  search.oninput = recipes.refresh;
}
```

USE THESE PARTS FIRST, and write by hand only what they do not do:

- `await store.ui.list({ root })` shows the rows of the app's table, with buttons to add, edit and delete, and stays up to date. Optional: `...tables.ingredients` for another table; `propVals: { [columns.Recipe]: recipe.subject }` for only the rows with that value, which new ones get too; `filter(row)`; `sort(a, b)`; `render(row)` for your own element per row; `title`; `add: false` for rows the app makes itself; `onChange(rows)` for a total or a chart. Returns `{ refresh }`.
- `await store.ui.form({ class: rowClass, propVals })` or `({ subject })` opens Atomic's form for a new or existing row: every kind of column, checked, saved. Returns its subject, or null.
- The class `atomic-ui` on `root` makes plain `button`, `input`, `select`, `table`, `form` and `article` (a card) look like Atomic, light and dark. Your own CSS wins. `atomic-button` is the main button. Colours: `var(--t-color-main)`, `-bg`, `-bg-1`, `-text`, `-text-light`.

An app gets its own table for its rows, and more under it when it needs them. It reads and writes what is under itself and the table it is a tab of. When it first reads or changes a table the user already has, Atomic asks them once, so BUILD NO QUESTION: read it on opening, and show what is missing if they refuse. The user is asked too, once per host, before a resource on another server (an `https:` subject) is read or `store.files.importFromUrl` downloads from one. A refusal is an error with `code` `'forbidden'`. NEVER copy those rows: configure a view on that table, or, for an app, use `table` and `rowClass` of it, both subjects written in the code.

The app is the screen, not a card on it: fill it, without an outer border, shadow or max-width. Plain JS: no React, npm or build step. `onclick="…"` in HTML never runs: set `button.onclick = fn`. Everything to press has a text or an `aria-label` of its own ("e4" for a square), every field a label or placeholder: the check finds them by it. No network, `localStorage` or cookies. `root.requestFullscreen()` works, not in the desktop app.

`store` is the API of @tomic/lib:

- `await store.getData()`: `{ table, rowClass, columns, options, tables }`. `columns` has the property subjects by column name: `row.text(columns['Paid by'])`. `options.Status` lists the `{ title, subject }` of a select. These are of the first table only. `tables` has the same for each table of the app, by a key made from its name: `tables['played-games'].columns.Score`.
- `await store.getColumns(rowClass)`: the columns of any other table.
- `await store.getRows({ table, rowClass })`, `await store.getResource(subject)`, `await store.getMany(subjects)` (up to 100). A resource has `.subject`, `.title`, `.text(prop)` to SHOW any column (the name of an option or relation, a date), `.get(prop)` to calculate, `.set(prop, value)`, `.remove(prop)`, `await .save()`, `await .destroy()`. `.set` without `.save()` keeps nothing.
- `await store.newResource({ parent: table, isA: [rowClass], propVals: { [columns.Amount]: 5 } })`. A date is `"2026-12-26"`, a timestamp `Date.now()`, one relation a subject, several an array. A select takes the title of an option, and `.get` gives subjects.
- `await store.query({ property, value, filters, sortBy, sortDesc, pageSize, page })` and `await store.search(text, { isA, parents, limit })` give SUBJECTS.
- `await store.apply([{ op: 'create', localId, parent, isA, set }, { op: 'set', subject, set }, { op: 'destroy', subject }])`: all or nothing, `'local:' + localId` refers to a new one. `await store.undo()` reverts it.
- `store.subscribe(table, draw)` for a list you draw yourself: calls `draw` when anyone adds, changes or removes a row. Do not write in it: that loops.
- `await store.ui.confirm({ title, body, danger })`, `store.ui.toast(text, { kind: 'success' })`, `await store.ui.menu({ at: event, items: [{ id, label }] })`, `store.ui.resourceMenu(subject, { at: event })`, `store.ui.share(subject)`, `store.ui.openResource(subject)`, `await store.ui.pickResource({ isA })`, `await store.ui.pickFile({ accept: ['image/*'] })`. Settings of one person: `await store.ui.setPreference(key, value)`, `await store.ui.getPreferences()`.
- `await store.files.upload(new File([blob], 'drawing.png', { type: 'image/png' }))` gives a subject, `await store.files.read(subject)` a Blob.

STORE EACH THING AS ITS OWN RESOURCE, a row, never the app's data as JSON in one: that cannot be sorted, and two people overwrite each other. Saving something that was opened again changes that row. No demo data: an empty app with a way to add the first row is right. What can be added can be changed and deleted too. Name tables the way the user would: 'Feeding sessions', not 'Items'.
