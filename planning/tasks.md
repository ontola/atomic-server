# Tasks: assignees, My tasks, assignment notifications

Status: **Phase 1 built, 2026-12-10 (not yet merged).** Strategy accepted by the owner on
2026-12-10: [Atomic tasks strategy](https://claude.ai/artifact/Qkhcks96vc1GQqGNvaNHvV).

## Goal

Atomic does not get a project-management module. A task is a role any table
row plays through the shared `task/v1` vocabulary (`lib/defaults/tasks.json`,
`browser/lib/src/task-schema.ts`): status, body, assignees, due date. Phase 1
makes "whose task is this" real, so a person can see their own work across
drives and hear when something is assigned to them.

## Decisions

- **Assignees are Agents.** `task/v1/assignees` is a ResourceArray with
  classtype Agent. People and AI agents are the same kind of assignee
  (`did:ad:agent:…`). The free-text `task/v1/assignee` stays readable and is
  marked legacy in its description; nothing rewrites existing values.
- **No migration lens.** A lens maps one property onto another without
  changing signed data, but a free-text label ("Sanne") does not name an
  Agent, so there is nothing to map. Tables made before phase 1 keep their
  text column; a person can add an Assignees column next to it.
- **Templates use `assignees`.** "Project tasks" and "Issue tracker" get an
  Assignees column. A template column with `type: 'relation'` and a shared
  `propertySubject` accepts a ResourceArray property, so the spec vocabulary
  (and the assistant's tool schema) gets no new column type.
- **Picker.** The existing relation picker (`MultiRelationCell`,
  `useResourceSearch`) already lists the drive's members when the column's
  class is Agent. Phase 1 adds the current agent and drops the public agent,
  with search as the fallback.
- **My tasks** is one fixed entry next to the Inbox bell in the sidebar's
  bottom row, and a page at `/app/my-tasks`. It asks the local database
  (`store.queryLocalDb`, no drive scope) for rows whose `assignees` contain
  the current agent, so it covers every drive stored on this device and says
  so. Without a local database it falls back to the open drive's collection.
  Rows reuse `IssueRow` (title link, status pill, tick Done).
- **Notifications on the server.** `lib/src/notify.rs` gets an `assigned`
  kind. The notifier watches drives that a local Inbox owner shares with
  someone else, keeps the last assignees it saw per resource, and tells each
  newly added agent (not the one who made the change). Not batched: due on
  the next tick. `mutedNotificationKinds` (`assigned`) and the e-mail
  frequency apply as for the other kinds.
- **New task** is an app menu item (Cmd+K, the More menu): it finds the
  drive's table whose row class uses `task/v1/status`, or builds one from the
  "Project tasks" template, adds a row assigned to me and opens it.

## Checklist

- [x] `task/v1/assignees` in `tasks.json` and `taskSchema`; legacy note on `assignee`
- [x] Templates use `assignees`; relation columns accept a shared ResourceArray property
- [x] Picker offers me and the drive members, not the public agent
- [x] My tasks: grouping (Overdue, Today, This week, Later, No date), page, route, sidebar entry
- [x] Notifier `assigned` kind, with Rust tests
- [x] New task action
- [x] Tests, lint, translations, CHANGELOG, screenshots
- [ ] Playwright spec for My tasks and New task (not written in phase 1)

## Cost of the cross-drive query

Measured in a dev build (Chromium, OPFS, one device): `queryLocalDb` for
`assignees = me`, no drive scope, one query per agent spelling (`did:ad:`
and the legacy `atomic:`).

| rows in DB | assigned to me | query time (5 runs, ms)  |
| ---------- | -------------- | ------------------------ |
| 5          | 5              | 7 to 10                  |
| 300        | 151            | 10.2, 6.9, 6.9, 6.9, 7.5 |

Cheap enough to run on every page open; the cost is in loading the found
rows (`useResources`), not in the query. The limit is 1000 rows per
spelling. Creating 300 rows through the UI store took 42 s, which is the
write path, not this query.

## Notes and known limits

- "This week" runs from Monday through Sunday, so on a Sunday it holds only
  that day after Today.
- The drive name in a My tasks row comes from the row's stamped `drive`
  property, not `store.driveOfSubject`: resolving the drive per row caused a
  render loop.
- The notifier compares current assignees with the list it stored on its
  last round, so someone taken off and put back within one round is not told
  again.
- Owner rule: the notifier only writes into Inboxes of agents this server
  treats as owners (single-writer private drive), and only for drives it
  stores that such an owner shares with someone else.
- `docs-screenshots/setup.ts` still writes the legacy `assignee`.
- The sidebar's extra My tasks icon leaves less room for the account name,
  which truncates sooner.
- `pnpm clean-translations` fails on a parse error in
  `data-browser/src/chunks/PluginRuns/syncablePlatform.test.ts` (also on
  `develop`); the catalogs were settled with that file moved aside.

## Follow-ups

- Due-date reminders (`due` kind, a day before).
- Assignment notifications for drives no server hosts: the server only
  delivers to Inboxes it hosts, and only sees drives it stores.
- Flutter: assignee picker and My tasks.
- My tasks for drives not yet stored on this device (other drives load
  lazily, #2472).
