# Writing a starter

A starter fills an empty drive. It is a function that returns a list of parts;
`instantiate.ts` makes each part with the builder the app itself uses for that
thing. The types are in `model.ts`. `fixtures/testStarter.ts` is the worked example:
it has one of every kind of part, so copy the shape of a part from there.

```ts
export const weekStarter = (): TemplateDefinition => ({
  id: 'week', // stable, never translated
  title: 'My week',
  description: 'What you plan and what it costs.',
  icon: '📅',
  parts: [
    /* … */
  ],
});
```

Put each starter in its own file and add it to `starterTemplates()` in
`catalog.ts`. `starters/dutch.test.ts` then builds it.

## Keys and words

- A **key** is lowercase (`due-date`) and never translated. Every reference is a
  key: between parts, and to columns, options, views and rows.
- **Words** start with a capital and are translated by the ordinary catalogs. They
  have to be inside a function, otherwise the extractor skips them.
- The key of a column becomes its shortname. An app finds the column by it, and a
  formula writes it with underscores (`due_date`).
- For a shared property (`propertySubject`) the key is that property's own
  shortname: `status`, `body`, `assignees`, `due-date`, `repeat` (`task/v1`),
  `start`, `end`, `project`, `billable` (`work/v1`), `amount` (`money/v1`),
  `company`, `email` (`contact/v1`), `stage` (`pipeline/v1`). Its heading comes from
  `sharedTermLabel`, not from `name`. For statuses use `taskStatusColumn()` and
  `assigneesColumn()`.
- Two tables of a starter that use the same key share one property, so the column
  must have the same name and type in both. Otherwise pick another key.
- A word that means something else elsewhere in the app gets
  `// @wc-context: money` on the line above it.
- Names of people, places and brands go in a constant outside the function.

After writing: `pnpm clean-translations` in `browser/data-browser`, fill in every
language in `browser/resource-ui/src/locales/*.po`, then `pnpm check:translations`.

## Table

From a table template, with its sample rows, or with your own (`rows: []` for none):

```ts
{ key: 'books', kind: 'table', catalogId: 'reading-list', name: 'Reading list' }
```

Or give it its own `rowName`, columns and views (`spec`, a `TableSpec`) and `rows`.
Sample rows are column key → value, plus `name`. A select takes an option key, a
date `sampleDay(-3)`, a date and time `sampleTime(-1, 9, 30)`, and `ME_VALUE` is
whoever uses the starter.

### Linked tables

`relatesTo` is the key of another table part; a cell holds the `_id` of one of its
rows (`_id: 'website'` → `project: 'website'`). Tables may not link in a circle. A
formula reads through the link: `hours * project.rate`.

A computed column belongs to one view. A formula cannot go through a relation that
holds a list.

## App

`tables` are the tables it works with, the main one first. They become children of
the app, because an app may write below itself without asking. A table belongs to at
most one app. The app opens from the sidebar.

The source is one plain JavaScript file, imported with `?raw`, with
`export async function view({ root, store })`, starting with `// @wc-ignore-file`. It
finds its tables, columns and rows by key:

```js
const { tables } = await store.getData();
const column = await store.getColumns(tables.hours.rowClass); // key → property
const rows = await store.getRows(tables.hours);
```

The value of a select is an array of option resources,
whose `shortname` is the option's key. The app's own words are in the file, chosen by
`(await store.ui.environment()).locale`. See `fixtures/projectHours.js`.

On a drive a server hosts, using the starter waits for the app's key to reach that
server (at most 15 seconds, after which it is delivered in the background). Without a
connection it stops before making anything.

## Dashboard

`blocks` are `DashboardBlockSpec`s, with keys for the table, view and columns. A `stat`
needs its `view` for a computed column, and for that view's filter.

## Form

`table` is where the answers become rows; left out, the form makes a table. Each field
names the `column` it fills.

## Document

One block per line: `# ` heading, `- ` bullet, `- [ ] ` task, anything else a
paragraph. `**bold**` and `{{key}}`, a link to another part, work inside a line.
Write each line as its own string, so each is translated on its own.

## Canvas, chat room, meeting

Only a `key`, a `kind` and a `name`.
