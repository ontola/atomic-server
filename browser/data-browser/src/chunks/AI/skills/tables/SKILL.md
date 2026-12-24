# Atomic Data Tables

## Zero-discovery rule

If the table is already attached to this chat (an `<atomic-context>` block
with `Row schema:`, `Row class:` and a row sample), you have EVERYTHING needed
to add or edit rows. Do NOT read the table, its class, its properties, its
tags, or its rows again — go straight to ONE `sh` script (`create` for new
rows, `set` for cells) using the refs and shortnames from that block.

## Architecture Overview

A table setup consists of three interconnected parts:

A Table resource: The entry point for the user.
A Class resource: Defines the "schema" or columns of the table. Linked to the table via the table's `classtype` property.
The Properties: Individual fields used by the Class. These represent the columns of the table.

`cat TABLE` in `sh` prints the table; its `classtype` is the row class. Reading is only needed when the table is NOT
already attached as context.

## Creating Tables

**Start from a template when one fits.** `list_table_templates` shows the
catalogue — expenses, deals, job applications, tasks, groceries, inventory,
plants, workouts, guest lists and more, each with its columns, views, computed
columns and totals already configured. `create_table_from_template` builds one
(`{ template: 'time-tracker', name: 'My hours' }`) and you adapt it afterwards
with `add_table_columns` / `configure_view`, rather than re-deriving its schema
by hand. A template is a starting point, not a straitjacket: the user's own
wording ("track my plants, but per room") is best served by instantiating the
closest one and then changing it.

**Otherwise prefer the `create_table` tool.** It builds the whole table — the row Class,
every column, any saved views (`table`, `kanban`, `calendar` or `timer`) with
their computed columns, AND the initial rows — in a single call. Describe it
declaratively:

```json
{
  "name": "Issues",
  "columns": [
    {
      "name": "Status",
      "type": "select",
      "options": ["Todo", "Doing", "Done"]
    },
    { "name": "Assignee", "type": "relation" }
  ],
  "views": [
    {
      "name": "Board",
      "kind": "kanban",
      "groupByColumn": "Status",
      "default": true
    }
  ],
  "rows": [{ "name": "Set up CI", "Status": "Todo" }]
}
```

A `name` title column is always added automatically — don't include it. Column
`type` is one of `text`, `markdown`, `number`, `decimal`, `date`, `datetime`,
`checkbox`, `relation`, `file`, `select` (`select` needs `options`). Use
`decimal` for money, prices, hours and measurements — `number` is whole numbers
only, so an amount stored in one silently loses its cents.

### Computed columns

A value derived from the row is configuration, not a stored column: put it in a
view's `derivedColumns` instead of asking the user to keep it up to date. Each is
a `name` and a `formula` over the table's columns, written as the lowercase slug
of their names (`Last watered` is `last_watered`). **Read the `table-formulas`
skill** for the formula language, every function and its gotchas.

```json
{
  "name": "Timesheet",
  "kind": "table",
  "derivedColumns": [
    {
      "name": "Duration",
      "formula": "coalesce(end, now()) - start",
      "valueKind": "duration"
    },
    { "name": "Fee", "formula": "hours * 85" }
  ]
}
```

### Totals

Ask the server for a total instead of fetching rows to add up yourself. Put them
on a view:

```json
{
  "name": "Expenses",
  "kind": "table",
  "aggregates": [
    { "function": "sum", "column": "Amount" },
    { "function": "count" }
  ],
  "breakdownColumn": "Category"
}
```

- `function` is `sum`, `count`, `avg`, `min` or `max`. `sum`/`avg` need a number
  column, `min`/`max` a number or date column, `count` needs none (it counts
  rows; with a column it counts the rows that have one).
- Computed over EVERY row the view matches — filters included, paging excluded —
  so these are exact on a table of any size.
- `breakdownColumn` gives one subtotal per distinct value (a select, relation,
  checkbox or date column). For a date or datetime column add
  `breakdownGranularity` (`day`, the default, or `month`). By a column that holds
  several values a row counts under each of them, so the subtotals can add up to
  more than the total.
- Totals render in footer rows, under the column each describes. One total per
  column per row: to show a sum and an average of the same column, put the
  second on `"row": 1`.
- A **computed** column can be totalled too — name it with `computedColumn`
  instead of `column`, and the store evaluates it per row:
  `{ "function": "sum", "computedColumn": "Duration" }`. That is how a timesheet
  gets its hours per day (a `sum` of Duration with `breakdownColumn: "Start"`),
  or an inventory its total value (a `sum` of a `quantity * price` column). The column has
  to exist on the same view; `configure_view` can name one the view already has.

Only fall back to building a table by hand (`create` in `sh`, one resource at a time)
when you need something `create_table` can't express. For that lower-level
recipe read `/creating-tables`.

## Changing an existing table

Before creating a new row class for a table, call `find_schema`: a class for these rows may already exist and should be reused. Read the table first, in `sh`, _before_ changing a view. Its views are in
`table-views`, its row class in `classtype`:

```sh
t=SUBJECT
cat "$t" | jq '{name, classtype, default: .["table-default-view"]}'
# every view's settings (kind, sort, filters, columns, computed columns, totals)
cat $(cat "$t" | jq -r '.["table-views"][]') | jq -c 'with_entries(select(.key | test("^(@id|name|view-)")))'
# every column: a view names a column by this id, the tools below by its name
c=$(cat "$t" | jq -r .classtype)
cat $(cat "$c" | jq -r '(.requires // []) + (.recommends // []) | .[]') | jq -c '{id: .["@id"], name, shortname, datatype}'
```

`cat "$c" | jq .constraints` lists the tags a select column allows. Then two
tools, and neither needs ontology knowledge:

- **`add_table_columns`** — add columns to the row class. It also appends them to
  the views that keep an explicit column list, which is required: a column
  missing from that list is hidden.
- **`configure_view`** — change a view in place: `kind`, `sortByColumn` /
  `sortDesc`, `filters`, `columns` (which are visible, in order), `columnOrder`
  (the full order, which can also place a computed column or `timer`),
  `derivedColumns`, `aggregates`, `breakdownColumn`, `groupByColumn`,
  `endColumn`, `name`, `default`. **Only the fields you pass are touched**, so
  changing a sort can't drop the filters — call it as often as you like while
  building something up.

Real app-building is iterative: create (or instantiate a template), then add
columns and configure views. Only drop to `create` in `sh` for structure these
tools can't express, and read `/creating-tables` first if you do.

## Adding and modifying rows

Rows are children of the table, instances of the table's `classtype`. Add
rows with ONE `sh` script: one JSON object per line into `create`.

```bash
create --class <row class> --parent <table> --json - <<'EOF'
{"name": "Acme Corp", "status": "Lead", "value": 50000}
{"name": "TechNova", "status": "Qualified"}
EOF
```

- Keys are the row-class shortnames from the schema line; select values are
  tag names. Never run one script per row.
- `createdAt` is added automatically (rows only appear in the table once it
  is set; it drives the default sort order).
- Edit a cell with `set ROW status=Done` (shortname + tag name work). For
  several rows, loop in one script:
  `query --class <row class> --parent <table> --where status=Lead | jq -r '.["@id"]' | while read row; do set "$row" status=Qualified; done`.
  If a column is missing, call `add_table_columns` once before the script.
  Each edit is saved at once; the person is shown it and can undo it.

To list rows use `query --class <row class> --parent <table>`, with
`--where status=Done` to filter (shortnames and tag names work) and
`| jq` to pick fields or count.
Keep in mind that a table might have a huge amount of rows, so it might not
always be preferable to load them all if you're looking for something.

## Gochas
