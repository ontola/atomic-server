# Tasks: assignees, My tasks, assignment notifications

Status: **Task views, private timers and onboarding, 2026-12-17.** Strategy:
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
- **My tasks** opens from the panel title or Cmd+K at `/app/my-tasks`.
  The caret folds the panel. Assignments open with a task bar above the
  resource so an assigned comment stays in its original context. On the
  task's own page the bar omits the duplicate title and description.
  All drives includes the drives in
  the switcher. The choice (`useTaskScope`, per device) also applies to the
  panel; without one it is this drive, or all drives in the Welcome drive.
  Enter adds a task to the active drive in either view.
  Open tasks use an empty circle and completed tasks a green check, as
  in Issues. The accent color marks the selected filter.
- **Task list** is an optional saved view for tables with the shared Status
  and Assignees properties. It uses the same checklist as My tasks, with
  the table's filtered rows and search. New tasks go into that table and
  are assigned to their creator. Each open group has a plus with an
  editable local date. Overdue suggests yesterday, Today uses today,
  This week suggests tomorrow, Later uses next Monday and No date
  leaves the date blank. My tasks and Task list remember the same New task
  setting per agent on this device. Table default preserves table defaults.
  No date clears them. Today, Tomorrow and Next week (7 days) follow the
  local calendar. Choosing a specific date or using a section's plus
  overrides the setting for one task.
- **The menu of a row** (`MyTasks/TaskMenu.tsx`): the three dots or a
  right-click anywhere on a row open the app's one resource menu for the task,
  led by the timer, Due date…, Reassign and View linked edits. It works on the
  task's own drive, so Move to Trash uses the Trash there. On a phone it
  replaces the buttons: only the clock of a running or paused timer stays, and
  a task without details is one line. A task that stands for a comment or
  checklist item has no Trash, Move, Share or Edit there: the comment or
  document would keep showing it as assigned.
- **Reassign** transfers your place on a writable task in one edit. Use
  the task's drive for the picker, preserve other assignees and leave
  status and due date alone. The regular Assign action adds a person.
- **Notifications** (`assigned` kind, `lib/src/notify.rs`): the notifier
  watches drives a local Inbox owner shares with someone. Each drive event of
  a commit carries its signer and the row's version vectors before and after,
  so the notifier compares the assignees at those two versions from the row's
  Loro history and tells whoever the commit added, naming the signer. No
  per-row state. Drives watched only for this skip every event that does not
  touch assignees. A replica (peer sync) carries no commit and is told by the
  node that took the commit. The signer never gets their own assignment
  notification. A desktop node's default agent can also sign as a person.
  The My tasks smoke test checks a handoff between two accounts, from
  cancelling the picker through opening the notification and reading it.
- **The Assign / Reassign window** (2026-12-24): up to six people to choose
  from are simply listed, recent ones first, without a search field or
  headings, and the first of them has focus so a phone does not open its
  keyboard. More than six get the search field, with five suggestions. The
  count leaves out who is assigned already and, for Reassign, yourself. "Invite
  someone else" at the end opens a field in the same window for an email
  address or Atomic ID (`Assign/InviteElsewhere.tsx`). With nobody to choose
  from that field is there at once. The layout is picked once the drive and its
  members' profiles have loaded or failed, because an app identity among them
  is not listed (`pickerView`).
- **Assign by email address** (2026-12-24): a whole address in that field, or
  in the search field when there is one, leads to a step that says who, what
  they can open and what not (`Assign/InviteByEmail.tsx`). Choosing the address
  sends nothing. With an atomic.place session the app mails the invite,
  otherwise it gives the link to send yourself. It never says whether an
  address has an account. In the search field people are listed first, but Enter
  on a whole address only picks someone whose name contains it: search is fuzzy
  and a pick assigns at once.
  - Access is as small as the drive allows (`useInviteTarget`): a server
    drive shares only the task (write, one use, 30 days). A drive no server
    hosts can only be shared whole, so the step warns about that. Your
    personal drive is never offered as a whole. Comments and checklist items
    are not offered either: share their page first. That includes the task
    resource an assigned one already has (`about` the page, without a class),
    since sharing only that assigns something whose page they cannot open.
  - `task/v1/invited` (JSON: `{ id, by, at, expires?, contact?, replaces? }[]`)
    marks an open invite. `id` is a hash of the token's signature, so anyone
    who reads the task can neither join with it nor see who was invited. The
    address is a Contact in the inviter's private drive, which only the
    inviter's app opens. It is a row of that drive's Contacts table (More >
    Contacts, `helpers/contactsTable.ts`). For a task in that same drive no address is stored,
    because people the drive is shared with could read it, so the inviter also
    sees just "Invited". The property is not copied with a task, not restored
    from an old version and not merged from a fork.
  - Someone who may read only the task cannot read its table, so completing
    it sets `task/v1/status` and `completed-at` but cannot move it in a table
    with its own status columns (`loadTaskWorkflow`).
  - Accepting claims it in one edit (`claimTaskInvite`): the entry goes, the
    person joins `assignees`, and for Reassign the inviter leaves. A server
    invite reads its task fresh. A joined peer drive looks the task up in the
    local database, also when it arrives after the join screen has closed
    (`watchInvitedTasks`).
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
- **Repeating** (2026-12-24): `task/v1/repeat` is the interval; how it counts
  is in the active `plan` event of `task/v1/routine-log`. Without `from` a
  check counts for its calendar period (a week is Monday to Sunday). With
  `from: 'last'` ("A week after the last time") the next deadline is the local
  day of the latest check or skip plus the interval, clamped to the end of a
  shorter month; until then the task is closed. The latest entry is looked for
  across plans, so switching a task that was just done keeps it done. Never
  done: due on the day the plan started. Missed intervals do not pile up,
  doing it early (from Check-ins) starts the interval again, and unchecking
  undoes the checks of the last day only. The goal is always one check, shared
  or per person, and `repeat-on` does not apply. No new property: older clients
  ignore `from` and show a calendar task. Same rules in
  `browser/lib/src/task-routines.ts` and `lib/src/host/tasks/routines.rs`.
  The Repeat column shows the interval only.
- **New task schedule** (2026-12-24): the new task form, the + beside a group
  and the Routines form use the picker of existing tasks (`DraftSchedule` on
  `TaskSchedule`). `scheduleValues` in `@tomic/lib` puts the date or the repeat
  and its plan event in the first save. Today, Tomorrow and Next week are
  remembered per agent; a specific date or a repeat is for one task. With
  nothing chosen the table's own default applies, which the picker does not
  show.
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
- **`/assign` in documents** (2026-12-15): the slash menu's Assign (or
  Cmd/Ctrl+J on a line, stopped before the resource menu's document
  listener) makes the line a checklist item and opens the Assign dialog
  (`openAssignDialog` with the document's `assignDocItem` as what a pick
  does), the same people picker as any resource and a comment.
  Like a comment, the item gets a classless task resource, a child of the
  document, `about` the document. The item holds two node attributes
  (`AssignableTaskItem`, stored by loro-prosemirror next to `checked`):
  `itemId`, a random id given on /assign, which the picker follows while it
  is open, and `task`, the task subject. The task's DID is minted before it
  is saved, so the item points at it and the document is saved first; the
  notifier then finds the item by `task` and quotes it. One task has one
  item: Enter does not keep either attribute (`keepOnSplit: false`), and
  pasted or dropped content keeps `task` only when it moves the item in
  this editor (a drag that moves it, or a paste of an item this editor cut
  that is no longer in the document). A copy, a second paste of one cut, or
  content from another document is a new item. A chip (`DocTaskChip`, a
  widget decoration keyed by task) at the end of the item's first line
  shows the assignee (pressing it opens the Assign dialog, which adds
  someone), the due date (`DueDateChip`), a cross that removes the
  assignment and a button to the task's own page (`ResourcePageDefault`
  with `useItemTask`: the item's text as title, `TaskFields`, and a "Part of"
  link that opens the document at the item).
  **Removing and undo** (2026-12-26, `DocTasks/assignment.ts`): the cross
  clears the attribute as its own undo step and moves the task to the Trash,
  named after the item. Undo and redo of that step restore or trash the task
  (`followUndo` in the plugin, `followDocItem`). This also holds for undo of
  the assignment itself. Someone who may write the document but not the
  drive has no Trash: the task is deleted, and undo says it is gone.
  Each step is saved on this device first (`DOC_TASK_SAVE`), document and
  task together, and a step that a later undo or redo replaced is skipped.
  An undo cut off by leaving the page is remembered on the device
  (`isRestoringDocTask`) and finished when the item appears (`DocTaskChip`).
  A task put in the Trash another way stays there.
  **Done both ways**: the task's done state is the truth. A local checkbox
  change of an assigned item (`docTasks` plugin, `appendTransaction`,
  skipping remote Loro imports) calls `setDone`; the chip, in every open
  editor that may write, checks or unchecks the item when the task's done
  state changes or first loads and differs (marked so it is not sent back).
  So My tasks' Mark done shows in the document live, or the next time a
  writer opens it. My tasks shows the item's first line and "Document ·
  <title> · <drive>" and opens the document scrolled to the item,
  highlighted (`focusItem`, the same store as an opened comment). The notification is about the document,
  with the task as `notificationSource` and the item's text as body:
  "{who} assigned you something in {doc}" (nl "{who} heeft je iets
  toegewezen in {doc}"). Chosen over a task per item inside the document's
  Loro state, which My tasks, the picker, Mark done and the notifier could
  not see.
- **Subtasks** (2026-12-24): an ordinary resource, `parent` the task and
  `isA` the task's own row class (`isSubtask` in `@tomic/lib`, `shares_class`
  in `host::tasks`), so no new property or class. It starts with only a name:
  none of the table's defaults. Other children of a task (comment tasks, chat
  logs, files) don't have that class. A table asks for rows whose parent is
  the table, so a subtask is never a row or card. Order is `sortOrder`, then
  the creation date.
  - One level: a subtask's page offers no "Add subtask".
  - Ticking them all does not close the task, and closing the task writes
    nothing to them. An open subtask of a closed (or this period skipped) task
    is left out of My tasks altogether, also of Done and All: it is no work
    and it isn't done. Reopening the task brings it back.
  - Under a repeating task a tick counts for the round it was made in
    (`tickedThisRound`, `ticked_this_round`): from the start of the period or
    the last check-in that counts, whichever is later. While the task is done
    the previous boundary applies, so the ticks of that round stay visible.
    Under `from: 'last'` a round starts on the day the task opened again, or
    after the previous time when it was done before that day; a skip counts as
    a time. A tick made while it was still closed belongs to the round before.
    With a goal per person, each person's own times count.
    Nothing is written to reset, and ticking a stale one stamps it again.
    A subtask with a repeat of its own follows its own schedule.
  - A goal each person meets on their own offers none. Ones that were there
    before the goal became personal stay visible.
  - `useSubtasks` is one local query per task on a drive this device holds,
    and never asks a server for an unhosted drive. On a drive that is not
    synced here it can cost one server request per listed task.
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

- Document items: a client from before assignable items opens such a
  document fine (unknown attributes are dropped from its view, kept in the
  Loro state when it types, also in the item), but when it changes the
  item's own attributes (checks it), loro-prosemirror writes them as its
  schema has them and the `itemId` and `task` link is lost: the task and My
  tasks keep working, the chip is gone. Tested in
  `assignableTaskItemLoro.test.ts`. Undo of a checkbox change is a
  remote-style import and does not move the task (the chip puts the item
  back on next open).
- Deleting an assigned item, or its document, leaves its task; so does
  cutting it from one document and pasting it into another. A duplicated
  document points at the same tasks. Enter at the very start of an
  assigned item leaves the assignment on the (empty) first half. The due
  date is picked with the date chip, not typed as a word as in the chat
  composer.
- Doc @mention notifications (2026-12-15, see `planning/notifications.md`):
  a mention on an assigned item is only `assigned` for its assignees (when
  the notifier sees the document before the task, the mention waits for
  the task, `Queued::item`). Typed in one commit and assigned in a later
  one, it is told twice (`mention`, then `assigned`).
- "This week" is Monday to Sunday.
- The drive name in a My tasks row comes from the row's `drive` property
  (`driveOfSubject` per row looped).
- An emailed assignment: an invite link cannot be revoked. Cancel only stops
  it from assigning the task; the link gives access until it expires. Someone
  who already had access is assigned without using up the one use. On a drive
  no server hosts anyone with the link can join, the first one to open it gets
  the task, and two who claim it while apart are both assigned. When its task
  arrives more than 3 seconds after joining, the drive opens instead of the
  task. The Contact stays in the inviter's drive after acceptance, as with the
  Share dialog. The Assignees column of a table does not show open invites.
- `docs-screenshots/setup.ts` still writes the legacy `assignee`.
- `pnpm clean-translations` fails parsing
  `chunks/PluginRuns/syncablePlatform.test.ts` (also on `develop`); move it
  aside while settling.

## For agents

The agent shell has `tasks`, `finish` and `reopen` on `host::tasks`; see "Tasks"
in [`agent-shell.md`](./agent-shell.md). `host/tasks/list.rs` lists tasks over
several drives for one reader, whoever they are assigned to; `my_tasks` stays
the list of one person.

## Follow-ups

- [x] Playwright coverage for My tasks and New task in `my-tasks.spec.ts`.
- [ ] Due-date reminders (`due` kind).
- [ ] Assignment notifications for drives no server hosts.
- [x] Flutter: My tasks (2026-12-15, brought level with the web sidebar
  2026-12-22). The Home section (`HomeSection.tasks`, after Notifications)
  works as the web's TasksPanel: the timed task pinned on top with its clock,
  then at most three open tasks from `atomic_lib::host::tasks` (`my_tasks`),
  each with a check that marks it done and a play/pause button. Folded, the
  heading keeps the running clock and its pause. The panel stays when nothing
  is assigned. Its title and "Show all" open the web page `/app/my-tasks`,
  which tells the home whether to list this drive or all (`taskScope`, kept in
  the app's preferences), and a task opens in the web
  view with the task passed along, for the task bar; there is no native full
  list or due date label any more. Play without a Task time table opens the
  task's page, whose own Play makes the table.
- [x] Flutter: subtasks (2026-12-24). The count is in the task's detail line
  (`taskDetails`), after the drive and the project, with the web's icon to keep it apart from
  a routine's own `1/2`. It unfolds them in place (`SubtaskUnfold`, a 44 px
  target over the row), to tick, reopen, open or add one. A third button would
  leave about 20 characters of a title at 360 px. Only a desktop sidebar, which
  has no detail line, has a chevron. A swipe puts off the task, not from one of
  its subtasks; a subtask assigned to you is a row of its own and is snoozed or
  skipped by itself.
  A goal each person meets on their own refuses a new one (`add_subtask`), but
  the rows don't tell, so the field still shows there.
- [x] Watch: subtasks (2026-12-24). The count is in the list row, and the task's
  screen has them between the title and the buttons, to tick or reopen
  (`reopen` in `host::tasks`, also offline). Not in the tile, and none can be
  added. See `flutter/wear/README.md`. Not tried on a real watch yet.
- [x] Flutter: reassigning from the home's task rows, with the web's
  Reassign dialog on the transparent page of the resource menu
  (`showResourceMenu(reassign: true)`, `EmbedMenu`). No native people picker.
- [ ] My tasks for drives not yet stored on this device (#2472).

## Personal task timers

Start from an assignment in My tasks or its compact sidebar panel. Both
surfaces show the same current task and clock. Pause ends that work interval;
Resume creates a new interval. Starting another task closes the previous
interval. The sidebar pins the current task above at most three assignments.
Folding the panel moves the running clock into its heading. In short windows
the panel pages move into More, leaving the drive tree scrollable.

The first use creates an ordinary **Task time** table from the Time tracker
template on the acting identity's unshared private drive. Each interval is a
normal row with work/v1 start, end and project fields. The task relation
points at the assignment. Project defaults to the source drive. The report
totals completed intervals by project or task. Existing billing metadata is
left alone. Time stays in the personal drive even for a shared assignment.

Play and Resume link edits to existing items in the same hosted drive.
The tab that started the interval remembers its ID through a reload. Synced
timers from other devices show time only. Pause, completion and switching
stop the previous link before writing to the time log. A viewer needs
access to both the task and the edited item to see a link in Task activity.

New accounts practice in the Welcome drive's document, "Start here". Each
practice task is an assigned checklist item of it, so it is in My tasks too,
and pressing its words opens what it is about. The document has the local ID
`atomic.welcome.tasks.v1`; in accounts from before that, a Tasks table in the
Welcome drive has it, which keeps working. Automatic progress stops if the
drive or document is shared. Existing accounts can opt into a personal practice
board. The document lesson completes on a local edit of the text; checking an
item is not one. The timer, completion and installation lessons are done in the
task bar above the document (or board). On a phone, Get started opens the menu
first.

The Flutter app has the web page make the same tasks: with the Welcome drive
(`embed/welcomeCall.ts`), or for an existing account on request
(`atomicEmbed.startOnboarding()`). `lib/src/host/onboarding.rs` checks off what
happened in the app; the document lesson is checked off by the page
(`embed/EditLesson.tsx`). Not automatic there: `save` and `desktop`.

The current timer is the newest row of that table: running while it has no
end. Every device reads it from the synced table; the Flutter home does so
through `AssistantApi.taskTimer`, `startTaskTimer` and `pauseTaskTimer`. Starting a task first ends the open interval, so there is at most one.
Two devices that start at the same moment can still each close the old
interval and open one; the older open row has no end, so it can only be
corrected in the table. Finished intervals can also be corrected under Time
spent in My tasks (`MyTasks/TimeSpent.tsx`). They may overlap, but that page refuses one that ends after the start of a running timer: the row
with the newest start is the timer, so it would be lost. There are no
per-tick writes, invoices or team permissions for time logs.

## Table workflow roles

A table writer picks, from a Board column's menu, which option of the grouped
select property means Todo, Doing and Done. They are stored on the table as
ordinary typed properties: `task/v1/status-property` and `todo-status`,
`doing-status` and `done-status` (atomicURL), so they hold the property's and
tags' subjects, not column titles. Until all three roles are set the table has
no workflow. The canonical `task/v1/status` already has these meanings and is
never mapped.

For a custom workflow, `completed-at` is the cross-client completion signal.
Dragging a card into Done stamps it. Moving it out clears it in the same edit.
The checkbox also moves the card, and starting work moves a single Todo to
Doing when the user may edit the row. Column names alone have no effect.

### DocFeed pilot boundary

A private Task time table is the first slice, not a team timesheet. To add
team reporting, choose the approved report readers and a dedicated private
hours drive first. A synthetic test should prove each person can edit their
own table while report readers can only read the agreed records and regular
task viewers see no time data. Do not copy private history or infer a shared
project from the destination drive. The report combines one closed week across
those identities, grouping by person, source project/drive and task, with
billable time separate. Explicitly flag overlapping intervals for review.
Clockify import needs provider-qualified source IDs for idempotency, and an
agreed project/person mapping. Compare one closed week before changing the
system of record.
