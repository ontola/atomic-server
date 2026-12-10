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
- **New task** (Cmd+K, More menu): the drive's table whose class has
  `task/v1/status` (preferring one with Assignees), else a new "Project
  tasks" table; adds the Assignees column when the class is writable.

## Known limits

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
