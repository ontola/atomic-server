# Tasks: assignees, My tasks, assignment notifications

Status: **Phase 1 built, 2026-12-10 (not yet merged).** Strategy:
[Atomic tasks strategy](https://claude.ai/artifact/Qkhcks96vc1GQqGNvaNHvV).
A task is a role any table row plays through the shared `task/v1` vocabulary
(`lib/defaults/tasks.json`, `browser/lib/src/task-schema.ts`); Atomic gets no
project-management module.

## Decisions

- **Assignees are Agents.** `task/v1/assignees` is a ResourceArray of Agents,
  people and AI agents alike. The free-text `task/v1/assignee` stays readable,
  marked legacy; nothing rewrites it and there is no lens (a name does not
  name an Agent).
- **Templates** ("Project tasks", "Issue tracker") get an Assignees relation
  column on the shared property; no new column type.
- **Picker**: the relation picker lists me and the drive's members, not the
  public agent; search is the fallback.
- **My tasks**: an icon next to the Inbox bell and a Cmd+K item, page at
  `/app/my-tasks`. One `queryLocalDb` lookup per agent spelling, no drive
  scope, so it covers every drive on this device (7 to 10 ms for 300 rows);
  without a local database, the open drive's collection.
- **Notifications** (`assigned` kind, `lib/src/notify.rs`): the notifier
  watches drives a local Inbox owner shares with someone. Each drive event of
  a commit carries its signer and the row's version vectors before and after,
  so the notifier compares the assignees at those two versions from the row's
  Loro history and tells whoever the commit added, naming the signer. No
  per-row state. Drives watched only for this skip every event that does not
  touch assignees. A replica (peer sync) carries no commit and is told by the
  node that took the commit.
- **Any resource is assignable** (2026-12-11): "Assign…", "Assign to me" and
  "Mark done" / "Reopen" are resource actions (context menu, Cmd+J), for any
  class you may write except conversations and properties. The picker is the
  Assignees field's (`useAgentOptions` through `SearchBox`), in a dialog
  opened through `assignDialogState`.
- **Done**: a status decides when there is one (Done or not); without a
  status, `task/v1/completed-at` (timestamp) marks it done (`isResourceDone`).
  A local `set`/`remove` of `task/v1/status` stamps `completed-at` when Done
  and clears it otherwise, so it is informational for tasks; a stale stamp
  (old client, concurrent edit) never hides a reopened task. The server never
  stamps. `setDone` (My tasks,
  Mark done) sets it and moves a task status along (Done, Todo on reopen).
- **"Assigned to me"**: the filter marker `did:ad:agent:me` (`ME_VALUE`; a bare
  `me` on `task/v1/assignees` from older views) on an Agent column is resolved to
  the viewer when the query is compiled (`splitFilters`), so a view is per
  viewer. The task templates ship an "Assigned to me" table view next to
  Board; existing tables are untouched.
- **Comments** (2026-12-15): a chat log entry (`page#key`) is not a
  resource and is not indexed, so it cannot hold assignees itself. Assigning
  one (the message's More menu: Assign…, Assign to me) makes a classless
  task resource, a child of the page, `about` the entry id, holding
  `task/v1/assignees` (and later `completed-at`); the entry points back with
  its `task` field (`assignEntry`, `helpers/tasks/commentTask.ts`). The
  picker, Mark done, My tasks and the `assigned` notification are #2870's,
  unchanged; My tasks shows the entry's text and opens the comments at it,
  and the notifier names the comment (`about` the commented item,
  `notificationSource` the entry id, the message as body), so it opens like
  a mention. Old Message resources in a thread get the same menu on
  themselves. Chosen over task fields inside the entry, which would need an
  entry index for My tasks and entry-aware versions of the picker, Mark
  done, the task rows and the notifier.
- **`/assign` in the composer** (2026-12-15): `/assign @Michiel tomorrow
  can you check?` sends the message as an assignment. The text keeps what
  was typed; chips above the input show the assignees (the picked mentions
  right after `/assign`) and the due date (one plain date phrase right after
  them: today, tomorrow, a weekday's next occurrence, `20 dec`, `20-12`,
  English and Dutch, `helpers/dates/dueWords.ts`, the local civil day). The
  date chip opens the native date input; Escape or the cross cancels.
  Cmd/Ctrl+J in the composer inserts `/assign @` instead of opening the
  resource menu, and typing `/as` offers the command. On send the command
  and the date word leave the text, the mentions stay. One send, one
  notification: `appendToChatLog`'s `prepareEntry` saves the task first
  (`saveEntryTask`, child of the page, or of the chat while the page is new)
  and writes its `task` link into the entry in the same commit as the
  message, and `handle_mentions` skips the agents the linked task assigns.
  Chosen over deduping queued notifications, which fails when the mention
  and the assignment are seen in different rounds. An assigned comment shows
  "Due 16 Dec" next to its assignees; the chip edits `task/v1/due-date`.
- **New task** (Cmd+K, More menu): the drive's table whose class has
  `task/v1/status` (preferring one with Assignees), else a new "Project
  tasks" table; adds the Assignees column when the class is writable.

## Known limits

- A comment's task can drift from the comment: the entry's `task` link is
  written with the whole entry, so an edit by its author that races the
  first assignment can drop the link (the task, and My tasks, keep working;
  the comment no longer shows its assignees). Deleting the comment leaves its
  task.
- Only a writer of the chat log page can assign a comment (the server lets
  others change only their own entries), as `canAssign` needs write rights
  for any resource.
- "me" resolves to the viewer's subject as spelled by their agent; a row that
  names them in the other scheme spelling (`atomic:` / `did:ad:`) is not
  matched by the table filter (My tasks queries both).
- Template view names ("Assigned to me") are stored data, not translated.
- `/assign` takes only mentions picked from the list, right after the
  command; a typed `@name` or a date later in the text stays plain text.
  "next monday" or "in 3 days" are not read.
- If saving the task fails (no write rights on the chat), the message is
  still sent, with ordinary mention notifications, and the error is shown.

- "This week" is Monday to Sunday.
- The drive name in a My tasks row comes from the row's `drive` property
  (`driveOfSubject` per row looped).
- `docs-screenshots/setup.ts` still writes the legacy `assignee`.
- `pnpm clean-translations` fails parsing
  `chunks/PluginRuns/syncablePlatform.test.ts` (also on `develop`); move it
  aside while settling.

## Follow-ups

- [ ] Playwright spec for My tasks and New task.
- [ ] Due-date reminders (`due` kind).
- [ ] Assignment notifications for drives no server hosts.
- [ ] Flutter: assignee picker and My tasks.
- [ ] My tasks for drives not yet stored on this device (#2472).
