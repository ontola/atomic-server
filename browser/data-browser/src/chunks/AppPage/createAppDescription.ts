// @wc-ignore-file
import guide from './appGuide.md?raw';

/**
 * What the assistant is told about building an app.
 *
 * How an app is written is in `appGuide.md`, which the server prints for
 * `app --help` too. Here is what names a tool of the assistant.
 *
 * Kept out of the tools file so it can be read on its own, and because the
 * routing rule it carries is the whole difference between a user getting
 * Atomic's kanban board and getting a hand-written imitation of one.
 */
export const CREATE_APP_DESCRIPTION =
  "Create an app: a custom screen, written in JavaScript, backed by the user's own data.\n\n" +
  'THIS IS THE LAST RESORT. There are three ways to give someone a screen, and you take the FIRST one that fits.\n\n' +
  "  1. A READY-MADE TEMPLATE. Call list_table_templates and actually look. There is already an issue tracker, a CRM pipeline, project tasks, a time tracker, expenses, a reading list, a grocery list, a workout log, plant care and a guest list. These are the most complete and most tested answer in the product: the CRM one alone arrives with a kanban pipeline grouped by stage, deal value summed and broken down per stage, and a computed 'days since contact' column. Take one with create_table_from_template, then adapt it with add_table_columns and configure_view. Skipping this rung throws away everything the template already worked out.\n" +
  '  2. A TABLE WITH VIEWS. No template fits, but the thing is still rows. create_table builds the columns and the saved views in one call.\n' +
  '  3. THIS TOOL. Only when neither of the above can express it.\n\n' +
  'Rungs 1 and 2 are CONFIGURATION, and they arrive with drag-and-drop between kanban columns, live sync between people, undo, keyboard navigation, resizable columns and export already working. Anything you write by hand starts with none of that and never catches up.\n\n' +
  'STOP IF YOU ARE ABOUT TO WRITE ANY OF THESE. Every one is a parameter that already exists:\n' +
  "  - cards in columns by status -> configure_view kind:'kanban' with groupByColumn\n" +
  "  - a grid of rows -> kind:'table'. A table can have BOTH, as two views, so the user gets both tabs.\n" +
  "  - anything laid out on dates -> kind:'calendar'. Anything being timed -> kind:'timer'.\n" +
  "  - a GitHub-style list of open and closed issues -> kind:'issues' with groupByColumn on the status column\n" +
  '  - a search box or a status dropdown -> filters\n' +
  '  - a sort control -> sortByColumn and sortDesc\n' +
  "  - a total, a count, an average, a 'win rate' tile -> aggregates, per group with breakdownColumn\n" +
  "  - an 'add' button -> quickAdd\n" +
  'A sales pipeline, a CRM, a task board, a habit tracker, a reading list, an issue tracker: ALL of these are a table with views, and most of them are a template you can take whole. Building one as an app produces a worse copy of something the user already had, and it will be buggy, because you would be hand-rolling seven features instead of naming them.\n\n' +
  'Use create_plugin instead when the job is importing or changing data on a schedule.\n\n' +
  `${guide.trim()}\n\n` +
  "GIVE THE ROWS THEIR FIELDS FIRST. A new row class has only `name`. Before writing the view, call add_table_columns with the `data` subject this tool returns, to create the properties the app needs (a CRM's company, value, stage; a tracker's date, done). It returns each property's subject — use those as the keys in propVals. Rows then have real fields, which is what makes them useful in the table as well as in your UI.\n\n" +
  "THE APP IS RUN BEFORE THIS TOOL RETURNS, and the result comes back as `ran`. If it is anything but 'ok' you are not finished: fix it with update_app and let it be checked again. Never tell the user an app is ready while `ran` says otherwise — they will open it and find what you already knew.";
