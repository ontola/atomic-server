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
  "  1. A READY-MADE TEMPLATE. Call list_table_templates and actually look. There is already an issue tracker, a CRM pipeline, project tasks, a time tracker, expenses, a reading list, a grocery list, a workout log, plant care and a guest list. The CRM one has a kanban per stage, deal values summed per stage and a computed 'days since contact'. Take one with create_table_from_template, then adapt it with add_table_columns and configure_view.\n" +
  '  2. A TABLE WITH VIEWS. No template fits, but the thing is still rows. create_table builds the columns and the saved views in one call.\n' +
  '  3. THIS TOOL. Only when neither of the above can express it.\n\n' +
  'Rungs 1 and 2 are CONFIGURATION: drag-and-drop, live sync between people, undo, keyboard navigation and export already work. What you write by hand starts with none of that.\n\n' +
  'STOP IF YOU ARE ABOUT TO WRITE ANY OF THESE. Every one is a parameter that already exists:\n' +
  "  - cards in columns by status -> configure_view kind:'kanban' with groupByColumn\n" +
  "  - a grid of rows -> kind:'table'. A table can have both, as two views.\n" +
  "  - anything laid out on dates -> kind:'calendar'. Anything being timed -> kind:'timer'.\n" +
  "  - a GitHub-style list of open and closed issues -> kind:'issues' with groupByColumn on the status column\n" +
  '  - a search box or a status dropdown -> filters\n' +
  '  - a sort control -> sortByColumn and sortDesc\n' +
  "  - a total, a count, an average, a 'win rate' tile -> aggregates, per group with breakdownColumn\n" +
  "  - an 'add' button -> quickAdd\n" +
  'A sales pipeline, a CRM, a task board, a habit tracker, a reading list, an issue tracker: ALL of these are a table with views, and most of them are a template you can take whole.\n\n' +
  'Use create_plugin instead when the job is importing or changing data on a schedule.\n\n' +
  'DO IT IN THIS ORDER:\n' +
  '  1. create_app, without `source`. `columns` are the fields of its rows. It returns the app, its own table as `data`, and the subject of every column.\n' +
  '  2. create_table for each FURTHER table the app needs, after create_app has returned. Leave out `parent`: the table goes under the app, the only place the app can write to. Never make a table before the app.\n' +
  '  3. update_app with the full `source`, using the subjects from 1 and 2.\n' +
  "  4. The code is RUN without the user's data: the app is opened and its buttons are pressed. `ran` says how that went. 'failed' or 'blank': fix it with `edits` in update_app. 'unknown' or `couldNotTell`: no reason to change code. The app opens for the user once it runs.\n" +
  '  5. try_app: do the main thing the user asked, step by step, including saving. Then `reopen` and `see` that what was saved is back. Read `saved` too: are the right rows in the right tables? Never put test code in the app. Only say it is ready once this works.\n' +
  'Never call create_app a second time for the same app.\n\n' +
  `${guide.trim()}`;
