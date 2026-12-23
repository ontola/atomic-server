# Writing a starter

A starter fills an empty drive. It is a function that returns a list of parts;
`instantiate.ts` makes each part with the builder the app itself uses for that
thing. The types are in `model.ts`, and `fixtures/testStarter.ts` has one of
everything.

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
`catalog.ts`. `instantiate.test.ts` then builds it.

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

Or its own columns and views (`TableSpec`):

```ts
{
  key: 'projects',
  kind: 'table',
  name: 'Projects',
  rowName: 'Project',
  spec: {
    columns: [
      { key: 'rate', name: 'Hourly rate', type: 'decimal' },
      {
        key: 'phase',
        name: 'Phase',
        type: 'select',
        options: [
          { key: 'offer', name: 'Offer' },
          { key: 'running', name: 'Running' },
        ],
        default: 'offer',
      },
    ],
    views: [
      { key: 'all', name: 'All projects', kind: 'table', default: true },
      { key: 'phases', name: 'Phases', kind: 'kanban', groupByColumn: 'phase' },
    ],
  },
  rows: [{ _id: 'website', name: 'New website', rate: 80, phase: 'running' }],
}
```

Sample rows are column key → value, plus `name`. A select takes an option key, a
date `sampleDay(-3)`, a date and time `sampleTime(-1, 9, 30)`, and `ME_VALUE` is
whoever uses the starter.

### Linked tables

`relatesTo` is the key of another table part; a cell holds the `_id` of one of its
rows. Tables may not link in a circle. A formula reads through the link:

```ts
{
  key: 'hours',
  kind: 'table',
  name: 'Hours',
  rowName: 'Time entry',
  spec: {
    columns: [
      { key: 'project', name: 'Project', type: 'relation', relatesTo: 'projects' },
      { key: 'hours', name: 'Hours', type: 'decimal' },
    ],
    views: [
      {
        key: 'all',
        name: 'All hours',
        kind: 'table',
        default: true,
        derivedColumns: [
          { key: 'worth', name: 'Value', formula: 'hours * project.rate' },
        ],
        aggregates: [{ function: 'sum', computedColumn: 'worth' }],
      },
    ],
  },
  rows: [{ name: 'Sketches', project: 'website', hours: 2.5 }],
}
```

A computed column belongs to one view. A formula cannot go through a relation that
holds a list.

## App

```ts
import source from './apps/timesheet.js?raw';

{
  key: 'timesheet',
  kind: 'app',
  name: 'Timesheet',
  emoji: '⏱️',
  source,
  tables: ['hours', 'projects'],
}
```

`tables` are the tables it works with, the main one first. They become children of
the app, because an app may write below itself without asking. A table belongs to at
most one app. The app opens from the sidebar.

The source is one plain JavaScript file with `export async function view({ root,
store })`, starting with `// @wc-ignore-file`. It finds its tables and columns by key:

```js
const { tables } = await store.getData();
const { table, rowClass } = tables.hours;
const cls = await store.getResource(rowClass);
const properties = await store.getMany([
  ...(cls.get(`${P}requires`) ?? []),
  ...(cls.get(`${P}recommends`) ?? []),
]);
const column = Object.fromEntries(
  properties.map(p => [p.get(`${P}shortname`), p.subject]),
);
```

The children of a table are its rows and its views, so keep only the ones with
`row.hasClasses(rowClass)`. The value of a select is an array of option resources,
whose `shortname` is the option's key. The app's own words are in the file, chosen by
`(await store.ui.environment()).locale`. See `fixtures/projectHours.js`.

On a drive a server hosts, using the starter waits for the app's key to reach that
server (at most 15 seconds, after which it is delivered in the background). Without a
connection it stops before making anything.

## Dashboard

`DashboardBlockSpec`, with keys for the table, view and columns:

```ts
{
  key: 'overview',
  kind: 'dashboard',
  name: 'Overview',
  blocks: [
    {
      kind: 'stat',
      title: 'Worth',
      table: 'hours',
      view: 'all', // needed for a computed column, and for a view's filter
      measure: { function: 'sum', column: 'worth' },
    },
    {
      kind: 'chart',
      title: 'Projects per phase',
      table: 'projects',
      measure: { function: 'count' },
      chartBy: { column: 'phase' },
    },
    {
      kind: 'create',
      title: 'New project',
      table: 'projects',
      button: {
        label: 'Add project',
        field: 'name',
        presets: [{ kind: 'setValue', column: 'phase', value: 'running' }],
      },
    },
    { kind: 'view', title: 'Projects', table: 'projects', view: 'phases' },
  ],
}
```

## Form

```ts
{
  key: 'request',
  kind: 'form',
  name: 'Request a project',
  table: 'projects', // answers become rows here; left out, the form makes a table
  pages: [
    {
      name: 'Your project',
      fields: [
        { label: 'What do you need?', type: 'short-text', column: 'name', required: true },
      ],
    },
  ],
}
```

## Document

One block per line: `# ` heading, `- ` bullet, `- [ ] ` task, anything else a
paragraph. `**bold**` and `{{key}}`, a link to another part, work inside a line.
Write each line as its own string, so each is translated on its own.

```ts
{
  key: 'start',
  kind: 'document',
  name: 'Start here',
  text: ['# Try this', '- [ ] Write an hour in {{timesheet}}'].join('\n'),
}
```

## Canvas, chat room, meeting

```ts
{ key: 'sketch', kind: 'canvas', name: 'Sketch' },
{ key: 'chat', kind: 'chatroom', name: 'Chat' },
{ key: 'weekly', kind: 'meeting', name: 'Weekly' },
```
