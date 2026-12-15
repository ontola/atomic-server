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
- **New task** (Cmd+K, More menu): the drive's table whose class has
  `task/v1/status` (preferring one with Assignees), else a new "Project
  tasks" table; adds the Assignees column when the class is writable.

## Known limits

- Chat messages and comments written since the chat log are entries of a
  ChatLog page (`page#key`), not resources, so they cannot carry assignees;
  only Message resources (older messages) and every other resource can.
- "me" resolves to the viewer's subject as spelled by their agent; a row that
  names them in the other scheme spelling (`atomic:` / `did:ad:`) is not
  matched by the table filter (My tasks queries both).
- Template view names ("Assigned to me") are stored data, not translated.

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
- [x] Flutter: My tasks (2026-12-15). A Home section (`HomeSection.tasks`,
  after Notifications) lists the open tasks from `atomic_lib::host::tasks`
  (`my_tasks`: the same `assignees` lookup per agent spelling, limit 1000,
  done ones left out, by due date then age), with status, where it is and a
  check that marks it done (`set_done`, the web's `setDone`). Due dates show
  as "Overdue", "Today" or a short date; the section has no group headings.
  Like Messages and Favorites the panel is left out while empty; the Home
  menu still opens its page with the empty text.
- [ ] Flutter: assignee picker.
- [ ] My tasks for drives not yet stored on this device (#2472).
