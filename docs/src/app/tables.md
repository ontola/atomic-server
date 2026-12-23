# Tables

A spreadsheet lets you type anything in any cell.
That is fast, until one cell says "tomorrow" in a column of dates.

A table in atomic.place has *types*.
Each column has a datatype, so a number column cannot contain text.
Every row is a resource of its own, so you can link to it, comment on it and share it.

![A table sorted by due date, with totals per status below it](../assets/app/tables.png)

## Getting started

Press *+* and choose *Table*.
Give it a name, and optionally pick a template in the *Start from* list (an issue tracker, project tasks, a time tracker, expenses, a CRM and more).
For a blank table, give the table a title and choose a name for one row. The row name becomes the name of its class.
A template creates views named after it, for example *Board*, *Schedule* and *All tasks* for *Project tasks*.
You can also base the table on a class that already exists.

If saving a blank table fails, keep the dialog open and choose **Create** again. The retry uses the same draft and any row class already saved by that attempt.

Classes and columns created this way are added to the default ontology of the drive, so you can use them elsewhere.

## Working in a table

- **Rearrange and resize** columns by dragging.
- **Sort** by clicking a column header, and an arrow shows the sort order.
- **Filter** with the filter button, or search with *Find rows…*.
- **Summaries** per group, such as *Per Status*, show below the table. A row that lists several values, such as two tags, counts in the group of each, so the groups can add up to more than the total. The bars of a dashboard chart work the same way.
- **Navigate with the keyboard**, like in a spreadsheet.
- **Copy and paste** many cells at once, also between tables and from other spreadsheet apps.
- **Export to CSV** with the export button.
- **Computed columns** work out a value from other columns with a formula. See [Formulas](#formulas).

## Formulas

Some values should never be typed: how long a task took, how many days since you last called someone, an amount at an hourly rate.
Typed by hand they go stale the moment something changes.
A *computed column* works the value out from the other columns of the row, every time you look, so it is always current.
It stores nothing, so it never needs updating.

### Adding a computed column

Press *+* in the column headers and choose *Computed*.
Give the column a name and type a formula, or click one of the examples (*Live duration*, *Days since*, *Total* and more) and adjust it.
The dialog lists the columns you can use and tells you what is wrong while you type.
A computed column belongs to the view it is added to.

### Naming columns

A formula names a column by its name in lowercase, with anything that is not a letter or a digit turned into `_`.
*Last watered* is `last_watered`, *Unit price* is `unit_price`.
When two columns end up with the same name, the second gets `_2`.
A formula reads numbers, dates, dates with a time, and checkboxes.

### What you can write

- Numbers and `+ - * / %`, comparisons `< <= > >= == !=`, `&&` (and), `||` (or), `!` (not) and parentheses.
- `now()`: the current time.
- `coalesce(a, b)`: the first one that has a value, such as `coalesce(end, now()) - start` for a timer that may still be running.
- `days(span)`: whole days in a span of time, such as `days(now() - last_contact)`.
- `addDays(date, n)`: a date moved by n days, such as `addDays(last_done, every_days)` for the next time something is due.
- `daysUntilAnniversary(date)`: days until a birthday or other yearly date comes round again, 0 when it is today.
- `min(a, b)`, `max(a, b)`, `if(test, a, b)`, and rounding with `math::floor(x)`, `math::ceil(x)` and `math::round(x)`.

A comparison gives a yes or no, shown as a check mark: `daysUntilAnniversary(birthday) <= 14` marks the birthdays in the next two weeks.

### Reading through a link

A *Relation* column links a row to a row of another table, such as a time entry to its project.
Write a dot to read a column of that linked row: `project.rate` is the *Rate* of the entry's project, so `hours * project.rate` is what the entry is worth.
Dots can go up to three links deep (`project.client.discount`).
The dialog lists the columns one link away, for relation columns that say which table they link to.

When the linked row changes, the cell changes with it.
A link that is empty, a column that links to more than one row, or a row you cannot see gives an empty value.
Reading through links only reaches rows your device already has; it never asks another drive.

### Using another computed column

A formula can use another computed column of the same view, by its name, so you can build a value in steps: *Line total* is `quantity * price`, and *With VAT* is `line_total * 1.21`.
A column cannot use itself, also not through other columns; the dialog says which loop it found.

### Filters and totals

A computed column can be filtered and totalled like a stored one, also when it reads through a link or uses another computed column.
Filter a yes/no column on *equals 1*.
A *sum* of a yes/no column counts the rows where it holds.

### Things to know

- A row that misses a value the formula needs gets an empty cell, and is left out of totals and filters. Write `coalesce(column, 0.0)` to count a missing value as zero.
- Whole numbers stay whole: `1 / 2` is `0`. Write `1.0 / 2` for `0.5`.
- Inside a function, mixing whole and decimal numbers can fail: write `max(x, 3.0)` rather than `max(x, 3)` when x may be a decimal.
- Dates are counted in milliseconds. Use `days(..)` to get whole days.
- A total or filter over a column that reads through a link is worked out again when the rows of the table change, not when only the linked row changes.

## Views

The same rows can be shown in different ways.
Use the *+* tab next to the table tab (*Add a view*) to add one, next to the default *Table*:

- **Kanban**: cards grouped by a select column, such as *Status*. Drag a card to change it.
- **Calendar**: rows placed on a date column, including repeating events.
- **Timer**: start and stop a clock per row, for tracking time.
- **Dashboard**: numbers, charts and buttons computed from the table.
- **Issues**: a list with status, made for trackers.

![A Kanban view grouped by status](../assets/app/kanban.png)

A view only changes how rows are shown.
Deleting a view never deletes rows.
An [app](apps.md) can also add a view to a table.

## What is special about it

The data is stored on your device, so the table is fast and works offline.
Rows, columns and views are all part of your drive, and sync like everything else.
