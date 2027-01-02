`GettingStartedFlow.test.tsx` covers a delayed account response, retry and an unreadable hosted drive. `ConnectDeviceStep.test.tsx` covers the automatic Cloud Vault restore (once, the missing drive first, asking between several backups, a failure, skipping, and waiting for the server of a hosted drive), explicit peer discovery and distinct states for failed checks and transfers. `desktop-hosted-sign-in.spec.ts` signs into a simulated empty desktop, delays account login past a local miss and tests retry after a service outage. It runs with desktop drive routing and requires the hosted child to appear without peer discovery, a Vault import, a new drive or a persisted server switch.

Sync status while drives are fetched. `AccountMenu.test.tsx` covers that the sync button spins during a restore on an origin without a node, that it opens Sync, and that another identity's transfers never show. `SyncActivity.test.tsx` covers the counts, no made-up percentage, a failure with its retry, and the notice about another tab. `syncStatus.test.tsx` covers offline against no server at all, `SyncStatusLink.test.tsx` that every place shows the same icon, words and link, `DriveSwitcher.test.tsx` and `DrivePage.test.tsx` that the drive menu and the drive page use it, and `vaultAutoBackup.test.ts` the plan, progress, failures and the automatic retry once the database is free. `client-db-handoff.test.ts` covers a database that is busy with a long import (not taken over), one that hangs, and the blocked state. Checked once by hand in Chromium, not in a spec: a sign-in with five vault drives and failing downloads, and a second tab whose main thread hangs. Not covered: Firefox on Android, and listed drives whose restore was cut off by closing the app (they are fetched when opened).

Account state. `useAccountState.test.tsx` covers the one answer behind the sidebar, the profile and the Sync page: a session, a known account without one, a service that does not answer, no account, and that two readers never differ. `AccountMenu.test.tsx` and `SyncProviderAccount.test.tsx` cover what each state shows. `SaveWorkDialog.test.tsx` covers signing in: the identity in use is tried first and accepted, unknown to the service (no secret field) or not checked, another secret, and the collapsed Advanced part. `account-state.spec.ts` runs the first two in a browser against a mocked account service, and `sync-devices.spec.ts` the sign-in from another origin. Signing out: `signOut.test.ts` covers when an identity counts as backed up, `useSignOutGuard.test.tsx` the question for a guest and for an account without a backup, and `account-state.spec.ts` that question in the settings and on `/app/sign-out`. Not covered: the same flow in the desktop app, and against the real service.

A drive that is still being fetched. `DriveLoading.test.tsx` covers when an empty list proves an empty drive, `useSidebarChildren.test.tsx` that the list asks again when the server connects, and `desktop-cloud-drive.spec.ts` a desktop whose node answers late: it waits, never offers the empty-drive starters, and then shows the items. Not covered: a real desktop restart, and a browser with a local database that misses the items.

Search while typing. `prefix_scans_match_exhaustive_postings` compares the
optimized index to a full scan. Scope tests cover unrelated roots and
unindexed ancestors. Database tests check buffered reads, snapshot parity,
permission filtering and full document fetch counts. `useServerSearch.test.tsx`
checks immediate queries for redundant renders. `rankSearchHits.test.ts`
checks which rows can reuse a matching title instead of reading the body.

Full-page team chat. `chat-log.spec.ts` checks the message viewport against
the title and composer at desktop and mobile widths and scrolls to both
ends to check that the first and last messages clear the faded edges.

Assigning people. `recentPeople.test.ts` covers membership, account and
drive boundaries. `comment-assign.spec.ts` checks that the next assignment
offers the last successful pick once. `doc-assign.spec.ts` and
`table-row-comments.spec.ts` check initial focus. `doc-assign.spec.ts` also
opens an item's task and undoes a removal; `slashMenuKeys.test.ts` and
`assignment.test.ts` cover Enter in the menus and undo with a real Loro doc. `my-tasks.spec.ts`
checks keyboard selection in the task's drive and notification delivery.

Tasks in search. `lib/src/host/tasks.rs` covers the state and details of a
task in a host row (also a routine and a class that is not on the device), the
bridge's `assistant/tests.rs` that recents and hits carry them,
`search_task_rows_test.dart` the Flutter rows, no identifiers and reading a
stale state again. `useTaskDetails.test.tsx` covers the web line and
`search.spec.ts` the search page and Cmd+K.

The Assign window. `AssigneePicker.test.tsx` covers the plain list up to six
people, the search field from seven, the field for someone else, nobody to
choose from, waiting for profiles, initial focus and arrow keys. No end-to-end
test has more than six people in a drive.

Assigning by email address. `AssigneePicker.test.tsx` covers a typed address,
people listed first, Enter and the reasons it is not offered.
`useInviteTarget.test.tsx` covers what gets shared per kind of drive, and that
the task of a comment or checklist item is not.
`InviteByEmail.test.tsx` covers the wording, that nothing happens before the
button, a failed mail or save, and that neither the address nor the token is on
the task. `inviteTask.test.ts` covers the stored entry and claiming it.
`done.test.ts` covers completing a task whose table you may not read.
`assign-by-email.spec.ts` covers the whole flow without an account: an invited
person who can read only the task, a used-up link, someone who was already a
member, Reassign, a cancelled invite, and joining a drive no server hosts over
WebRTC. The mail is tested in atomic-saas. Not covered: a real mail end to end,
and two people claiming one invite while apart.

The Contacts table. `contactsTable.test.ts` covers making it once, filing new
invites, moving older ones (all pages, twice, a second table, one that fails,
Trash and own folders left alone), a trashed table and the pending invite query
after a move. `useVisibleChildSubjects.test.tsx` and `lists.rs` cover hiding an
invite under the drive, but not one in a folder or a Contact made by hand. `assign-by-email.spec.ts` covers
the sidebar, More > Contacts, editing, adding and trashing a row and the Share
dialog, on a hosted personal drive and on one no server hosts. Not covered: two
real devices making a table at once, and an older server.

Incomplete searches (more documents than one query checks for words in a row).
`lib/src/search/tests.rs` covers when it is reported, `server/src/tests.rs` to
whom, `store-search-server.test.ts` and `client-db.native.test.ts` the local
index and older hosts, `useServerSearch.test.tsx` stale requests. Not covered:
the line on the search page and the WASM answer.

Search relevance. `rankSearchHits.test.ts`, `chatMatches.test.ts` and
`searchResultHint.test.ts` cover ordered title phrases, significant symbols
and original highlight offsets. `recentResources.test.ts` covers per-account
visit limits and removal. `launcher-bridge.spec.ts` checks both palettes
with a local chat title against a date hit. `search.spec.ts` checks that
opening a folder twice breaks a title tie across page loads.

Frames in the desktop app. `desktop-frames.spec.ts` serves the built app from an
origin that is no server, with the CSP of `desktop/tauri.conf.json`, and opens an
app, a packaged view, a collection view and a server plugin's view of a hosted
drive. `frameSource.test.ts`, `OpenAppGate.test.tsx` and `appFrameDocument.test.ts`
cover which frame is chosen, the code it gets and the policy itself. The same spec
runs a script of the assistant (`run_code`) under that CSP; `codeMode.test.ts`
covers the rest of `run_code` in Node, without the frame. Not covered:
the WebView of the desktop app (WebKit on macOS and Linux).

Desktop refresh. `desktopDrive.test.ts` covers a local miss followed by
host discovery, a confirmed 404 and leaving the page or switching drives.
`taskTimer.test.ts` checks private time log queries from a team drive.
`websockets.test.ts` and `errorHandler.test.ts` distinguish interrupted reads
from cancelled writes and connection errors during a server switch.
It also reloads the app while the account service hangs, fails, answers late or
has no session, while the drive's host is down and comes back, and after the
drive moved or is no longer hosted. It also checks when the copy on this device
is merged with the host: once per connect, after the account answered, with a few
retries, never for a drive without a host or a personal drive that the account
does not place there. The merge itself, with a real server and a second store
that both have something new, is in `server/tests/it/replicate.rs`. Not covered:
the desktop app with two real servers.

Search while typing. `launcher-bridge.spec.ts` checks that the floating
and in-app palettes each issue one desktop search for two parent scopes,
observe no blank intermediate list and prevent opening an outdated result
while the next lookup is held. `launcher.test.ts` checks stale clicks,
Enter and preview replies. `loadedMessageTexts.test.ts` covers reuse,
edits and eviction. `searchResultHint.test.ts` checks long snippets,
Unicode offsets and match priority.

Search palettes. `launcher-bridge.spec.ts` counts visible result lists for
a single letter as chat, partial and final results arrive. It also checks
keyboard creation from the floating window. `my-tasks.spec.ts` checks click
creation, the title and assignment in the in-app palette. `launcher.test.ts`
and `useWaitingForHits.test.ts` cover selection, query changes, slow replies
and when to offer creation actions.

Partial task lists. `my-tasks.spec.ts` simulates a timeout on one of two
drives, checks the drive name and recovery advice, and retries on a narrow
screen without losing the other drive’s tasks. It also checks the sidebar.
`desktop-cloud-drive.spec.ts` checks All drives in the desktop app: a drive on
no reachable node is named instead of an empty list, a drive opened from a
Cloud Server is asked there with signed queries, and the tasks of a restored
drive appear without Retry. It also restarts with a Cloud Server drive that was
never opened, reads and edits a local drive's task while connected to the cloud
node (the commit must reach the local node), edits the cloud drive's task after
leaving that drive, and removes the drives of dead
servers from the list in one go, also after a reload. `useMyTasks.test.ts`
covers routing and recovery; `useMyTasks.desktop.test.ts` covers which server is
asked, in what order, how often, and where an edit then goes.
`DriveLoadNotice.test.tsx` and `useForgetDrive.test.tsx` cover the remove button,
its confirmation and removing several drives as one write.
`useAccountDriveCatalog.test.tsx` covers what the account is told when a drive is
removed or put back, also later after being offline and with an older service that
refuses; `DriveMenu.test.tsx` and `DeleteDriveDialog.test.tsx` which of remove and
delete is offered, and deleting a drive without a server. That an own drive off the
list is still backed up is in `vaultAutoBackup.test.ts` and
`vault_backup_tests.rs`.
Gap: a team drive that is not in the person's own account and was not opened
since the restart is still named as not on this device, because the app does not
send the list of drives to a public lookup.
`useAssignedTasks.test.ts` covers partial failures, safe error messages and
local or hosted retries for individual tasks. `useMyTasks.test.ts` checks
failed reads across agent spellings, selective retries and scope changes.
`collectionBuilder.test.ts` checks that callers can opt into receiving a
failed server read when no local page was available.
`collection-foreign-rows.test.ts` lists a drive on another server than the
connected one: rows come along, heal an earlier "not found", and are otherwise
read from the drive's server. `useCollection.test.tsx` reads each such page once.
`PanelFailures.test.tsx` covers the count and Retry below a panel's list, and
`ResourceRow.test.tsx` the row of an item that failed. Not covered: the desktop
app with two real servers.

Floating desktop search. `launcher-bridge.spec.ts` connects the lightweight
panel and the main app in two browser pages with a simulated native relay.
It checks recent items, document preview text, arrow and mouse selection,
search highlighting, creation actions and navigation, and verifies that the
panel loads no app store or WASM. `launcher.test.ts` exercises the panel
keyboard controls, rapid selection changes, plain text and stale responses.
The same document and chat appear in title relevance order, once each, in
the desktop launcher, in-app search and full search page. `rankSearchHits.test.ts` and
`chatMatches.test.ts` cover short title prefixes, name and message matches,
the shared result limit, stable ties and unnamed resources.
`aiChatMessages.test.ts` covers the page cap for AI chat history search
(most recent pages, then older ones on request) and that only pages of the
person's own listed chats are read. `loadedMessageTexts.test.ts` checks the
entry id a hit opens at, and `ChatFind.test.tsx` the in-chat find (⌘F,
stepping, Escape, opening at a search hit). Gap: no e2e for searching a
saved message in a fresh session and opening it.

Cross-drive timers. `desktop-cloud-drive.spec.ts` starts a timer on the
private drive, switches to a connected or still connecting team server,
and verifies that only the private node gets the pause and that it survives
reload. `desktopDrive.test.ts` covers personal hosting and server preferences.
`store.test.ts` checks snapshot recovery while the team socket is down.

Sidebar timer. `sidebar-shortcuts.spec.ts` checks that hover and keyboard
focus reveal Pause in the collapsed header. Pausing stops task attribution
without expanding the panel or navigating away, and the full page can resume.

A timed task that is not on this device. `host/tasks.rs` tests that its timer has the
name and drive kept on the interval, `useTaskLink.test.tsx` that the web list and
sidebar show that name, and `my_tasks_section_test.dart` that the pinned row opens
in the task's own drive. Opening it: `host/embed.rs` covers each `fetchMissing`
answer and which server is asked, `session_tests.rs` in the Flutter bridge fetches
from a second server without switching the session, `client-db.native.test.ts` shares
one request, and `DriveUnavailable.test.tsx` checks the text per answer. Gap: no test
on a real phone, and no real server that refuses the account.

An app this device holds only part of. `incompleteApp.test.tsx` opens one in the
embedded store with a fake host: missing definitions and script are fetched, and
the page says why when they stay away. Gap: no test on a real phone.

Resource assignments. `table-row-comments.spec.ts` assigns a newly saved
row from the context menu and checks the avatar, empty discussion, switching
rows, reload and first comment count. `task-list-view.spec.ts` checks the same
assignee in the row preview. `RowCommentButton.test.tsx` covers removal, a
visible Assignees column, unread comments and large counts.

The replication endpoint tests in `server/src/plugins/replicate.rs` check that
missing drives, incomplete roots and ordinary resources cannot establish a
replica or connect to a saved destination at startup. Existing targets are
preserved. A zero-item mismatch does not imply a permission error.

Turning on Cloud Server for a drive on another server: `server/tests/it/replicate.rs`
posts to `/replicate-drive` of a server that has no rights on the drive (one
chunk with a file, several chunks, a second copy, one to a target that is
ahead, and without the owner's proof). `lib/src/sync/replicate.rs` covers when a
target that asks for nothing counts as having the drive. `ws_auth_gate.rs` (`a_replication_proof_…`) covers what a session opened
with that proof may not do, and where the proof is refused. `lib/src/authentication.rs`
and `browser/lib/src/authentication.test.ts` pin the signed string.
`managed-sync-presentation.spec.ts` turns it on with mocked answers: the second
copy before the switch, and staying on the old server when that fails. Not
covered: a source or target from before the proof.

Tasks and row discussions. `sidebar-shortcuts.spec.ts` checks the drive scroll area with many expanded panels, temporary overflow into More at 420px, restoring panels and the running clock in a folded narrow sidebar. `my-tasks.spec.ts` checks Play, reload, Pause, Resume, attribution across a delayed save and access to both resources. `taskTimer.test.ts` covers late or cancelled setup and pausing before a time log write. It also covers the time report: overlapping and running intervals in any week, days across a clock change, edits that keep the stored seconds, an edit that would hide the running timer, and a failed save or delete. `sidebar-shortcuts.spec.ts` shortens, moves and deletes intervals under Time spent and checks the totals after a reload. `IssueRow.test.tsx` and `my-tasks.spec.ts` open the correct thread from a completed task by keyboard and on mobile. `kanban.spec.ts` checks independent conversations on two cards, a narrow dialog and the same messages on the full page. `ExpandedRowDialog.test.tsx` and `ChatRoomView.test.tsx` cover drafts and signed-out readers. `get-started.spec.ts` and `desktop-app.spec.ts` cover the welcome document and completion after editing. `ai-chat-discovery.spec.ts` covers the new chat action with AI enabled or disabled.

Welcome and sidebar. `get-started.spec.ts` checks the first three tasks, profile focus, independent completion for profile and drive names, and an existing named agent. It exercises mobile profile navigation and task scope from More. `myTasks.test.ts` covers older practice lists without moving personal, dated or completed tasks. `sidebar-shortcuts.spec.ts` checks empty panels, hiding and restoring a panel across reload, opening hidden panels without pinning them, and account alignment at 200px. `notifications.spec.ts` checks that the inbox and unread count move between the panel and More without duplicates.

`textFilter.test.ts` covers word matching across fields, blank queries and order. `chatMatches.test.ts` checks name priority and keeps matches within one message or member name. `conversations.desktop.test.ts` checks, with a real Store and simulated servers, that the desktop app finds conversations on every trusted server, reads and posts them there, and copes with a server that is down: it keeps what that server listed before and tells a failure from an empty list (the live 15-second refresh of an open conversation on another server is not covered). `notificationTarget.desktop.test.ts` checks in the same way that a notification about an item in a drive on another server opens it there, with its drive, parents and messages, and that only trusted servers are asked. Lists other than messages, such as the rows of a table on another server, are not covered. `useConversationMemberships.test.ts` checks that concurrent readers share a single refresh, stop on unmount and isolate late results after account or server changes.

Full-page sidebar panels. `sidebar-shortcuts.spec.ts`, `ai-chat-discovery.spec.ts`, `conversations.spec.ts`, `notifications.spec.ts`, `my-tasks.spec.ts`, `integration-visibility.spec.ts` and `integration-store-install.spec.ts` cover local filters, clearing and refocusing, creation during search, keyboard quick add, navigation, compact panel independence and narrow screens.

`sidebar-shortcuts.spec.ts` checks full-page navigation and independent carets at 200px, keyboard access, multiple panels and completing an assignment in a single line without dates. It checks the full list after a reload. `sidebar-section-resize.spec.ts` covers dragging the panel header, saved heights and tapping a checkbox on mobile. Flutter tests in `my_tasks_section_test.dart` and `drive_home_test.dart` cover compact rows, completion, failed saves, icons and resizing.

`initClientDb.handoff.test.ts` checks same-account worker handoff during reload. `useMyTasks.test.ts` verifies simultaneous panels only query once per drive and agent spelling.

Access keys. `agent-grants.test.ts` checks the three levels, that `append` is
reported and revoked, that revoking goes past one page of search results, and
that it stops when a resource fails or the index lags. It also checks that only
a server's own answer counts as revoked: with a place on another server, no
connection, a failed search next to a local hit, a place that is refused, and a
recorded place that its server does not have, with the server that holds it now
confirming or not. `connectedApps.test.ts` covers where an app was given access, and rows
from before that was kept. `ConnectedAppsCard.test.tsx` checks when a row goes,
and what it says when it stays. `createKey.test.ts`
checks the order (grant, list, then name), that a failed grant or list entry
leaves no key, and that a failed name keeps it. `CreateKeyDialog.test.tsx`
checks that a failure shows no secret, the copy failure, a drive without a
server, and that the secret reaches no storage, URL, console or toast.
`useShareRights.test.ts` covers `append` when a role changes or is removed.
`access-keys.spec.ts` makes a key of each level in the app and proves with
`@tomic/lib` and the shown secret what the server allows, before and after
Revoke, and that a key stays listed while the server cannot be reached. Not
covered: two real servers, more than 500 real resources, and a key that adds
something while it is being revoked.

Background reads. `browser/lib/src/store.test.ts` holds a shared load open
through a second reader’s ten-second deadline. It checks subscription cleanup,
a private error result without an internal ID, and a late success with one GET.
`websockets.test.ts` checks that GET and GET_MANY timeouts are transport errors
and that a second GET on reconnect loads the previously unavailable document.
It also checks that a "Blob not found" answer leaves a pending GET and COMMIT
alone and shows no error, while another error without a request id still fails
what is pending.
`get-started.spec.ts` and `desktop-app.spec.ts` cover shared task IDs between the Welcome board and My tasks, contextual hints, completion, private timers and mobile actions. `task-context.spec.ts` checks that the task bar affects the assignment when showing another resource or an assigned comment. `notifications.spec.ts` covers sidebar unread state and full-page navigation.

`desktopDrive.test.ts` exercises a missing home during sign-in with and without a linked account. It checks that the hosting lookup stays scoped to the drive, returning to a local drive works, and a public replica cannot displace a pending Vault recovery.

Desktop Cloud Server routing. The previous desktop tests seeded and read the
same node, and the managed catalog test stopped at the drive list.
`desktop-cloud-drive.spec.ts` switches from a real embedded test node with
a cached missing drive to a separate simulated host with the socket handshake
held open. It asserts a real child is visible after at most one root and two
nested page reads, zero per-child requests, and a working switch back. It
covers a subscription owner, a member, and restarting on the hosted drive.
`driveSyncStatus.test.ts` checks that discovery, remote drives and empty
local copies do not trigger an upload. `useOpenNotification.test.tsx` checks
the route change, missing targets and read receipts. The enrolled desktop
test opens a private inbox notification before and after the chat is available.
`useAtomicTools.hosts.test.tsx` captures the first Build Drive app request
with a simulated provider and checks the tool schemas on the wire.

A hosted drive whose copy is merged with its host: `server/tests/it/replicate.rs` (two servers, wrong and signed deletion marks on each side, and items in the Trash of each side with one or two Trash folders; `lib/src/trash/tests.rs` covers joining two Trash folders) and `lib/src/sync/replicate.rs` (only items of the drive are sent). Tried by hand in the Linux desktop app with a stub account service (25 Dec 2026); there is no automated test in the Tauri app.

`desktopDrive.test.ts` verifies signed genesis certificates for pkarr
candidates, ignores stale answers and respects explicitly selected servers.
The startup case holds a real private home read open until the enrollment
response arrives. It checks the first child, listens for transient errors
throughout startup and rejects requests to a stale replica. A second cold start
refuses the first HTTP requests with the socket disconnected. The home and
its child must load automatically without a transient error or restore action.
`embeddedNodeFetch.test.ts` covers shared readiness probes, cancellation,
timeout, writes and remote origins. WebSocket tests
cover intentional close during single and batched reads, an arriving member,
and the same subject being read immediately on a replacement node.

The Cloud Vault sync tests restore two distinct records with the same import identity twice, check that both survive and ensure a new duplicate is rejected. Desktop storage selection, the Cloud Vault host summary and merging the latest backup without a browser snapshot request are covered by `clientDbMode.test.ts`, `syncPresentation.test.ts` and `VaultPanel.test.tsx`.

Row actions (#2552): `ConfiguredViewDialogs.test.tsx` verifies that removing the last or selected tag disables Save and restoring the tag recovers the open draft and edited label. Integer/float cases retain unfinished text, enforce the existing parsers, and accept zero after repair. `RowActionFields.test.tsx` covers raw numeric input even with legacy empty or stale options, and unrestricted literals.

Table keyboard and date editors are covered by `TableEditor.keyboard.test.tsx`
(tab order, selection boundaries, composition, paste and portal focus),
`TableCell.test.tsx`, `DateCell.test.tsx` and `InputDate.test.tsx` (drafts, clearing,
validation and storage). The date helpers cover local text and month boundaries.
`table-date-picker.spec.ts` exercises Firefox, Chromium and opt-in WebKit with
a leap day, keyboard navigation, the missing hour at the start of summer time,
Escape, Tab and a local timestamp after reload.

Grid extraction and shared helpers: `browser/table/src` retains the existing grid,
keyboard, selection and primitive-editor tests. The SDK's EventManager and civil
calendar tests move with their implementations to `browser/utils/src` (nine
cases). Both SDK and UI builds include the private helper modules' declarations;
packed-consumer checks verify the grid uses the host's UI module instance.
These changes do not introduce new state policies.

`QuickAddBar.test.tsx` covers failed input in #2550. The value stays available for a retry without replacing newer input or appearing in a different view.

TablePage saved-view browser journeys capture actual computed-column identities
and assert the same column/value after renaming and reloading, then removal
without losing the other column or row. Row-action journeys use the accessible
action label before and after reload. Date-format acceptance seeds explicit
property names so a pre-existing missing-name fallback cannot obscure the format
assertions. Onboarding E2E checks the four basic self-hosted steps and the exact
Connect a device route; existing progress/panel unit tests cover AI in Next steps.

Shared UI extraction: `browser/data-browser/src/components/sharedUI.test.tsx`
checks that compatibility paths and the extracted package share keyboard locks,
the dialog tree and generated background CSS variables. Existing spinner,
dropdown positioning/trigger, resize, Back-to-close, expanded-row and column-filter
tests exercise the same implementation through host entry points.
`browser/ui/scripts/check-package.mjs` mounts compiled controls in a clean packed
consumer and verifies NodeNext declarations without application source aliases.
`browser/data-browser/src/oxc-styled-components.test.ts` runs the canonical shared
Button source through the React Compiler and styled-components transforms,
retaining display-name coverage after the host file becomes a compatibility export.

Cloud Vault backup download (#2560): `browser/data-browser/src/helpers/managed/vaultFile.test.ts` exercises the save picker with File System Access suffix validation, preserves the suggested `.atomic-vault` filename, parses the streamed bytes to verify their contents, and checks cancellation and picker-error propagation. This is a simulated picker contract test; the physical macOS Save dialog is not covered.

Resource.set(undefined) (#2315): `browser/lib/src/resource.set-undefined.test.ts` covers removing optional string/date values with default and known-datatype validation, avoiding unnecessary Property reads, exactly one LocalChange event, removal in an exported/reopened Loro snapshot, and rejection of invalid non-undefined values. These are library unit checks; no server is required.

Browser state across reloads: `reload-while-typing.spec.ts` reloads 0 to 700 ms after typing in a hosted document, an unhosted document and an unhosted meeting, and fails when text is lost without the browser asking first; `local-save-persistence.test.ts` holds the signing and the local write to check that both count as not stored yet. `browser/lib/src/sync-delta-local-base.test.ts` verifies that local query results preserve document history and that opening a result restores its stored snapshot. `browser/resource-ui/src/hooks/useChatLog.test.tsx` covers a chat entry arriving between render and subscription. `browser/lib/src/make-drive-local.test.ts` covers waiting for an in-progress sync before verifying a drive for local use.

Chat log entries (2026-10-09, `planning/chat-log.md`): `lib/tests/chat_log.rs` applies signed commits through the real rights path for a `ChatLog` page: an author adds, edits and deletes own entries; a member cannot touch another's entry, claim or forge one, or change page properties; a writer on the chat moderates; page genesis grants no `write` and refuses a self-granted one; entries more than ten minutes ahead of the server clock are rejected. `lib/src/db/test.rs` checks entries reach no propval, index or search row, and `measure_chat_log_entry_bytes` (ignored) prints bytes per message. `browser/lib/src/chat-log.test.ts` covers the TS helpers and that entry changes ride in a saved commit's `loroUpdate`. Step 2 (group chat and comments in the log): `browser/lib/tests/chat-log.integration.test.ts` runs two agents against a real server (an appender adds, edits and removes own entries, is refused on another's, a writer moderates). `helpers/chatLog.test.ts` covers entry ids, the merge and window of old messages and entries, and the page choice; `messageNotification.test.ts` covers entry notifications. Playwright: `chat-log.spec.ts` (entry, edit, reply, copy link, delete, reload, a second member seeing entries and edits live and no edit buttons on another's), `e2e.spec.ts` chatroom, `offline-chatroom.spec.ts`, `chat-mention.spec.ts`, `table-row-comments.spec.ts` (comment and count as entries) and `notifications.spec.ts` (chat, reply and comment toasts for entries, unseen badge). Migration of existing messages (`planning/chat-log.md`, "Existing messages"): `lib/src/db/chat_migration_test.rs` checks grouping by chat and by commented item, the split at 256 with the oldest on the first page, authors and times kept, deterministic keys, replies mapped across pages and left alone for an outside target, follow events keeping their kind, an edited message getting `e`, the old resource and its genesis commit row, snapshot, envelopes and indexes gone, a re-run being a no-op, a run that stopped after the pages and a straggler arriving meanwhile, the slices resuming from the stored state, a member editing own migrated entry and not another's while the chat owner can, a cache of a hosted drive only dropping rows that have their entry, opening a store migrating it, and the bytes per message before and after (`migrating_a_chat_shrinks_the_store`). `client-db.worker.migration.test.ts` covers the worker running the message slices after the index rebuild with progress and the unhosted drives; `migratedEntryKey` has one test vector in Rust and TS; `helpers/chatLog.test.ts` covers hiding migrated old messages. Playwright: `chat-log-migration.spec.ts` shows old Message resources, then the same chat once their entries exist (stale copies hidden, one without an entry still listed, order kept); `meetings.spec.ts` covers follow events as entries. Not covered: the browser worker migrating an unhosted drive end to end (WASM and OPFS), a real server restart with old messages in an e2e run, and an edited message's genesis commit row (kept). Not covered: concurrent edits of one entry by two members, a chat past one page (256 entries) in the browser, scrolling to a linked entry (not built), and DMs (later step).

When a chat reloads, `snapshot-replace.test.ts` checks that fresh HTTP and WebSocket query snapshots replace earlier member lists. The chatroom and chat-log Playwright tests read the messages with a separate authenticated client before checking the reopened thread. The table creation hook test checks that adding a class preserves existing ontology members when its first view was incomplete.

Tab writes to the local database as Loro bytes only (2026-11-17): `lib/src/db/test.rs` `loro_only_put_matches_json_ad_plus_snapshot_put` checks `persist_replicated_loro_snapshot` stores the row, the snapshot and the name/parent/resource-array query results of the JSON-AD + snapshot put for strings, an integer, a resource array, nested JSON and an atomicUrl, and `loro_only_put_rejects_a_snapshot_that_does_not_import` that a bad snapshot is an error. `browser/lib/src/persist-state.test.ts`, `client-db-durable-put.test.ts` (worker `putLoroSnapshot` and `putLoroSnapshots`, outbox rows and one flush) and `client-db.native.test.ts` cover the tab side. Not covered: the WASM binding `putLoroSnapshot(s)` itself (the wasm crate is wasm32-only; no Playwright run of a reload against it yet), and rows from old builds read back after a new-path write over them.

AI chat in the log (`planning/chat-log.md`, "Step 3: AI chat"): `lib/src/db/ai_chat_migration_test.rs` checks the order coming from the `messages` list and not `createdAt`, parts (reasoning, text, tool calls with input and output) inlined, authors, the old messages and every part resource gone and `messages` cleared, a re-run being a no-op, a run that stopped before the removal resuming without duplicates, a cache of a hosted drive writing nothing, and the bytes before and after for a 20-message chat with tool calls. `client-db.worker.migration.test.ts` covers the AI step after the message step. `chunks/AI/aiChatLog.test.ts` covers message <-> entry (parts, tool calls, context, errors, summary), a re-save keeping key and time, draft chats not saving, the page rollover at 256, removing one and all-following, entries sorted by `c`, and old messages merged in front and hidden once their entry exists. Playwright: `ai-chat-log-migration.spec.ts` (old chat shows once with and without entries; a new chat stores one page and no message resources) next to `ai.spec.ts`, `ai-chat-discovery.spec.ts`, `ai-sidebar-navigation.spec.ts` and `ai-mobile.spec.ts`. Not covered: the browser worker migrating an unhosted AI chat end to end, tool outputs large enough to matter for a page's size, and a chat past 256 messages in the browser.

Date-only values (#1795, 2026-09-25): `browser/data-browser/src/helpers/dates/calendarDate.test.tsx` renders a `date` value through `ValueComp` (row dialog, resource page), the table cell, a min/max aggregate, day and month group headings and the history diff, in Europe/Amsterdam and America/New_York. Each must show the same civil day with no time. The tests set `process.env.TZ` themselves, so they fail on the bug in any CI zone.
Row dialog fields (#1796, 2026-09-25): `browser/data-browser/src/components/PropVal.test.tsx` checks that the row dialog labels a value with its property's name (or a readable shortname when it has none), with the shortname in the tooltip. The label must not be a link, the property opens in a new tab, and the edited checkbox gets its accessible name from the label. Resource pages keep the linked shortname. `browser/e2e/tests/row-dialog.spec.ts` covers the same in a real Grocery list and runs axe (`label`, `link-name`) on the open dialog. It also covers the `ValueFormEdit` key warning through the browser-diagnostics fixture: that warning only shows with the wuchale transform, which vitest does not run.

Server descriptor budget (2026-09-22): `server/src/serve.rs` tests the HTTP
connection budget at small, staging-sized, and effectively unlimited process
descriptor limits. Startup reads the process soft `RLIMIT_NOFILE`, limits Actix
workers and per-worker connections, and reserves descriptors for other services.
This bounds accepted HTTP sockets when they dominate descriptor use; it does
not identify the source of the September 22 staging descriptor spike or bound
Iroh and other non-HTTP sockets. A staging load test and process FD sampling
are still needed before claiming the original incident's cause is fixed.

File uploads during tab handoff (2026-09-22): `browser/lib/src/client-db-handoff.test.ts` closes the leader during hashing and blob storage, verifies recovery when the uploader or a third tab takes over, and covers duplicate announcements, non-repeatable mutations, timeout and teardown. A local Chromium harness also exercised these four handoffs with real Web Locks, BroadcastChannel, WASM and OPFS, verifying the blob survives reload. The exact reported staging profile-picture event could not be retrieved from Sentry on this host; a live-but-unresponsive leader without a handoff still uses the bounded timeout.

Follow-ups (2026-12-19): `notify/tests.rs` `what_the_server_agent_does_is_quiet` (a hosted server agent's assignment and mention notify nobody) and `a_desktop_owner_mentioning_someone_notifies_them` (the desktop node's signed-in owner is a person). `reconcile.test.ts` covers the web sign-in finding a member's drive through `/drives/host` with and without an account session, never following a non-http origin, and not asking at app open without a session. `LauncherRunListener.test.tsx` covers the toast when the main window cannot run the launcher's action. `loro.rs` `datatype_accepts_*` read back every `datatype_tag` tag and the untagged shapes a JS client writes (numbers as doubles, untagged Markdown, URL strings, native maps) and check their Property accepts them; `commit.rs` `property_datatype_and_allows_only_are_enforced_on_client_commits` covers a wrong datatype, an option outside `allowsOnly`, a class map allowing more, a JS-style commit, a peer apply and an edit that leaves bad old data alone. Not covered: the same through a real server or e2e.

Switching accounts (2026-12-25): `accountSwitch.test.ts` runs the real key storage, binding and reconcile check over an in-memory IndexedDB and a fake account service: both ways with the drive that was open, a failed swap or an unstored edit stays put, the sealed guest secret, remove, sign-out, lock, a stale account cookie (also when offline), no account service, and a second tab. `localDbKey.persistence.test.ts` covers opening a kept account's database without its secret. `account-switch.spec.ts` does it with two accounts on a real server, with a hosted and an unhosted drive, an edit made offline before the switch and a refused write in the other account's folder. `desktop/src/kept_agents.rs` covers the node's side. Not covered: the packaged desktop app end to end, two real tabs, and a real atomic.place session.

Reload for a missing chunk (2026-12-29): `staleChunkReload.test.ts` checks that the error of a chunk is covered and its Sentry report held during the one reload, and that both come after all when the page stays, offline, and on a second failure. `EditorContextMenu.test.tsx` renders compiled code with a destroyed TipTap editor: Vitest runs the React Compiler on `chunks/RTE/*` and `@tomic/react` only. Not covered in the suite: the reload itself in a browser.

Account redirects (2026-09-22): mounted `GettingStartedFlow.test.tsx` and `IdentityReconcileGate.test.tsx` cover hosted local sign-in, settings/passkey continuation, invite/drive priority, missing-data recovery and cancellation of stale identity/hosting checks. See [the route map](browser/data-browser/AUTH_FLOWS.md). Portal session, email-link and dashboard browser checks live in atomic-saas and use HTTP fixtures; real production passkey registration is not covered by these checks.

PR #1585 frontend regressions: Vault backup tests verify a legacy drive ID reads canonical cached metadata and refreshes it after edits. Deep-link and peer-pairing tests retain legacy inputs while checking canonical identity behavior.

PR #1585 upgrade regressions: library tests pin the pre-rename AI Chats singleton and restored alias cache, negotiate nested reduced/full sync identifiers, and export canonical snapshots for legacy requests. Rust tests cover legacy filtered/full version vectors and restarting an interrupted scheme migration after rows moved but before indexes finished. These are library/frame-level checks; a deployed mixed-version browser/Iroh pairing is not exercised.

Collection alias indexing: `sorted_parent_query_deduplicates_legacy_and_canonical_subjects` reproduces an old `did:ad:` query-member key beside its `atomic:` key, then verifies one member, a count of one, canonical output in both sort directions, correct pagination, and stale-key removal on update. It also checks a Table View's class-filtered query without an explicit sort. `basic_parent_query_deduplicates_legacy_and_canonical_subjects` covers the separate property/value and value-only index paths, including both primary index trees and offset pagination. The production drive's duplicate labels were observed on two devices, but their individual resource IDs have not been inspected; these tests prove the alias failure paths rather than the identity of each live row.

New-drive sync: WebSocket unit coverage verifies SUB and SYNC wait for a pending genesis acknowledgement, then resume on ResourceSaved. The Local DB-off rendering E2E exercises this ordering with real server persistence.

Markdown field editor: `AsyncMarkdownEditor.test.tsx` opens it focused on texts with different endings, with a WebKitGTK and a Chrome user agent, and checks that TipTap finishes starting and that opening changes nothing. Not covered: a real WebKit browser.

Document context menu: `document-context-menu.spec.ts` right-clicks a selection in a browser-only drive and goes through Escape, Shift, copy and paste, Create task (shows in My tasks), Ask AI (the quote reaches the model) and Comment (adds to a draft). `EditorContextMenu.test.tsx` covers which items show in which state, and `editorTarget.test.ts` what a click is about and one task per selected line. Not covered: pasting an image or a refused paste through the menu, the keyboard's menu key, the menu in the website editor, copying in a document you can only read, and browsers other than Chromium.

Document images: `document-image.spec.ts` uploads a freshly generated PNG through the editor's image picker in a browser-only drive, whose bytes never reach a server, and verifies the image renders from the local blob store before and after a reload instead of showing "Failed to load image". `subject.test.ts` covers mapping a content-addressed `/download/files/<hash>` URL back to its blob. An image in a server-synced drive on a device that has not got the bytes still loads from the server URL; that path is not separately covered.

Cover repositioning: `cover-reposition.spec.ts` uploads a real image and verifies multiple pointer movements update its framing before release (native image dragging previously interrupted the gesture).

Template visibility: `settings-templates.spec.ts` toggles Hide templates through Settings, verifies the loaded New page hides templates across reload, and restores them when unchecked.

AI settings search: browser coverage checks API matches retain provider credentials but hide model, generative, and voice controls; titles matches show only the title toggle within AI.

Model option details: settings browser coverage checks input/output prices per million tokens and the OpenRouter added month inside an option, while preserving selection and dropdown width.

OpenRouter privacy: settings browser coverage filters out models absent from the mocked ZDR endpoint list. The BYOK voice/chat flow asserts provider.zdr is sent on its chat completion; voice audio remains outside this chat-only policy.

Model dropdown geometry: `ai-settings.spec.ts` checks that the open list matches its input width (regression: viewport-wide popover).

Speech settings: browser coverage selects a transcription model, persists the voice toggle across reload, hides the mic when disabled, and verifies the selected model in the personal-key audio request. The managed-credit model remains service-controlled.

AI settings: `ai-settings.spec.ts` exercises navigation from the chat agent menu,
provider controls and default model selection, agent/skill/MCP creation and reload
persistence, and settings search. Provider/MCP APIs are mocked. Agent radios expose
saved selection; voice BYOK regression still passes after the menu refactor.

Voice feedback: unit checks cover audio-level bounds and local-recognition cancellation; the personal-key Chromium flow checks mic scaling with simulated volume and interim word rendering. Real on-device transcription requires browser support and an installed language pack.

Voice with personal OpenRouter key: `ai-voice-byok.spec.ts` verifies the mic remains usable, direct audio requests carry the configured key, and no SaaS voice endpoint is called. Media and model responses are mocked.

Voice chat: `voiceTurn.test.ts` checks PCM WAV serialization and cancellation
without retries. `ai-live.spec.ts` runs the actual chat controls with mocked media
and OpenRouter responses: record, transcribe, hosted AI reply and speech playback,
without a personal API key. SaaS `ai::voice` validates input bounds and model pinning;
shared AI tests cover credit reservations and settlement. Real microphone/provider
quality remains unverified without the SaaS OpenRouter key.

Live voice calls (Flutter): `packages/atomic_chat/test/live_call_test.dart` runs a
whole call on a fake socket and fake audio (start frame, transcript to messages,
delegation, progress during long work, a correction during work, failure, interruption, mute, every refusal
and error code, end with and without confirmation, audio let go on every exit) and
the real `WebSocket` client against a local server. `live_chat_test.dart` covers the
chat screen: the cost line, the chat's own answer with its tools, leaving, a page
over it, the background, and what it says, with the microphone off, where
no call can be had. Not covered: the native
audio (`LiveAudio.kt`, `LiveAudio.swift`, the foreground service), echo
cancellation, and anything against the real provider; all need a device.

Plugin configuration: hook tests retain a release's validation schema when a save
receipt omits computed metadata, and clear it when the release or installation
changes. The plugin-install E2E checks invalid config after saving valid config.
`browser/lib/src/plugin-install.test.ts` checks that installation and release
updates validate built-in fields without public Property fetches and preserve
JSON tags for grants and config. `embedded-vocabulary-routing.test.ts` covers
host routing for plugin classes, while `plugin.spec.ts` installs a release and
verifies the active plugin in Chromium.

`property-class-host.test.ts` covers reading a content-addressed Property from
the host of the Class that lists it, and refusing a definition that does not
match its ID. No e2e covers a table whose Class is on another host.

JSON property values: `browser/lib/src/json-value.test.ts` checks that an
object set on a JSON property reads back as an object before the save drains
(validated and unvalidated `set()`), after a commit round trip, and from legacy
docs: untagged objects and string-wrapped (double-encoded) objects. Not covered:
the `InputJSON` editor itself in a component or E2E test.

Editor sync formatting: unit tests cover both enabling and disabling bold before
an incoming property update, so sync receipts cannot reset the next typed text's
formatting. The production-bundle typing E2E exercises the keyboard shortcut.

Sidebar layout: browser checks sample both docked sidebar transitions halfway
through opening/closing and verify that the main content moves with them, with
matching duration/easing. They also cover hover reveal, mobile backdrop dismissal,
and keeping the main content aligned while resizing and after reopening. Tablet
checks verify that opening AI, comments, or meeting chat closes the left sidebar.
Section resizing: hook tests cover touch pointers, drag thresholds, size bounds,
tap preservation, cancellation, secondary pointers and unmount cleanup. Chromium
uses native touch gestures on the AI Chats header to shrink/grow the list, checks
the 44px touch target, saved height after reload, collapse/expand and New Chat.
AI sidebar navigation checks that the AI Chats section is absent on a fresh
drive and appears after a chat is saved, then opens the chat report preview from
its context menu. The tablet composer check simulates a
shorter visual viewport with zero keyboard inset; physical Firefox Android
keyboard behavior still needs device verification.

The back arrow of the app's web pages: `embed/EmbedBack.test.tsx` (what the page
posts) and `packages/atomic_chat/test/embed_back_test.dart` (the app's own arrow
until then, one arrow under a title bar, back in the page first). Not covered:
the two together in a real web view.

The panel preferences in `embed/settings.test.tsx` exercise both hiding a
default panel and enabling an optional one. For the shared creation dialog,
`dashboard.spec.ts` checks that Enter leaves a blank name in the form and that
the button submits a trimmed name. `ontology.spec.ts` types a hyphenated
shortname one key at a time and submits with Enter. `new-resource-catalog.spec.ts`
creates an article from its class URL and checks for a standalone Atomic identifier.

`folder-layout.spec.ts` covers the default list, keyboard switching, persistence,
grid context menus and the parent of new items. `settings.spec.ts` covers
filtering and saving appearance choices. The tag search in `search.spec.ts`
checks card titles, tag links and the menu in screen and print media.

The history cases in `e2e.spec.ts` verify a read-only document preview, text
changes across a rename, the selected version and tab after narrowing the window,
and property restore. `browser/lib/src/resource.test.ts` checks that the editor's
untagged changes stay in order around a named commit while typing remains grouped.

`notifications.spec.ts` checks the bell count, opening chat messages and reaching
the same comment thread from the toast and the inbox. `notification-details.spec.ts`
checks assignments, unknown notification kinds, missing targets and read status.
`inbox.test.ts` covers both individual replies and chat log entries.

`other-drive-live.spec.ts` opens a page of a public drive while the reader has
their own drive selected, and checks that the owner's first and second comment
and a rename of the page arrive live (#3357). `useLiveOutsideSelectedDrive.test.tsx`
checks which drives and pages are held live and that they are let go, and
that a drive still arriving from a Cloud Vault restore or another device is
held only once its transfer settled whether a server hosts it
(`vault-mocked.spec.ts` restores one on a second device). Not
covered: a page shared out of a drive its reader cannot read, and a page of a
drive on another server.

`sidebar-layout.spec.ts` checks the desktop pin across the 600 px breakpoint,
including the keyboard shortcut and a reload on a narrow screen. `documents.spec.ts`
and `meetings.spec.ts` check editor focus, toolbar controls and read-only access.
`useLoroSync.test.tsx` checks document and cursor subscriptions across sign-in
and sign-out.

`resource-navigation.spec.ts` covers direct entry and return from Edit, Data,
History and Permissions, keyboard access to permission checkboxes, changing
preview formats during a request, breadcrumb renames and narrow standalone
navigation. `data-save-state.spec.ts` checks saving offline and reconnecting.

`collection-layout.spec.ts` covers query titles, empty results, switching layouts,
paging by keyboard and sorting a wide table in a narrow window. It checks that a
query has one recent item, previews the last page and reopens it with Enter
(the pages open by their own same-origin address, not `/app/show`).
`switch-drive.spec.ts` opens the Dutch drive switcher from the menu and search
palette and checks that managing drives in a narrow window closes the drawer.
`useBackToClose.test.tsx` covers a layer that opens while the previous layer's
Back is still pending, the race that closed that switcher at once.
`drive-navigation.spec.ts` covers pasted links, address validation, keyboard
selection, private drive names and saving or forgetting without switching.
`saved-drives.spec.ts` and `useAllDrives.test.tsx` cover alternate addresses.
`folder-layout.spec.ts` and `ResourceSideBar.test.tsx` exercise separate folder
links, expand controls and drag handles, including restoration after Escape.
`collection-moved-member.test.ts` and `useCollection.test.tsx` cover an open folder
whose items move in, out and back, also while its list is still being read.
`AtomicLink.test.tsx` checks current-page activation, modified clicks, anchors,
overlay dismissal and printing links in rich text.

Creation catalog/context menus: browser checks cover the embedded sidebar filter,
keyboard filtering, removal of plugin/website/app creation actions from menus,
discovery of their blank starters on a fresh drive, and file/upload searches.
Existing app, plugin, and website browser flows create through the catalog,
including a website seeded from its selected parent document.
The resource menu check simulates a shrinking visual viewport and requires the
open menu, including its filter, to remain above the keyboard boundary.

Mobile AI chat navigation: Chromium covers opening the left sidebar above chat,
Back dismissal without leaving the page, the AI settings link, an empty composer
without vertical overflow, and messages without a redundant sender row. History
unit tests cover StrictMode, explicit close, and navigation to another page.
Resource links dismiss mobile chat even for the already-open resource; Chromium
covers current/different targets, retained conversation and desktop staying open.
Link unit tests check dismissal waits for navigation; history tests protect
destinations when navigation inherits the chat marker.

Included AI: managed transport tests cover signed-out status, explicit consent,
backend errors, streaming credit failure and non-streaming title generation without
forwarding a provider key or SDK User-Agent header (Firefox/Zen CORS regression).
The streaming request test inspects the SDK's outgoing messages after a partial
reply and checks that tool calls, signatures and results stay together.
Assistant rendering tests retain historical errors and partial replies while
suppressing the duplicate current error when the composer displays it.
Setup component tests cover consent failure/retry,
successful dismissal, and staying closed when a provider is already set up. atomic-saas owns account isolation, budget concurrency,
month rollover, paid-drive aggregation, origin/auth checks and disconnected-client
accounting tests. These tests do not call the live funded OpenRouter service.

AI setup recovery: component tests reproduce dismissed setup reopening on repeated
requests, prevent login-button mounts from overwriting an in-flight OpenRouter
verifier, verify the clicked link's PKCE challenge and verifier length, and check
visible feedback with navigation cancelled when browser storage is blocked.
Real OpenRouter consent and paid model requests are not exercised by these tests.

Website exports open in a dedicated frozen preview. Browser coverage verifies the
export resource shows original content after source edits and reload, with scripts
disabled and no publication action.

Website publication state: browser coverage verifies unchanged output after publishing
and reload, pending document edits, and pending changes after rollback. Unit tests
compare page bytes and image hashes, including removed files and entry ordering.

Website publishing button: `WebsiteHosting.test.tsx` covers Publish (one click, then
a dialog with the link), Online, Update, a draft that is still being rebuilt, a
reader without write rights, the conflict refusal, unpublish and a history entry
for a version the server dropped. For a drive without a server (no request until
Publish is clicked) and a server without `ATOMIC_WEBSITE_ORIGIN` it checks the
explanation, and that Cloud Server is offered only when the account service says
`website_hosting: true`, with a price only when it names one. A 503 still reports
an error. `accountProviders.test.ts` checks that both come from one request.

Website error recovery: Chromium verifies an unreadable selected image emits the
Store toast and console error, replaces the loading placeholder, disables publication,
and recovers after repairing the selection. Explicit retry is available.

AI side panel after a reload: `AISidebarContext.test.tsx` covers which chat comes
back, per agent, and `reopenedChat.test.ts` reading it from the server of the
personal drive or giving up on it. Not covered: the panel in a real browser.

AI sidebar navigation: browser coverage checks the default visible chat list,
its header new-chat action while collapsed, and reopening saved replies without
changing the main URL. Switching chats checkpoints the current message first.
Successful reply persistence clears error descriptions using Resource.remove.

Website media: a real browser test uploads a private PNG, renders it in the draft,
publishes it, and checks decoded image dimensions and a separate HTTP asset as an
anonymous visitor. A browser test optimizes a 6.55 MB JPEG without changing its
source. The object-store adapter test checks blob storage, project isolation and
publication gating; this is not a live S3 bucket test.
Unit tests cover image packaging, document pictures, media limits, reference reload persistence and batch row save failures.

Website publishing UX follow-up (2026-09-15): the Chromium publishing E2E now
uses one-click Publish / Update and the link in the dialog, checks a single primary
action and no manual status refresh control, and verifies a failed hosting request reaches the
standard Store error pipeline (visible toast plus console error). Desktop/mobile
screenshots exercise the preview-first layout. The document and
Assistant design scenarios publish the same way; the Assistant one reads the published
files back and checks that private rows and fields are not in them. Versions are listed by date.

Self-hosted website publication (2026-09-15): `atomic_lib` website tests cover
bounded packages, unsafe paths, content identity, private upload, activation,
stale revisions, rollback and unpublish. The Actix website HTTP test uses a real
DB and signed requests to check private preview, anonymous refusal, customer
hosts excluding API routes, and drive-root publication authority. `website-publishing.spec.ts`
needs a server with `ATOMIC_WEBSITE_ORIGIN`: Chromium completed private document -> publish,
an independent signed-out browser read, draft isolation, republish, rollback
and unpublish (1 passed, 7.7s). No model API or cloud service is mocked into this
publication path. `hostingClient.test.ts` checks trusted-origin signing, no key
in the payload and conflict refusal without retry. SaaS deployment, production
TLS/DNS, load testing and full-suite/CI validation remain outside these checks.

Websites as HTML and CSS files (2026-12-26), vitest in `chunks/Website`:
`buildWebsite.test.ts` builds from a real `Store` (rows, sorting, filtering, the
500 row cap, documents, pictures, relative links, what is removed from html, svg
and css, the problems, edit mode, and the changes that ask for a new build; the
table query itself is mocked). `websiteSource.test.ts` covers changing one text in
the source, `convertWebsite.test.ts` and `websiteModel.test.ts` the conversion of
version 1, limits and the building mark, `websiteTools.test.ts` the Assistant's
tools, `previewHtml.test.ts` and `websiteExport.test.ts` both renderers.
`websiteWidth.test.ts` has made-up sizes: the check at 390 pixels has not run in a
browser.
`websiteCases.json` has small websites with their expected problems. `buildWebsite.test.ts`
and `server/src/mcp/website_tests.rs` both read it, so the two checkers cannot drift apart
on rules that need no live data. `website-errors.spec.ts`: a broken link as one line with
Fix with AI and Publish off, and the building and stopped screens.
`website-export.spec.ts` takes WEBSITE_EXPORT_URL pointing at the extracted
archive of `website.spec.ts`, and skips without it.

Editing a website on its page (2026-12-26): `websiteInlineEditing.test.ts` covers source
rights/private ancestry, text type, changed source value and pending-save failure,
`WebsiteFrame.test.tsx` the frame's sandbox. `website-editing.spec.ts` edits a text, a price
and a document in Chromium and checks the row, a refused change after somebody else's edit,
Escape, and that links do not navigate. `website-unhosted.spec.ts` edits at 390 pixels in a
drive without a server, and what Publish says there. WebKit was walked through by hand
(Playwright's Linux build), not in CI. Not covered: the Mac and iOS apps, a real screen
reader, and writing with an input method (Chinese, Japanese).

`renderWebsite.test.ts` covers rich-text escaping, rejected media and links,
deterministic hashes, inherited private permissions and pending-save refusal.

App runner production regression (2026-09-12): `plugins.spec.ts` exercises
release publishing, manual preview/apply, missing-target refusal and manifest
credential discovery against the embedded production frontend.
The runner must use Vite's worker bundling: copying only its entry with `?url`
left shared library imports missing in production. The publish-button assertion
also catches an obsolete English catalog entry rendering an empty label.

Queued child saves (#2538): `browser/lib/src/commit.test.ts` checks that saving a
child before its parent returns `queued` without posting or requesting local
persistence, retains its edits, and later posts parent then child and clears
pending work. `renderWebsite.test.ts` checks that website publication rejects
both `offline` and `queued` results. These unit checks establish save-result
handling, not OPFS crash durability or independent replica coverage.

Save acknowledgement: `browser/lib/src/save-acknowledgement.test.ts` reproduces
an online genesis POST failure reported as persisted. It verifies pending/backoff
saves return offline and a later acknowledged retry preserves the subject.

Offline edits in the desktop app on another server than its own node
(2026-12-26): `browser/lib/src/outbox-client-db.test.ts` ("a native shell with a
client database") covers queueing, delivery on reconnect and after a restart,
never sending to the embedded node, a commit without an answer (Chromium and
WebKit wording), a database that is still opening, and a refused edit that is not
stored. `native-offline-writes.test.ts` keeps the refusal without a database.
The database is a fake: the packaged app with a stopped server is a manual check.

Installation prerequisites: `browser/lib/src/plugin-installation.test.ts` checks
unhosted rejection without a server call, missing server resources, network
failure and successful server visibility. The provider setup browser flows
(`app-setup.spec.ts`) moved to atomic-plugins with the providers.

Plugin background runs: `server/src/handlers/app_background_test.rs` runs a
generic JS module through `POST /app-background` and the runner: nothing runs
before a person turns it on, slices continue and failures back off, a new
release, a lost right and a foreground claim stop a run, a target outside the
drive is refused and the `background` declaration is validated. A scripted
module checks the rights during a slice: a paused or revoked Installation and
an actor who lost write stop the next call, a write outside the scope or on a
plugin's own records is `forbidden`, bodies and imported Files are signed by
the Installation's agent, only the actor gives a run a `request`, `net.fetch`
is `unsupported` (so it cannot carry the key grant), and a spent write budget
ends the slice with the run continuing later and no failure recorded. What a
run may save from another server is tested there too: each kind of value on a
host that was not shown, one that was, what is held here or was there already, a
body whose picture becomes a link, and a listener that sees no request.
`other_servers.rs` has the ways to write a picture in Markdown, `scheduler.rs` a
run that applies itself, and `app_endpoints_test.rs` that a person is not held to
it. A trigger and a background sync use the same host, but have no test of their
own for it. Not covered here: two nodes competing for the lease, and the per-slice byte cap
for imports with real downloads. Without consent to write, the same
file checks against a stub proxy that a `POST` goes out only to a proxy that
advertises `read-only-requests`, always carries `x-atomic-read-only`, that the
proxy's `read_only` refusal reaches the plugin as "needs approval", and that
no `PATCH` leaves the server. `app_endpoints_test.rs` imports an image through
the test-only fetch hook: the File is under the row, the body shows it by its
download URL, a second import adds nothing, and bytes equal to someone else's
File leave that File alone. The whole path with a real package (a Notion
workspace, a kill mid-sync, the confirmation dialog) is
`integrations/syncables/e2e/background-sync.e2e.mjs` in atomic-plugins, against
a mock proxy or (`E2E_PROXY=real`) the integration proxy's own code with
PostgreSQL, run by hand until its pinned server has background runs.

# Testing coverage map

Columns that arrive late: `table-page/src/TablePage/useTableColumns.test.tsx`
covers a row class or property that comes in after the table asked for it, and
the retry. `embed/embedStore.test.ts` covers the phone page asking its host again
for what was missing, and `changes_between_two_polls_are_told_too` (Flutter
bridge) the store events the app relies on. No test opens the app during a sync.

A row class that is gone: `table-page/src/TablePage/missingClass.test.tsx`
covers the columns taken from rows, views and row defaults, the class arriving
after all, who is offered **Restore columns**, a restore that fails at each
step and is repeated, and rows the person may not change.
`table-missing-class.spec.ts` restores a Household chores table on a drive
without a server. No test covers two people restoring at the same time, or
rows left over outside the table page (dashboards).

System notifications of the Flutter app: `lib/src/host/news.rs` tests decide
what is new (first look silent, a new phone that gets its drives later, a drive
that arrives whole, late lines, own and blocked authors, answered chats,
mentions, replies and comments, the Trash, sealed direct messages, who gave a
task, a server that does not answer that, one item for an event that is in the
Inbox too) and what goes in the Inbox (a reply, once per event also with the
web app, another device or a second look; a mention only when no server writes
it; muted kinds, blocked people, the Trash, answered lines and lines that were
on the screen).
`flutter/test/atomic/notifications_test.dart` covers the words, the stable id,
acknowledging only after showing, foreground and account rules, taps, and the
summary of a group with what a tap on it opens (over a fake of the plugin's
channel); `packages/atomic_chat/test/notifications_section_test.dart` the live
section and full list (on a phone also what is read under another page) and a
comment's page; `useShowComment.test.tsx` the page opening its comments;
`views/ChatRoom/showComment.test.tsx` a chat that stays at the message it was
opened at while the rest loads (jsdom with made-up heights, no real layout);
`MessageNotifier.test.tsx` that the page in the app reads the Inbox but leaves
telling and writing to the phone, and that the web app does both;
`flutter/test/screens/notifications_row_test.dart` the question, a refusal and
the settings row; `background_sync_test.dart` the look at the end of a run.
Not covered: the plugin on a real phone (lock screen, a cold-start tap, a tap on
a folded group, Doze),
iOS, and a background run against a real server.

Waking phones: `lib/src/host/wake/tests.rs` decides whose phone a commit or a
synced state wakes (members, public chats, no rights, own changes, edits,
assignees, the Trash). `server/src/push_devices.rs` tests cover the signature, the rate
limit, refused endpoints, the cap and a phone that changes account;
`server/src/wake.rs` the pace, the full queue and the requests per host; `push_gateway.rs` which FCM answer drops a token.
`server/tests/it/push_wake.rs` runs a real server with a local push service: one
empty wake-up for the other person, and a device forgotten after `410`. Not
covered: real FCM, a sync from a peer end to end, and the notifier leaving out a
push to a phone that was woken.

Being told about a share (`access-granted`): `lib/src/host/shares/tests.rs`
decides who is told (not the sharer, the maker, someone named on a parent, a
second right, a conversation, app agents, public), the limits, and that lost
access takes the name away. `server/tests/it/shared_with_me.rs` runs a real
server with two agents whose private drives are not on it: a drive, a page in a
drive, access taken away, no signature, an accepted invite. `news.rs` tests that
the phone tells each once and leaves out what is listed or blocked. That only
opening the notification adds it to the lists: `inviteHostDrive.test.ts`,
`NotificationList.test.tsx` and `share-by-atomic-id.spec.ts` (web),
`a_share_is_listed_when_its_notification_is_opened` (Flutter bridge) and
`packages/atomic_chat/test/assistant_screens_test.dart`. Not covered: the
Android notification on a real phone, and a target on another server than the
one the web app uses.

Push messages of the Flutter app: `flutter/test/atomic/push_test.dart` covers
which servers get the endpoint and when (off without a Firebase project, a new
token, a new server, an older server, sign-out with and without a connection,
another account) with a fake Firebase and fake servers;
`flutter/test/atomic/push_wake_test.dart` what a push starts (one run for a
burst, a push during a run, a run that is stopped halfway, one run at a time per
process, one look for news without compacting the store).
Not covered: a real Firebase message, WorkManager on a phone, Doze, and
`/push-devices` of a real server.

First saved-view drafts: `useTableView.debounce.test.tsx` holds initial view
creation/table linking while later filter edits arrive, then verifies the latest
owned draft is saved. It also covers coalesced creation, table/view navigation,
empty-table hydration and rejected saves. The gated-commit browser case in
`table-views-filters.spec.ts` checks the repaired value through a real save and
reload. Initial link rejection is reported without claiming success; automatic
link retry and broader SDK persistence recovery remain outside this repair.

TablePage follow-ups: `useTableViewRename.test.tsx` exercises captured inactive
tab identity, real asynchronous resource loading, membership/owner checks and
permission/account changes during loading. `PropertyForm.test.tsx` checks unique
accessible name/error identities, disabled input, shortnames and resource-scoped
focus; the existing number-form regression retains explicit text-format saves.
The application `table-page-derived-compiler.test.tsx` executes the actual hook
through the production React 19 compiler and changes only engine readiness.
The production readiness and seasonal-clock fixes already exist on develop.
`TableHeadingMenu.test.tsx` opens the actual column menu and exercises schema
detachment, explicit deletion, retained errors after the heading unmounts, and
retry after a failed delete. It supplies SDK save results rather than exercising
the network. `TablePage.test.tsx` exercises the close handler against newer
search parameters, including another column editor.
The TablePage row-selection and undo tests cover expired callbacks, read-only
transitions and retrying only the unfinished steps of a partially applied undo.
Quick-add tests cover binding queued commands to the callback that accepted them
and suppressing success callbacks after navigation. Saved-view tests cover
loading and ownership checks and one default view for concurrent first writes.
Configuration-dialog and external-column tests cover pending saves, retained
drafts after failure and retry. Number forms cover fractional range bounds and
invalid precision input.
View query tests cover unresolved computed filters, the implicit timer Duration
column, and shared filter and aggregate clock values in tables and dashboards.
Date format tests cover independent radio groups and the saved legacy value
remaining selected until explicitly replaced.

`TableFilterValueInput.test.tsx` retains incomplete numbers, unsafe integer
strings, unknown choices, false/zero and incomplete JSON. Filter-bar/chip tests
cover missing-column removal, unsupported stored operators, deduplicated Add
choices and retained callbacks after busy/unavailable transitions. Local filters
remain editable on read-only tables; an optional busy lock is a host capability.
`DialogGlobalContextProvider.test.tsx` checks that unmounting an open dialog
restores the underlying rendered and live stack under Strict Mode. The new
table-view browser journeys exercise numeric repair and inactive renaming through
the actual application, including reload and desktop/mobile captures. Their
execution results belong to the exact tested commit's validation report.

Table format controls: `browser/table/src/schema/PropertyFormatFields.test.tsx`
checks the existing date radio choices/previews and uncontrolled precision input,
including host change/blur callbacks, bounds and error rendering.
Quick-add presentation: `browser/table/src/QuickAddBar.test.tsx` checks the
existing local serial queue, preservation of newly typed text, and reporting a
failed request while continuing already accepted submissions.
Stored table-view configuration: `browser/table/src/views/configuration.test.ts`
covers backend-free legacy formula decoding, permissive saved formats, raw
action values, quick-add JSON, aggregate specs and column/filter identities.
The existing Atomic parser/row-action suites exercise compatibility re-exports;
formula execution still needs the real WASM evaluator.

Filter-chip presentation: `browser/table/src/filters/FilterChip.test.tsx`
covers host value/operator/removal callbacks and the existing numeric/date/now
input policy, including closing a filter's popover when removal is requested.
`QuickAddFields.test.tsx` covers retaining additional stored presets on edit.
Actual-component Chromium checks cover edit/readback, operator
selection, Escape/reopen/removal and desktop/mobile layout; these are component
fixtures, not a claim of full backend-integrated TablePage coverage.

Plugin discovery: `PluginRuns/pluginCatalog.test.tsx` covers parsing the remote
plugin catalog, which entries unlock "Show experimental plugins" (entries
that need API plugins don't), and a remounted hook rendering the cached catalog
on its first render without fetching again; `helpers/integrationVisibility.test.ts` covers the
stored preferences. `PluginRuns/proxyCatalog.test.ts` checks the integration proxy's app index and its fallback for older proxies, credential-free requests, search over ID, name and description, and the fifteen-second discovery timeout. `integration-visibility.spec.ts` checks that the proxy's services appear only after opting in, with their OpenAPI links and search, also on a drive with no experimental Drive apps. No "Show API
plugins" toggle is offered.
The same spec opens a link to one app (`/app/apps?app=…`): only that card, also for
an experimental app, and the full list when it is unknown. `GettingStartedFlow.test.tsx`
checks that starting from such a link returns to it; `hostStore.test.ts` which service
icons are accepted.

Installing a drive app: `plugin-app.test.ts` (lib) counts the saves of a new app and how
many wait for one another, since each is a round trip to the server, and checks what is
left when a part or the app's key cannot be saved. `catalog-app.test.ts` checks that the
download overlaps the vocabulary, that a refused module leaves no app, and that an
install that failed never says it is creating one. Not covered:
the time an install takes against a real server.

Tables an app declares in its manifest: `app-manifest.test.ts` (lib) covers which
manifests are refused, that nothing is made while a type is not published, that
installing makes every table with the published classes and changes none of those, and
that an update adds tables and columns before the code, keeps the table it had and a
person's own columns, and makes nothing twice after being cut off at any save.
`catalog-app-tables.spec.ts` installs and updates such an app in a drive with and one
without a server, with its types served by the test. Not covered: types read from the real
atomicdata.dev, and updating one app on two devices at the same moment.

Drive apps call the integration proxy through the host. `proxyConnections.test.ts`
covers PKCE, signed redemption and delegation, one-time handoff consumption,
and frame-bound capabilities. `hostStore.test.ts` checks that the host relays
requests only to the configured proxy origin and proxy routes.

Packaged apps in a drive no server hosts: `device-package.test.ts` (lib) covers
reading the zip, server-only permissions, storing the Release and the view's
classes, that only an `active` Installation runs, and that an update or a failed
install leaves no old Release. `hostStore.test.ts` covers the grant and rights
bounds the page enforces there, since the person signs the app's writes, that an
open frame stops when its Installation is paused, revoked, a draft or gone, and
that an app cannot change what is installed; `appFrameDocument.test.ts` the frame file's CSP hashes and that it
takes no code outside a sandbox. `service-connect.spec.ts` installs and connects
in such a drive, reloads, connects a second service, pauses and uninstalls, and
checks that no plugin, app or commit request reaches the server. `app-discovery.spec.ts`
connects a service from the New page's search in such a drive, checks that it is
listed only for a search by its name and marked Experimental, and that the Get
started task "Connect an app" opens the Apps page with the experimental apps in
view without changing the setting; `creationApps.test.ts` covers which catalog
apps and services that search finds. Not covered: whether that task ticks itself
off after a connect (only `deriveAdvancedSteps` in `useOnboardingProgress.test.ts`). `syncables-connect.spec.ts` does the
same with the real Syncables package, but only when `SYNCABLES_ZIP` is set, so
not in CI. Not covered: a Cloud Vault restore of an installed app, and moving the
drive to a server, which breaks its apps (see `planning/app-marketplace.md`).

The generic snapshot mapper and shared integration proxy mock are tested in
the [Atomic Plugins repository](https://github.com/ontola/atomic-plugins/tree/main/integrations/localthought).
The mapper tests cover import proposals and stable identities. The mock tests
cover signed requests and frame capabilities with synthetic data.
Run them from an Atomic Plugins checkout.

```sh
node integrations/tooling/link-atomic-server.mjs
node integrations/tooling/run-lane.mjs localthought --tier unit
node --test integrations/localthought/mock-proxy.test.mjs
```

Finding another table (#1807): `TablePage/ColumnFilterDropdown.test.tsx`
(jsdom) checks the table's column-filter menu names its input "Find a column…"
and, when nothing matches, offers "Search the drive for …", which opens the
search overlay with the query on Enter. `components/overlayState.test.ts`
checks the pre-filled search query is dropped on close and on a plain open.
The labelled header search button is not covered beyond `test-utils.ts`
still finding it by its `Search (` title.

Issues view: `TablePage/Issues/issueStatus.test.ts` covers reading open/closed
status tags and booleans, picking close/reopen targets, and title/`#number`
filtering; `browser/e2e/tests/issues-view.spec.ts` covers the Issues view for
tracker tables.

`browser/e2e/tests/task-list-view.spec.ts` checks saved Task list tabs,
date-group creation and reload, board membership, opening discussions,
completion, searching completed rows and keeping the active tab visible on a
phone. It also checks that quick entry remembers a due date choice across
reloads and that section dates take precedence. `QuickTask.test.tsx` covers
per-agent defaults, week rollover, retrying a one-off date or repeat, and
routines; `done.test.ts` that a task made with a repeat matches setting it later.
Repeating an interval after the last time instead of every calendar period:
`task-routines.test.ts` and `lib/src/host/tasks.rs` hold the same rules (late,
early, skips, undo, personal, switching both ways, malformed plans),
`routines.test.ts` the history, `TaskSchedule.test.tsx` the menu and
`task-list-view.spec.ts` one switch and back. The check-ins dialog for it is
not covered in Playwright.
`task-context.spec.ts` checks that the compact task bar retains its controls
without duplicating the title on the task page, and keeps the title when
showing an assigned comment.
`TaskGroupCreate.test.tsx` covers local dates, clear, retry and cancel.
`TableViewTabs.test.tsx`, `viewCatalog.test.ts` and `taskList.test.ts` cover
eligible tables, adding and changing views, and saved filter defaults.
`newTask.test.ts` checks the first save with an explicit, inherited or cleared
due date.

Table cell readability (#1808): `helpers/dates/dateInput.test.ts` covers
reading typed dates (unpadded, year-first, locale order in en-GB/en-US/de/nl,
eight bare digits) and rejecting impossible or two-digit-year dates.
`EditorCells/DateCell.test.tsx` (jsdom) checks the date cell stores once, on
Enter or when it closes, never per keystroke. `EditorCells/TruncatedText.test.tsx`
checks the tooltip and the selected-cell panel for cut-off text; jsdom has no
layout, so widths are stubbed and the panel's `:focus` rule is checked by
selector, not by rendering. `tables.spec.ts` "create and fill" and
`table-templates.spec.ts` "Plant care" still type dates as `ddmmyyyy`.

Typed app setup: `browser/lib/src/plugin-setup.test.ts` covers shared input validation,
partial model drafts, forbidden arguments and size limits. It also validates resource JSON
setup declarations: detached round-trips, supported constraints, malformed schemas,
choice hints and rejection of unknown keywords before form/model use. `AppSetup/setup.test.ts`
checks that credential values are redacted from reported host errors and that no setup
actions are registered.
The provider setup E2E (`app-setup.spec.ts`) moved to atomic-plugins. Live
authentication, installation recovery and arbitrary authored setup execution
are not covered here.

`runtimeIntegrationConfig.test.ts` covers the integration-proxy setting, the
deployment default and rejection of invalid proxy origins.

The standalone browser-only Devonian demo (`chunks/DevonianDemo/`, the
`/app/devonian-demo` route, and `browser/e2e/tests/devonian-issue-sync.spec.mts`)
and the `integrations/github-issues/devonian` bridge were removed along with
the `devonian` dependency; their coverage no longer applies. GitHub issue
sync tests moved to atomic-plugins with the provider.

What is tested, at which layer, and — the part that matters — **what is not**.

This exists because the protocol is far better tested than the glue around it,
and that imbalance is invisible from a passing CI run. Every production bug in
device sync so far has been in a layer this document lists as uncovered.

**Keep it current.** When you add a test, add the row. When you find a blind
spot, write it down even if you are not fixing it today — an admitted gap is
worth more than a forgotten one. When you fix a bug, ask which row would have
caught it, and if the answer is "none", that is the row to add.

---

## WASM database opening

`populate::tests::defaults_avoid_repeated_property_reads_within_each_file` checks how many resource reads an add-only import makes when definitions are already present. The redb unit test `buffered_writes_preserve_final_values_per_tree` covers same-key writes across tables, deletions, reinsertion and empty values before and after the bootstrap batch commits.

Main-thread embedding (2026-11-22, #2633): `lib/src/db/snapshot_backend.rs` tests the dirty flag, a redb store surviving an export/import roundtrip, and an encrypted snapshot (ciphertext on export, wrong key refused); CI type-checks `atomic_lib` for wasm32 with `--no-default-features --features db,wasm`. Not covered: `snapshot_load`/`snapshot_save`/`flush_snapshot` (async OPFS), `WebSocketTransport` and `device_key` (IndexedDB and WebCrypto) all need a browser and have no test.

`browser/lib/src/resource-loro-lifecycle.test.ts` uses V8's full-GC object query
to verify that abandoned hydrated Resources can be collected. It also retains
the old public Loro document across `clearUnsafe()` and an authoritative snapshot
replacement: that document stays usable, its edits cannot dirty the current
resource, and edits to the replacement still enqueue normally. These are
in-memory observer lifecycle checks; they do not reset OPFS or replace stored
resource history.
`resource-loro-lifecycle.spec.ts` repeats the collection check against the real
production browser web/WASM runtime: Chromium collects 40 temporary resources
hydrated from snapshots while a deliberately retained resource and public
document remain usable. Local browser validation also passed the existing
ClientDb edit-persistence test.

`browser/lib/src/client-db-open.test.ts` covers `ClientDb.open()` success,
wrong-key cache recovery, and propagation of blocked/corrupt-storage errors.
The save-state and crash-durability browser tests exercise the generated WASM
factory through the real worker and OPFS; the async constructor is no longer used.

`browser/lib/src/client-db-progress.test.ts` models a serialized worker with
three six-second writes ahead of a point read. Both owning and follower tabs
must return the persisted state after the queue drains, without a false
ten-second timeout. They also wait through a slow worker restart and keep
receiving queue progress afterward. The watchdog rejects a read after ten seconds with
no earlier-request progress. Later replies, unknown request IDs and progress
from an old leader cannot keep a lost read alive. These deterministic adapter
tests reproduce a queueing defect consistent with the catalog-create timeout;
they do not establish its sole historical cause or replace live-worker E2E.

## E2E isolation and performance harness (#1461)

`search.test.ts` verifies search-cache invalidation only evicts memory entries,
without deleting persisted resources or adding pending database writes.

`bootstrap.test.ts` verifies website language properties are ready from bundled
definitions without fetching atomicdata.dev. The discussion badge test uses the
shared reconnecting reload helper before asserting device-local unseen state.

A live Dagger service probe confirmed identical definitions share a process,
while a per-instance runtime environment variable starts a distinct process.
Shards now vary runtime identity while sharing binary builds. This probe does
not establish full Dagger E2E acceptance or a supported worker count.

`loro-selection.test.ts` checks cursor preservation across a remote metadata
update followed by keystrokes before and after queued timers. The scoped
loro-prosemirror 0.4.3 patch restores document and selection atomically.

`loro-typing-history.test.ts` exercises ordinary typing and fallback formatting
with real ProseMirror transactions and Loro documents. Its synthetic imported
history reproduces redundant inclusive-mark operations without private document
data. Assertions cover materialization counts, formatting-history growth, text
container identity, UTF-16 edits and persisted marks.
`loro-typing-collaboration.test.ts` covers undo/redo followed by typing, concurrent
text/format convergence without import echoes, duplicate paragraph mappings and
multi-step composition fallback. `editor-typing.spec.ts` runs against the built
GUI, checks that real keystrokes avoid `toDelta`, and verifies text after reload;
it records frame timings without a machine-dependent timing threshold.

`loroBodySeed.test.ts` covers two writers who open the same empty page before
either has the other's body (#3416): both texts show after the merge, also when
one's right to write arrives late and with the app's own editor schema; a body
that exists is left alone; the empty body writes no operations of the device's
own; and the seed's container ID never changes. Not covered: two real browsers
on one page (no e2e), and the headless AI editor's seed matching the open
editor's for the same page.

`documentUndoSession.test.ts` covers document undo/redo across editor bindings,
authentication-session isolation, system/remote changes and callback ownership.
`browser/e2e/tests/document-undo.spec.ts` checks undo and redo through the
Data View round trip, including persisted content after reload.

`store-search-server.test.ts` checks that authoritative server lookups after
imports do not wait on local indexing or WebSocket readiness.

`cargo test -p atomic-server --test build_assets` exercises content/settings
cache separation, corrupted Brotli recovery and concurrent atomic publication.
`cargo test -p atomic-server --test build_plugin_runtime --features wasm-plugins`
builds a tiny release workspace using the production runtime build script. It
checks that nested Cargo completes while the parent holds its release lock and
that the server embeds a real WASI component, including with a custom target dir.
The context-menu E2E flow catches title blur stealing focus from the menu;
Enter retains its explicit handoff into page content.

Dropdown keyboard modality (#2656):
`browser/data-browser/src/components/Dropdown/keyboardNavigation.test.tsx`
renders the canonical shared menu with its real portal and theme. Searchable,
non-searchable, button, keyboard-opened and touch-primary menus retain selection
when the pointer retargets without changing viewport coordinates. Actual mouse
movement switches input mode; the next arrow restores selection, skips disabled
items and dividers, and Escape closes the menu. These DOM tests synthesize the
retargeting events; they do not establish which event fired in a past CI trace.
`columnOptions.test.ts` checks adding, moving and deleting board columns: changes made at once, where a new tag goes, that a shared property or tag is never written, that deleting a column keeps its tag, and that a failure halfway leaves the column in place. `KanbanColumn.test.tsx` checks which items the column menu offers, `optionOverrides.test.ts` how a table's own names and colors for shared options are read and merged. `kanban.spec.ts` renames and recolors a shared status (the tag itself unchanged, also shown in the table view) and adds, moves and deletes a column with a card on a drive without a server. Not covered: two people changing the columns of one board at the same moment (the last one wins).

Adding a row in a filtered view: `rowDefaults.test.ts` checks which filters give a value, per datatype and operator, and that a value the column refuses is left out. `useCreateRow.test.tsx` checks that explicit values win over filters and filters over the table's defaults, and that `null` unsets. `taskList.test.ts` does so for task lists, `quickAdd.test.ts` for the quick-add button, `useHandlePaste.test.tsx` for pasted rows and `TableResource.session.test.tsx` for a new row in the grid. `kanban.spec.ts` adds a card and a grid row under an assignee filter, on a drive without a server. Not covered: a row inserted with Shift+Enter, the calendar and timer in a browser, and the app-hosted board.

A board added to a plain table: `createSelectProperty.test.ts` checks that a new Todo, Doing and Done column takes the shared options when it reuses `task/v1/status`, and that other options get a property of their own. `kanban.spec.ts` drags a card to Done and back on a drive without a server, alone and next to an issue tracker, and checks `completed-at`. Not covered: boards made before this, whose own Done in `task/v1/status` still completes nothing.

`KanbanCard.test.tsx` checks empty and multiple assignees, the accessible column label, avatars and separate navigation for profiles and cards.

The Kanban browser test waits for filter focus and distinct non-null selections
after both arrows, while retaining its Escape assertion.

`node --experimental-strip-types --test browser/e2e/scripts/*.node.mjs`
checks process-group ownership with concurrent real HTTP servers, ephemeral
ports, unrelated-service preservation, startup failure and worker disconnect
cleanup. Additional Node checks cover hardware budgets and checkout locking.
These run through the E2E package test script in recursive JS tests.
Playwright provides accounting, reports and step timings. Custom build caches,
host sampling and matrix-acceptance scripts were removed to simplify maintenance.
`node --experimental-strip-types --test scripts/e2e-budget.test.mjs` validates
CI overrides without mutating the profile or coverage selection.
`pnpm --dir .dagger test` also exercises the actual Dagger module against a
recording SDK double: lint must not construct a WASM build, CI validates and
forwards budget arguments, and E2E applies them to shard and clone settings.
Rust checks cover the standalone `rust-test --test-threads` override, unchanged
host defaults and build/retry/coverage arguments, and rejection of invalid
budgets before constructing containers. Nextest's group limits remain in force.
These checks run before Dagger in CI and reproduce the incomplete merge in
`2ccff0976`; they do not substitute for container or browser execution.
The existing full-snapshot duplicate-import test also covers parent-only resources
through initial sync, replay and later offline edits.
`parent_only_existing_resource_cannot_be_pushed_through_another_drive` verifies
that resolving their stored parent does not permit a cross-drive overwrite.
`initClientDb.handoff.test.ts` checks the deferred anonymous startup and identity
handoff guard.
The ontology E2E test gates an earlier instance save's completion while the next
form is open, catching stale cleanup that empties the new form.
The existing browser diagnostic/failure-state tests cover bounded retained
attachments; the renderer load probe adds only timing metadata.

`session-fixtures.ts` is an opt-in closed-profile clone experiment, currently
used by drive-scoped dashboard and table/view specs with
`ATOMIC_E2E_CLONE_SESSION=1`. Every test gets
separate browser files, device ID and project drive; each worker reuses its seed
agent. Cold identity/storage/account tests keep the fresh fixture. Full-suite
acceptance with this setup remains pending. Playwright 1.63 uses a documented,
version-specific Chromium preload compatibility flag; browser cross-world
service-worker isolation is outside this validation (see the E2E README).

`template.spec.ts` exercises each actual generated Next/Svelte site independently,
using the fresh drive from `before()` instead of provisioning a second drive.
Both can run in parallel. All timing/coverage claims require actual suite runs:
five unfiltered Chromium passes per high-worker setting, skips reviewed, are
still pending. See `planning/e2e-concurrency.md` for live measurement status.

## New-resource catalog

`creationCatalog.test.ts` covers catalog completeness, multiword search and the
assistant request's parent context. `new-resource-catalog.spec.ts` covers template
search, autofocus, outlined arrow-key selection, Enter activation, clearing and
search-only layout, table creation inside a folder, mobile layout and retaining the assistant
request from either input before a model is connected, plus nested website template creation.
Actual model generation is not exercised by these tests.

Cold dev-drive preparation has a finite 60-second local fixture budget. Catalog
search/filter/keyboard assertions and template creation with a server-confirmed
folder parent run as separate tests, preserving both outcomes without spending
their shared body budget on preparation. In `get-started.spec.ts`, tests of later
sidebar, invite and portal behavior prepare their fresh workspace in a bounded
90-second fixture; the dedicated onboarding journey still covers the complete
flow. Assertion limits, diagnostics and the normal body budget are unchanged.

Local validation (2026-09-11): all 840 data-browser unit tests and all five
new-resource Chromium E2Es pass, including nested website import. E2Es used
the existing local backend and WASM assets, not a fresh Rust build.

[Blank-table retry](browser/e2e/tests/blank-table-retry.spec.ts) rejects the first table save after its row class has been saved. It queries the server over signed HTTP after each attempt, checks that the original class is reused, and reads the saved table’s class reference. The [dialog test](browser/data-browser/src/components/forms/NewForm/CustomCreateActions/CustomForms/NewTableDialog.test.tsx) exercises the retry with the real SDK store.

New Table's "Use an existing row type" picker (`SearchBoxWindow.test.tsx`, vitest):
an external class the store already fetched is found by a partial shortname,
name or description, marked with its origin and not listed twice next to the
server's results, and a pasted URL is still selected directly. The server search
is mocked. There is no E2E. A class the store has not fetched (after a reload,
say) is only reachable by its URL.

## Calendar feeds

`lib/src/calendar_feed/tests.rs` covers the calendar text (escaping, folding, whole days), a moved, cancelled and deleted event, a wrong, replaced and too short token, a feed in a shared drive, a setting that its owner did not sign, whoever changed it and however it arrived, the signed text, the server's agent, a feed that arrives by sync, lost read rights, private drives and rules, and the `include` rules. `server/src/handlers/calendar_feed.rs` fetches the link over the real routes without an agent, with `ETag` and 404. `packages/atomic_sync/test/calendar_feed_test.dart` covers making, changing, signing and renewing one. The bridge test in `packages/atomic_sync_flutter/rust/src/api/resources.rs` opens a feed that was signed through the bridge. Not covered: subscribing in Google Calendar, Outlook or Apple Calendar.

## Trash

`browser/data-browser/src/actions/trashActions.test.ts` checks which actions
are available as the resource parent and the drive's Trash folder load or
change. The Chromium `delete resource` test checks the menu after a reload.

`lib/src/trash/tests.rs` (`cargo test -p atomic_lib --features db-redb --lib -- trash::`)
covers `trash` / `restore` / `is_trashed` against a real `Db`: reparent plus
`trashedFrom`, restore, the no-op cases (trash folder, drive, already trashed),
the property-subject refusal, restore falling back to the drive when the old
parent was destroyed or never recorded, a stale trash pointer being replaced,
deep versus direct `is_trashed` and parent cycles, and collections hiding
trashed members (direct and under a trashed folder, Sudo and a normal agent)
unless `include_trashed` or the query lists the Trash itself.
`lib/src/search/tests.rs` covers search hiding the same by default, with
`include_trashed`, scoped to the Trash, and the filter-only path. Not covered:
the `include_trashed` HTTP query param on `/search` and collections (no server
integration test), the Flutter `delete_canvas` move-to-trash (the bridge crate
has no trash test), and concurrent first-use creating two Trash folders.

## Publication feeds

`lib/src/db/feed_log.rs` (`cargo test -p atomic_lib --features db-redb --lib -- feed_log`)
covers numbering, skipping an unchanged record, delete and destroy taking an
item back, redact removing the earlier rows, that storing a `FeedEntry`
appends to its feed in the same batch, that a node that does not serve feeds
logs nothing, and an entry moved to the Trash with `trash()` leaving its feed
and coming back with `restore()`. `server/src/handlers/sync_feed.rs`
(`cargo test -p atomic-server --lib sync_feed`) reads a public feed over HTTP by
cursor, the snapshot, the 400 for a cursor past the head and the 404 for a feed
the public may not read. Not covered: a feed in the Trash over HTTP, a read
error answering 500, a feed written by a client commit over the network, and a
consumer reading across a server restart.

## Collection page cost

`lib/src/db/collection_perf_test.rs` (`cargo test -p atomic_lib --features
db-redb --lib -- collection_perf_test`) pins what a page of a large collection
reads, by `get_resource_shallow` counts rather than wall clock: a first page
of 2000 commits (anonymous agent) counts up to `COLLECTION_COUNT_LIMIT` (1000)
and stops, on the unsorted and the sorted (`createdAt` desc) path, reporting
`totalMembersIsLowerBound`; a page past the limit (page 40 of 30) still lists
its members; a collection of 300 or of exactly 1000 stays exact without the
flag; commits about a resource moved out of a public folder never count.
`bench_commits_collection` (ignored, `COMMITS=200000 ... --release --
--ignored --nocapture`) prints timings. `browser/lib/src/collection-lower-bound.test.ts`
covers the client: the flag, "1000+", and a list that grows past the count
page by page and ends at the last member. Not covered: no HTTP-level test, no
e2e of the "1000+" display.

## Pre-commit lint gate

`node --test scripts/pre-commit.test.mjs` exercises real Git commits with Oxlint
in a temporary repository using real pnpm 11.10.0 (via Corepack):
initial commits, staged errors hidden by unstaged
fixes, clean staged files with unstaged errors, filenames with spaces,
documentation-only commits, missing dependencies, and preservation of the index
and working tree. Noninteractive recursive lint runs with symlinked dependencies
and incompatible pnpm metadata reproduce issue #1437; the fixture checks that
installed metadata and a dependency sentinel remain untouched. Corepack must
have this pnpm version cached or be able to download it. A stub Cargo command
verifies Clippy dispatch, staged input, and failure propagation; this fixture does not compile the Rust workspace.

## Performance telemetry

Unit tests only. `server/src/telemetry.rs` covers frame classification (a
`GET` of `/query`, `/search` or a collection is `query`; `KEEPALIVE`,
`EPHEMERAL` and `HELLO` get no span), outcomes, the queue/work split, the
inert timer while export is off, route labels and the `client-telemetry`
capability on `AUTH_OK`. `server/src/handlers/client_telemetry.rs` covers
report validation, clamping, the 404 without export, 400 and 413, and that its
kinds and buckets match `browser/lib/src/client-telemetry.ts`, whose aggregator
and reporter `client-telemetry.test.ts` covers. `server/src/trace.rs` checks
that the OpenTelemetry trace layer keeps only the request and frame roots and
field-free spans of the server (not a span recording a subject, not events)
and that exported logs start at `warn`; `server/src/metrics.rs` that HTTP
methods are a fixed set. The Flutter app's start-up report is covered by
`flutter/test/atomic/startup_timings_test.dart` (when it is sent, and what is
in it); the server test compares its kinds, families and buckets with the Dart
source. The native side of a cold start (`MainActivity.noteStart`,
`AppDelegate`) and the launch screens have no test. **Gap:** nothing checks the
spans and metrics that reach a collector, and no e2e checks that the app
reports after `AUTH_OK`. Both were checked by hand on 21 Dec 2026 against a
local `otelcol` with the debug exporter, before the HTTP root span was rebuilt
and the export filters were added; those were not checked against a collector
again.

## Browser WebRTC transport (issue #1396)

`browser/lib/src/webrtc-transport.test.ts` covers frame fragmentation/order,
backpressure and cancellation, bounded queues, caller buffer ownership, malformed
input and close behavior. `browser/e2e/scripts/verify-webrtc.mjs` establishes real
WebRTC channels between isolated browser contexts in Chromium and Firefox and
checks bidirectional 1 MiB transfers and disconnects without an AtomicServer.
The harness is loaded through Playwright routing; ICE and data transfer are real.
`lib/src/sync/browser_peer.rs` tests authentication, replay, drive isolation,
unauthorized snapshot writes, forged commits and outgoing permission revocation.
`browser/e2e/scripts/verify-peer-sync.mjs` uses distinct agents, real signaling,
WebRTC and OPFS with HTTP data access disabled: initial sync, concurrent edits,
presence, attachments, offline reconciliation, reload and signed deletion.
`browser-peer-sync.test.ts` covers parallel negotiation, isolated retries,
departure, membership checks and the per-browser connection bound. It also
checks shutdown during a signaling handshake: the socket closes after opening
without joining a room or scheduling a reconnect.
`verify-peer-mesh.mjs` uses eight distinct Chromium agents: full mesh, ninth-member
rejection, concurrent creations, group presence, attachment replication, creator
departure, offline reconciliation and signed deletion. Rust regressions cover
late snapshots and delayed pulls after deletion (unknown pulls still fail), and concurrent blob replies across independent edges.
`browserPeerSync.test.ts` checks that another member can mint an invitation for
the existing room without restarting its connection.
An invite to edit for a drive that is here: `browser-peer-sync-auth.test.ts` (shown once, only to
its maker), `browserPeerSync.test.ts` and `PeerInvitePage.test.tsx`; native in `webrtc_link.rs` and
`webrtc/tests.rs`, which also has the reader whose refused item must not slow the rest down.
`verify-peer-ui.mjs` checks invitation creation and disconnect in the Sync page.
`verify-native-peer-sync.mjs` runs `atomic_lib`'s `webrtc_peer` example against Chromium: the same
flows between a native node and a browser, an invite while only the native node is online, that the
invited drive goes on the guest's list and reaches a new device of the guest by itself, and the
first copy on a new device of the same person (native to browser, browser to native, browser to
browser), each with a stranger in the room who is refused. In Rust `sync/webrtc/tests.rs`,
`webrtc_link.rs` and `browser_peer.rs` cover that first copy, also from a stranger who holds a changed
copy, and a change to a drive that is not here yet. `peer-arrived-edit.test.ts` covers the first edit
of what arrived over a link, `webrtc-peer.test.ts` candidate gathering that never ends, and
`browserPeerSync.test.ts` which rooms a new device opens. When two devices compare again is in
`sync/peer_rounds.rs`, over a real link in `webrtc/tests.rs` (quiet while level; a write from a third
device and lost access are noticed at once) and `browser-peer-sync-auth.test.ts`. Listing the drive of an
invite is in `helpers/joinedDrives.test.ts` and `views/PeerInvitePage.test.tsx`. Not automated: the "Bring your data back"
step that opens the drive when it lands (checked by hand against `webrtc_peer`, December 2026).
In the desktop app the node does this sync: `desktop/src/peer_sync.rs` tests what it follows (who is
signed in, hosted drives, peer links, sign-out), `browserPeerSync.test.ts` what the page asks and shows,
`desktopDrive.test.ts` which drives a server has, `useCreateInviteLink.test.ts` the invite link, and
`webrtc_link.rs` that an edit in the window crosses as a live frame. Checked by hand in a Linux debug
build against Chromium (December 2026), not automated: first copy, live edits both ways, edits made
apart, a restart, a hidden window and an invite. Not covered: macOS, Windows, two real networks and TURN.
These scripts require built WASM and `ATOMIC_PEER_SIGNALING_URL` pointing to the
SaaS signaling handler; neither starts an AtomicServer data process. The UI script requires
a running app at its configured test URL. They are not wired into CI yet.
Still uncovered: two physical devices, forced TURN, full Firefox drive sync,
public deployment, and interactive rich-text editor/cursor acceptance.

Drives a managed node does not host (a free account's non-personal drive, 2026-12-02):
`helpers/managed/refusedDrive.test.ts` covers the refusal healing, including a failed or
rate limited (429) enrollment lookup and a drive not readable yet on the first refusal
(retried on a backoff, once at a time, stopped on unregister, never for a drive an enrollment hosts).
`browserPeerSync.test.ts` keeps the automatic WebRTC room of a refused or node-unenrolled drive
open and closes it only for a drive the node hosts, so a phone can reach the browser.
`Settings/SyncSettings.serverCard.test.tsx` renders the server card: no sync checkbox, "Not hosted here"
badge or refusal text for an unhosted drive on a managed node, which says it lives on the devices and shows the hosting hint;
a self-hosted server keeps them, and shows Switch for a drive that waits for another server. `syncProblem.test.ts`, `driveSyncStatus.test.ts` and `syncPresentation.test.ts`
cover the problem block, the predicate and the summary line. `managed-sync-presentation.spec.ts`
(Playwright) checks the same page against a real server. `browser/lib/src/store.refused-drive.test.ts` covers that a refusal is not thrown from `save()`, toasted or sent to Sentry
while the app decides, and that the person is told once, by drive name, only when the app leaves the drive alone.
`managed-sync-presentation.spec.ts` also checks a managed node that says it does not admit the drive (mocked `/drive-usage`) against a real server.
Not covered: a real 429 from the account
service end to end, and a phone (Flutter) meeting the browser for such a drive.

A drive that the server in use refuses while it lives elsewhere (2026-12-28):
`IdentityReconcileGate.refusedDrive.test.tsx` runs the gate with a real Store: the drive moves on a signed 401 or 404,
remembered there or not, and never on silence, for a drive that is served, unhosted or placed by the account, on a server
chosen for it, or when the server found refuses the person. Someone who was given a part of a drive, on a server that shows the drive's
genesis certificate, gets no lookup and no refused read. It also covers the way back to the previous server for the next drive.
A server this device does not know is only used after the person says so: the same file checks that it gets no signed request
before a yes, that a no changes nothing and is kept, and that an answer about another drive, person or server does nothing.
`drive-routing.test.ts` sends a parked refused write to the new server, and `useMyTasks.test.ts` asks again there.
The lookup itself is stubbed there; `discoverHomeServer.test.ts` covers it. Not covered: two real servers and a real pkarr relay in a browser.
Signing in with a key and the desktop app follow the same rule (`agreeToDriveServer.ts`). `discoverHomeServer.test.ts` and
`GettingStartedFlow.test.tsx` cover sign-in: known without a question, nothing set before a yes, an answer after the search deadline, a no that
goes on to Cloud Vault, and leaving or another person ending the question. `desktopDrive.test.ts` covers the desktop app, with a host saved
earlier that is asked about once. Not covered: the question in a real desktop app.
In Flutter, `flutter/test/screens/drive_server_question_test.dart` signs in on a fake bridge and network: known, asked, "Not now", the next
start, "Try again", which devices may supply the drive then, and the ways the question ends. `peer.rs`
(`a_missing_drive_can_be_kept_to_own_devices`) covers that rule in the sync code. `agree_to_drive_server_test.dart` covers what is remembered, `node_parts_test.dart` the
package's `agree`, and `hosting_provider_test.dart` a found server on the Sync page. Not covered: a phone with a real server and pkarr relay.

## How to read this

### Interface translations

`browser/data-browser/scripts/check-translations.test.ts` audits all supported
UI catalogs against the English source catalog. It checks missing/empty and
fuzzy entries, duplicate/context keys, every plural form, locale headers and
interpolation/markup/count placeholders. Fixture regressions cover multiline
and obsolete PO records, valid unchanged product names, and damaged markup.
The read-only `pnpm check:translations --json` command lists all gaps with
source references. `wuchale check --full` separately checks extraction parity.
These structural checks do not certify linguistic quality or detect every
unextracted literal; runtime locale switching and production UI verification
remain necessary. Resource content and plugin-supplied text are separate.
Known source gaps: `AuthorizeMcpRoute` and `ConnectAgentRoute` interpolate
unextracted English permission verbs, and `DerivedColumnDialog` interpolates
an English column-name suggestion. These require complete localized sentences
in a follow-up; catalog completeness does not cover them.

`browser/e2e/tests/interface-language.spec.ts` switches from English to Spanish,
French, German, Dutch and Indonesian through Settings, checks translated account
headings and drive menus, reloads to verify persistence, and switches back. A custom drive
title remains unchanged. The tests attach account screenshots for each locale.
Dutch and Indonesian also start from regional browser preferences and verify
that a saved selection overrides those preferences. `preloadLocale.test.ts`
covers regional variants, preference order, fallback and configured-locale parity.
`scripts/wuchale-plurals.test.ts` builds isolated catalogs through the actual
Wuchale library, checking target-language form counts and interpolation damage.
It verifies that Indonesian compiles a plural array and rule which render zero,
one and multiple changes correctly; audit fixtures reject a fixed singular
count in a single-form target.
`DefaultTrigger.test.tsx` checks render-time tooltip translation without
replacing the dropdown button, plus the existing default and string-title API.

Plugin catalog: the e2e suite runs against a static mock of the atomic-plugins
catalog (`testdata/atomic-plugins-mock`: `catalog.json` plus the test plugins'
`plugin.js` bundles in the published layout), which Playwright starts as a
`webServer` whenever either catalog needs local fixtures. So
`integration-visibility.spec.ts` asserts against fixed entries rather than
whatever is published upstream. Provider plugins, their fixture tests and their
certification live in atomic-plugins; this repo tests only discovery and
install.

Collection views: the seven `collection-views.spec.ts` cases and the sandboxed
nested-view case in `dashboard.spec.ts` run by default against the real catalog
and immutable renderer bundles pinned from atomic-plugins at
`7a20bbb246ac85e2333903733e1727fbd7585003`. The snapshot, source attribution and
original license notices live in `testdata/atomic-plugins-mock/views`; revisioned
mock URLs prevent reusing an older fixture server. `ATOMIC_VIEW_CATALOG_URL`
remains an explicit override. Other existing specs retain their empty native-view
catalog, so they still cover compatibility and fallback. Inventory and execution
use the same configuration, including Dagger's portable browser client.
`browser/e2e/scripts/view-catalog.node.mjs` verifies provenance digests, current
and retained module hashes, exact HTTP bytes, CORS and catalog overrides. These
checks prove fixture integrity and availability; the real-server browser run is
still required to validate the scoped renderer interactions.

Integration UX: `plugins.spec.ts` covers release publish and draft creation,
propose/apply (nothing written until approval), a blocked run on a missing
target, and two credential cases: a plugin asks only for the credentials it
declares, and an undeclared secret still has somewhere to go. The trigger HTTP
response regression `response_filters_round_trip_into_updates` ensures GET
filter values can be sent back to POST. Provider connection flows (GitHub,
the mock-proxy Pets flow) moved to atomic-plugins.
Run it against a production build to catch missing translation catalog entries:
Vite dev extracts them automatically and can hide blank production labels.

Coverage is split by *layer*, because the same flow can be well covered in one
and absent in another:

| Layer | Meaning |
|---|---|
| **protocol** | `atomic_lib` sync engine — the bytes on the wire |
| **glue** | the code wrapping the protocol: HTTP handlers, the Flutter bridge, browser helpers |
| **flow** | what a user actually does, end to end, through a UI |

A flow is only genuinely safe when all three are covered.

### Focused TablePage package CI

`.github/workflows/table-package.yml` runs automatically for matching package
and dependency changes on PRs and `develop`. It checks TablePage/shared-control
behavior, package boundaries, application consumer types and packed SDK/locale
bindings, including the real WASM formula evaluator. This is separate from
Main CI and does not run server Rust tests or the full browser suite.

`node --test scripts/table-package-cache.test.mjs` executes the real WASM build
wrapper against a recording Cargo fixture with cold and restored directories.
It checks both actual private Cargo directories are cached and the build still
runs when warm. It also protects Rust/toolchain/input cache keys and the
unconditional behavior/type/packed-locale checks. This fixture does not compile
WASM or measure a GitHub cache hit; the workflow continues to do the real build.

Rust `cargo test`/nextest uses the workspace's optimized test profile with debug
assertions and overflow checks enabled. Test selection, nextest concurrency
groups and retries are unchanged. Native representative before/after timings
are recorded with the performance PR; they do not establish a full-suite or
DigitalOcean speedup on their own.
The broader native macOS `atomic_lib --features db-redb --lib` run passed
1,138 cases with 16 existing ignores and one failure in
`db::compaction::tests::startup_compaction_shrinks_a_bloated_store_and_keeps_every_resource`.
That filesystem-allocation-sensitive case also failed in an isolated unoptimized
baseline run; its isolated optimized rerun passed. The suite is not reported as
fully green. The startup regression now compares one already-open file's bytes
around the disabled policy call and verifies exact record measurements on an
already-open handle. Its enabled fixture separates initial bloat from ordinary
post-startup growth with an explicit floor, retaining the same-policy no-repeat
record check without assuming that normal opens preserve physical allocation.
The production compaction policy is unchanged.

### Playwright light vs full

Portable browser fan-out uses the same production E2E server and Playwright
configuration on independent Dagger engines. `scripts/browser-bundle.test.mjs`
checks portable checkout fingerprints, manifest/source/tool/platform validation
and imported shard graph behavior. Full runs in `main-ci.yml` use this on
GitHub-hosted machines; `scripts/browser-results.test.mjs` covers their gate
(missing, duplicate, failed or stale results) and reruns of one shard, and
`scripts/main-runner-selection.test.mjs` that leaving the browser tests out of
`ci` always comes with that gate. `scripts/ci-fanout.test.py` exercises the
temporary runner's resource ownership, deadlines, accounting and report gates
without creating paid resources. Resource-width fixtures verify default and
explicit compilation/Rust execution/browser widths, invalid ranges, and exact
remote runner/build-helper argument propagation without changing probe-module
calls. Dagger regressions execute an explicit compile override through Cargo
and nextest and verify that a smaller maximum cap still wins.
Warm-clone regressions compare command sequences with default/two fresh keys,
verify each nonce is inserted immediately before a test execution after reusable
setup, and preserve stable namespace/nonce transport without adding either to
the OCI probe. They establish graph-input differences, not a measured cache hit
or proof that a specific cloud snapshot was quiescent.
`scripts/ci-supplemental.test.py` exercises fixed native/private recipe selection,
independent execution after ordinary test failures, explicit blocked dependencies,
strict browser counts (no zero-test, skipped, retried or globally failed passes),
source/hash/exit-bound receipt retrieval, rejection of raw private diagnostic
fields, sanitized driver failures, early-removal and aggregate-result barriers,
and identical normalized scheduler/watchdog configuration. These are fake-host
and pure protocol tests: actual Docker/WebKitGTK/MinIO/Vault execution and native
renderer acceptance are still required before claiming the supplemental matrix
passed. Public `CHECKS` retains all ten lanes.

Core-aware worker regressions exercise opt-in 64-core (32 HTTP/24 Playwright),
32-core (16/12) and 4-core (4/2) profiles, independent explicit overrides, invalid widths,
provider-vCPU mismatch before provisioning, and transport into remote commands,
phase receipts, public plans and retained summaries. Recording-SDK tests execute
both imported browser rounds and the separate native JS integration fixture
path, checking the HTTP override and unchanged zero-immediate-retry policy.
Custom OCI probe commands receive no unsupported constructor argument. Rust
parser tests use child processes for actual CLI/environment precedence without
mutating the parallel test process; worker selection tests preserve default
eight-worker behavior and FD caps on explicit requests. These checks do not
establish stability or speed at 24 browser workers, effective container CPU
availability, or server-thread saturation; those require a new frozen-source
full CI run with bounded process/host measurements.

These fixtures do not establish real OCI
transport, regional capacity or full browser acceptance; an actual frozen-commit
Docker/Dagger fan-out run is required. Its full test inventory and all shard
reports must reconcile before the controller can report success. Compiler and
unit suites remain separate from the shared production E2E build.

Bundle ABI 2 adds a complete production-mode Node checks image. Portable-bundle
fixtures verify one shared WASM build graph, unchanged unit/type/doc commands,
fresh execution after import, and integration reuse of only WASM while retaining
the native debug server and original fixture layout. Controller/runner and host
cache regressions require the checks image and all payload hashes, reject old
or incomplete bundles without a rebuild fallback, and schedule all ten checks
once with independent work overlapping preparation. These graph/fixture tests
do not establish a real prepared application image's full-suite acceptance or
the wall-time improvement; that needs a new frozen-candidate CI run.

The DO-hosted wrapper has separate fake-provider regressions in
`scripts/ci-fanout-cloud.test.py`: deadline/account/volume ownership, sanitized
evidence preservation, verified bundle completion and independent reaper
cleanup. The launcher plan includes its extra control machine and retained
volume in the cost bound. A real disconnected-monitoring run remains necessary
to establish end-to-end cloud-init/volume behavior; fake tests do not prove it.

Staged four-core regressions start three nodes against a frozen 29-shard
inventory, gate later allocation on verified browser receipts, finish all
independent work after ordinary failures, and retry only failed browser cases.
Cloud fixtures account for all workers plus the controller, reject insufficient
quota or mismatched CPU sizes, retain the original deadline from before volume
allocation, and clean owned node numbers beyond 003 while preserving foreign
resources. Existing three-node 64-core cold and warm plans remain covered,
including their worker widths and clone-storage accounting. These are fake
provider checks, not a measured four-core full-CI result.

Cold-worker preparation regressions distinguish Dagger API startup from the
mandatory source-fingerprint guard. They cover late workers, reuse of
source-bound API preparation while recomputing fingerprints, startup failure,
fingerprint mismatch, and expiration before successful proof publication.
Upload, startup and source-command timeouts retain the original campaign
deadline. These fixtures do not establish that a real cold image pull will
finish within its allowance.

`scripts/ci-fanout-warm.test.py` checks the reusable warm wrapper with fake
provider responses: read-only snapshot/budget planning, ledger-before-create,
lost creation/deletion responses, account drift, foreign/attached volume
preservation, immutable deadlines, mount configuration, parent-death watchdogs
and cleanup despite key failures. It creates no paid resources. Real snapshot
restore and full warm-fleet acceptance remain separate from those fixtures.

The controller regressions also run scheduling through a failed first check
and failed first browser shard: every remaining check and shard must finish,
failed reports must retain their counts and inventory identities, and the
final aggregate must fail. Missing or unfinished checks, cancelled phases,
source/report mismatches and deadlines cannot become collected test failures.
These fake-host tests do not measure real-machine CI completion time.

Deferred browser retry regressions require all independent first-pass checks
and browser shards to finish before one selective retry round. They check
zero immediate retries, exact failed-test selection, preservation of the first
failure and traces, recovered `flaky` classification, and final failure for a
failed independent check or an incomplete/unsuccessful retry. Bundle and
first-run receipts must match before retry execution. Missing or corrupt
selection must not fall back to the full suite. Passing and intentionally
skipped tests are never part of the retry selection. These checks validate
the fan-out runner, not the separate Main CI retry policy.
The portable-bundle regressions also execute pinned Playwright against a small
process-only fixture: native listing and the retry select only the failed ID,
leave both passing bodies untouched and preserve the original report bytes.

`browser/e2e/tests/canvas-undo.spec.ts` covers tap undo/redo, scrubbing without
losing redo history, restoring a discarded branch and undo after reload. Each
case uses the shared hook's one fresh identity. The raw pointer gestures first
wait for the Undo control to receive events, so the dev-drive toast cannot
intercept their pointer-down. Strict browser diagnostics remain enabled to
catch stale requests made under another identity.
The pan and touch gesture specs also use that single fresh identity rather
than navigating through a second dev-drive setup inside each case.

`scripts/ci-browser-build.test.py` uses a recording builder to verify completed
host-cache hits invoke no build, incomplete/corrupt/wrong-source/tool entries
are rebuilt, failures publish no completion marker, concurrent requests build
once, and copied volumes materialize regular files for the SFTP chroot. It
also rejects overlapping cache/output paths and preserves foreign files.
Validation-only Dagger regressions check copied bundles without constructing
any compiler, install, image-import or browser-runtime graph. Real persistent
bundle reuse still needs an actual completed-build validation; these fixtures
do not constitute full-suite CI on a changed commit.

Source-fingerprint recovery adds a regression for generated empty directories
and a full per-file diagnostic API. A real Linux checkout comparison found
133 newly downloaded files under `.pnpm-store`, with no other file changes;
package stores are excluded from declared source inputs. Controller regressions
require input comparison before any build and a verified local bundle archive
before the first browser shard. They exercise archive restoration, corruption
rejection and bounded cleanup after backup failure, while retaining an
in-flight Rust check only under the existing deadline.

Only the browser suite has light/full modes. Lint, Rust, vitest, JS
integration, and Flutter run on every Main CI job. Automatic Main CI on PR events
and feature-branch pushes is paused while runner capacity is limited; focused
package workflows, including Table package above, still run on matching PRs.

| Trigger | Playwright |
|---|---|
| PR event or feature-branch push | No automatic Main CI; focused package workflows may run |
| `develop` push | **full**, required (staging) |
| `v*` tag | **full**, required (release) |
| Manual `workflow_dispatch` on a temporary branch combining PR heads | **full** |

Tag a new journey `@smoke` (`smoke` from `browser/e2e/tests/test-utils.ts`)
only if a failure means the first-hour demo is dead. Extra operators,
templates, and offline variants stay in the full suite. Policy:
[`planning/e2e-light-heavy.md`](./planning/e2e-light-heavy.md).

---

## Where the suites live

`browser/lib/src/store.test.ts` covers async reads waiting through intermediate
loading notifications before exposing a resource to callers such as table columns.

| Suite | Command | CI job |
|---|---|---|
| `atomic_lib` unit + integration | `cargo nextest run -p atomic_lib --features db-redb,iroh,ws` | `rustTest` |
| Server integration | `cargo test -p atomic-server --test it <module>` | `rustTest` |
| Browser unit (vitest) | `cd browser && pnpm run -r test` | `jsTest` |
| Browser integration (vitest + real server) | `cd browser/lib && pnpm run test:integration` | `jsTestIntegration` |
| Browser e2e light (`@smoke`) | `cd browser && pnpm run test-e2e:light` | Local diagnostic |
| Browser e2e full | `cd browser && pnpm run test-e2e` | `endToEnd` on dispatched batches and `develop` |
| Flutter Dart | `cd flutter && flutter test` | `flutterTest` |
| Flutter in a browser, the JavaScript side (real server) | `cd browser/flutter-web && pnpm test:integration` | with `browser/lib`'s |
| Flutter in a browser, the Dart side (fake JavaScript) | `cd packages/atomic_sync_web && flutter test --platform chrome` | `atomic-flutter.yml` |
| Flutter Rust bridge | `cargo test --manifest-path packages/atomic_sync_flutter/rust/Cargo.toml` | `flutterTest` |
| Kotlin binding | `cargo test --manifest-path packages/atomic_kotlin/rust/Cargo.toml`, `cd packages/atomic_kotlin/jvm && gradle test` | the first in `atomic-flutter.yml`, `gradle test` none |

CI runs `cargo nextest run --workspace --exclude atomic-server-tauri
--no-default-features --features light`. Feature unification pulls in
`db-redb` + `iroh`, so feature-gated sync tests do run there.

Two things worth knowing about the runners:

- **`packages/atomic_sync_flutter/rust` is excluded from the workspace** (root `Cargo.toml`), so
  `--workspace` never compiles it. It is covered only by the explicit
  `--manifest-path` step in `flutterTest`.
- **`.config/nextest.toml` sets `retries = 2`.** A flaky test passes CI
  silently. Check for `FLAKY` in nextest output, not just the summary line.

---

## Sync and pairing

### Drive lists and loading

| Flow | Where |
|---|---|
| Drag from the header to list or search, preserve recent drives in short menus, open the same list from Home and the profile, keep the current drive visible on phones and tablets | `packages/atomic_chat/test/drive_follow_test.dart`, `home_hold_menu_test.dart`, `tablet_layout_test.dart`, `flutter/test/screens/sync_screen_test.dart` |
| Disambiguate names, cancel or retry a removal, forget only the selected drive across both saved lists and local history, protect active and private drives, preserve resources | `packages/atomic_chat/test/drive_home_test.dart`, `lib/src/host/lists.rs`, `packages/atomic_sync_flutter/rust/src/api/simple/tests.rs` |
| Tell the account about a removed drive (later when offline), hear of removals on other devices, put a drive back, ask nothing without an account | `lib/src/host/lists.rs` (stub account service), `packages/atomic_chat/test/drive_home_test.dart`, `flutter/test/atomic/removed_drives_test.dart` |
| Search during an initial read, select partial results during sync, retry after a timeout and ignore stale replies | `packages/atomic_chat/test/drive_home_test.dart`, `packages/atomic_sync_ui/test/settings_test.dart` |
| Wait for the saved list and drive names, keep partial results usable, defer empty content and settle on error or sign-out | `browser/data-browser/src/components/SideBar/DriveSwitcher.test.tsx`, `browser/data-browser/src/views/Drive/DrivePage.test.tsx` |
| Concurrent drive syncs, cancelled and refused probes, desktop pairing cleanup | `browser/lib/src/store.test.ts`, `browser/lib/src/websockets.test.ts`, `browser/data-browser/src/helpers/pairing.test.ts` |

### Protocol — well covered

| Flow | Where |
|---|---|
| Two Iroh nodes reconcile (bulk + live) | `lib/src/sync/iroh_e2e.rs` (34 tests, real QUIC) |
| Stroke appended after sync propagates | `lib/src/sync/iroh_e2e.rs` |
| Iroh initiator probes first: level drives end on `SYNC_OK` (`probe_hit`), a miss falls back to the full sparse `SYNC` and reconciles both ways; both ends reach live mode | `lib/src/sync/iroh_e2e.rs` (`e2e_probe_*`). Not covered: a responder without `sync-probe` / `sparse-sync` (no cheap way to hide a capability) |
| Drive schema block, once per drive per connection, independent of changed rows; kept per drive and updated on commit; split over frames; malformed or newer blocks never fatal; hashed Properties readable without rights only when their fields hash to the ID. With the schema host offline, a synced copy resolves the same Property IDs and datatypes. | `lib/src/sync/schema/tests.rs`, `lib/src/sync/protocol.rs`, `server/tests/it/ws_drive_schema.rs` (once per WebSocket connection), `browser/lib/src/websockets.test.ts` |
| A peer only receives what its agent may read | `iroh_e2e.rs`, `peer.rs` |
| An automatic Iroh dial to a device nobody chose: ids, device name, profile, schema and File hashes follow what the other side's proven agent may read, with and without `sync-probe` and auth-back; an asked, paired or invited device gets everything | `peer.rs` (`dialer_verdict_tests`, `an_automatic_dial_*`, `a_chosen_device_*`) |
| Without pairing: two writers sync both ways, a first fetch from the maker, an own device, another writer and a device whose rights are not known here, the rest of a known drive only from who may change it, a public drive with anyone | `iroh_e2e.rs` (`e2e_two_people_*`, `e2e_a_first_fetch_*`, `e2e_the_rest_of_*`, `e2e_a_public_drive_*`) |
| Store, new resources and drive listeners follow the confirmed selection on sign-in, creation, failed switching and invitations | `packages/atomic_sync/test/store_test.dart`, `packages/atomic_sync_flutter/test/{node_parts,settings_backend}_test.dart` |
| A hosted invite goes only to its verified issuer, and a refusal is final | `packages/atomic_sync_flutter/rust/src/api/node.rs` (`the_issuing_servers_refusal_is_final`), `packages/atomic_sync_flutter/test/node_parts_test.dart` (issuing host passed to signer) |
| A peer cannot forge a third agent's resource | `iroh_e2e.rs` |
| The device that answers an invite remembers the redeemer; dialing a read-only invitee back gives it no write access | `iroh_e2e.rs` (`e2e_dialing_a_read_invitee_back_*`) |
| App streams (`atomic-app/1`): messages and datagrams between devices of a drive; refused without read rights, on an unknown channel, or with a proof made for something else | `iroh_e2e.rs` (`app_stream_*`), `lib/src/sync/app_stream.rs` |
| An update without new ops is not stored or relayed | `lib/src/sync/ws_apply.rs` (`an_update_we_already_hold_does_not_resolve`) |
| Relayed write accepted only for a drive we own and dialled | `peer.rs` |
| Iroh accept side refuses any frame before `AUTH` (ERROR + closed stream), binds `AUTH.requestedSubject` to the drive in both `SYNC` and `SYNC_PUSH` | `peer.rs` (`accept_gate_tests`, raw QUIC stream) |
| Truncated requests retain their frame-specific error response across the seven binary decoders | `engine.rs` (`truncated_requests_keep_their_frame_specific_errors`) |
| Rejected `SYNC_PUSH` answers `ERROR SYNC_REJECTED`, never `SYNC_OK` | `peer.rs` (`accept_gate_tests`), `server/tests/it/ws_auth_gate.rs` |
| WS: writes and identity-bearing subscriptions need `AUTH`; anonymous `SUB` on a public drive still works; unreadable subscriptions answer `ERROR UNAUTHORIZED_READ` | `server/tests/it/ws_auth_gate.rs` |
| Key logs of agents (experimental, `agent_log.rs`): every refusal of a wrong record, merging, conflicts, an unknown record type, fixed vectors; a replaced key is refused for a commit, a sign-in, an invite, a calendar feed, enrolling in a shared vault and a deletion that is not passed on, also after reopening the store; history and certificates by it stay valid; a log before `AUTH`; an open session ends; a failed `AUTH` cannot part the agent of a session from its key; a paired device that shows a replaced key is unpaired; strangers cannot fill a store, and a guest is not told who uses a drive; a forged or unread copy does not keep a log out of Cloud Vault; off by default | `lib/src/agent_log/tests.rs`, `agent_log/applied_tests.rs`, `db/agent_logs.rs`, `calendar_feed/tests.rs`, `host/shared_vault/tests.rs`, `vault/multi_device_tests.rs` (backup and restore), `sync/iroh_e2e.rs` (`e2e_a_replaced_key_*`, `e2e_an_open_link_*`, `e2e_a_paired_device_*_replaced_key_*`), `server/tests/it/agent_log.rs` (HTTP headers, WebSocket, `GET /agent-log`, replication). In the browser: `genesis.test.ts` (a v3 certificate), `webrtc-transport.test.ts` (a log larger than an `AUTH`), `websockets.test.ts` (only when told to). Not covered: a real browser with the WASM database, WebRTC between two browsers, an old deletion over a live Iroh link, a stolen paired device that never shows its key (cannot be told apart) |
| One drive per audience on a real server: for five agents and four drives with different `read` lists, HTTP `GET` (resource, drive, commit), `/search`, WS `SUB`, live fan-out and the drive inventory a device syncs from (`drive_items_for`) all follow the list; moving a resource to a narrower drive narrows it; taking an agent off `read` ends access. Also pinned: a folder is never narrower than its drive (rights add up), a folder grant inside an unreadable drive syncs that folder and nothing else, and `append` lets each agent create and edit only its own child. Not covered: blobs of a `File` in a narrower drive, Iroh peer sync of the same layout | `server/tests/it/drive_audiences.rs` |
| Write-load signal (2026-10): `pace_ms` rides on `COMMIT_OK` only for a client listing `commit-ok-slim` + `commit-pace` (legacy and slim forms stay byte-identical), `BUSY (12)` above the hard limit before any work, HTTP `503` + `Retry-After` and `X-Atomic-Pace-Ms`, the WS rate limit answers `BUSY` not `UNKNOWN`, `--commit-hard-limit 0` switches it off; the TS outbox paces a subject to `max(debounce, pace_ms)`, waits out `BUSY`/429/503 without counting a failure or falling back to HTTP, and never drops an edit. Not covered: the real browser under load (no e2e), pace decay over a long quiet period in a live app, and `atomic-loadtest commit --edit-rate` is a manual measurement, not a test | `write_load.rs` (unit: pace formula, retry-after, guard), `lib/src/sync/protocol.rs` (`wire_vectors`), `server/tests/it/commit_pacing.rs`, `browser/lib/src/local-outbox.test.ts`, `store-commit-fallback.test.ts`, `client-commit-pace.test.ts`, `websockets.test.ts`, `ws-v2.test.ts` |
| A WebSocket pull goes out a writer turn at a time: a `GET` sent by a slow reader (16 KB receive buffer, 2 MB/s) during a 9.5 MB pull is answered with most chunks still to come, and reconcile answers keep their order. A cold pull sends a subject's history as updates (each value once) and keeps the snapshot for a long typing history. Not covered: that a `KEEPALIVE` echo stays behind queued reconcile answers, a buffering reverse proxy in front of the server, and the built-in HTTPS listener (no `TCP_NOTSENT_LOWAT`) | `server/tests/it/ws_paced_pull.rs`, `server/src/handlers/web_sockets.rs` (`paced_frames_keep_their_order_a_turn_at_a_time`), `lib/src/sync/tests.rs` (`a_cold_pull_sends_each_value_once`, `a_long_edit_history_is_pushed_as_its_snapshot`) |
| Rejected cross-drive sync entry leaves no snapshot; later valid import cannot inherit rejected properties | `engine.rs` (`rejected_sync_entry_does_not_persist_snapshot`) |
| Legacy `set`/`push`/`remove` commit rejection is on the parsed commit's properties: a signed commit carrying `set` is refused under hub and peer policy, a value quoting the deprecated URLs applies, a commit *on* the `set` Property reaches the ownership gate | `lib/src/sync/tests.rs` (`ingest_commit_rejects_legacy_field_commits`, `ingest_commit_accepts_values_that_mention_legacy_fields`) |
| The app HTML response limits referrers to the origin and carries `nosniff` and `no-store` | `server/src/tests.rs` (`server_tests`) |
| A fresh server store gets the core models without `--initialize` (`Db` open seeds them) | `server/src/tests.rs` (`fresh_store_gets_core_models_without_initialize`) |
| A drive whose root the agent cannot read (#2995): the readable folders reconcile, the hash and every answer depend on nothing else, someone with nothing readable gets the answer of a missing drive, a named private/destroyed/unknown subject gets the same silence, Agents and hashed Properties are not listed, rights given or taken count at the next reconcile, and the walk is linear. Not covered: a removal while the device was away (it is not told; see `docs/src/websockets.md`), WebRTC peers | `lib/src/sync/partial_read_tests.rs` |
| The same live over a real server: edits, creations, destroys and cascades of the readable part arrive, those of the rest leave no frame; rights taken away or given while subscribed; a stranger's `SUB` | `server/tests/it/ws_partial_drive.rs`. Browser side (subscribe, sync, refusal, revocation): `browser/lib/src/websockets.test.ts` ("a drive whose root did not load"). Not covered: a browser against a real server |
| Missing-drive bootstrap (OQ5): `Public` never creates a drive, Owner mode enrolls only the owner, open node admits an authenticated first-sync | `lib/src/sync/engine.rs` (`bootstrap_and_sub_tests`), `peer.rs` (`live_write_admission_tests`) |
| Engine-owned `SUB`/`UNSUB`: granted `SUB` is a session command, unreadable `SUB` answers `ERROR UNAUTHORIZED_READ` | `lib/src/sync/engine.rs` (`bootstrap_and_sub_tests`) |
| A server's updates are applied only to the drives it hosts: live updates, catch-up batches and deletions for a drive here, on another server and on no server; a drive that switches servers; new resources by the drive they end up in, whatever the order in the batch; moves; deltas that wait for their base, or arrive before the first copy during a catch-up; a shared document whose drive is not readable; the account of the connection; completing a first transfer and the home; a page that someone moved to a drive on another server, in either order of the two servers, by its signed commit and not without one, also when it was edited after the move (it stays where it was when the server is too old to have kept that commit); a found page until its drive arrives; the limit on edits kept during a catch-up. Not covered: a drive switched while a batch is being written; the request for the commit after a live update, over a real socket | `lib/src/client/ws/replica.rs` |
| Signed `SYNC_DIFF.removeCommits`: envelope applies regardless of connection agent, tampered envelope does not delete, envelope only handed to drive readers, replay after re-creation refused | `lib/src/sync/peer.rs` (`initiator_trust_tests`), `engine.rs` (`bootstrap_and_sub_tests`), `tombstones.rs`, `protocol.rs` |
| A WebSocket catch-up with only a signed removal applies it once. Unrequested, malformed or out-of-drive deletions and cascades with a queued edit are skipped. | `lib/src/client/ws/replica.rs` |
| `SyncSession` over an in-process `AtomicTransport` holds `AUTH` across frames | `lib/src/sync/session.rs` |
| Envelope references in `SYNC_PUSH` (`envelope-refs`, `envelope-refs-snapshot64`): a commit on top of concurrent edits travels whole (`envelopes.rs`), a cold pull rebuilds and verifies every envelope from the pushed Loro history, a tampered reference is dropped, frames are unchanged without the capability, an envelope the sender cannot rebuild travels whole, a commit that signed a snapshot (creations before 2026-12) is a reference only for a 64-bit peer; pull size with and without | `lib/src/sync/engine.rs` (`bootstrap_and_sub_tests`), `lib/src/sync/tests.rs` (`a_cold_pull_sends_each_value_once`). `browser/lib/tests/envelope-refs.integration.test.ts` (real server, WASM database: a creation and an edit signed in a browser both arrive as references and are kept as the full signed commits). Not covered: Iroh peers of different CPU architectures |
| A creation signs a Loro update, not a snapshot: the update holds every container, the datatypes map and the change messages, and a doc that imported it exports the same bytes again; a creation that signed a snapshot still verifies and applies to the same resource; a shallow doc still signs its snapshot | `lib/src/loro.rs` (`all_updates_hold_what_a_snapshot_holds_and_export_again`), `lib/src/commit.rs` (`a_creation_signs_an_update_and_a_signed_snapshot_still_applies`), `browser/lib/src/creation-signs-update.test.ts` |
| Signed envelopes per resource: `latest`/`all` retention, time order, not indexed, verified attribution per Loro token, tampered envelope unverified, two writers, destroy fold | `lib/src/envelopes.rs` |
| `GET /history-attribution` names the verified signer and is read-gated | `server/tests/it/history_attribution.rs` |
| Attribution parse / version lookup / server+local merge | `browser/lib/src/history-attribution.test.ts` |
| Engine-level two-store sync, private drives, blobs, live push | `lib/src/sync/tests.rs` |
| Drive hashing; a filtered `SYNC` (`subjects`) diffs like the full one | `lib/src/sync/tests.rs` |
| Deletions between devices over Iroh: an unsigned removal deletes nothing, a signed one takes what was under it, a dialer passes on its own, a held resource is not called deleted nor its old deletion passed on, an AI chat packed into log pages stays readable on both | `lib/src/sync/iroh_e2e.rs`, `peer.rs` (`initiator_trust_tests`); between browsers `browser_peer.rs` |
| Which deletions a reconcile names: a device only signed ones (`SYNC_OK` when nothing else differs, "not held here" when the whole drive is gone), a server names the others too, over the WebSocket only | `engine.rs` (`a_device_only_names_signed_deletions`), `iroh_e2e.rs`; WebSocket `server/tests/it/ws_destroy.rs` |
| A peer that refuses a drive (not readable, not held, push refused) is not dialled for it again by the app itself until the wait is over; an asked dial is not held back | `peer.rs` (`a_drive_that_the_peer_does_not_share_…`, `a_refused_push_…`), `dial_gate.rs`. Not covered: the bridge's background search end to end |
| Remote update merge, drive-spoof rejection, tombstones | `lib/src/sync/ws_apply.rs`, `tombstones.rs` |
| An `UPDATE` that arrives before its base is parked and lands once the base arrives; on Iroh's live link an all-pending one is parked only after `admitted_for_drive` on the stored resource's drive, and dropped with no stored resource | `lib/src/sync/ws_apply.rs` (`pending_deps_tests`), `peer.rs` (`parked_live_update_is_admitted_before_it_is_kept`). Not covered: the same over two real Iroh nodes |
| `DbEvent::Destroyed` for a removed resource and its cascade-deleted children arrives only after the removal is applied (the store no longer holds them when a listener hears), each subject announced exactly once | `lib/src/db/test.rs` (`destroyed_events_follow_the_applied_removal`) |
| Identical queries that run while the index for them is still being built all get every row, also a row written during the build; a build that fails is done again by the next query. Not covered: a commit that changes a row between the build reading it and writing its index | `lib/src/db/test.rs` (`a_query_during_the_index_build_of_an_identical_one_sees_every_row`, `identical_queries_started_together_all_see_every_row`, `a_failed_index_build_is_done_again_by_the_next_query`) |
| Pairing envelope encode/decode | `browser/lib/src/pairing.test.ts` |
| A batch state apply (`ws_apply::apply_state_updates`, WS catch-up, wasm, Flutter) racing local commits on the same subject keeps both (E1) | `lib/tests/concurrent_commit_and_peer_apply.rs` (`a_local_edit_racing_a_batch_state_apply_keeps_both`) |
| A node that does not hold a drive answers a full `SYNC` with no entries `ERROR UNAUTHORIZED_READ` ("drive not held here"), never `SYNC_OK`, and the probe enrolls nothing; a held drive with matching state still gets `SYNC_OK` (E4) | `lib/src/sync/engine.rs` (`a_drive_not_held_here_is_never_answered_in_sync`, `a_held_drive_with_matching_state_is_in_sync`) |
| Iroh dialer against a scripted accept side: a stream ending mid-push is an error, a refused push (`SYNC_REJECTED` after the link went live) fails the sync and stamps nothing, an unanswered push is reported not confirmed (E2/E3) | `lib/src/sync/peer.rs` (`dialer_verdict_tests`) |
| A Loro import failure in `Resource.merge` keeps a document with unsent edits; a clean document is still replaced (F2) | `browser/lib/src/resource.test.ts` (`keeps unsent local edits when the incoming state fails to import`) |

### Migrated pre-local-first (0.40) stores

A 0.40 store, after the v2→v3 migration, has flat `internal:/<ulid>` resources
hung under an HTTP drive through `parent`, and no Loro snapshots. These close
the gaps a real 61k-resource migration hit.

| Flow | Where |
|---|---|
| Browser drive sync waits for the last local flush and each upload acknowledgement. Switching local databases invalidates the old index and outstanding work. A late `SYNC_OK` or `SYNC_REJECTED` owed to an abandoned round does not settle the next round of that drive. | `browser/lib/src/websockets.test.ts`, `browser/lib/src/collection-empty-synced.test.ts` |
| Drive sync walks `parent` for an HTTP drive: both parent spellings (`internal:/…` and this server's absolute URL), grandchildren, prefix-nested subjects, a parent cycle, a neighbouring drive kept out | `lib/src/sync/tests.rs` (`collect_drive_subjects_walks_parents_of_http_drive`) |
| Startup backfill gives snapshot-less rows the snapshot of their deterministic seed (byte-equal to what readers were served), skips commits and derived-only rows, runs once (marker), flags a search rebuild; the rows then enter the drive inventory and the server pushes them to an empty client's `SYNC` | `lib/src/sync/tests.rs` (`snapshot_backfill_puts_migrated_rows_in_the_drive_inventory`) |
| A commit naming the migrated http URL lands on the stored `internal:` resource, on its existing Loro state; a foreign host stays refused | `lib/src/sync/tests.rs` (`commit_for_migrated_http_subject_applies_to_internal_resource`) |
| The first edit of a snapshot-less resource applies as a delta (deterministic seed, no `PENDING_DEPS`) | `lib/src/db/test.rs` (`first_edit_of_a_snapshotless_resource_applies_as_a_delta`); `measure_snapshot_backfill` (ignored) times the backfill |
| A migrated store gets its search index built on open | `lib/src/search/tests.rs` (`a_migrated_store_gets_its_search_index_built_on_open`) |
| `PRESENCE_SUBSCRIBE` / `LORO_SYNC_SUBSCRIBE` for an http subject of this server are treated as own, and relay | `server/tests/it/drive_presence.rs` (`presence_and_loro_sync_relay_for_migrated_http_drive`) |
| A synced drive's empty local answer is trusted: no `/query` per table row for its comments (`about=<row>`), none for an empty table | `browser/lib/src/collection-empty-synced.test.ts` |
| A row that notifies while loading (or errored) does not leave the collection; a loaded row that no longer matches still does | `browser/lib/src/collection-loading-member.test.ts` |
| Cached `internal:` subjects are resolved against the server when a resource attaches to a store | `browser/lib/src/hydrate-internal-subject.test.ts` |

Not covered: a browser end to end against a migrated store (the real-world
run was checked by hand); mixed `internal:`/http value spellings in the
client's local index (not normalized); the legacy
`atomic:class-extender/host@0.1.0` plugin (not migrated).

### Cross-process — covered since 2026-07

Both matter because `iroh_transport` holds the router and node identity in
**process globals**; anything sharing a process shares one node.

| Flow | Where |
|---|---|
| Cross-process Iroh sync, background start after disconnect, resume and incoming live edits with both sides paused | `lib/tests/cross_process_sync.rs` |
| Iroh stops and starts again in one process: sockets closed, no dials while stopped, sync resumes | `lib/tests/peer_stop.rs` |
| Iroh NodeID survives an unclean kill (`abort()`, no flush) | `lib/tests/identity_durability.rs` |
| Paired peer + its relay/direct addresses survive a kill | `lib/tests/identity_durability.rs` |
| A data folder copied to another computer: the app there gets its own NodeID, keeps the drive, paired devices and unsent edits, and syncs with the original | `lib/tests/copied_data_folder.rs` |
| The desktop app registers itself in the account's device list and dials the other devices without pairing them | `browser/data-browser/src/helpers/managed/devices.test.ts`, `server/tests/it/iroh_pairing.rs` |
| A server's copied data folder keeps its NodeID | `lib/tests/identity_durability.rs` |
| When a node key is kept or replaced: same computer, renamed, no machine id, another computer, and a key from before the fingerprint with and without the other copy online. Not covered: reading the machine id on macOS and Windows; finding the other copy through iroh's lookup server and relays | `lib/src/sync/node_key.rs`, `lib/src/sync/machine.rs` |
| A snapshot opened while a commit lands stays intact (redb race before 4.3; timing-dependent) | `lib/src/db/redb_store.rs` `readers_keep_their_snapshot_during_non_durable_commits` |
| A failed disk write, disk read or panic inside redb is recorded (`Db::write_failure`), a full disk apart, and a reopen has the durable data; a reader panic or refused operation is not recorded | `lib/src/db/redb_store.rs` tests on a file that fails on demand |
| The server stops with the reason when its store refuses writes, also with a request in progress, and keeps running on a full disk | `server/src/serve.rs` `store_failure_tests`. Not covered: the whole binary (checked by hand with a file size limit and a full tmpfs), the desktop app's message |
| Another process or handle cannot open an encrypted store that is open | `lib/src/db/redb_store.rs` `an_encrypted_file_is_locked_against_a_second_handle` |
| Two whole servers pair via `POST /iroh-sync` and reconcile | `server/tests/it/iroh_pairing.rs` |
| `/iroh-sync` refuses malformed node ids with a UI-showable error | `server/tests/it/iroh_pairing.rs` |

### Glue

| Flow | Where | Note |
|---|---|---|
| Browser records a peer and calls `/iroh-sync` | `data-browser/src/helpers/pairing.test.ts` | stubbed fetch |
| Known-peer store: labels, dedupe, corrupt data, quota; connected devices that were not paired | `data-browser/src/helpers/knownPeers.test.ts` | |
| `forgetServerPeer` signs the exact `?node=` URL, and fails soft | `data-browser/src/helpers/managedServer.test.ts` | mocked `signRequest` |
| Opening a foreign HTTP drive does not move `serverUrl` | `browser/lib/src/store.set-drive.test.ts` | bare origin still switches the server; path-bearing HTTP is a drive |
| Canvas editing session merges a peer's stroke | `packages/atomic_sync_flutter/rust/src/api/simple/tests.rs` | |
| Whole-list rewrite (erase/undo) keeps a peer's stroke | `packages/atomic_sync_flutter/rust/src/api/simple/tests.rs` | |
| Bridge `start_peer` → `add_known_peer` → `peer_sync` pushes a drawing to a real remote process | `packages/atomic_sync_flutter/rust/src/api/simple/peer_tests.rs` | receiving side writes the receipt |
| Bridge `stop_peer`: no endpoint, `peer_sync` refused, no search until the peer and the app are both back, then the same node id syncs again | same test | |
| Kotlin node: create, read, update, query, trash, watch, log, second device by secret, invite token | `packages/atomic_kotlin/rust/src/tests.rs`, `jvm/src/test` | not covered: two Kotlin nodes over Iroh, an Android build |
| An invite link names the inviter's devices, a stopped fake peer | `packages/atomic_sync_flutter/test/node_parts_test.dart` | |
| Signing out cancels a stalled upgrade. A rejected sign-in keeps the previous session | `packages/atomic_sync_flutter/rust/src/api/simple/session_tests.rs` | Loopback TCP listener, per-handle recorder |
| The account or the person moves a drive to another server, a found server does not; a server without the drive is an error; edits in one shared document reach its server; a document cannot claim a drive of the guest | `packages/atomic_sync_flutter/rust/src/api/simple/session_tests.rs` | In-process WebSocket server on the shared sync engine |
| Following a drive that is here already brings the root and the catch-up of its server. A page fetched again from the server it came from is refreshed, with or without a readable drive; a page of a drive without a server is not, and neither is one whose drive arrived in another way. A document that this server may not serve leaves nothing behind. A page moved to a drive on another server arrives over the session with that server. A missing part of a drive that is partly here without a recorded server comes from the server in use when that has the drive, which is then recorded. Not covered: the same through a server search (needs HTTP; `server_tests.rs` searches twice, without a change in between) | `packages/atomic_sync_flutter/rust/src/api/simple/session_tests.rs` | In-process WebSocket server on the shared sync engine |
| An own device takes every drive over a live link, another agent only what it may read | `lib/src/sync/peer.rs` | Registered links, no network |
| WebSocket authentication distinguishes a server refusal from a transport error | `lib/src/client/ws.rs` | Loopback WebSocket |
| Bridge round trip with a real server, including restart, automatic delivery of an offline edit and recovery of live subscriptions | `packages/atomic_sync_flutter/rust/src/api/simple/server_tests.rs` | `flutterTest` mounts the slim `atomic-server` build as `ATOMIC_SERVER_BIN`; under `CI` a missing binary fails the test instead of skipping. The PR workflow (`atomic-flutter.yml` `bridge-rust`) skips it by name |
| Sign-in with a secret (`resume_app_session`): private drive found on the device that made it (`ok`), a new device works on the private drive and needs a sync, a wrapped secret, a drive hint not on the device, a second secret leaves the previous drive, localhost skipped, a wrong secret refused | `packages/atomic_sync_flutter/rust/src/api/simple/resume_tests.rs` | own temp stores, no server; the background Iroh start after `ok` is not run |
| A pasted secret as it arrives (wrapped lines, CRLF, quotes, zero-width characters, URL-safe, the JSON) signs in as the same agent | `lib/src/agents.rs` `from_secret_accepts_a_pasted_secret_as_it_arrives` | every host reads secrets here |
| Sign-in with the 6-digit code from the email: typed, pasted, wrong, spent, another address, the link opened meanwhile, a service without codes | `browser/e2e/tests/email-code-sign-in.spec.ts` (`@signin`), `AccountSignInPanel.test.tsx`, `accountProviders.test.ts`, `flutter/test/screens/login_screen_test.dart`, `packages/atomic_sync_ui/test/{account,email_code_field}_test.dart` | the account service is a mock everywhere; the real one is tested in atomic-saas |
| App sign-in through the real secret field and Paste button, with wrapped, quoted, labelled, unpadded and JSON secrets; what is not a secret is refused in words before reaching the host | `flutter/test/screens/login_screen_test.dart` (`signing in with a pasted secret`) | `activate` is a fake that accepts only the exact secret |
| Signing in on a second device with the account's secret brings every drive over, complete, without a server, and neither device loses a drive from its stored list (used before as another agent; new, with gone devices in the record; already connected through another drive) | `packages/atomic_sync_flutter/rust/src/api/simple/second_device_tests.rs` | Two real processes over Iroh; files stand in for pkarr. Not covered: a real pkarr relay, and two devices that both change the list while apart (the last write wins) |
| A drive list survives a sign-in before the first sync; drives wait for the private drive; a new offline account lists its drives at once | `lib/src/db/test.rs` (`a_drive_list_survives_a_sign_in_before_the_first_sync` and the tests after it) | |
| Devices that are gone hold up neither a reachable one nor a new search | `lib/src/host/peer_search.rs` | Paused time |
| A secret without a drive opens the private drive and needs a sync until it is here | `packages/atomic_sync_flutter/rust/src/api/resources.rs` (`a_secret_without_a_drive_opens_the_private_drive`) | |
| An edit deferred while a link was replaced goes out over the next one; a background sync leaves the active drive alone | `lib/src/sync/iroh_e2e.rs` | |
| A dial the app makes by itself pairs the device for no drive, a device of the same account still syncs, a paired one keeps relaying after a reconnect, a dial somebody asks for pairs | `lib/src/sync/iroh_e2e.rs` (`e2e_an_automatic_dial_*`, `e2e_a_paired_device_keeps_relaying_*`) | Dials the entry point `start()` uses, not the reconnect loop itself |
| Bridge known-peer bookkeeping (add / rename / dedupe / forget) | `packages/atomic_sync_flutter/rust/src/api/simple/peer_tests.rs` | |
| Bridge `peer_sync` to an unreachable node errors rather than hanging | `packages/atomic_sync_flutter/rust/src/api/simple/peer_tests.rs` | |
| **`POST /iroh-sync` request shape, both sides** | `testdata/pairing-request.json` + `pairing.test.ts` + `iroh_pairing.rs` | shared fixture binds them |
| Dart pairing-code parser, peer-sync result formatting | `flutter/test/atomic/` | pure parsers |
| Flutter background sync: one run (no session, unreadable secret, resume, quiet wait with its hard cap, flush, nothing while the app is open, errors never thrown) and the schedule/switch logic, through fakes. Whose session a run closes, also with an app that signs in, opens or signs out during it, against a real localhost socket | `flutter/test/background_sync_test.dart`, `packages/atomic_sync_flutter/rust/src/api/simple/session_tests.rs` | not covered: a run and an app in two isolates of one process, WorkManager / `BGTaskScheduler` timing, the background isolate's `RustLib.init`, iOS Keychain while locked (all need a device) |
| The User page's status per drive: connecting, syncing with counts, up to date, unreachable, did not finish, waiting; when a failure counts | `lib/src/host/drive_sync.rs` (unit tests), `lib/src/sync/iroh_e2e.rs` (`e2e_the_drive_status_goes_from_syncing_to_up_to_date`), `packages/atomic_sync_flutter/rust/src/api/simple/peer_tests.rs` (what the bridge hands over), `packages/atomic_sync_ui/test/drive_sync_status_test.dart`, `flutter/test/screens/drive_sync_screen_test.dart` (360 dp, light and dark, text at 1.3) | Not covered: a server that drops halfway through a catch-up |
| Browser sync in the Flutter packages and app: a new device gets the account from a "browser" (a second node) over real WebRTC, drives that waited are listed then, it counts as a device, stops cleanly, refuses an address it cannot use; the app starts it during sign-in, ends the wait however the drive arrives, and stops it on going back and in the background | `packages/atomic_sync_flutter/rust/src/api/browser_sync_tests.rs`, `flutter/test/screens/login_screen_test.dart`, `flutter/test/atomic/peer_sync_host_test.dart` | Not automated: the app against a real browser (done by hand on Linux, December 2026), phones |
| Opening an invite to a drive on no server in the Flutter packages and app: the drive arrives over real WebRTC, is listed once and open; an expired or changed link is refused at once, and a missing inviter is told within 45 s; a link to edit a drive that is here to read gives the right on both sides, and an invalid one gives nothing; the app shows the sentence, keeps the drive for the next start, and asks before it opens an `atomic:invite` link from outside | `packages/atomic_sync_flutter/rust/src/api/browser_sync_tests.rs`, `flutter/test/atomic/open_invite_test.dart`, `flutter/test/account_change_test.dart`, `packages/atomic_sync_ui/test/settings_test.dart` | Phones. `https://` invite links do not open the app, only a browser |
| A person in an app cannot add, change or move what they may only read, with `append`, public write, a sub-folder grant and unknown rights still allowed | `lib/src/runtime/node.rs` (`a_person_cannot_change_what_they_may_only_read`), `packages/atomic_sync_flutter/rust/src/api/browser_sync_tests.rs` | The error in each screen of the app |
| Rotation does not treat a metrics-change pop as "back to gallery" | `flutter/test/canvas/rotation_pop_test.dart` | |
| Host layer: chat entries merged across `ChatLog` pages oldest first, AI chats of every drive by last activity, recents/activity index (events, bursts, deletes, persistence), favorites, opened resources, emoji on rows, search (scope, prefix, cross-drive with the hit's drive, synced resources, no full reads), conversations (titles, decrypt both sides, send sealed, unopenable), background agent-name lookup, resource text for an AI, the embed dispatcher (reads, query, search, sign/signBytes policy, applyCommit round trip and push) | `lib/src/host/*.rs` | an in-memory store per test (`host::test_support::Device`) |
| Bridge end to end: every assistant/home/context/embed function through the process-global store and `push_local_write` | `packages/atomic_sync_flutter/rust/src/api/assistant/tests.rs`, `api/context/tests.rs`, `src/embed.rs` | real temp store shared by the bridge tests |
| Assistant screens (chats list, chat, type-ahead search) with a fake `AssistantApi`; JSON parsing of chats, text parts and hits | `packages/atomic_chat/test/assistant_screens_test.dart` (and the other `packages/atomic_chat/test/` files) | not covered: `ResourceWebView` (needs a platform webview), the app's `AtomicAssistantApi` over the real FFI, Android/iOS devices |
| Undo of what an assistant's tools wrote through a `Store`: added, changed and destroyed resources, later edits by others, failed writes | `packages/atomic_sync/test/change_recorder_test.dart`; in the chat `packages/atomic_chat_store/test/recorded_changes_test.dart` and `packages/atomic_chat/test/review_bar_test.dart` | not covered: over the real bridge |
| The default ontology of a drive made without the web app: made once, not without write rights, the server asked first, two devices that each made one | `lib/src/host/create.rs`; on a handle and the default store `packages/atomic_sync_flutter/rust/src/api/resources.rs`; before the page opens `packages/atomic_chat/test/web_tool_bridge_test.dart` | not covered: a real server that has the pointer already |
| The web app's tools in a hidden page on macOS go on while a call runs | `packages/atomic_chat/test/web_tool_bridge_test.dart` (the script that keeps the page awake) | not covered: that macOS suspends the page. Checked by hand in a debug app: `create_app`, `create_table` and `try_app` finish |
| `StoreAssistantApi` over an `AtomicStore` handle: windows, where a new chat goes, scripts that may write or not, refused writes, error text, list refresh | `packages/atomic_chat_store/test/store_assistant_api_test.dart` (a fake handle); the handle itself in `packages/atomic_sync_flutter/rust/src/api` | not covered: Dart over the real FFI |
| Local writes persist with their outbox entry, survive reopen and preserve newer edits on late replies | `lib/src/runtime/node.rs`, `lib/src/sync/outbox.rs`, `lib/src/host/embed.rs` | Includes a refused database batch and a change of account |
| `AtomicNode`: `mutate` on one node, `apply_commit(IngestPolicy::Peer)` on another, query + `DbEvent` reflect it | `lib/src/runtime/node.rs` | in-process, no transport; `LocalCache` skips signature check, `Peer` does not |

## Local full-text search

The tray's Settings and New Resource items reach the main window as
`atomic-launcher-run` events; `command-palette-actions.spec.ts` checks that they
close an open search and use the active drive. Native tray clicks and the
"Open Virtual Drive" item (shown only while mounted) still need a desktop check.

| Flow | Layer | Where |
|---|---|---|
| Exact title, prefix typeahead, 1-edit typo (`avacado`→`avocado`) | protocol | `lib/src/search/tests.rs` |
| Title ranks above description; parent/drive scope; Loro body text | protocol | `lib/src/search/tests.rs` |
| Update replaces old title; delete drops postings; commits skipped | protocol | `lib/src/search/tests.rs` |
| Tokenizer + prefix-Levenshtein | protocol | `lib/src/search/tokenize.rs`, `fuzzy.rs` |
| Query latency vs N (1k / 10k / 50k) | protocol | `lib/benches/search_bench.rs` (`--features db-redb`) |
| `Store.search` offline hits `ClientDb.search` | JS | `browser/lib/src/store.test.ts` |
| `Store.semanticSearch` on an unhosted drive: local word matches with their text as the chunk, no `/vector_search` request; a question ranked by how many of its words a resource holds; a hosted drive still asks `/vector_search` (#3136) | JS | `browser/lib/src/store.unhosted-search-export.test.ts` |
| CSV export of a Table: column order from the class, rows, formula-safe quoting, RFC 3339 timestamps (matching `chrono` in `server/src/handlers/export.rs`); on an unhosted drive `Store.exportCsv` runs it in the real WASM database with no request (#1978) | protocol + JS | `lib/src/export.rs`, `browser/lib/src/store.unhosted-search-export.test.ts`, `browser/lib/tests/export-csv.integration.test.ts`; signed-in `/export` by session cookie and by signed URL, anonymous refused: `server/tests/it/export_csv.rs` |
| Search-result excerpts: document preference, exact/prefix before fuzzy, Unicode source offsets, token boundaries, bounded context including long matches | JS | `browser/data-browser/src/helpers/searchResultHint.test.ts` |

Not covered: the export dialog's Blob download and the assistant's `semantic_search` tool on an unhosted drive in Playwright; table `contains`; Playwright search overlay on the KV path and assertion for the search-result excerpt; the Flutter bridge `search` end to end only through `assistant/tests.rs` (one prefix query; the logic in `lib/src/host/lists.rs`). Hosted `/search` is `atomic_lib::search` (Tantivy and MiniSearch are gone). Offline E2E polls `ClientDb.search`. Filters (`isA`, tags) are covered by `lib/src/search/tests.rs` and `server/tests/it/file_search_repro.rs`.

### Flow — the thin layer

| Flow | Where |
|---|---|
| Pairing code renders, is a routable envelope, carries no secret | `browser/e2e/tests/sync-devices.spec.ts` |
| Pasting a code: form gated to the app, malformed refused without dialling, node's refusal shown, success reports what synced, peer remembered | `browser/e2e/tests/pairing-dialog.spec.ts` |
| Paired-device cards render, expose a way to forget, and hide undialable entries | `browser/e2e/tests/pairing-dialog.spec.ts` |
| Copy pairing code | `sync-devices.spec.ts` |
| Add-a-device form validation | `sync-devices.spec.ts` |
| Sync page status renders | `browser/e2e/tests/sync.spec.ts` |
| Offline edits persist and sync on reconnect | `sync.spec.ts` |
| Second device cold-loads a drive from the server | `second-device-load.spec.ts` |
| First visit shows the sidebar while the local database cannot open | `second-device-load.spec.ts` |
| Property reads stay pending through loading-placeholder notifications until hydration completes | `browser/lib/src/store.test.ts` |
| Single and list reads share the same local lookup across DID spellings. Worker and socket batches split at 200 in order. A busy batch accepts no new misses after dispatch, a failed local read is a miss, and a database switch cancels a stale list read. On an account switch while offline, a render sharing that lookup retries on the replacement database. A render sharing that batch follows successive database switches and resolves from the replacement database or the server, even if the old worker fails. A missing or unauthorized GET affects only its own list entry. Cancellation interrupts the list and settles a render waiting for the same request. | `browser/lib/src/store.read-policy.test.ts` |

---

## Blind spots

### Plugin execution lifecycle (2026-09-05)

On `feat/plugin-model`, the JS plugin suite and Rust server plugin suite cover
caller-scoped get/query, verified drive binding, source pinning after edits,
review/source matching, no replay of pending/interrupted schedules, preservation
of query proposals, empty/partial checkpoint decisions, schema reuse and shared
TS/Rust manifest validation. `lib/src/db/plugin_schedule.rs` also decodes an old
MessagePack schedule containing an old approval. See
[plugin-model-review](planning/plugin-model-review.md) for limits and progress.

Remaining gaps:

- App/connection capability scope in addition to account authorization.
- Complete immutable release/installation lifecycle and permission upgrades.
- Remote write receipts, provider idempotency and uncertain-result recovery.
- Crash recovery of partially applied creates; current policy pauses for review.
- Durable event queue/backfill while a trigger's proposal waits for review.
- Egress streaming-cap and DNS pinning tests against a controlled HTTP provider.
- Connector convergence under normalization, concurrent edits and lost responses.

Ordered by how much they would hurt.

### 1. No cross-runtime peer test above the bridge

Canvas's *sync* is now covered against a real remote process
(`peer_tests.rs`), which is Canvas ↔ Desktop at the code level — both sides run
the same `atomic_lib` peer, and there is only one Iroh implementation, so the
wire protocol between any two surfaces is the same well-tested code.

What is still untested is everything **above** the bridge: the Dart call sites,
Flutter's lifecycle, the Tauri wrapper, and the browser driving a real node.
Android-specific behaviour (backgrounding, process death, 16 KB pages) has no
automated coverage at all and is still hand-verified on devices.

### 2. `peer_announce` and discovery from the bridge

`peer_announce` and `peer_discover_sync` remain untested — they depend on pkarr
relay reachability, which the bridge tests deliberately short-circuit by
handing addresses over directly. `pkarr_discovery_and_iroh_sync` covers
discovery in `atomic_lib`, but not through the bridge.

### 3. Remaining one-sided contracts

`POST /iroh-sync` is now bound by a shared fixture
(`testdata/pairing-request.json`): the browser test asserts it *sends* that
body, the server test asserts it *accepts* it, and renaming a field fails both.

`/forget-peer` is covered on both sides now — `iroh_pairing.rs` for the handler
(unsigned refused, full pair → listed → forget → gone lifecycle) and
`managedServer.test.ts` for the client (signs the exact `?node=` URL). They are
not *bound* by a shared fixture the way `/iroh-sync` is, so a rename would still
pass both; the query-parameter name is asserted literally in each.

Unbound: the `nodeId` property on `/server` as consumed by the browser — the
replacement for `/iroh-node-id`.

### 4. Tauri-gated UI

`ConnectToDeviceForm` (paste a code) and the pairing dialog are now covered —
`isRunningInTauri()` only checks for `window.__TAURI_INTERNALS__`, so
`page.addInitScript` reaching it is enough, and nothing on that path calls
`invoke`. See `pairing-dialog.spec.ts`.

Paired-peer cards are covered too, by seeding `atomic-peers` in an init script.

The desktop app runs without a browser database (`isClientDbEnabled()` is false),
which the browser specs never exercise. `desktop-app.spec.ts` fakes the app via
`pretendToBeTheApp` (test-utils) and covers creating a new drive; it regressed
before because drive creation required local browser storage.

Where a new drive goes: `newDrivePlaces.test.ts` covers the choices and the
default, `create-drive-on-server.test.ts` and its integration twin (two real
servers) cover creating on a server the store is not connected to, and
`new-drive-place.spec.ts` the dialog and the page. The dialog with two real
servers, and a desktop drive on another server, are not covered end to end.
That choosing Cloud Server starts nothing is in the same spec, signed in and out,
and in `useCreateDrive.place.test.ts`. `NewDriveRoute.test.tsx` covers that going
back after making a drive makes no second one. For the Flutter app, `hostActions.test.ts`
covers the page's calls and `flutter/test/atomic/new_drive_server_test.dart` the
answers with a fake client; the copy to a real server through the bridge is not covered.

Still uncovered: `PairingLinkHandler`'s deep-link entry (the system camera
launching the app) and `IdentityReconcileGate`. Anything that genuinely calls
`invoke` needs a real desktop harness, not a faked global.

**Known wart, not a test gap:** `PairingLinkHandler` drops input that does not
start with `atomic://` or `did:ad:node:`, so pasting something that is not a
URI reports *nothing at all* — no dialog, no error. Only malformed input that
is URI-shaped reaches the flow and gets a message.

### 5. QR camera path

`scanPairingCode.ts` and the camera flow: untested at every layer.

### 6. Ephemeral / presence over Iroh

`lib/src/sync/iroh_e2e.rs` checks that presence crosses the peer link without
being persisted. On WebSocket, `server/tests/it/loro_ephemeral_sync.rs` checks
that both readers and writers can share cursors, only writers can relay edits,
and neither receives its own updates. `server/tests/it/drive_presence.rs`
injects a peer event into the server store, checks delivery to both sockets
and verifies that only local presence is replayed to a new subscriber.

### 7. Flutter integration_test is effectively dead

One 13-line smoke test, never run in CI — the pipeline has no emulator.

### 8. Known residual races

None outstanding. The concurrent-writer bug that lived here — a local edit
racing a peer update lost ~⅓ of all operations, because both paths
read-modify-write the same Loro snapshot and end in a replace — was fixed
2026-07-20 with a per-subject lock (`lib/src/subject_lock.rs`). Regression test:
`lib/tests/concurrent_commit_and_peer_apply.rs`, which lost 53–56 of 80
operations before the fix and now keeps all of them, with a sequential control
that isolates concurrency as the cause.

The full `develop-tablepage` run on `1fffae14d` (2026-12-07) recovered three
additional UI-readiness failures in its final failed-only retry: Calendar view
provisioning, adding the Date field after fifteen other form fields, and the
second Settings/My drives visit. They remain tracked in #2795. The mounted
`routes/AppSettings.readiness.test.tsx` regression holds Account or Drive
suspended while requiring the ready sibling to remain usable; it exposes the
shared Suspense boundary defect in both directions. Separate boundaries fix
that coupling without changing UI timeouts. This is a reproduced contributing
defect, not proof that it was the sole cause of the historical My drives flake.
The Calendar tab-switch case prepares a real Date column through the UI before
exercising its menu; the separate automatic Date/item/reload journey is unchanged.
`CalendarView.readiness.test.tsx` distinguishes a pending date-property creation
from collection loading and requires eventual readiness. `FieldList.pending.test.tsx`
holds field creation pending and verifies that a second activation cannot start,
then checks re-enabling after success and refusal. The Add control stays disabled
through the final page save. Bounded form phase timings and a redacted failure-only
attachment identify which creation/save stage is pending, without recording labels,
answers or resource bodies. Matching-app validation of these two cases is tracked
in #2795; no assertion, timeout, retry or skip is weakened by these changes.

Browser CI has six currently tracked flaky journeys (2026-11-27). Keep them
enabled and distinguish a reproduced cause from a successful retry:

- #2668, catalog app creation: the retained failing trace contains server
  missing-Loro-base errors. `lib/src/resource-hydration-base.test.ts` reproduces
  two first-edit failures with a real receiving Loro document. Hydration now
  acknowledges only imported operations; locally seeded/healed operations remain
  part of the next genuine edit without causing a write merely on read.
  A fresh native reproduction also exposed missing `response-message`, `status`
  and `resources` vocabulary: each external read could consume 30 seconds while
  creation or ClientDb flush waited. Those Properties and the endpoint-response
  Class now ship in shared defaults with exact embedded-subject routing.
  `host-bootstrap-vocabulary.test.ts` and
  `populate::tests::app_bootstrap_vocabulary_is_stored_locally` cover their
  metadata and local availability; the same omission blocked the inline-editor
  clear and controlled connection-acknowledgement browser journeys.
- #2679, Getting started hover hint: a mounted `UiHint.test.tsx` reproduces a
  visible target receiving an interaction before its passive registration.
  Registration now happens before paint. Repeated execution of the original
  browser journey is still needed before attributing the historical failure.
- #2667, website version creation: direct model calls now wait for authenticated
  server connection and a drained outbox. A controlled WebSocket-reply gate
  demonstrates that the sidebar can appear before authentication completes.
  The original offline/queued save reason is not available in the old trace.
- Website slow-preview recovery: the injected fault remains active until its
  error UI is observed, then the test releases it and requires automatic
  recovery. The old eight-second wall-clock window could expire during boot.
  Node regressions also check slow startup and propagation of genuine errors.
- #2680, generated SvelteKit `/server` HTTP 408, and the separate inline rich-text
  journey's `/app/dev-drive` HTTP 408: cause unresolved. The responses may occur
  before handler tracing; worker starvation and connection timing need a
  controlled reproduction. No diagnostic allowance or timeout increase is a fix.

The historical umbrella #1095 includes scenarios from the 2025 harness. Current
fixture paths are relative to the test file, and fresh-agent drives isolate
normal runs; those old observations are not evidence that the same defects
remain active. Its referenced save-acknowledgement issue #1388 is closed.

The former `rbsr_reduced_matches_full_sync_vv` flake was a genuine RBSR bug — see
below. RBSR itself was removed in 2026-09.

---

## Things that are *not* what they look like

Recorded because each one cost real debugging time.

- **`push_stroke` + `save_locally` cannot lose a peer's op.** The commit is
  imported into a freshly-read store doc and Loro import never removes ops. The
  damage from a stale editing session comes from *reads* — index-based deletes
  and whole-list rewrites — not from the append. A test written the obvious way
  passes with and without the fix.
- **A test child process must not drop its `Db`.** redb's `Database::drop`
  closes cleanly and makes pending `Durability::None` commits durable, so a
  durability test that lets the store drop is testing a graceful shutdown.
  `std::mem::forget` it before `abort()`.
- **Servers in one process share an Iroh node.** They all advertise the same
  node id regardless of whose store holds the data. Multi-server Iroh tests
  must use subprocesses, and the test process itself must run no server.
- **`--exact` filters need the module path** in the single-binary `it` suite
  (`iroh_pairing::child_runs_a_second_server`, not the bare name).
- **A leaked child server silently corrupts later runs.** Own it with a `Drop`
  guard so a panicking assertion still kills it.
- **The bridge's tests share one drive.** `DB` is a `OnceLock` and every test
  works in the same drive, so "find a canvas with strokes" matches a
  neighbour's drawing. Assert on a specific subject, and never change the
  active drive from a test.
- **Known peers are stored under a normalised node id**, not the
  `did:ad:node:` form the UI passes in. Look them up with
  `normalize_node_id`, or the lookup silently finds nothing.
- **A lock keyed only by subject couples unrelated stores.** `populate()` seeds
  well-known subjects that are byte-identical in every store, so a global
  registry makes two independent `Db` instances — including two tests sharing a
  process — wait on each other for no reason. `SubjectLocks` therefore lives on
  the `Db`, and every clone of a store shares one registry.
- **Measure a suspected regression on a quiet machine.** A test that looked
  newly flaky right after a four-minute stress run was passing 20/20 once the
  machine was idle. Compare against a stashed baseline under the same
  conditions before concluding you caused something.
- **A flaky test can be a real bug wearing a costume.**
  `rbsr_reduced_matches_full_sync_vv` failed ~1 run in 3. It was not noise:
  `reconcile_range` anchored its first child range at the first *local* key
  instead of the range's own `lo`, leaving `[lo, first_local)` covered by no
  child at all. A subject the remote had and we lacked, sorting below
  everything we held, was dropped from the diff and would never have synced.
  It looked intermittent only because the test's subjects are content-derived
  DIDs, so whether one landed in the dead zone varied per run — and
  `retries = 2` meant CI almost never showed it.

  The TypeScript port (`browser/lib/src/rbsr.ts`) had the **same** off-by-one,
  and it *is* live: `websockets.ts` uses it to compute the `subjects` filter a
  browser client sends the server, so an affected resource was never pulled.
  Both were fixed 2026-07-20, each with two deterministic regression tests.

  (RBSR was removed in 2026-09; the lesson stands.)

  **Treat a flake as an unread bug report until proven otherwise** — and when
  an algorithm is ported, check the port for the same defect.

- **An empty local-DB collection page used to drop its aggregates.** Count=0
  is a real statistic (and sum=null is too). Leaving `collection.aggregates`
  unset made dashboard/table totals render an em-dash forever, because the
  follow-up `ResourceUpdated` never came — the rows were already in the JS
  store. Guard: `collection-empty-trust.test.ts`, plus the dashboard e2e
  that waits for `946.5` / `4` rather than the placeholder.

- **Opening a filled table (and the sidebar) flashed as if order changed.**
  Two independent paints: (1) WASM `parent=` queries are unsorted;
  hydrating each member notifies `ResourceUpdated`, and `useCollection`
  optimistic-added them in arrival order before client-side sort wrote
  the page. Guard: `collection-page-assemble.test.ts`. (2) The sidebar
  fetched children while `isA` was still empty, so every table row
  appeared in the tree until the class arrived and hid them. The
  ResourceSideBar now treats unknown class as hide-children. OPFS
  cold-load could also shuffle array props (`requires`/`recommends`) by
  seeding a new LoroList from JSON-AD then merging the snapshot;
  `importLoroUpdate(snapshot, true)` replaces instead. Guard:
  `resource.test.ts` ("importing a snapshot over a cache-seeded doc").

### Algorithms mirrored in two languages

`lib/src/genesis.rs` ↔ `browser/lib/src/genesis.ts` share a personal-drive
derivation (`personal_drive_subject` / `personalDriveSubject`). The cross-lang
vector (`personal_drive_cross_lang_vector`) pins the nonce, signature, and DID.

## Unified actions

| Flow | Layer | Where |
|---|---|---|
| ⌘K action section: prefix/keyword match, cap, `available`/`disabled`, no mid-word / resource-name hits | glue | `browser/data-browser/src/actions/matchActions.test.ts` |
| Shortcuts overlay / `/app/shortcuts` list equals `appActions` + `resourceActions` that carry a shortcut | glue | `browser/data-browser/src/actions/catalog.test.ts` |
| `asTool` verbs derive AI tools; `execute` calls `run` and respects `available` | glue | `browser/data-browser/src/actions/deriveTools.test.ts` |
| ⌘K shows a matching action and runs it; a resource-name query shows none | flow | `browser/e2e/tests/command-palette-actions.spec.ts` |
| ⌘K lists another drive above resources that match partly, and Enter switches to it, hosted and unhosted. Not covered: the pick from the desktop search window, and a drive only known from the account catalog. `conversations.spec.ts` checks that picking a direct message keeps the current drive | flow | `browser/e2e/tests/command-palette-actions.spec.ts`, ranking in `rankSearchHits.test.ts` |
| `?` overlay lists registry shortcuts; `\` toggles the sidebar | flow | `browser/e2e/tests/shortcuts.spec.ts` |
| ⌘M searchable menu + ⌘↑ parent from the registry | flow | `browser/e2e/tests/resource-context-menu.spec.ts` |
| Parent action stays available on a non-drive stub and fetches parent at run | glue | `browser/data-browser/src/actions/resourceActions.parent.test.ts` |

Not covered: derived AI tools invoked through a real model; MCP protocol projection (no Atomic MCP server yet); collapsing specialized `destroy()` call sites (table rows, views, tags) onto the resource delete action.
## View transitions

| Flow | Layer | Where |
|---|---|---|
| Hashed `view-transition-name` plus `view-transition-class` per tag | glue | `browser/data-browser/src/helpers/viewTransition.test.ts` |
| `startViewTransition` throw / hung `finished` / rejected `ready` still navigates and skips the overlay | glue | `browser/data-browser/src/helpers/viewTransition.test.ts` |
| Navigation skips `startViewTransition` unless the user opts in, and uses it once they do | glue | `browser/data-browser/src/hooks/useNavigateWithTransition.test.tsx` |

Not covered: visual morph of a grid card into the resource page in Firefox (needs a headed Firefox run; Playwright's firefox project is locks-only and automation bypasses view transitions unless `forceViewTransitions` is set). Android Chrome is not covered at all, which is why transitions are off by default ([#1563](https://github.com/ontola/atomic-server/issues/1563)): re-enabling by default needs a per-browser check first.

## Documents

| Flow | Layer | Where |
|---|---|---|
| V1 element list + paragraph markdown (+ resource embed) → TipTap JSON; leftover Yjs `XmlFragment` walker; `{ type: 'ydoc' }` detection without loading `yjs` | glue | `browser/data-browser/src/views/Document/documentMigrationUtils.test.ts` |
| Opening a writable v1 document migrates it silently into the Loro editor (no "Update Document" button) | flow | `browser/e2e/tests/documents.spec.ts` |
| Uploaded text-file conversion: supported MIME/extensions, literal text and line breaks, Markdown parsing, permission/download failure, and class replacement | glue | `browser/data-browser/src/views/File/convertFileToDocument.test.ts` |

No automated end-to-end coverage: uploaded-file conversion through the full UI and a server-backed save/reload (manually verified in Chromium). Also not covered: leftover Yjs-era DocumentV2 bodies end-to-end (needs a stored `{ type: 'ydoc' }` fixture); read-only v1 documents stay on the element list and have no e2e.

## Commits as envelopes

| Flow | Layer | Where |
|---|---|---|
| `LoroDoc` values are not KV-index keys | protocol | `lib/src/values.rs::loro_doc_is_not_indexed` |
| Content commits are not stored; genesis/ACL/destroy are | protocol | `lib/src/db/test.rs::content_commits_are_not_stored` |
| Signed destroy removes the resource, keeps its envelope and tombstones the subject in one apply | protocol | `lib/src/db/test.rs::destroy_commit_removes_resource_and_keeps_envelope_atomically` |
| Sequential saves do not chain `previousCommit`; commit DIDs are not store resources | glue | `browser/lib/src/commit.test.ts` |

## Personal drive identity

| Flow | Where |
|---|---|
| Same agent key → same personal-drive DID | `lib/src/genesis.rs`, `browser/lib/src/genesis.test.ts` |
| Cross-language personal-drive vector | `genesis.rs` + `genesis.test.ts` |
| Repeat genesis for that DID merges Loro state | `lib/src/commit.rs::repeat_personal_drive_genesis_merges` |
| Repeat genesis without a cert is still rejected | `lib/src/commit.rs::repeat_genesis_without_cert_is_still_rejected` |
| `createDrive({ personal: true })` uses the derived DID | `browser/lib/src/store.private-drive.test.ts` |
| Two stores with the same key mint the same subject | `store.private-drive.test.ts` |
| Extra drives are listed on the derived personal drive | `store.private-drive.test.ts` |
| A private drive made before the real one arrives gives way to it (name, rights, lists), and what was put on its lists moves over, once; an abandoned read of it does no harm; the seed's operations never change | `home-seed.test.ts` |
| The same against a real server, for a drive made online and one made offline | `tests/home-made-elsewhere.integration.test.ts` |
| A private drive whose lists an older version hid gets them back, once for two devices at a time, without what the person took off, removed or deleted | `home-seed.test.ts`, `useRepairHome.test.tsx`, `tests/home-made-elsewhere.integration.test.ts` |
| The same for a private drive made by the Rust store, and one the page hands to `EmbedHost` | `lib/src/db/test.rs::a_private_drive_made_before_the_first_sync_gives_way`, `lib/src/host/embed.rs::a_private_drive_made_in_the_page_gives_way` |
| Extra drive created offline drains on reconnect (genesis must not set a rewind baseline) | `browser/lib/src/offline-create-drain.test.ts` |
| Idempotent offline saves clear only after a complete local snapshot matches the synced baseline | `browser/lib/src/offline-create-drain.test.ts`, `browser/e2e/tests/offline-create-then-online.spec.ts` |
| Lists from a previous random-DID home are unioned onto the derived drive | `store.private-drive.test.ts` |
| `Agent.privateDriveSubject` matches the genesis helper | `agent.test.ts` |
| `Db::setup` / `ensure_personal_drive` use the derived DID and are idempotent | `lib/src/db.rs::personal_drive_tests` |
| Extra `Db::create_drive` is listed on the personal drive | `lib/src/db.rs::personal_drive_tests` |

Not covered: Flutter `create_drive` still mints a random DID (the Rust
`ensure_personal_drive` helper exists for `setup()`). E2E sign-in on a second
machine with the old machine offline.

Cloud Vault display metadata: `vaultAutoBackup.test.ts` verifies name/emoji enrollment and refresh after edits; SaaS `enrollment_display_metadata_refreshes_and_survives_legacy_clients` verifies persistence and account ownership.

## Sync account sign-in

`components/Cloud/SyncProviderAccount.test.tsx` covers the account card's
single sign-in entry: off-site clients open the device-link form locally,
hosted clients retain portal sign-in, and signed-in accounts retain the
provider dashboard link. Existing `LinkProviderPanel` and `AccountSignInPanel`
component tests cover device-link polling and the browser sign-in flow: the
email link and the one button, what each opened address carries, reuse and
expiry of the request.
`helpers/managed/api.test.ts` and `deviceLink.test.ts` verify that off-site clients
omit cookies before and after linking, including caller attempts to enable them;
hosted sessions retain cookie access. The Sync browser regression uses a provider
that offers no credentialed CORS and requires the issued bearer after approval.
Live provider deployment and physical passkey acceptance remain separate checks.

A sign-in mail refused with `bot_check_required`: `accountProviders.test.ts` and
`AccountSignInPanel.test.tsx` (web), `packages/atomic_sync_ui/test/account_test.dart`
and `flutter/test/screens/login_screen_test.dart` cover that only this code goes on
in the browser, with the address, and that the app then continues. The service is
stubbed; the real portal page and its bot check are not covered here.

## Cloud Server setup

- October 6 local audit: `atomic_lib`'s
  `sync_probe_bootstraps_an_admitted_missing_drive_only` covers first-upload
  hash probes, dense/sparse negotiation, unlisted and over-quota refusal,
  anonymous access and existing private roots. Probes create no resource.
- `cloudSync.test.ts` verifies that a standalone local agent profile is not
  promoted as an unenrolled drive. `unhosted-drive.test.ts` verifies that
  copy verification waits for a readable root before requesting inventory.
  `unhosted-cold-load.test.ts` checks that a server's "not found" never
  replaces a local copy: when the socket opens during a local read, and when
  that read outlives its deadline.
  WebSocket rejection tests retain complete atomic, DID and HTTP drive IDs.
- `managedServer.test.ts` keeps public metadata requests free of cookies
  that belong to a different server on the same localhost hostname.
- The paired `drive-switcher-hosting.spec.ts` verifies that reopening the
  menu bypasses the brief metadata cache and reflects updated receipts.
- `data-browser/src/helpers/managed/cloudSync.setup.test.ts`: missing placement,
  source-server replication and refusal, assigned-server connection ordering,
  and failed connection without local-drive promotion.
- `data-browser/src/helpers/managed/reconcile.test.ts`: pending/empty placements
  do not switch the app away from its source.
- Paired `atomic-saas/portal/e2e/server-setup.spec.ts`: setup checks the selected
  drive's subscription before opening hosting in the app; it never creates a
  content-free enrollment in the portal.
- Paired `atomic-saas/portal/e2e/drive-billing-ux.spec.ts`: billing has no fake
  account-wide free plan, named drives survive selection/reload/Back, and a
  paid drive's price and quota do not leak into an unsubscribed drive.
- `data-browser/src/helpers/driveBillingUrl.test.ts`: Sync links preserve the
  exact drive and portal, or open the picker when no drive is selected.
- Paired `atomic-saas/portal/e2e/server-hosting-live.spec.ts`: opt-in real sign-in,
  grant, signed enrollment, setup UI, source replication and destination HTTP
  read. Requires two isolated nodes and dev magic links (`ATOMIC_HOSTING_LIVE=1`).
  Verified with plain and managed destinations. `ATOMIC_HOSTING_MANAGED=1`
  additionally checks Active usage receipts and the switcher state. Production
  deployment and Desktop/Tauri replication are not runtime-tested.
- October 6: the live hosting spec also exercises a drive registered as
  unhosted, a standalone local agent profile, and a fresh browser signing in
  with the same agent secret and reloading the hosted drive. Both variants
  passed with strict console checks on two isolated current nodes. The local
  variant originates from `/app/dev-drive`; browser-only onboarding was
  additionally exercised manually. Paired portal regressions cover invitation
  quotas, retrying a refused admin revocation and editing an enrollment whose
  owner is an account ID. Production billing and deployment remain untested.

- Hosting consent: `cloudSync.setup.test.ts` refuses transfer/enrollment without
  an explicit agreement; paired SaaS HTTP tests enforce and record version 1.
- `driveHostingState.test.ts` covers Local/Remote, empty placement, combined
  Server/Vault, disabled, paused and unknown states. Paired SaaS
  `drive-switcher-hosting.spec.ts` checks menu rendering and refresh/error
  behavior against mocked receipts in the running browser app.

- Billing return: `enrollment.test.ts` checks the typed 402 response; paired
  SaaS `server-billing-live.spec.ts` follows a free account through mock checkout,
  back to the selected drive, then explicit consent, replication and an
  authenticated read from the real managed node. Plan purchase alone creates
  no enrollment. Real Stripe-hosted test-card checkout remains a deployment check.

## Host-to-Drive routing and hosted vanity subdomains

`Tree::DriveMapping` is what makes one server answer for many hostnames. It
backs `/bind-drive` for self-hosters and hosted vanity subdomains for
`atomic-saas`, whose control plane reconciles it through
`Db::sync_drive_mappings`.

- `db::drive_mapping_tests`: the reconcile a managed node runs on every policy
  poll — add, repoint, remove; idempotent on an unchanged list; scoped so a
  binding it did not install (including the `localhost` / `127.0.0.1` entries
  from `setup_test_env`, and anything bound by hand through `/bind-drive`) is
  never removed; keys normalized so a mixed-case `Host` still resolves; empty
  hosts and empty drives skipped.
- `db::resolver_tests::a_bound_host_whose_drive_is_missing_does_not_serve_the_store_root`:
  the multi-tenant leak. A host bound to a Drive this node does not hold (not
  synced yet, or migrated away) must 404 rather than fall through to the store
  root, which would answer one tenant's hostname with another namespace's
  content. This is the property that lets the control plane authorize a
  certificate on reservation instead of only after a node confirms.
- `context::tests::a_served_domain_suffix_accepts_tenants_without_a_base_domain`:
  `--served-domain-suffix` makes the request origin follow the hostname the
  visitor used, without turning on `--base-domain` and with it the store's
  subject normalization.
- Paired `atomic-saas` coverage (registry, plan gating, `/caddy-ask`, the
  heartbeat report) is listed in that repo's
  `planning/TEST_COVERAGE_AND_CI.md`.

**Not covered:** no test drives a real HTTP request against a vanity host
end to end — the reconcile and the resolver are tested separately, and joining
them needs the representative two-service environment. The multi-node gateway
routing that a second node would require does not exist yet.

## Error reporting and feedback

- `browser/data-browser/src/helpers/feedback.test.ts`: drives the real Sentry SDK with a fake transport. Unavailable reporting, blank input, acceptance, refusal, network failure and timeout; the ordinary event it sends (source and setup tags, full text and email in the context, no request URL), the same words twice, a text the SDK would ignore as an error, and no copy of the text in later error reports. `flutter/test/sentry_feedback_test.dart` covers the same event from the Flutter app.
- `browser/data-browser/src/helpers/sentry.test.ts`: runtime disable override, environment and build attribution, and feedback left out of the repeat counter.
- `browser/e2e/tests/feedback.spec.ts`: sidebar form, failed Sentry transport with the mailto fallback link, retained input and successful retry, and no Feedback menu item when reporting is off; uses a fake Sentry project with intercepted transport (`enableFakeSentry` in `test-utils.ts`). E2E runs without Sentry, so every other spec sees feedback hidden; specs that exercise Feedback, Report this error or Report AI chat turn the fake project on.
- `browser/data-browser/src/chunks/AI/formatAIChatReport.test.ts`: reviewable AI chat text, error inclusion, attachment-data exclusion, and long-chat truncation. `ai-sidebar-navigation.spec.ts` checks the menu, preview, and explicit send through a fake Sentry transport; a real receipt in GlitchTip still needs production verification.
- Real Sentry evidence and remaining production gates: `planning/sentry-feedback-readiness.md`.

### E2E browser diagnostic gate

Every spec imports the automatic fixture in `browser/e2e/tests/fixtures.ts`.
Unexpected console warnings/errors and uncaught exceptions fail; extra contexts
and tabs are included. `browser-diagnostics.spec.ts` verifies capture, exact
expectations and rejection behavior. See `planning/e2e-diagnostic-hygiene.md`
for current failures. This does not assert Rust process logs or Sentry delivery.

### Diagnostic root-cause follow-up (2026-09-07)

Strict probes cover feedback, sign-in, account changes, recovery and chat. Store
unit regressions cover loading personal-drive placeholders, database handoff,
render-time snapshot notification, and attachment creation before a form is saved.
WebSocket tests reject stale version-vector/reduced-sync responses after identity
or drive changes. Managed tests cover cancellation, eligibility, and confirmed
object collisions without a premature backup cursor advance. Concurrent local key
creation and sign-in use a persistence regression test.

See `planning/e2e-diagnostic-hygiene.md` and the SaaS
`planning/E2E_DIAGNOSTICS.md` for current acceptance totals and open release gates.

Additional regressions cover computed-filter membership invalidation, first-genesis
fork bodies, cancelled outbox writes, GET error classification, missing-base delta
recovery, and the known server-only browser capability fallback. Rust commit tests
count document-body changes in the causality guard while retaining rejection of
property writes that lose completely; expression tests exercise browser operator
aliases. The editor Link lifecycle test preserves telephone links across multiple
mounts without resetting or re-registering the global parser.

`lib/src/sync/protocol.rs` classifies a causality refusal as a conflict, and
`server/src/errors.rs` checks its HTTP 409 response. `browser/lib/src/local-outbox.test.ts`
classifies both the structured code and the older server message as blocking,
not terminal; the outbox's existing tests cover bounded retries and keeping
blocked edits pending. `lib/src/sync/outbox.rs` checks the same verdict for
native clients. The TS outbox does not retry a causality refusal: its
`local-outbox.test.ts` checks one rebase per entry and a park on the second
conflict, and `store.causality-conflict.test.ts` that the store refetches once,
merges, re-applies the dropped property and the rebased delta wins on a copy of
the server doc. Not covered: a real server (no `*.integration.test.ts` or e2e
reproduces a doc that lost the server's history), and native clients still treat
it as blocking without a rebase.

### Datatype tags across property edits

`lib/src/loro.rs` checks snapshot reload after replacement and deletion, and
the dropped and added atoms when the primitive stays the same and only its tag
changes. `browser/lib/src/resource.test.ts` checks removal before signing,
repair of stale tags on export, and preservation of tags for live properties
whose schema is unavailable.

### Save durability and identity lifecycle regressions

- `lib/tests/outbox_save_durability.rs` exits a child process right after a
  native save returns, reopens file-backed redb (and sled with `db-sled`), and
  delivers the recovered outbox entry to a replica of the original document.
  Without durable batches the redb edit was lost; without one sled transaction
  across trees the sled resource came back without its outbox entry.
- `lib/tests/outbox_destroy_during_ack.rs` queues a signed delete, or a second
  edit, while the transport holds the first edit's acknowledgement, and checks
  which commits the peer receives and that the queued edit starts at the
  acknowledged version.
- `local-save-persistence.test.ts` checks required offline/unhosted save
  persistence through the real Resource/signing/outbox path with a stubbed worker
  boundary: missing, unsupported and failing storage reject; edits and signed
  unhosted genesis/history remain retryable; recovery clears the save error;
  saved notifications and peer publication wait for the write to finish.
  Snapshot-only persistence retains the internal outbox-written boolean meaning.
  `save-status-coordinator.test.ts` distinguishes failed local writes from normal
  queued remote work. Existing save-acknowledgement tests retain optional online
  mirror failure/timeout coverage. These tests validate completion/error handling,
  not a new OPFS crash guarantee or independent replica receipt (#2538).
- `save-acknowledgement.test.ts` exercises `Resource.save()` through the real
  outbox with a stubbed commit transport: server refusals (including terminal
  drops), backoff, blocked entries and cancellation cannot report persistence.
  It also covers offline transport failures, successful retries, unrelated
  subjects and edits arriving during an acknowledged save (#1388).
- `destroy-via-outbox.test.ts` exercises `Resource.destroy()` through the same
  outbox: an online delete POSTs one destroy commit and removes the resource; a
  delete while disconnected queues the pre-signed envelope, survives a simulated
  reload (fresh `LocalOutbox` hydrating the same agent namespace) and is POSTed
  exactly once on reconnect; create + delete while offline POSTs neither
  envelope; a never-saved `newResource` is dropped without a POST; a server
  refusal rejects `destroy()` and keeps the entry queued; a transport failure
  resolves as queued and flips the store offline; "already gone" server answers
  (`already applied here`, `predates the resource's genesis`, `does not exist
  yet`) count as acknowledged; a pending destroy blocks resurrection through
  `applyIncoming` / `hydrateResourceFromJsonAd` and is excluded from
  `computeDriveSyncState`. Not covered: a real server round trip for the
  reconnect drain (no `*.integration.test.ts` or Playwright variant yet).
- The outbox is stored in the client DB (`Tree::Outbox`).
  `local-outbox-database.test.ts` covers the storage layer against a fake
  database: the one-time import of a localStorage queue (durable before the key
  is removed, kept when the import fails), reads after a reload, which writes
  are durable, the not-hydrated window, edits made while rows load, a rebind
  during an attach, and the localStorage fallback. `outbox-client-db.test.ts`
  runs offline edit, create and delete through `Store` + `Resource` with a
  reload (a second `Store` on the same database) and the reconnect drain.
  `tests/outbox-client-db.integration.test.ts` repeats those against the real
  WASM database in Node, plus per-agent isolation. `client-db-durable-put.test.ts`
  checks the worker writes the row with the snapshot under one flush, and that a
  batch with one refused item stores the others in order. `client-db-handoff.test.ts`
  checks that a hidden or leaving page does not hold writes back; closing a real
  tab with writes waiting is not covered.
  `outbox-client-db.test.ts` also covers checkpointing before online delivery,
  restart recovery of an interrupted create or edit, and refusal to send when
  a checkpoint fails. `offline-persistence.spec.ts` exercises both interrupted
  saves against browser OPFS and checks acceptance after reconnecting.
  `client-db.test.ts` covers online saves when Web Locks are unavailable.
  The interrupted-save scenarios do not exercise leader handoff.
- Back/forward cache (2026-12-26): `client-db-handoff.test.ts` sends a page into
  the cache (`pagehide` with `persisted`) and back, as leader, as follower and
  while still opening: queued writes go out first, the next page leads, calls in
  flight settle, and a destroyed database stays closed. Together with a takeover:
  a returning page announces that it opens the database, a lock stolen while it
  is away or just back leaves one worker, and a lock granted as it leaves is
  given back.
  `client-db.worker.test.ts` checks the order of flush, close and end.
  `wasm/tests/panic.rs` checks which `InvalidStateError` counts as a file in use.
  Not covered: WebKit itself, where the bug was; a one-off Chromium script went
  through a real cache restore with a plain and an encrypted file.
- Slow database startup: `client-db.test.ts`, `outbox-client-db.test.ts`, and
  `local-outbox-database.test.ts` distinguish the short read fallback from write
  readiness. Parked-worker regressions cover 20/40-second opening, no send or
  acceptance before an atomic checkpoint, offline saves, permanent failure,
  destruction, identity cancellation, bounded waits and recovery after a
  60-second late open. `initClientDb.seed.test.ts` and
  `initClientDb.handoff.test.ts` check late seeding without delaying reads or
  hiding real storage failures. These are SDK/helper tests with a simulated
  worker boundary; they do not prove real OPFS timing under browser contention.
- Table editor identity: `TableEditor.keyboard.test.tsx` preserves draft, focus
  and input identity across new render callbacks and appended rows, uses the
  latest commit callback, and resets a replaced logical row. `TableCell.test.tsx`
  tests the real TableRow/Store boundary: an A-to-B replacement at the same
  index cannot write A's draft into B, while refreshing A preserves its draft.
  `resolveRowSubject.test.ts` covers empty/session rows, stale bounds and a
  collection shrinking during async pagination; the Collection's strict index
  contract is unchanged. The live row-dialog test waits for Milk before opening
  that row, rather than clicking its preceding empty draft slot.
  Five localized-cell regressions use real Store/Loro updates between render and
  input, including a held creation-timestamp write. They cover content-language
  and fixed-language columns, clearing one language and first-character type-over
  without deleting newer translations in other languages. The live localized
  lookup is scoped to the current table and verifies the row name and English
  before reloading or editing Dutch, so a value in a different row cannot pass.
  `TableResource.session.test.tsx` mounts the real table, session rows and editors
  while controlling view/query arrival. It checks row subject, input identity,
  text and focus through implicit-to-saved and equivalent saved-view transitions,
  then edits another column on the same resource. Filter and sort changes remain
  controls for saving the old draft and starting a fresh row session.
- External reference origins: `resource-origin.test.ts` uses real Loro snapshots
  and Store/Property lookup to resolve a remote class's internal recommendations
  and allowed values against its own HTTP origin, without changing signed data.
  It covers late Store attachment, HTTP query/fragment/port handling, already
  external URLs, and the unchanged server fallback for Atomic/DID/draft subjects.
- `issue-access-agent.test.ts` ("issuing a key that cannot reach the server"):
  the new key's Agent resource is signed by that key only while
  `issueAccessAgent` runs, so on a hosted drive issuing refuses up front while
  offline, and a profile save that ends up queued (disconnect mid-save, an
  unacknowledged POST) fails the issuing and leaves no outbox entry or local
  copy for the new subject. On an unhosted drive it works offline, and the
  Agent resource's commit is signed by the new key at save time. The server
  rule is `check_agent_self_creation` in `lib/src/hierarchy.rs`.
  `agent-resource-signer.test.ts` checks the drain never signs an issued key's
  profile (an Agent resource with a parent) as its issuer.
- `server/tests/it/ws_fragmented.rs`: a `COMMIT` sent as a first frame plus
  continuation frames is joined and applied. Chromium sends any message over
  ~128 KB this way; the handler used to drop the socket (`1006`).

- `scripts/owned-process.node.mjs` exercises the template runner process lifecycle,
  including independent ephemeral ports and descendant cleanup. The superseded
  template-process helper and its standalone Playwright regression were removed.
- `cancelled-lifecycle.test.ts` covers cold-fetch cancellation, optional tree
  preload cancellation, pending worker destruction, and persistence rejection
  without misreporting cancellation as a storage fault. Real storage failures
  still reject and log errors.
- `loroSelection.test.ts` drives real ProseMirror transactions and Loro imports
  to verify that resource metadata arriving between keystrokes cannot reorder
  text. It guards the synchronous-selection patch to `loro-prosemirror` 0.4.3.

- `collection-page-assemble.test.ts` holds a local query in flight while a
  member is deleted, then releases the stale result. It checks membership,
  counts, skipped hydration, optimistic additions, and subsequent readmission.
- The `delete resource` smoke E2E requires a known sidebar link to disappear
  before reload; a success toast no longer substitutes for this assertion.
  Local Chromium verification passed using the existing Rust/WASM builds.
  One run timed out at the separate child-cascade store-removal barrier;
  a subsequent run passed, so cascade timing remains an intermittent gap.

- `client-db.worker.test.ts` requires vault cursor commits to flush before the
  worker acknowledges backup completion, and propagates flush failures. The
  SaaS `vault-refresh.spec.ts` checks stored objects and bytes across reloads.
- The same file requires a read and a save that arrive during a drive pull to
  be answered after the write in flight (200 pulled states at most), not
  after the whole pull, a removal to run after the pull work that arrived
  before it and before what arrived later (also when a write is already
  queued), and pull work to progress while reads keep coming.
  `websockets.test.ts` ("WSClient during a drive
  pull") requires a commit to go over HTTP while `receivingPull` is true, and
  a resource opened while its pulled state was still queued in the worker to
  be merged from the database when the pull ends.
  `tests/get-during-pull.integration.test.ts` saves against a real server
  behind a 1 MB/s link while a 10 MB pull streams and requires the
  acknowledgement within 3 s. Not covered: the ordering rule for each worker
  request type against real WASM (the unit test mocks the database), and
  how long one write of 200 states takes on a phone.
- `commit_monitor::tests::a_listener_that_fell_behind_forwards_what_it_missed_and_what_follows`
  (`cargo test -p atomic-server --lib`) writes 100 commit-less changes before
  the server's event listener runs (the channel holds 64) and requires every
  one, and a change made afterwards, to be handed to the fan-out.
  `a_body_edit_reaches_the_vector_index` beside it requires the message the
  commit hook sends to hold the document text before and after an edit of the
  body alone. `db::write_log::tests::a_listener_that_keeps_up_does_not_resend_old_writes`
  covers how far the listener's cursor moves, not that both listeners call
  it. `db::test::lenses::a_stale_row_leaves_no_read_right_for_a_peer`
  requires a peer's read check to use the document, not the stored row. Not
  covered: the same recovery in the Iroh live push loop
  (`sync/peer.rs` `start_live_sync`), and a removal whose event was dropped,
  which is not re-announced.
- `db::compaction::tests::startup_compaction_shrinks_a_bloated_store_and_keeps_every_resource`
  (`cargo test -p atomic_lib --features db-redb --lib`) churns a real redb
  file through `Db::init_redb_file_with_policy` — overwrites that double in
  size plus throwaway resources deleted mid-file, so the buddy allocator
  cannot reuse the holes — and reopens it: the policy compacts, the file
  gives back at least 75% of the measured free space, every kept resource
  reads its last value, and the record survives the next open with the same
  enabled policy. Deleted 128 KiB payloads put initial bloat above an 8 MiB
  floor; assertions also require ordinary post-startup growth to remain below
  that floor, modeling the separation provided by the production 256 MiB floor.
  A 1 MiB resource written last and kept pins the dead pages in the middle of
  the file, and the test waits until the store has closed its file before
  copying or measuring it: `drop(store)` returns earlier when a background
  thread still holds a handle.
  Disabled initialization
  must record no compaction, retain every resource and leave at least 30%
  reclaimable space. After the normal database open and statistics collection,
  the test calls the actual disabled startup policy on that same handle and
  requires `Skip::Disabled` with byte-for-byte unchanged file contents. Physical
  block allocation across different copied/opened files is not compared.
  `compaction_record_matches_the_open_files_measurements` verifies exact
  before/after record accounting on a small real already-open redb handle and
  checks that its stored value survives. These fixtures do not guarantee that
  a production store whose ordinary growth still exceeds both configured
  thresholds will avoid another compaction. Overwrites *alone* leave only ~20% dead
  (freed blocks coalesce and get reused), which is why the test deletes.
  `server::config::tests` cover the `--auto-compact*` flags. Not covered:
  compaction of a store another process holds open (the open itself fails
  first, as before), and the cost of `DatabaseStats` on a multi-GB file.
- `synthetic_agent_reads_have_stable_history_without_persisting` checks that
  fallback agent lookups neither invent creation timestamps nor generate new
  CRDT history or persist a resource merely by reading it.
- `client-db.test.ts` verifies that cold worker initialization does not steal
  its own Web Lock or emit a false ghost-leader warning. It also covers safe
  follower calls and unacknowledged writes during lock handoff, plus a failed
  replacement worker. `client-db-locks.spec.ts` exercises the pending-call
  handoff with real tabs in Chromium and Firefox.
- `client-db-handoff.test.ts` runs several tabs on a Web Locks mock that follows
  the spec (queue, steal, AbortError for the holder) and a file only one worker
  can open. It covers reads that time out together (one steal), a lock stolen
  while a tab still opens the database or restarts a crashed worker, which calls
  go to the new leader and which are rejected, when the person is told, and that
  no tab holds the lock without a worker. Not covered with real tabs: a leader
  whose worker hangs.
- `store.private-drive.test.ts` verifies that linking a private drive on a
  nodeless origin preserves the local profile without fetching it from the SPA.


- Client-library tests gate both the snapshot write and worker flush: an existing
  resource's save cannot resolve before either durability barrier completes.
- WebSocket tests deliver an old connection's close event after its replacement
  opens and verify the Store stays connected.
- HTTP and Loro-loader tests distinguish document-unload cancellation from an
  active-page failure; real failures remain visible.
- `initClientDb.handoff.test.ts` switches identities twice during the old worker's
  flush and verifies the obsolete intermediate database is never attached.
- Dashboard reload, offline tables, reconnect, search/deletion and generated
  Next.js/SvelteKit sites cover the corresponding browser flows.

The node-type toolbar lifecycle is covered by `NodeSelectMenu.test.tsx` (destroyed
editors do not expose state/commands) and `oxc-react-compiler.test.ts` (production
compilation does not hoist command getters into render). `sentry.test.ts` covers
packaged WebView initialization without server-injected Sentry configuration.

`react-compiler-cli.test.ts` covers the file-targeted compiler command: emitted
memoization, a bailout in a partially optimized file, explicit opt-outs, relative
paths, and continued checking after an unreadable file with a failing exit code.
It also verifies compact line/column diagnostics and optional verbose output.
`react-compiler-hook.test.mjs` covers UTF-8 source locations, advisory hook JSON,
per-session content caching, source changes, staged/untracked/deleted files,
excluded files, subdirectory invocation, ignored non-PostToolUse events and
advisory output when the hook cannot run. It feeds an Edit event to the script
through a symlinked path, verifying compact advisory JSON and silence on a
repeated check. The hook is opt-in personal config, so no agent config is tested.

Automatic Vault scheduling (`vaultAutoBackup.test.ts`) covers sustained-edit
maximum delay, queued edits across drive switches, late account availability,
connectivity recovery, enrollment rediscovery after reload, backing up a local
drive while another drive awaits a discovery retry, account expiry during
encryption and in-flight requests, and distinguishing
Tauri embedded nodes from remote servers. Native background execution after OS
suspension remains outside this scheduler's guarantees.


Cloud Vault recovery regression tests cover legacy drive addresses, populated
backups alongside empty alias enrollments, suspended backups that can still be
read, and the recovered key epoch. `openPrivateHome.test.ts` and
`GettingStartedFlow.test.tsx` verify that failed or timed-out recovery leaves the
workspace recoverable without creating an empty home. The paired SaaS test
`concurrent_enrollment_reuses_the_same_vault_for_both_schemes` verifies that
simultaneous enrollments share the same row and pseudonym. The SaaS onboarding
test restores the saved document from object storage into a new browser profile.
Testing a production workspace from a packaged Mac app is a separate check.


The embedded desktop node can listen on a separate port from the installed
app. `tauri.test.tsx` verifies that the frontend uses that configured port and
keeps its existing defaults with older shells and ordinary browsers.

`native-offline-writes.test.ts` and `driveData.test.ts` verify that stale
browser-only registrations cannot stop a native client from reading a Vault
restore through its embedded node.

`vaultBlobs.test.ts` covers resuming a file upload with only its first chunk confirmed after a failed attempt populated the cache. It also pauses one upload and starts another drive’s backup on the same database to check that both files seal completely.

The Rust Vault regression `a_checkpoint_keeps_deletions_learned_from_another_device`
exports a deletion on one device, compacts after recovery on another, and restores
against the original checkpoint and the new one. It also checks that a later
re-creation clears the remembered deletion.

`useVaultBackup.scope.test.tsx` checks that switching drives immediately blocks actions on the previous enrollment and that restore fetches the key again after an epoch change.

`vaultAutoBackup.test.ts` and `vault.test.ts` verify that sign-out before import prevents local writes and that unreadable backup objects are reported as partial recovery.

`vaultHttp.test.ts` also publishes a checkpoint whose number another device took first (409) and checks that the pass seals again under the next number and commits the lane once. `vaultAutoBackup.test.ts` checks that a session change for the same account during first sign-in does not stop the restore, and that a different account still stops it before import. The Rust Vault test `a_pending_recreation_still_clears_its_tombstone` restores an update of which only a part applies (the creating delta is unreadable) onto a device that had the subject tombstoned, and checks the stored resource is no longer tombstoned. When nothing of it applies, nothing is stored and the tombstone stays (`an_entry_with_nothing_to_merge_creates_nothing`).

`lib/src/vault/multi_device_tests.rs` covers the plugin Releases a drive's Installations pin (#3017): restored from the node's release cache with their package, shipped once by a delta, and refused when they do not hash to their id. A browser backup first fetches them from the drive's server: `helpers/managed/vaultReleases.test.ts` (routes, hashes, refusals, never failing the backup), `a_fetched_release_is_checked_and_then_backed_up` and `wasm/tests/vault.rs` (taking one in), and `vault-mocked.spec.ts` (a plugin installed on a real node ends up in the stored backup). `helpers/managed/vaultRestore.test.ts` covers the snapshot picker bringing them back. Not covered: a private Release the person may not read.

A folder moved to another drive keeps its contents: `lib/src/vault/multi_device_tests.rs` moves one with a signed commit, restores the new drive on an empty device, checks the `drive`, plain and sorted queries of both drives, and that later pulls and backups settle (`a_folder_moved_from_another_drive_is_restored_with_its_contents`, `pulls_go_on_after_restoring_a_folder_moved_from_another_drive`). What a device holds in another drive is left alone (`a_restore_leaves_what_is_held_in_another_drive`). The peer sync side is `the_contents_of_a_moved_folder_sync_to_a_device_without_the_old_drive` in `sync/engine.rs`. Not covered: the lists on the device that made the move, which show the contents in the old drive until their next edit.

The unit tests in `lib/src/vault/used_property_tests.rs` cover checkpoint and delta restore, private ontologies, and forwarding cached definitions from a peer or a different Vault.

### Cloud Vault restore of tables, JSON values and Installations

`lib/src/vault/multi_device_tests.rs`
`json_values_children_and_installations_survive_a_restore`: a Table with a
JSON value, a row under it with a JSON value, and a plugin Installation are
backed up on one device and restored on a new one. JSON comes back as JSON,
the row keeps its parent and class, and the Installation keeps its pinned
release id.

`a_release_in_the_node_cache_is_not_restored`: a Release that is only in the
node's release cache (`publish_plugin_release`, KV) is not restored, because
the vault reads drive resources only; a Release stored as a drive resource is,
and hashes to the same id. Gap
([#3017](https://github.com/ontola/atomic-server/issues/3017)): a restored
Installation that names its Release by id only cannot show its view until the
Release is fetched again, and nothing tests that refetch.

### Offline backup to a folder

- Rust, `lib/src/host/folder_backup_tests.rs`, real databases and a real folder:
  two drives with nested resources, a file and a chunked file restored with only
  the folder and the secret; an unchanged pass writes nothing; the size of a
  delta; a chunked file that is here only as a whole, one that goes from a whole
  to chunks with an edit, and the same bytes in both forms; deletions, also after the folder went back to an older copy; an emptied
  folder; an interrupted write; a wrong secret; pruning; missing bytes; a folder
  that is gone; two devices on one folder; the Cloud Vault's own lane state;
  the list of drives when the app made one at sign-in; a pass that fails before
  the first drive, kept over a restart; a drive that is too large, prepared again
  only after a change; a manifest from a newer version, never overwritten.
- `server/tests/it/folder_backup.rs`: a hosted drive is brought to the device
  with its file bytes before it is sealed, chunk by chunk or as a whole, and what happens without its server.
- `desktop/src/folder_backup.rs`: which folders are refused.
- Vitest: `FolderBackupSettings.test.tsx` and `folderBackup.test.ts`, with the
  desktop commands stubbed.
- Not covered in CI: the native folder dialog, the timer for automatic passes
  and the Tauri commands themselves. A backup, a wipe and a restore were done by
  hand in the Linux app. Unplugging a real disk, macOS, Windows and a chunked
  file written through a mounted virtual drive were not tried.

### Cloud Vault lanes of copied installs

An install writes a lane of its own (`planning/encrypted-vault-format.md`).

- Rust, `lib/src/vault/lane_tests.rs`, with real databases and a vault that
  deletes what a checkpoint covers: the loss when two copies share a lane; a
  copied install, both writing orders; a segment number a copy took first; an
  old copy put back; a cleared database; an upload that was not recorded; the
  upgrade of an existing install (objects and bytes read, sent and kept) and of
  a vault that had lost edits; an updated copy next to one that is not; an
  emptied vault.
- Vitest, `vaultLane.test.ts`, through the real `vault.ts` with a small control
  plane and database: a copied install, both orders; the same segment number at
  the same time; a restore into a cleared database; a full account, which still
  pulls and keeps its lane. `vaultPull.test.ts` has two tabs on one database.
- `wasm/tests/vault.rs` crosses the binding
  (`a_database_keeps_its_lane_until_somebody_else_writes_it`).
- What a checkpoint may claim: `lane_tests.rs`
  `a_wiped_install_does_not_cover_what_it_could_not_restore`,
  `a_checkpoint_leaves_what_another_install_builds_on` and
  `an_unreadable_resource_does_not_make_the_others_start_over`;
  `multi_device_tests.rs`
  `a_checkpoint_covers_nothing_over_one_it_has_not_seen` and
  `a_note_a_checkpoint_left_out_is_shipped_whole_when_it_returns`.
- Not covered: two copies that upload the same number to one reservation at the
  same moment, a real profile copy in a browser, and the Tauri command itself.

### Shared Cloud Vault

`lib/src/host/shared_vault/tests.rs` covers the pairing messages and the sync
session. `shared_vault/client/tests.rs` runs whole passes against an in-memory
stand-in for the account service: overlapping passes, a taken segment number,
an aborted or unpublished checkpoint, lost answers, edits stored just before a
key rotation, an unlink during a pass, a drive that was dropped from the device
and reporting a writer who may no longer write the drive. `shared_vault/client/lane_tests.rs` covers copied and restored
databases of the owner and of a writer with a service that prunes at once, an
upload that stopped at each request, a rotation with an unfinished upload, a
lane of another account, a full account, an emptied vault, two checkpoints at
once, a failed pass followed by one without changes to report, and closing the
vault to a writer from each device of the owner, or not from one that missed a
pairing.
`no_single_failure_loses_an_edit` refuses one request, loses its answer or
stops the app there, for a sample of the requests in a script; set its `STEP` to
1 for all of them. `shared_vault/exchange.rs` covers the
pairing between two and three devices, removing the last other writer and a
dialled device that fails, and has three ignored tests for a real
service: sharing, closing the vault to a writer and copied databases. A drive with a shared vault is left out of the personal backup
(`a_shared_vault_replaces_the_backup_of_the_drive`). Not covered: another process on the same database, a real bucket, and
a pairing over a real app stream.

`lib/src/host/log/tests.rs` covers a log under any resource, and
`packages/atomic_sync_flutter/rust/src/api/log.rs` the same through the bridge.

### Cloud Vault as a sync method (pull)

A device that already holds a drive pulls what other devices backed up before
it backs up itself (`planning/encrypted-vault-format.md`, "Pull").

- Rust, `lib/src/vault/multi_device_tests.rs`: every device is its own `Db`,
  one in-memory vault, and what a device downloads is metered. A offline while
  B and C edit different notes and the same one, then A pulls: only the two new
  segments are fetched (not the checkpoint, not A's own lane), all three stores
  end up equal, nobody uploads again, and an idle pull fetches nothing
  (`a_device_back_online_pulls_only_what_changed`). Unsent local edits are
  still uploaded after a pull, and only those
  (`unsent_local_edits_survive_a_pull_and_are_uploaded`). A pruned chain falls
  back to the newest checkpoint once (`a_pruned_chain_falls_back_to_the_checkpoint`).
  An edit that left its device only inside a checkpoint pass (no segment, no
  lane head moved) reaches the other device, which downloads that checkpoint
  once, then nothing, and uploads nothing
  (`an_edit_shipped_only_in_a_checkpoint_reaches_the_other_devices`). A device
  never downloads a checkpoint it wrote, and one sealed but never confirmed is
  not counted as held (`a_device_does_not_download_its_own_checkpoint`).
  A checkpoint declares the earlier checkpoints its writer wrote or applied
  (`contains`, from `LaneState::held_checkpoints`), transitively through a
  pull, and a fresh restore downloads the newest without those
  (`a_checkpoint_declares_the_checkpoints_its_writer_holds`; the plan alone in
  `sync.rs` `a_restore_skips_the_checkpoints_the_anchor_contains`). The control
  plane's side (supersession by `contains`, the one safety copy) is in saas
  `vault.rs` (`a_checkpoint_that_contains_older_ones_supersedes_them`,
  `the_safety_copy_is_a_week_older_than_the_anchor_and_a_candidate_grows_into_it`).
  Checkpoints written before `contains` are caught up one per pull, applied
  late (before everything the device holds: no locally deleted resource comes
  back, no newer value is overwritten), and the next checkpoint contains them
  all (`old_checkpoints_without_contains_are_caught_up_one_per_pull`; the
  control plane's list in saas
  `the_state_names_the_older_checkpoints_the_anchor_does_not_supersede`, the
  hand-off in `vaultPull.test.ts`). Not covered: a late checkpoint's
  deletion of a resource this device still holds is not applied (the
  device's newer state wins, as in a restore), and an old checkpoint whose
  entry belongs to an incarnation deleted before the deletion ledger existed
  merges into the re-created resource.
  A crash between import and cursor write repeats work and loses nothing
  (`a_crash_before_the_cursors_are_recorded_only_repeats_work`). A restored
  device uploads nothing, also from a current-state checkpoint. A delta built
  on another lane's segment restores whatever the lane order
  (`a_delta_built_on_another_lanes_segment_restores_in_any_order`). A pulled
  deletion is not sent back. An upload confirmed during a pull keeps the
  pull's cursors. A stale snapshot written after a pull is merged
  (`a_stale_snapshot_written_after_a_pull_keeps_the_pulled_ops`).
  `a_pull_plan_names_only_what_the_cursor_lacks` covers the plan alone.
  Not tested: two devices publishing checkpoints without pulling each other's
  in between (only the newest is pulled; see "Not done" in the format notes).
- vitest, `helpers/managed/vaultPull.test.ts`, over a loopback HTTP server with
  a fake database: a no-change pull is one request (`GET /state`) and no
  download; only segments above the cursor are downloaded; a checkpoint
  another device published is fetched once though no lane moved, on the word
  of the state's own checkpoint list, and the pull after it is one request
  again; an incomplete pull
  is `partial` and not repeated for the same vault state. Two copies of the
  module (two tabs) backing up at once write segments 1 and 2 one after the
  other under a shared `navigator.locks`, and both write segment 1 without it;
  the lock falls back to running unguarded where Web Locks are missing.
- vitest, `vaultAutoBackup.test.ts` ("pulling before a backup"): pull, then
  merge of the open copies, then backup; a failed pull does not block the
  backup; no pull without a session; pull at start, `online`, on becoming
  visible (at most once a minute) and on the periodic pass, not after an
  edit; one lock hold for the pull and the backup, with the pull's state
  handed to the backup; a pull that timed out fails the pass and nothing is
  backed up behind it.
- vitest, `vaultPull.test.ts`: one `GET /state` when a pull and a backup share
  a hold, two when they do not; a request that never answers fails its pass
  with `VaultTimeoutError` at the deadline and the next caller gets the lock.
- vitest, `browser/lib/src/store-merge-local.test.ts`:
  `Store.mergeFromLocalDatabase` merges the stored document into the open copy
  and keeps the open copy's own edit; `Resource.toClientDbRow` asks for a
  replace once after its document was swapped for another one, and not after
  a first load or after taking the database's own copy.
- Rust, `lib/src/vault/multi_device_tests.rs`
  `a_stale_snapshot_written_after_a_pull_keeps_the_pulled_ops`: the check
  that a stored document is ahead of a snapshot reads only what is stored.
- WASM, `wasm/tests/vault.rs`
  `a_pull_names_the_new_segment_and_survives_a_stale_write`: the plan and the
  import across the JS boundary, and a stale write after it;
  `a_tab_that_is_behind_does_not_undo_what_is_stored` (the merge on write with
  no import involved, single and batched) and
  `an_explicit_replace_still_replaces`.
  In CI: the Dagger `wasmTest` step runs `wasm-pack test --node --test vault`
  in a lane of its own, next to the JS lanes, not after the Rust unit tests
  (16 tests; about 15 s of tests, about 27 s with a warm target, about 70 s
  after an `atomic_lib` change, about 5 minutes cold on two jobs, measured
  locally 2026-12-11).
  `a_current_state_checkpoint_is_smaller_and_restores` stores a real Loro
  document with 20 edits; it used to build its history with `putResource`,
  which keeps none, and was red.
- Rust, `lib/src/vault/multi_device_tests.rs`, deletions and lane order. Each
  case runs with the three lane ids in both orders and compares a restore with
  a pull: an edit and a later delete
  (`an_edit_and_a_later_delete_converge_whatever_the_lane_order`), a note made
  on one device and deleted on another
  (`a_note_made_on_one_device_and_deleted_on_another_stays_deleted`), a
  re-creation by a device that had applied the delete
  (`a_recreation_that_saw_the_delete_survives_whatever_the_lane_order`), an
  edit of the deleted note arriving next to its re-creation
  (`an_edit_of_the_deleted_note_stays_out_of_its_recreation`), and a deletion
  not uploaded yet (`a_deletion_not_uploaded_yet_survives_a_pull`). The first
  three failed before the rule, each in one lane order. `pack.rs`
  `a_reader_without_recreated_after_reads_a_pack_that_has_it` decodes a new
  pack with the old struct. A deletion that exists only in a checkpoint:
  `a_deletion_only_in_a_checkpoint_wins_over_an_edit_made_without_it` (red
  before the checkpoint named its deletions) and
  `a_recreation_after_a_deletion_only_in_a_checkpoint_survives`; `pack.rs`
  `a_reader_without_deleted_at_reads_a_checkpoint_that_has_it`.
  `a_recreator_that_forgot_the_deletion_would_lose_its_later_edits` pins why
  `deleted_at` is not pruned. Not tested: a
  writer that does not stamp (desktop node, 0.41.3) against a
  re-creation.
- A re-creation reaching an open tab. Rust
  `a_pull_reports_the_document_a_recreation_took_the_place_of` (both lane
  orders): the import lists the subject in `replaced`, on the device that
  held the deleted note and on the one that deleted it. WASM
  `a_pull_reports_a_recreated_subject_as_replaced`: `replacedSubjects` across
  the boundary, and a write built on the stored document keeps the
  re-creation and the tab's edit and nothing of the deleted note. vitest
  `browser/lib/src/store-merge-local.test.ts` ("a subject the import
  replaced"): with the note open, a merge would leak its deleted description
  (pinned as the hazard), `replaced` takes the stored document into the same
  object, drops an unsaved edit, and the next save shares no Loro peer with
  the deleted document; a subject the store destroyed comes back.
  `vaultPull.test.ts` joins `replacedSubjects` over batches, a deletion in one
  and the re-creation in the next included. Not tested: a second tab of the
  same device holding the deleted note (it is not told, and its save still
  merges).
- vitest, a backup too large to store: `vault.test.ts` ("an object the vault
  cannot store") checks that no upload URL is requested for an object over
  64 MiB, that the control plane's refusal maps to the same typed error, and
  that the problem is recorded and cleared; `vaultAutoBackup.test.ts` the
  `too-large` outcome and its one notice; `useVaultBackedUp.test.tsx` that a
  drive with nothing stored is not shown as backed up; `VaultPanel.test.tsx`
  the two status lines. Not tested against a real control plane or with a
  real object of that size.
- Rust and the browser use `lib/tests/fixtures/vault-object-keys.json` in
  `lib/src/vault/parts.rs` and `vault.test.ts` to check the same multipart
  heads, including old numbers without padding and malformed keys.
- Objects in parts (a checkpoint or segment over 64 MiB, see
  `planning/encrypted-vault-format.md`, "Objects in parts"). Rust,
  `lib/src/vault/parts.rs` (split and reassemble, a part opens only at its own
  index and object) and `multi_device_tests.rs` with a part size of a few KiB:
  `a_checkpoint_in_parts_restores_the_drive` (one note spans parts),
  `a_segment_in_parts_is_pulled_by_another_device`,
  `parts_without_a_head_are_ignored_and_a_retry_completes`,
  `a_missing_or_swapped_part_is_partial_never_synced`,
  `a_pruned_segment_in_parts_leaves_a_restorable_vault`,
  `an_object_beyond_the_parts_allowed_is_not_stored`,
  `a_pull_does_not_move_past_an_incomplete_anchor`; `parts.rs`
  `a_head_beyond_the_read_limit_is_too_large_and_reads_no_part`,
  `a_head_claiming_more_than_its_parts_hold_is_refused`,
  `a_store_read_once_hands_its_parts_over`; old single-object vaults
  are every other vault test. `envelope.rs`
  `a_bound_object_opens_only_under_its_binding` (a version-1 reader refuses
  version 2). WASM, `wasm/tests/vault.rs`
  `a_checkpoint_in_parts_crosses_the_boundary_part_by_part`,
  `two_drives_exporting_in_parts_at_once_keep_their_own_parts`,
  `two_drives_interleaved_both_complete`,
  `a_browser_writes_at_most_eight_parts`. vitest,
  `vault.test.ts` ("an object in parts"): parts then head, one at a time, in
  one URL request, a deadline per part, a part already stored is a taken
  number, too large only beyond the parts allowed (the export's own
  `maxBytes` wins), close names its own export, pull batches keep a head
  with its parts; `vaultRestore.test.ts` reads a checkpoint with its parts.
  SaaS `vault.rs`: a head is confirmed and published only after all its parts,
  lane heads count whole segments, prune removes every part, a checkpoint
  missing a part is not an anchor, `/state` says `max_object_parts`. Not
  tested: real S3 uploads of 32 MiB parts, real browser memory at 256 MiB
  written or 512 MiB read (the limits are argued, not measured), the desktop
  backup (it does not write parts).
- vitest, a restore reaching the open tab: `vault.test.ts`
  (`mergeImportedIntoStore`) and `vaultAutoBackup.test.ts` ("merges what a
  restore imported into the copies the tab holds"). The call in
  `useVaultBackup` (manual restore, restore from a file) is not rendered in a
  test.

- The desktop app: `desktop/src/vault_pull.rs` pulls between two stores (plan,
  import, own edit kept and exported, deletion, a second round without the
  checkpoint); `lib/tests/concurrent_commit_and_peer_apply.rs` races local
  commits against imports; `server/src/commit_monitor.rs` checks what an import
  announces to open windows; `browser/lib` `store-merge-local.test.ts` covers
  the open copies; `vaultAutoBackup.test.ts` the automatic search for files.

Gaps: no test drives a real pull end to end (two browser contexts against the
control plane; `vault-backup-restore.spec.ts` is skipped without one); the
desktop app's pull is tested per layer only; a second tab does not show
a pull until it reloads the resource.

`nodeVault.test.ts` checks that sealed file chunks keep their bytes across native IPC. The desktop blob cache test checks that another file opening cannot change the bytes returned for a requested hash.

## Desktop workspace discovery (2026-09-08)

`sync::discover::tests::inspection_checks_access_without_importing_or_pairing`
uses real Iroh endpoints with node-bound AUTH: an authorized identity sees a peer name without importing
the drive or pairing; a stranger is rejected. The local Tauri debug build connected
to staging's advertised Iroh node and received a no-readable-data response for its
test identity. Live drive and node PKARR signatures were verified separately.
This does not yet prove restoration of the user's private staging workspace.

## Recovery-code passkey enrollment

`browser/data-browser/src/helpers/managed/recovery-enrollment.test.ts` verifies code-only reveal without WebAuthn, preservation of ciphertext and existing wrappers when adding a passkey, unlocking with either passkey, and no writes on wrong-code, account-mismatch or cancelled registration. Tests use WebCrypto, Argon2id and a simulated authenticator; physical mobile PRF support remains a device acceptance check.

## Account backup for a Get started identity (2026-12-04)

A "Get started" identity that registers by email from the Save your work dialog used to get no identity backup, so a later sign-in had nothing to unlock. `helpers/managed/recovery-account-backup.test.ts` covers the backup the reconcile gate now stores (assisted wrapper only, existing backups never replaced, an unknown read never treated as "no backup") and that the sign-in step no longer offers another account's cached backup. `helpers/agentStorage.test.ts` covers the sealed copy of the secret that makes this possible and its removal on sign-out, on replacement and once the account holds a backup. `helpers/managed/accountProviders.test.ts` covers registering with the identity's proof.

The full round trip (register, sign out, sign in again with only the email, also on a fresh browser profile) needs the account service and lives in `atomic-saas/portal/e2e/email-only-round-trip.spec.ts`. That suite runs with assisted recovery on, as production does. Not covered: identities made by Get started before this change (they have no sealed copy and are only reported), the desktop and Android device-link registration (same gate, not verified end to end), and the Flutter app.


## Sign-in and sync audit follow-up (2026-12-04)

Tests added after the sign-in and sync test audit. Where a test exposed a
product bug it is kept and marked (`#[ignore = "known bug: ..."]`,
`it.fails`, `test.fail`), so it turns red the day the bug is fixed.

| Flow | Where | State |
|---|---|---|
| Same secret on a second device reads a PRIVATE drive and its content (real server) | `browser/lib/tests/second-device-private-drive.integration.test.ts` | green |
| A read before signing in is refused, and the same store shows the drive once signed in (#2771 shape) | same file | green at Store level; the app's held copy is not covered here |
| A read racing the AUTH handshake ends with the content | same file | green |
| Device clock 2 min ahead: AUTH refused, server time learned, signs in | same file | green |
| Device clock 10 min behind: "Timestamp is too old" teaches that server's offset (auth proofs only, per origin), AUTH retried once, signs in | same file; sentences in `browser/lib/src/clock_refusal_vectors.json`, checked by `lib/src/utils.rs::clock_refusals_match_the_shared_sentences` and `browser/lib/src/clock-skew.test.ts` | green. Rust clients (Flutter, Iroh) do not learn an offset yet |
| Browser-minted genesis accepted by the server (moved from `src/`, where it returned early without a server and the integration job never ran it) | `browser/lib/tests/genesis-roundtrip.integration.test.ts` | green; fails without a server binary |
| Agent secret vectors shared by Rust and TS (padded or not, URL-safe or standard, `did:ad:agent` / `atomic:agent` / legacy http, paste whitespace, three refusals) | `browser/lib/src/agent_secret_vectors.json`, `lib/src/agents.rs::shared_secret_vectors_parse_like_the_browser`, `browser/lib/src/agent-secret-vectors.test.ts` | green in both; TS reads through `normalizeSecret` (quotes, zero-width characters, URL-safe alphabet, bare JSON), which also gives the canonical spelling the app stores (`agentStorage.test.ts`, `verifyAgentSecret.test.ts`) |
| A row class and its tags made under an ontology that was not loaded: the client names the real drive and lists the class in the ontology; ones made earlier, stamped with the ontology, also when the class was moved to the drive, still arrive and are restored from Cloud Vault (any order, split pushes, once) and nothing else does | `browser/lib/src/store.child-drive.test.ts`, `browser/table-page/src/TablePage/createTableDrive.test.ts`, `browser/data-browser/src/hooks/useAddToOntology.test.tsx`; `lib/src/sync/engine.rs::bootstrap_and_sub_tests::items_stamped_with_*`, `lib/src/sync/browser_peer.rs`, `lib/src/vault/sync.rs::tests::items_stamped_with_*` | green. Gaps: no e2e with two devices; between browsers an edit to an item made earlier arrives with the next reconcile (every 2 s), not live |
| `SYNC_PUSH` delta whose causal base the receiver lacks | `lib/src/sync/engine.rs::sync_push_pending_deps_tests` | green: not counted, parked beside the snapshot (`ws_apply::import_with_parked`) and applied when the base arrives |
| WS / Iroh `UPDATE` with a missing base | `lib/src/sync/ws_apply.rs::pending_deps_tests` | green: does not resolve; the trusted `apply_state_update(s)` park it. Iroh live (`peer.rs`, resolve + admission) drops a wholly pending update unparked; VV reconcile resends it |
| Two devices edit the same subject while apart, then reconcile (diverged version vectors, `pull` + `pullFrom`) | `lib/src/sync/engine.rs::diverged_reconcile_tests` | green |
| After linking, the reconcile gate backs the personal drive up in Cloud Vault (not after a refused link) | `IdentityReconcileGate.test.tsx`; the journey (a fresh browser sees the drive) is saas `email-only-round-trip.spec.ts` | green |
| Guest Save row says "Only saved on this device" only for an unhosted drive (the sidebar's condition), not while the drive is on the server | `get-started.spec.ts`, `GettingStartedPanel.test.tsx` | green |
| Every Get started task opens its dialog, page or panel in one click on its line in the Start here document and ticks itself off there and in My tasks when done, in order, as a guest in the hosted app (register by email, Cloud Vault backup, invite link, form, table, timer); a phone starts on the document with the menu closed, a tap on a task opens it without the keyboard and a tap beside its words edits it; Register and Invite on a phone | `onboarding-journey.spec.ts` (`@signin`, account service mocked in the test), routing per task in `onboardingGuide.test.ts`, making and finding the tasks (document, and the table of older accounts) in `onboardingBoard.test.ts` and `lib/src/host/onboarding.rs`, pressing an item in `docTasksExtension.test.ts`. Send a message offers to invite while you are alone (`NewMessageDialog.test.tsx`). Gaps: finishing Send a message, the AI tasks and the desktop install (click only) | green |
| Get started while signed in to an account with an identity elsewhere opens the sign-in step and makes no new identity; a failed lookup changes nothing about the account; a guest never silently replaces the account's agent | `onboarding-journey.spec.ts`, `GettingStartedFlow.test.tsx`, `IdentityReconcileGate.test.tsx`, `reconcile.test.ts`; the refusal by the account service in saas `agent_links.rs` | new |
| Sidebar "No confirmed backup" shows exactly for an unhosted drive older than ten minutes, leads to the sync settings, goes after promotion | `get-started.spec.ts` | new |
| The signup check takes only the key just made: another agent's valid key, or text that is no secret, shows an error, saves and opens nothing, and can be retried; the settings recovery check does the same for the signed-in agent, keeps no key and leaves the session alone | `NewIdentitySection.verify.test.tsx`, `RecoveryCheck.test.tsx`, `verifyAgentSecret.test.ts`; the right key in a browser: `onboarding.spec.ts` | green |
| `from_portal` link in a browser that holds an identity: keeps it and opens the app (cold load); a different `#secret=` asks first; no identity still creates one | `GettingStartedFlow.test.tsx`, `get-started.spec.ts` (`@signin`, no account service: the gate's adoption is covered in `IdentityReconcileGate.test.tsx` and saas `identity-reconcile.spec.ts`) | green |

Playwright fixes in the same pass: `onboarding.spec.ts` no longer accepts the
start URL as proof of a verified secret; `open-locked-drive.spec.ts` uses the
diagnostics fixture and signs in past the welcome redirect until the drive
opens; `identity-bring-along.spec.ts` checks for the conflict dialog only after
the gate has answered, opens and renames the brought-along drive through the UI,
and drops its 300 s wrapper; `pairing-dialog.spec.ts` checks what the app asks
its node to dial and that a paired device is listed after a reload (the node's
answer is still canned; real pairing is `server/tests/it/iroh_pairing.rs`).

The sign-in, onboarding and identity journeys are tagged `@signin`
(`signInJourney`) and run in the light CI gate next to `@smoke`.

Not covered yet: the same second-device flow through the data-browser UI with
a production-shaped (non-dev-drive) secret, `handleSyncDiff` against the real
engine in `browser/lib/tests`, and a v1 AUTH vector shared between Rust and TS.

## Plugin release and recovery additions

| Flow | Layer | Where |
|---|---|---|
| Immutable package identity, corruption refusal, explicit public catalog | protocol | `lib/src/db/plugin_release.rs` |
| Local replay reuses created identities; uncertain receipt blocks duplication | glue | `server/src/plugins/apply.rs` |
| Duplicate external delivery and lost response after provider write | glue | `server/src/plugins/external.rs` |
| Independent edits, conflicting edits, tombstones, partial pages, acknowledged baseline | glue | `browser/lib/src/plugin-reconcile.test.ts` |
| Signed publication/write SDK refuses anonymous calls and never blindly retries | glue | `browser/lib/src/plugin-connection.test.ts` |
| Publish, discover, create independent draft | flow | `browser/e2e/tests/plugins.spec.ts` |

Not covered: real provider conformance, durable trigger edge backfill and upgrades.
Catalog badges remain unverified. Recovery and baseline coverage is listed below.

Plugin recovery follow-up (2026-09-06): `plugins/external.rs` tests confirmed-applied
recovery after a lost provider response, audit retention, evidence validation,
connection isolation and refusing receipt replacement. `plugins/connection_state.rs`
tests stale checkpoints, divergent projections, whole-page atomicity, identity
collisions, empty pages and tombstones. `plugin-connection.test.ts` covers recovery
SDK serialization and refusing automatic retry of a stale checkpoint. These are
host-contract tests; provider verification and a recovery UI remain uncovered.

## GitHub issues ↔ kanban pilot

`server/src/plugins/sync_session_tests.rs` runs the shipped provider bundle in
QuickJS/WASM against real Atomic persistence and a simulated GitHub host. It covers
imports, creations, independent/competing edits, kanban transitions, unrelated
labels, stale previews, uncertain-write refusal, approval identities and an
imported issue triggering a linked chatroom Message through the ordinary trigger
engine. `connection_state` tests cover idempotent checkpoint recovery.

The provider's own suites (`adapter.test.ts`, `automation.test.ts`, the live
tests) moved to atomic-plugins with `integrations/github-issues`.

Live GitHub conformance, durable event replay, concurrent-edit atomicity,
background sync and scale/performance are not covered. Dagger's Rust test feature
selection now includes the sandbox; the updated container gate has not been run.


### Background sync and independent JS automations (2026-09-06)

- `handlers/plugin_approval_test.rs`, over HTTP: a schedule or trigger runs only the
  code and schemas it was turned on with, only an explicit approval of the code that
  was shown approves newer ones (not other settings), one stored before approvals
  keeps working; an approved sync finishes with its own release; outside requests need a release
  the plugin uses, and status/confirm still work for an earlier one; an Installation
  runs only its pinned release, a draft also unsaved code. `plugins/scheduler.rs`
  covers a run waiting for an integration action, also after approval, `plugins/host_core.rs` that a
  draft reads only its own drive and what is public, `CodeChanged.test.tsx` the
  button on the plugin page. Not covered: that button in a browser test.
- `plugins/triggers.rs`: transactional event backlog while no listener runs or a
  review is pending, preserving a waiting event when auto-execution is enabled,
  and subprocess termination/reopen before notification delivery. A run cut off
  midway is not repeated until the trigger is reactivated.
- `plugins/run_places.rs`: how many plugin runs work at once, one drive's share,
  the place requests leave free, waking who waits, and a plugin that starts
  JavaScript itself; `plugins/triggers.rs`: a drive that has its share does not
  hold up another drive's trigger, and its own runs later. Not covered: the `429`
  through HTTP.
- `plugins/sync_worker.rs`: completed-review grant requirement, pinned background
  execution, no repeat on a quiet tick, and hard restart midway through a saved
  session without a browser or duplicate Atomic create.
- `plugins/sync_session_tests.rs`: hard termination after provider acceptance,
  uncertain-result refusal, verified-receipt recovery without resending, and
  discovery markers excluding initial backfill/local-origin issues.

Still not certified: live GitHub failure recovery, multi-provider remote-action workflows, guided
Atomic uncertain-write recovery, query-outbox performance/retention at scale and
the Dagger container gate. Queue storage prevents loss; it does not imply
cross-system exactly-once execution or automatic reconciliation of uncertain writes.

### Live connector query snapshots

Moved to atomic-plugins with `integrations/github-issues` (its live tests
and fixture suites). `uuid_paths_are_single_canonical_segments` still
covers constrained UUID authorization and path-escape rejection here.

### Named integration actions

- Rust `plugins::actions::tests`: actual GitHub JS/WASM preparation, strict inputs,
  actor checks, explicit automation reference/release pin, stable call IDs, stale
  and expired approval, successful and uncertain-write retry protection (fake provider).
- `browser/lib/src/integration-actions.test.ts` and `plugin-manifest.test.ts`:
  MCP adapter/shared signed API contract and bounded action schema validation.
- GitHub install Playwright flow: named action form and sandbox-backed preparation;
  approval transport stubbed so no live GitHub issue is created.
- `plugins::actions::tests`: persisted history, cancellation, fresh recovery evidence,
  source/actor/configuration-pinned grants, app-scoped access, revocation, manual
  preview refusing automatic writes, and the fresh-call rate limit.
- Trigger and scheduler `integration_approval_resumes_*` tests: saved waits,
  same-input replay, receipt reuse, one Atomic effect after approval (fake provider).
- `browser/data-browser/scripts/integration-mcp.test.mjs`: real SDK stdio handshake,
  signed loopback requests, no approval tool and refusal of remote plaintext origins.
- Extended GitHub browser flow: cancellation, granting/revoking action permissions,
  recovery inspection followed by explicit confirmation (provider responses stubbed).
- Open: live provider recovery, production load, history archival,
  remote HTTP/OAuth MCP deployment and provider-specific automatic matching.

History pagination regression: `plugins::actions::tests::history_pages_migrate_ties_and_isolate_actors_under_load`
seeds 2,001 action records, migrates legacy rows, traverses tied timestamps,
inserts during traversal, rejects invalid cursors/page limits and excludes another
actor's records. It also verifies that expired history does not enter the pending
approval list. Browser `plugins.spec.ts` checks Load more and recovery together;
`integration-actions.test.ts` checks signed pagination requests. Production load
and worst-case automation-retention load remain untested.

Manual action retention: `compaction_preserves_ids_and_skips_provider_and_automation_records`
covers non-mutating preview, payload reduction, idempotent application, refusal of
archived IDs and approvals, and preservation of recent/manual provider attempts
and automation-originated records. The JS signed API test verifies preview defaults;
`plugins.spec.ts` checks that preview sends no cleanup mutation and the archive
button explicitly applies it (synthetic cleanup response). Physical database
shrinkage and compaction of consumed automation receipts are not covered.

Completed manual retention:
`completed_manual_retention_preserves_journal_tombstones_and_recent_recovery`
verifies explicit opt-in, 30-day settlement age, preservation of unknown-age/failed/
automation receipts, removal of duplicate recovery payloads, per-action counts,
idempotent cleanup, and refusal of direct executor retries against archived IDs.
The cleanup browser regression checks the real signed preview endpoint on a fresh
connection, then the opt-in request and explicit application using a synthetic batch.
Production retention/load measurements remain open; this test does not establish a safe deletion policy for automation receipts.

Completed automation acknowledgement: scheduler and trigger tests named
`finished_*_acknowledges_without_replaying_or_reading_old_waits` first execute a
successful run, then restore an interrupted schedule/queued event with unusable
integration waits. Fresh worker passes acknowledge the terminal run, preserve its
completion marker and create no second effect. These simulate the persisted crash
window; they do not kill a process at that exact instruction. Concurrent consumer/cleanup lock-race stress testing remains open.

Automation receipt ownership:
`automation_retention_waits_for_every_consumer_and_preserves_untracked_calls`
checks multiple consumers, completion age, a new active consumer preventing
cleanup, finished-run refusal, old-client opt-out and permanently protected
untracked access. Runtime test
`only_host_triggered_runs_own_receipts_and_js_cannot_change_the_identity`
checks public trigger spoofing and mutation of the trusted trigger ID in JS.
The cleanup UI passes explicit automation opt-in through the signed endpoint.
Worst-case consumer-count load and abandoned-consumer reconciliation remain open.

Consumer abandonment: `abandoning_a_consumer_is_audited_busy_safe_and_preserves_uncertainty`
checks busy-worker refusal, unrelated IDs, wrong actor, required reason, immutable
audit, refusal of future plan/receipt use, a fresh retention period, no approval
when all consumers were abandoned, and preservation of uncertain provider status.
Scheduler/trigger `abandoned_*_is_acknowledged_without_applying_its_saved_plan`
tests cover terminal acknowledgement without writes. The browser uses synthetic
consumer responses to check inspection, required reason and one explicit abandon
request; the JS client test checks the signed request fields. Deleted-automation
reconciliation and per-run (rather than per-worker) concurrency remain open.

Runtime feature coverage: `cargo check -p atomic-server` and
`cargo check -p atomic-server --no-default-features --features light` validate
both default runtime-on and runtime-off binaries. The `wasm-plugins` feature
controls the nested WASM build, runtime modules and runtime HTTP registrations.

`discoverIntegrations.test.ts` checks assistant capability search, exclusion of
nonconnection drafts, partial failures and drives without a plugin schema.
It does not validate model tool selection or live provider credential health.

Assistant event previews: `previewTrigger.test.ts` checks event identity, payload,
clock validation and manual fallback. The existing Rust runtime authority test
was rerun successfully. New in-chat proposal controls use host refetch and existing
approve/cancel endpoints; browser interaction and live-model behavior are not yet covered.

Task schema/template pilot: `tableTemplates.test.ts` checks shared references
across Issue Tracker and Project Tasks. `task-schema.test.ts` checks the embedded
vocabulary against exported identities/options. `client-proxy.test.ts` checks
identity-preserving local schema resolution and rejects an unrelated proxy
identity. GitHub setup into an existing Project Tasks table moved to
atomic-plugins with the provider.
# GitHub token setup shortcut

The connection form now links to GitHub's fine-grained token template with
Issues write access and the owner from a valid owner/repository input. Catalog
extraction was checked; live GitHub token generation has not been tested.

New automation and integration shortcuts open a fresh assistant chat with resource
context, requesting user intent before draft creation. Browser acceptance of
these entry points and assistant-led creation remains open.

## Shared import identity and source baselines

`browser/lib/src/import-records.test.ts` covers native localId persistence,
immediate-parent identity scope, ambiguous duplicates, local/source conflicts,
append-only source changes, existing links, interrupted batch replanning and
legacy adoption. `plugin-apply.test.ts` also verifies distinct approval markers
without modifying the reviewed proposal.

`lib::import_identity::tests` covers these real-Db scenarios: concurrent signed identity
claims have one winner (the same ID in another destination succeeds), and stale
baselines/duplicate approvals cannot overwrite newer source values or local edits.
The existing `did_import_resolves_forward_local_id_references` regression confirms
JSON-AD nested references and reimport retain their subtree namespace.

MT940 and Clockify provider tests and certification moved to atomic-plugins;
the dated verification notes below mentioning them are history.

Remaining: offline-peer identity collision repair and whole-batch atomicity.
Process-abort recovery, lost-receipt recovery and browser conflict review
are covered by the follow-up checks below.

### Import follow-up acceptance

- Shared mapper/verdict/apply/Clockify Store suite: 54 tests pass. The Store test
  now injects a lost receipt after durable creation, then replans and applies only
  the missing two records. This is failure injection, not an OS-process kill.
- Core identity suite: three real-Db tests, including reviewed local-value
  preservation and stale-resolution rejection.
- Installer/Clockify update helpers: three tests for recovery after a lost receipt,
  failed-query refusal, JSON-only settings extraction and replacement generation.
- Browser: MT940 and both Clockify flows pass. The linked Clockify flow now also
  exercises both conflict choices, clean repreview, and a reviewed installed-code
  update that restores the bundled source without changing its settings.
- All four provider certifications pass (50 offline fixtures; four live cases
  skipped intentionally). GitHub and Notion real-runtime tests additionally assert
  persisted provider-qualified native localIds while retaining two-way behavior.
- `lib/tests/import_durability.rs` aborts a child process after an acknowledged
  DID import, reopens redb and verifies identity lookup plus continued nested writes.
  Removing the commit flush reproduces loss; restoring it passes.
- Its `sync_last_survives_process_kill_with_indexes_snapshot_and_envelope`
  case imports a non-final chunk followed by an empty LAST, aborts without
  running database destructors, then verifies resource data, localId and parent
  indexes, CRDT snapshot and retained signed envelope after reopening redb.
- Schema unit tests recover unattached saved terms. The resumable-installation
  helper reuses saved logical steps while preserving repeated identical rows.
  `installation-recovery.spec.ts` injects a lost table-class receipt and checks
  that retries reuse the class, table and view.
- Duplicate-review fixture covers record links and blocked Apply; it does not
  simulate replication between independent nodes.
- Still unfinished: cross-node collision repair, universal adoption of resumable
  setup, and live account upgrades.

### Recovery verification (2026-09-07)

Five Chromium flows pass against rebuilt native/WASM code: interrupted table
installation, duplicate-source review, MT940 import/reimport, Clockify setup
errors and Clockify linked import/conflict/upgrade. Both changed providers pass
full offline certification. Frontend typecheck and client declaration build pass.
The three core identity tests pass, with the stale-baseline regression repeated
15 times to exercise concurrent Loro ordering. These checks make no live provider
writes and do not demonstrate offline collision repair.

### Offline duplicate preservation

`import_identity::tests::offline_duplicates_remain_visible_after_sync_in_both_orders`
creates the same source identity independently in two databases. Bulk SYNC_PUSH
and live UPDATE each preserve both DID resources and their distinct names in
both arrival orders and on replay. Lookup reports ambiguity and a third authored
import is rejected. This exercises the real persistence/index path, but not
network transport, OS-process isolation or reviewed alias/reference repair.

### Reviewed primary-record decisions (2026-09-07)

- Native identity regression now saves a signed decision, rejects a stale member
  snapshot, keeps both original values, survives replay, and reopens review on a
  new offline edit. Both bulk/live arrival orders remain covered.
- `import-resolution.test.ts` covers ordering, primary updates, retained-copy
  changes, missing/unseen members and competing decisions followed by re-review.
  The mapper test verifies subsequent proposals target only the reviewed primary.
- Connection-state test verifies alias provenance, preserved baseline, incremented
  revision, idempotent reads and rejection of the earlier checkpoint revision.
- `drain-datatype-tags.test.ts` reproduces and fixes newly added JSON values becoming
  strings on incremental saves. It also drives the public `newResource → set → save`
  flow through the real outbox drain and replays the posted `loroUpdate`s: the signed
  incremental commit carries `json`/`resourceArray` tags for properties first set
  after genesis, and the tag write runs after the user's ops are sealed, so the edit
  keeps its own commit origin and stays on the undo stack. The full client suite has
  564 passing tests.
- Five Chromium flows pass against rebuilt native/WASM code. Duplicate review uses
  real authenticated SYNC_PUSH plus a signed primary decision and fresh lookup;
  the other flows cover setup recovery, MT940 and Clockify. It does not yet test
  field consolidation, graph-wide relinking or independent OS-process resolution.
- Frontend typecheck and client declaration build pass. Clockify and MT940 offline
  certifications pass; no live provider writes were made by these tests.

### Reviewed field consolidation

`import-resolution.test.ts` covers explicit choices, absent fields, protected
fields and unknown members. The native offline-duplicate regression now rejects
an unfulfilled choice and persists the reviewed field value while preserving
the retained record, through both replica ingress paths and arrival orders.
`import-reference-review.test.ts` covers typed links, preserved array order and
multiplicity, skipped history/text/JSON, lost acknowledgements, stale records and
idempotent retry after partial completion. The native signed-commit test verifies
that a stale link update cannot overwrite a newer value, while normal edits can
retain the review receipt. Five native identity tests pass.

The Chromium duplicate-review flow now also selects a value from the other copy,
saves it to the primary, discovers a typed incoming link, applies it and verifies
that refreshing finds no remaining supported links. Broader graph-wide discovery,
all-or-nothing multi-record transactions and actual network partitions remain
outside this coverage.

The extended link-review browser flow also edits a second record after preview:
its link stays unchanged, the other record is confirmed, and reopening the primary
page resumes discovery without duplicating completed writes. Five focused browser
flows passed across the final runs (setup recovery, duplicate review, MT940 and
Clockify), with 567 client tests, native checks and offline certifications passing.

### Searchable creation catalog (2026-09-08)

`new-resource-catalog.spec.ts` verifies searchable table and website templates in
folders, a chosen template made at once without a dialog, server-confirmed nesting for table and
website imports (both parent URL parameters), and the minimal assistant prompt
on a 390px viewport. It checks that the request remains editable when a model
needs connecting; it does not send a live model request. The blank-table setup
regression also passes. `creationCatalog.test.ts` covers catalog completeness,
multiword search and the assistant parent context. Frontend typecheck passes.

## Workspace and connection navigation (2026-09-08)

`browser/e2e/tests/integration-workspace.spec.ts` installs a GitHub connection
without provider credentials and verifies the native kanban workspace opens,
connection settings keep source and secrets behind their tabs, automation creation is available,
and a changed opening-view setting survives reload. Uses the existing table view
renderer and table-default-view property. Typecheck passes. No live provider sync
or standalone custom AppFrame behavior is exercised by this test.

The integration workspace browser check also visits all management tabs and
verifies Edit with AI opens the assistant with an editing request. Screenshots
were inspected for tab spacing. This verifies handoff, not live model edits.

The integration workspace test holds the preview HTTP response to verify the
spinner, busy label and disabled button, then returns a provider error and checks
that the error is visible and preview can be retried. No live provider request is
made for this failure-path check.

## Collaboration profile onboarding

The `e2e.spec.ts` authorization/invite and chatroom journeys now complete the
full-name step for inviter and new invitee, retain the secret-backup step, and
verify subsequent shared access. The chatroom journey also checks the named
personal drive. Browser warnings/errors fail these tests, including localization
render warnings. The authorization journey also covers cropped avatar upload, metadata and image
download from the recipient account, and existing-agent acceptance. SaaS
`portal/e2e/invite-signup.spec.ts` covers a real invitation through email signup,
recovery-code backup, automatic acceptance, and workspace reload. It also restores
the existing identity in a second browser before accepting the invitation again.
The test injects the standalone node's managed/portal metadata and declines
automatic workspace-vault enrollment (no S3 service). Invitation, email login,
encrypted identity recovery, and workspace operations use real local services.
The invite journey also rejects transient duplicate acceptance buttons and opens the
avatar file picker from the person button (it no longer checks Feedback in the
secret backup dialog: e2e has no Sentry, so feedback is hidden there). `onboarding-storage.spec.ts` injects a failed ClientDb initialization
and verifies that signup controls stay hidden while recovery advice and Feedback
remain available. `onboardingStorage.test.ts` covers initialization readiness,
failure, missing attachment, and timeout. Actual private-window storage policies
across browsers remain outside the injected-failure test.
`ollama-feedback.spec.ts` checks sidebar feedback hover, and that one click on
Ollama in the AI settings is enough to chat with it, with an included atomic.place
AI present: no localhost request before the click, an installed chat model picked,
no notice in the chat, the choice kept after a reload, and the offer to switch to
atomic.place when Ollama does not answer. It also lets Ollama break a reply off
twice, and goes on from there. The same for an answer that reached the limit of one
answer, which is not asked again by itself. An edit that waits for a review leaves the input and its buttons free, on a desktop and a phone. Ollama itself is mocked (`ollama-mock.ts`).
`ClientOnlyTransport.test.ts` runs replies on a fake Ollama stream: a step broken
off once, twice, and after a tool call. `trimToContext.test.ts` runs a reply of 120
steps and checks its size, its call and result pairs, and what is never left out: the question, the last step and that a script ran. `ClientOnlyTransport.test.ts` also checks the room for an answer, and the message for a model whose context is too small.
`resolveChatModel.test.ts` covers which model is used for every combination of
stored choice and configured providers; `ProviderPicker.test.tsx` runs the picker
on the real settings context. The existing Vite-only Wuchale/React
key warning when expanding AI settings is explicitly expected; other console
errors remain failures.

`username-live.spec.ts` changes the owner's display name through user settings
while a different agent reads an existing chat message. It asserts the author
updates without a reload and verifies a second change after the reader reloads.
`websockets.test.ts` checks targeted profile SUB frames, subscription replay,
multiple-reader cleanup through both Store unsubscribe APIs, and retaining
ordinary document drive-wide fan-out. Profiles no longer depend on being inside
the reader's active drive to receive live updates.


### Per-drive Cloud Server display

`driveSyncStatus.test.ts` rejects another drive's sync timestamp and scopes
asynchronous hosting/usage results to the selected drive and server. It covers
unenrolled/local drives, unknown enrollment, and the requirement for both enrollment and remote data before claiming hosted service. Node synchronization remains a separate status.
`sync-devices.spec.ts` renders a managed connection with data but no enrollment,
injects another drive's completed sync, and verifies that Cloud Server does not
claim hosting. It checks unknown recovery wording, account refresh on window focus,
and missing translation markers. `saved-drives.spec.ts` checks that a portal Open
link selects the requested drive, consumes the drive parameter, and preserves
current-drive behavior for ordinary resource links.

- Managed Vault display metadata: `vaultAutoBackup.test.ts` now covers a drive
  present only in local storage, as well as rename/emoji refresh. Manual enable
  and automatic backup share `driveDisplayMetadata`; only name and emoji are sent.
- Standalone account probes: `helpers/managed/session.test.ts` verifies that
  no `/api/me` request is made without a configured control plane.
  `helpers/managed/api.test.ts` covers localhost/127.0.0.1 without implicit SaaS
  routing, explicit local API configuration, and discovered/build portal routing.
- FOSS logout: `helpers/managed/session.test.ts` verifies that an installation
  with no configured control plane makes no SaaS logout request (the CI smoke
  test exposed a 405 at `/api/logout`).



## Plugin UI sandbox and private assets

- `browser/e2e/tests/plugin.spec.ts`: private plugin assets load through signed parent requests; custom rendering and RPC still work. The compiled PluginPage flow checks client metadata updates without replacing its mounted resource, active draft preservation, valid/invalid config, Save completion and offline save/reconnect persistence.
- The bootstrap test opens the shell directly and verifies its server-enforced opaque origin, independently of iframe attributes.
- `signout-signin-data.spec.ts` uses fresh persistent profiles on macOS WebKit because ephemeral contexts reject OPFS; these remain browser tests, not native Tauri acceptance.

- `browser/lib/src/store.test.ts`: receiving an older resource preserves the merged value in both JSON and the persisted Loro snapshot; dashboard configuration reload exercises the real OPFS path.

Drive changes and reauthentication on an already-open WebSocket: `browser/lib/src/websockets.test.ts` verifies a fresh SYNC is sent without reconnecting, including unhosted drive exclusion. This covers the Sync page remaining at Connecting after sign-in or drive switching; live staging acceptance remains separate.

### Pending fork banner

`PendingForks.test.tsx` rejects ordinary resources, proposals for another subject,
and loading candidates even if a query page lists them. `forks.spec.ts` checks
ordinary resources after reload and real proposals on their original resource.
The reported Safari query contamination is not reproduced locally: WebKit test
setup currently fails opening OPFS before it can create its dev drive.

### Managed admission retries and content-addressed image downloads

- `local-outbox.test.ts`: enrollment/quota refusals stop after bounded retries,
  retain dirty edits, and can be re-armed by a new edit; legacy messages and
  structured `SYNC_REJECTED` classification are covered.
- `store-commit-fallback.test.ts`: a WebSocket enrollment refusal is not
  duplicated over HTTP; a transport failure still falls back. A destroy that the server already settled also reaches the outbox without a second HTTP request, with either the wire code or the legacy message.
- `local-outbox.test.ts` ("classification is code-first") and
  `save-acknowledgement.test.ts` ("terminal drops are classified by error
  code"): a recognized `AtomicError.code` (`GENESIS_COLLISION`,
  `IMMUTABLE_COMMIT`, ...) decides terminal/benign/blocking regardless of
  message wording, including one parsed off an HTTP `/commit` JSON-AD error
  body's `errorCode`; a code-less legacy message still classifies; another
  recognized code wins over a legacy phrase in the message. Rust:
  `protocol::classify_commit_error_matches_known_patterns` covers
  `IMMUTABLE_COMMIT`.
- Server `errors::admission_error_tests`: enrollment/quota refusals carry a
  blocking code and HTTP 403 rather than an internal-error response.
- Server `tests::content_addressed_image_download`: raw, WebP and AVIF downloads
  work for a blob with no File resource at its hash URL; missing hashes return
  404, and attachment/nosniff headers are retained for renditions.

Staging triage verified that the two reported hashes still returned HTTP 200
without resize parameters. Deployment acceptance must recheck their resized
URLs and confirm the rejected-write rate falls after clients update.

Automatic browser discovery: `browser/data-browser/src/helpers/browserPeerSync.test.ts` verifies deterministic per-drive rooms, automatic startup for locally snapshotted drives, duplicate prevention, and skipping unknown snapshots. `ATOMIC_PEER_AUTOMATIC=1` with `verify-peer-mesh.mjs` verifies eight browsers rediscover trusted local drives without saved invitations, then sync creations, presence, attachments, reconnects and deletion. Full app UI acceptance remains separate.

The WebSocket unit suite also covers a socket closing while an asynchronous version-vector probe is computed: no SYNC is sent on the closed connection. General UI tests stub public discovery with an empty room; the separate peer mesh acceptance script still exercises real signaling and authenticated sync.

## Account drive catalog

`helpers/managed/driveCatalog.test.ts` covers union/deduplication, removal precedence,
offline retry/cache isolation, and stale results after logout or account switching.
`e2e/tests/drive-catalog.spec.ts` renders an account-only drive without a local
saved pointer, publishes the local drive, applies a removal after reconnect, and
sends one that was made while the account could not be reached
(real app/node, mocked account API). Existing saved-drive tests remain separate.
SaaS handler tests cover authenticated additive registration, account isolation,
service-backed discovery and removal versus stale upload. Catalog entries confer
no access to resource content. A live cross-app deployment acceptance is separate.

## Unified account passkey

`helpers/managed/accountPasskey.test.ts` checks account-credential reuse, server-challenge registration, PRF-output exclusion from API payloads, cancellation and standalone fallback. `recovery-enrollment.test.ts` covers additive migration, old recovery-code preservation, failed upgrades, unsupported login credentials and duplicate-credential PRF-salt selection. These use simulated authenticators and real WebCrypto/Argon2id.

Paired SaaS `portal/e2e/recovery-passkey.spec.ts` uses Chromium virtual PRF authenticators with the real control plane to verify app enrollment followed by portal login using one credential, reuse of a portal-created credential, and account-settings migration without replacing ciphertext or old wrappers. Physical Safari/iCloud, Android/password-manager and native-shell behavior remain device acceptance checks.

## September 10 SaaS and browser invite regressions

- `browser/lib/src/browser-peer-invite.test.ts`: signed invitation validation, expiry, target and issuer checks, recipient proof, and additive permission grants.
- `browser/e2e/tests/browser-invite.spec.ts`: distinct signed-in identities create an invitation through the sharing UI and join a local drive using real WebRTC with an in-process signaling relay. Runs against production assets without Vite source imports or a SaaS dependency, and verifies received content and write rights. `store.test.ts` prevents explicit server refreshes from poisoning unhosted drives with server errors.
- `browser/e2e/scripts/verify-peer-sync.mjs` with `ATOMIC_PEER_INVITE=1`: invitation bootstrap and real WebRTC reconciliation with HTTP data access disabled.
- `browser/e2e/tests/recovery-option.spec.ts`: recovery availability in the managed welcome flow.
- Existing-drive migration to browser-only storage and fresh-account email onboarding through a peer invitation remain unverified.

- `browser/data-browser/src/helpers/passkeySupport.test.ts` checks secure-context and credential API availability. `browser/e2e/tests/passkey-unavailable.spec.ts` removes WebAuthn from the browser and verifies that account settings explain the limitation, hide passkey setup, and preserve recovery-code access. Native credential-provider failures with the API present remain outside this check.
- A browser that takes the passkey call and never answers (GeckoView inside another app): `helpers/passkeyPrompt.test.ts` checks the own deadline and cancel for `get` and `create`, `recovery-enrollment.test.ts` that giving up starts no prompt for the next RP, and `SendIdentityRoute.test.tsx` and `GettingStartedFlow.test.tsx` the Cancel button and the unlock form after it. `SendIdentityRoute.test.tsx` also checks that the requesting device's code is accepted only after such an ended prompt, never after a dismissed one. All use a stubbed `navigator.credentials`; no real GeckoView app is covered.



## WebSocket disconnect cancellation

`websockets.test.ts` covers closing during authentication and range reconciliation, and index-status subscription cancellation. It also checks cleanup of concurrent GET, GET_MANY and COMMIT requests, synchronous send errors and late batch replies after a timeout. `file-upload-offline.spec.ts`, `offline-chatroom.spec.ts` and `offline-create-then-online.spec.ts` verify disconnect, local writes, reload and reconnect without unexpected browser diagnostics.

`browser/data-browser/src/hooks/useFile.test.tsx` checks that the first preview
render waits for a local blob lookup instead of issuing a premature server
request, while files without a local database use the server immediately.
The offline upload E2E also asserts that the preview issues no image download
requests, even if a server request would have succeeded.

## Profile edit hydration

`store.test.ts` loads an offline profile with nontrivial persisted Loro history, edits it and merges into the original document, verifying the rename survives. `username-live.spec.ts` edits immediately through the enabled profile field and verifies existing remote chat authors update before and after reload. Profile controls stay disabled while the resource is loading. Managed-account E2Es explicitly configure the hosted runtime and API responses; the mocked same-origin dashboard test blocks the app service worker navigation fallback.

`store.test.ts` also verifies that a buffered property snapshot materializes before `getProperty` reads its datatype. Computed-column resize, reorder and filter E2Es exercise this during table creation and reload.

`store.test.ts` keeps property readers pending when a delta lacks base history; `sync-import.test.ts` checks the loading-to-error transition if recovery fails. `plugin.spec.ts` verifies installation completes without accessing an unmounted upload input.

## Resource lifecycle and reproducible local E2E

- `browser/lib/src/resource.test.ts`: explicit buffered/loading/recovering/ready/error
  states, including readable cached values while recovery is in flight.
- `browser/lib/src/store.test.ts`: local hydration publishes the original causal
  snapshot in one ingress; immutable status snapshots retain the live mutation handle.
- `browser/lib/src/websockets.test.ts`: close cancels pending authentication signing;
  a reconnect to the same account cannot revive an old sync computation.
  Background import/indexing regressions retain deferred envelopes while the
  database opens, resume against the same database/identity/connection, and cancel
  obsolete work on replacement or close while keeping genuine RPC errors visible.
- Production `e2e.spec.ts`, `browser-invite.spec.ts`, and `username-live.spec.ts`
  exercise compiled profile and invitation readiness without a compiler opt-out.
- `deployment-fixtures.ts` composes the console-diagnostics fixture for standalone,
  managed, and managed-with-dev-drive modes. Expected mocked 401 responses and the
  intentional service-worker block are declared only in the tests causing them.
- `pnpm test-e2e:local` builds JS, WASM and the native backend from the checkout,
  serves the embedded app and API from one `atomic.localhost` origin with fresh data
  on a free port, and preserves its report/build logs. `--preview` opts into Vite.
  Failure traces are retained. Real Cloud Vault integration requires an explicitly
  supplied `ATOMIC_VAULT_PORTAL_URL`; the runner never discovers unrelated portals.
- Both title-editing E2E helpers wait for save quiescence after the first commit
  acknowledgement. A debounced prefix commit cannot finish the helper while the
  final title is still scheduled, saving or awaiting the local database flush;
  scoped-search coverage then verifies the complete title after navigation.

## Boolean reads and managed development origins

- `reactBoolean.test.ts` runs actual hook renders and mount effects, checking that
  missing Boolean values remain absent while loading and after loading. Reads must
  not create Loro writes that can race incoming snapshots.
- `managed/api.test.ts` accepts loopback `*.localhost` portal URLs while rejecting
  lookalike public hosts. Recovery and managed-sync E2Es exercise that CI origin.
- Device-status route interception uses the Node-reachable service URL, since
  Chromium host-resolver rules do not configure Node DNS.

- `e2e.spec.ts` opens two real local drives by URL; switching does not depend
  on public `atomicdata.dev` hosting or its `/server` discovery endpoint.

- `collection-attach.test.ts` delays database attachment after a collection starts:
  an expected worker must get the query before the server fallback. Apps without
  an expected local database retain the immediate server path.
- `resource-context-menu.spec.ts` delivers a late resource-creation notification
  while typing in a menu. Automatic title editing must preserve overlay focus;
  the folder-creation E2E continues to verify normal title autofocus.

- `store.test.ts` verifies that applying a received Loro snapshot does not start
  another fetch of that subject. Pending offline edits retain their hydration path.
- The tag-search E2E creates two tags sequentially and verifies both drive-list
  entries and search filters. Tag callbacks append to the live resource, so a
  delayed callback cannot replace the list with an older render's array.
- `searchAndOpen` treats overlay closure as click completion when retrying a
  detached result row, avoiding false failures after successful navigation.

## CI quality and failure evidence

- `failure-state.spec.ts` checks bounded failure metadata and omission of resource
  values and signed payloads, including real WebSocket metadata retained after page close.
- `collector-lifecycle.spec.ts` checks idempotent start/disposal, detached context/page/socket
  listeners, stable captured evidence, exact expectations and the 30-frame metadata cap.
- CI lint uses installed sources without JS/WASM builds; feature-branch pushes cancel
  superseded runs while develop and tags retain completed validation for deployment.

- `scheduled-save.test.ts` covers coalescing, idempotent cancellation, flushing,
  concurrent in-flight work and failures. `store.test.ts` covers immutable save
  snapshots, identity renaming, offline queueing and direct-save notifications.

- `data-save-state.spec.ts` reproduces a compiled inspector missing an unsaved-edit
  warning, then verifies the subscribed warning clears after saving/reconnecting.

Failure attachments include up to 30 recent WebSocket frame metadata records per
page, never payload contents. A real local WebSocket exercises this collection.

- `save-status-coordinator.test.ts` exercises narrow injected dependencies without a
  Store: overlapping owners, idempotent observer disposal, resource renaming, cached
  immutable snapshots, current outbox/connection state and failure accounting.

## S3 hosted file storage

`server/src/blob_storage.rs` tests node replacement with no local blob copies,
verified/resumable migration, storage failures with no fallback, peer BLOB frames,
and invalid configuration. Its ignored S3 round-trip runs against a scratch
bucket; SaaS representative CI supplies MinIO. `server/src/tests.rs` checks
remote multipart upload/download and image renditions, asserting Tree::Blobs
stays empty. Standalone local storage still runs through the original tests.

Not covered here: live Hetzner rollout and arbitrary large-file memory limits.

### Cloud Vault file contents

Files are sealed per vault (`planning/vault-file-blobs.md`).
`lib/src/vault/sync.rs` tests: `vault_restores_uploaded_file_bytes` (multi-chunk
file comes back, stored objects contain no plaintext, the importer skips file
chunks), `the_same_file_twice_in_one_vault_uploads_one_blob` (and a second pass
uploads nothing), `two_vaults_with_identical_bytes_are_unrelated` (different
ids and ciphertext, one vault's key cannot open the other's, wiping one does not
affect the other's restore), `missing_or_corrupt_blob_is_reported_on_restore`,
`open_blob_rejects_swapped_reordered_or_short_chunks`,
`a_device_missing_a_photo_cannot_make_the_vault_lose_it`,
`the_seal_overhead_constant_matches_the_envelope`,
`blob_keys_round_trip_and_stay_in_the_drive_prefix`,
`blob_chunks_are_a_pure_function_of_length`.

`helpers/managed/vaultBlobs.test.ts` runs `backupDrive` / `restoreDrive`
against a mocked control plane: only sealed chunks are PUT, under the keyed id
and with the sealed size (the plain hash never appears in a request); chunks are
confirmed together; `retain-blobs` is never called (not after a backup, compress or discard, and not
for a device that lacks a photo another device added); a file the vault already
holds is not sent, only missing chunks are; the id cache avoids re-reading files;
a rejected PUT confirms nothing; a file's chunks are never split across
`upload-urls` calls; the
importer is never handed file chunks; restore matches stored files to wanted
hashes, stops downloading once everything wanted is back, and reports present /
missing / unreadable (does not open, gap in chunks, chunk gone from storage);
backup-file restores skip files. `helpers/managed/vaultRestore.test.ts`
(`also brings back the file bytes and plugin Releases the snapshot references`) and
`components/Vault/VaultRestoreDialog.test.tsx` cover the snapshot picker path:
picking a snapshot restores the file bytes its resources name and reports
files left behind. `helpers/managed/vaultBlobs.test.ts` (`repairing files that
are missing on this device`) covers getting back only missing file contents.

A file over 4 MiB from the virtual drive is stored in chunks, each a vault file
of its own. `desktop/src/vfs.rs` (`a_large_file_comes_back_from_the_vault`) puts
what the real chunker makes through a vault into an empty store, and an edit
sends one chunk. `vault/sync.rs`: `a_file_in_chunks_is_backed_up_by_chunk_and_restored`,
`a_file_that_lacks_chunks_is_one_missing_file` (also damaged chunks and a chunk
two files share) and `a_file_in_chunks_also_comes_back_as_a_whole`.
`host/vault_backup_tests.rs`: `a_file_in_chunks_counts_as_one_file`, for
Flutter. `wasm/tests/vault.rs`: `the_chunks_of_a_file_cross_as_a_map`.
`vaultBlobs.test.ts` (`a file that is stored in chunks`) has the browser side
with the counts a person reads, `vaultRestore.test.ts` the snapshot,
`driveCarryOver.test.ts` a switch of identity. Opening one:
`browser/lib/src/file-bytes.test.ts` and `useFileObjectUrl.test.tsx`. Not
covered: a real browser with a real vault, and a mounted virtual drive.

Such a file also syncs. `server/tests/it/chunked_file_sync.rs` runs two real
servers: a push and an edit that sends one chunk, a file on the host that is
opened from there and pushed from there, bytes that were missing at the first
merge and follow at a level one, a sender that only has the whole, and a sender
that answers like an older version. `sync/iroh_e2e.rs`:
`e2e_a_file_in_chunks_arrives_with_its_bytes` (first exchange and live link) and
`e2e_a_level_sync_asks_for_bytes_that_did_not_arrive`. The unit tests of
`sync/wanted_blobs.rs` cover how many chunks are asked for at once, when requests
lapse, the fallback to the whole, what is refused, and the round over files that
are still missing. `sync/browser_peer.rs`: a peer gets a chunk of a File it may
read and nothing else, not when the same hash is in a file elsewhere, nor for a
file whose folder moved to another drive. Storage figures (`db/blob_refs_tests.rs`):
chunks, shared and invalid ones, every form a reference can have, files that only
name their drive, and how sizes are looked up and remembered. `PUT /blob/<chunk>`: `admission_tests` in
`server/src/handlers/blob.rs` and `server/tests/it/put_blob.rs`. Browser:
`file-bytes.test.ts`, `local-drive-copy.test.ts`, `drive-routing.test.ts` (upload,
also after a 429) and `websockets.test.ts`. Not covered: two real apps, a server
with S3 storage, and a transfer that lasts longer than five minutes.

A restore in the browser: `helpers/managed/vaultRestoreJoin.test.ts` has several
callers join one restore of a drive (one import, progress for all, one session
that ends, a failure), says once that documents are incomplete, and fetches
files after the documents: four at once, on after an interruption, and once when
somebody asks for the missing files meanwhile. `vaultAutoBackup.test.ts` follows
those files over backup passes; `vaultBlobs.test.ts` (`leaves the stored files
alone when they are still coming in after a restore`) backs up meanwhile;
`useVaultBackup.scope.test.tsx` checks that the Sync page does not call them
missing. In Rust the batched import is under every vault test, plus
`an_entry_that_leaves_the_drive_is_undone_before_the_write` and
`an_edit_on_discarded_history_does_not_stop_a_restore`; writes and peers next to
an import are in `lib/tests/concurrent_commit_and_peer_apply.rs`.
`lib/tests/vault_restore_cost.rs` measures an import and is `#[ignore]`d. Not
covered: closing a real tab halfway through the files.

`e2e/tests/vault-mocked.spec.ts` runs the real app, sealing and local database
against an account service in the test that keeps what it is given
(`vault-mock.ts`): a failed enrollment, a failed first backup, recovery, a later
failure that keeps the last time, a snapshot restore over a permanent deletion
(also `a_snapshot_restore_brings_back_what_was_deleted_since` in Rust), and a
second device that recovers a file it never got. The atomic-saas side (quota per enrollment, `already_stored`) is covered in that repo.

Not covered: uploading a file to a real control plane, and files larger than
memory. The WASM bindings and the worker RPC run in `vault-mocked.spec.ts`.

### Blob garbage collection

`lib/src/db/blob_gc.rs` unit tests cover the mark phase (`blob`, `internalId`,
every chunk, website assets and deployment manifests, plugin release packages;
commit rows and unrelated `PluginMeta` rows are not scanned),
the grace period, a blob referenced between the first and the second mark
surviving, a failing second mark deleting nothing, a re-put restarting it, a hash shared by two Files surviving
until the last one is destroyed, an unreadable resource aborting the pass before
any delete, a backend that cannot list never being swept, the dry run changing
nothing (not even the first-seen stamp), legacy unstamped blobs getting a full
grace period, `keep` hashes, and backend delete errors being skipped.
`server/src/blob_storage.rs` also covers the `ATOMIC_BLOB_GC_S3_EXCLUSIVE`
guard (an object store refuses a deleting pass without it, a dry run and the
local store do not need it). It runs the same sweep against an `object_store`
in-memory and a local-filesystem store (foreign object names and the readiness
probe untouched, deleting a missing object is fine) and parses the interval and
grace settings. `server/tests/it/blob_gc.rs` uploads two Files over HTTP,
removes one server-side (`store.remove_resource`), and checks the dry run, the grace period, and that
`/download/files/<hash>` goes from 200 to 404 for the destroyed one only.

Not covered: destroying an uploaded File through a signed WebSocket destroy
commit (it failed with "not found in the store" in the test; cause not yet
established), destroy followed by undo (policy: the bytes are gone after the
grace period, the File resource comes back without them) and hashes that live
only in a rich-text body (not scanned by design), the background timer itself (`spawn_gc`; the pass it runs is),
the `atomic-server gc-blobs` subcommand end to end, a sweep against real S3
(`ObjectBlobBackend::list`/`delete` are only exercised on in-memory and local
object stores), a very large blob count, and the narrow race where a re-upload
lands between the pre-delete age check and the delete itself.

`shared_files_count_once_per_drive_independently_of_other_owners` proves that
one physical object shared by two owners counts once in each drive, repeated
references within one drive do not inflate usage, and report ordering,
co-location and removal of another owner's references do not change attribution.

The durable snapshot worker regression (`client-db-durable-put.test.ts`) checks
that JSON and Loro writes finish before the flush acknowledgement, flush errors
reject, failed flushes retry, and successful writes avoid a redundant flush.
Both batch formats write the outbox before the single flush. The tab handoff
tests check mixed write order, a subsequent read and rejection of the whole
batch when the worker fails.
`store.test.ts` holds that acknowledgement pending to verify an online save
cannot resolve early and needs no second RPC during identity handoff.

`useAvailableHeight.test.ts` checks that observer-driven grid sizing defers and
coalesces DOM writes outside ResizeObserver delivery, and cancels pending work
on unmount. Table filtering E2E retains strict browser diagnostics.

## CI server hostname mapping

`browser/e2e/scripts/server-dns.node.mjs` starts a real HTTP server and a Node
child with the CI DNS preload. It verifies callback-based fetch and promise-based
DNS lookup reach the service while preserving the public HTTP Host, and that
unrelated hosts remain unchanged. The template and plugin integration E2E tests
use the public server URL for generated configuration and signed requests.

## Unified templates and create-drive setup

`chunks/Templates/model.test.ts` tests that every mistake in a starter (duplicate
or unknown keys, tables that link in a circle, a sample row that points nowhere) is
an error before the first write. `EmptyDriveStart.test.tsx` checks
that Ask AI hands the assistant the drive, is absent when AI is off, and that a starter
that failed gives the page back.
`instantiate.test.ts` builds `fixtures/testStarter.ts` (all kinds of part) in a real in-memory `Store` on a device-only drive: tables under their app,
rows linked to rows, `hours * project.rate` through the real formula engine, the
dashboard and form bound to the right columns, and the app's own source run in jsdom
through the frame's own client, in English and Dutch. It also covers waiting for an app's
key on a hosted drive (the delivery itself is mocked), refusing without a server, and
the document markup, including `- [ ]` / `- [x]` task lists.
`tableTemplates.test.ts` checks the keys, options and sample rows of every table
template. Each starter has its own test in `Templates/starters/`: the dashboards of
Team and Freelancer show the right numbers on the real local database, and the
Flashcards, Week menu and Check-in apps are operated through the frame's own client;
`apps/languages.test.ts` checks that each has every text in all six languages.
Vitest does not run the translation plugin; `starters/dutch.test.ts` looks every line
up in the Dutch catalog instead, builds each starter with that, and fails on a line the
extractor skipped or a word left in English. The other languages are only checked by
`pnpm check:translations`. Of the starters' apps only Flashcards is opened in a browser
(`drive-template-onboarding.spec.ts`), in a hosted drive and in one without a server.
That spec also opens it from a link as a second person who has another drive open and may
only read: they click once to open it, the cards load and an answer is refused. After the
owner changes its code they are asked again, and it opens with the new code.
`OpenAppGate.test.tsx` (data-browser) covers the refresh offered when an open app's source
changed (not covered: two real devices) and that it asks again, when an app starts at once and when it asks,
also after its code changed or this person edited it, and by who made the last known edit, hosted and not; `app_endpoints_test.rs` that a token serves only the code it was made for,
`AppPage.test.tsx` how the app's drive is found (parents, stale stamp, unreadable or missing parents,
a loop) and `TableResource.session.test.tsx` the same for an app tab on a table. Not
covered: an app whose drive is on another server than the open one.
`sharedVocabulary.test.ts` checks the limits a template puts on its row class (one
answer per select, a rating from 1 to 5) and `NewTableDialog.test.tsx` that renaming
the table keeps the template's row name.

## Column limits and checkbox filters

A column's minimum and maximum are tested per way in: `TableCell.test.tsx` (typing in a
cell), `rowActions.test.ts` (row actions) and `InputNumber.test.tsx` (the form input).
`InputResourceArray.test.tsx` checks that a choice in the form replaces the old one in
a select that takes one, with the search field replaced by plain buttons.
`useHandlePaste.test.tsx` checks that a paste leaves those values out and says how many. `tableFiltering.test.ts` runs the
"is false" filter of a checkbox through the real formula engine, for a row that never
held a value. That the store returns those rows is not covered end to end.
`if_chooses_by_a_checkbox_or_a_comparison` (`lib/src/expression.rs`) covers `if` on a
checkbox that is on, off or never ticked.

`table-views-filters.spec.ts` edits a number so that its row leaves a saved numeric
filter, and checks that it stays away after a reload. `sharedTermSearch.test.tsx`
searches shared options by their translated label.

## Starting a drive

`drive-template-onboarding.spec.ts` creates a drive from a name alone on a phone
(no gallery, preview or blank-drive choice; the feedback footer cannot cover the
button), checks the empty drive offers Document, Table, Canvas and the five
starters (not the welcome template), and that the Student starter fills
the drive it was chosen in, the block then disappears, and its document shows a
task list, and that an answer in its Flashcards app is written and survives a reload,
also in a drive without a server. That last test needs the page to come from
atomic-server (`pnpm test-e2e:local`), whose CSP is what left such apps blank.
`template-recovery.spec.ts` covers drive creation on a managed build
with an unenrolled home, and reporting a failed create.
Existing `table-templates.spec.ts` exercises the same table adapter.
The scripted demo (`/app/demo`, `demo-chat.spec.ts`, `integration-demo.spec.ts`,
`messageSpeaker.test.ts`, `startDemo.test.ts`) and the template preview/keep-edits
flow (`keepTemplateDemo.test.ts`, `leaveTemplatePreview.test.ts`,
`pendingTemplate.test.ts`) are removed along with their tests; the bring-along
specs start their guest with Get started.
Not covered: a live AI provider, durable interrupted-install resume, portable graph
import/export, shared schema IDs, initial identity signup, physical mobile browsers.

Onboarding dialog feedback: the authorization/invite and chatroom cases in
`e2e.spec.ts` verify Continue remains clickable while feedback is offered.
`onboarding-storage.spec.ts` checks feedback availability;
`drive-template-onboarding.spec.ts` checks mobile creation.
## Paged table hydration count (2026-09-08)

`collection-page-assemble.test.ts` reproduces 90 rows becoming 150 when deferred
hydration notifications re-add rows outside page zero. Covers full-query membership
and reconciling optimistic additions already represented in that query. The other
collection sorting, drive-scope and empty-result regressions are run alongside it.
Verified in the user's Zen integration table: total is 90, final rows render, and
the phantom loading rows are gone. No source issue records were edited.

Workspace separation coverage: `plugin-workspace.test.ts` checks explicit and
legacy destinations, malformed configuration, authorization failure propagation,
and exclusion of automations (including empty connection lists). The workspace
browser spec removes the new relationship to exercise old GitHub installs, opens
native kanban then connection settings, preserves the opening view, checks sync
preview errors, and starts assistant chat without a connection. It also creates
an on-demand script through the authoring helper and finds it from its workspace.
`plugins.spec.ts` covers reuse of an existing task template with its views intact.
These checks do not prove live AI generation, provider sync, multi-repository row
ownership, disconnect revocation, or consolidation of the other UI runtimes.
`store.test.ts` reproduces and fixes an HTTP fetch returning undefined when its
response has a canonical subject different from the requested query URL.

## Shared iframe bridge (2026-09-08)

`FrameBridge.test.ts` covers both wire envelopes, wrong-frame requests and ready
messages, theme updates, subscription deduplication, initial load versus document
replacement, and teardown dropping late replies/subscriptions. `pluginRPC.test.ts`
exercises the actual legacy adapter: permitted edits, denied outside writes,
protection of plugin resources, notification grant revocation, host navigation,
and permission responses arriving after unmount. Existing `hostStore.test.ts`
keeps the generated app identity/subtree write checks exercised.

The generated-app and packaged-plugin browser suites exercise the shared bridge
through their real entry points. Packaged installation uses the bundled fixture
and real server; its unrelated SaaS `/api/me` probe is explicitly stubbed to the
supported 204 no-account response.

What a drive app may read: `appReads.test.ts` runs each read of the host store
(get, getMany, file, Markdown, query, search, data) on something in another drive,
hosted and not, with a person who refuses, allows and takes it back, and checks
that an app cannot widen its reach by its own table setting, links or agent, that
one question covers a table, and that a person who refuses is left alone.
`AppFrameReads.test.tsx` has the dialog in an open frame, two questions in a row and
a subscription that ends when the permission does. `app-read-access.spec.ts` does it with a real
app in the browser. Not covered: a permission taken back in another tab, and an
app whose Installation names an agent in a drive without a server.

Which other servers an app or a draft plugin may contact: `appReads.test.ts` names one
in every kind of request (subject, parent, class, property, through the own server, the address
of a file or picture it saves, a relation, and a picture or mention in Markdown),
hosted and not, and checks that the question comes before any fetch, once per host, and
not for shipped terms or what is on the device. `AppFrameReads.test.tsx` has the dialog,
also for host UI, taking it back (also when the tables cannot be loaded), and one
question at a time when an app needs a server, a table and a page at once.
`formContacts.test.ts` checks what the host's form for a row looks up (columns, their classes and
options, relations, files, images in Markdown), and `markdownImages.test.ts` that the images it
asks for are those the editor shows. `markdownContents.test.ts` has what is loaded where Markdown is
read, and `markdownContents.shown.test.tsx` compares that with what `Markdown` shows, also of a text it cuts off. `filePreviews.test.tsx` has the files to choose from, in
`store.ui.pickFile` and in such a form: no preview from a server that is not allowed.
`ImagePicker.test.tsx` has the same for a picture in the editor. `app-read-access.spec.ts` opens
the form and the file picker in the browser, and refuses a relation, a Markdown picture and a document.
Not covered: a class or column that changes while the form is open, a column that gets another
datatype after a value was saved in it, and links in JSON values, such as the filters of a view.
`tableQuestions.test.ts` checks that a refused write looks nothing up on another server. `hostStore.test.ts` has the file import.
`pluginContacts.test.tsx` runs and schedules a draft plugin with the real dialog, as the
person and as the assistant, where no dialog can be shown, and what is sent to the server.
`plugin_approval_test.rs` holds a draft to that list in a run, a schedule, a trigger and
automatic writes, also at an unattended run; `host_core.rs` its requests. `lib/src/client/helpers.rs`
has the redirect rule, `app_background_test.rs` the hosts of a background run. Not covered:
a redirect over a real connection, `FileImport` and a trigger with a question, and all of
it in a browser.

`viewPolicy.test.ts` covers host-selected scopes, inherited public/agent grants,
deep packaged ancestry, bounded app writes, cycles and unavailable ancestors.
`viewSession.test.ts` checks canonical resource/error replies. The actual packaged
and generated SDK clients share conformance tests in
`browser/plugin/src/viewProtocol.test.ts`, including ignoring foreign-window replies.
The generated client also accepts a reply after the host's 30-second recovery
window, clears its deadline on completion, and rejects a host that stays silent.
The packaged adapter additionally tests canonical requests, caller-supplied policy
spoofing, subscription acknowledgements and unsupported operations.

App frame `store.getMany(subjects)` (#1737): `hostStore.test.ts` checks it
answers in order through the same store read as `get` (same state after a
local change), reports an unreadable subject in its place without failing the
rest, and refuses more than 100 subjects or a non-array before reading any.
`viewProtocol.test.ts` checks the generated client makes one request for the
batch, hands back resources like `getResource`'s, asks nothing for an empty
list and refuses 101 without asking.

App frame document bodies and file imports (`store.documents.getMarkdown` /
`setMarkdown`, `store.files.importFromUrl`): `lib/src/document_markdown.rs`
round-trips every construct both ways (marks, lists, images, pipe tables,
`> [!NOTE]` note blocks, hard breaks), checks that other tags stay text, and
that `body_version` follows the body and nothing else.
`app_endpoints_test.rs` writes a body through `/app-write` as the app, reads
it back through `/app-document-markdown`, checks that `ifVersion` writes only
over the version that was read (`409` otherwise), and that a body or a file
import outside the app is refused, the import before any fetch.
`lib/src/client/helpers.rs` checks the URL guard (HTTPS only, no private,
loopback, link-local or metadata address, no credentials or custom port).
`hostStore.test.ts` checks what the host sends and what it refuses before
sending, and `browser/plugin/src/store.test.ts` the two clients' wire shape.
Not tested: a real download (the guard allows no local server to fetch from),
and the frame end to end in a browser.

App frame theme (#1738): `views/PluginView/useCreateThemeVars.test.ts` checks
the frame stylesheet carries `--t-color-success` and `color-scheme` from the
built theme's `darkMode`. `FrameBridge.test.ts` checks the theme message
carries `colorScheme` and keeps it across a ready message and a reload.
`viewProtocol.test.ts` checks `store.getTheme()` reads the scheme from the
applied stylesheet before any message, then from messages (only the parent's,
only `light`/`dark`), and `onThemeChange` fires once per change until stopped.

`apps.spec.ts` runs the first write scenario with both the served SDK and this
checkout's v1 JS asset. The latter explicitly intercepts only `format=client`;
resource creation and signing still use the real local backend. This verifies the
new asset without claiming a rebuilt Rust binary. Backend signing identities and
per-profile operation capabilities remain distinct; this is not certification of
a common installation authority model.


## Installation identity lifecycle (2026-09-08)

`plugins::installation::tests` resolves existing nested subjects, legacy and active
identities, rejects a forged drive even when a key exists there, and checks revoke /
reconnect without reparenting records. `store_host::installation_tests` reproduces
and prevents fallback to the server signer after a selected key is removed.
`scheduler::tests::a_revoked_installation_cannot_resume_a_granted_schedule` verifies
that an armed run records a revocation error without creating its proposed row.
Existing app endpoint tests cover real signed writes, caller rights and outside
scope denial; provider fixtures cover existing release/receipt/sync behavior.

`db::app_agent` tests cover legacy MessagePack decoding, idempotent revocation,
erased key material, explicit reconnect and a subprocess that exits without
running destructors. Reopening the database must still show a revoked identity.
These checks do not migrate packaged UI signing or certify live provider delivery.


## Activation and upgrades (2026-09-08)

`release_binding::tests` covers release/configuration comparison, absent/removed
bindings and unchanged parent links. `sync_session_tests` rejects stale unapproved
previews without provider writes and exercises compatible upgrades/rollback with
an actual connection binding while retaining original receipts. The background
worker regression proves a due job stops with a stored error when activation
settings change, rather than writing with an older grant. Existing subprocess
recovery tests continue to exercise already-approved work across process exit.


## Packaged consent isolation and delete authorship (2026-09-09)

`grantIdentity.test.ts` checks separation by server, drive, actor and installation,
including unambiguous tuple encoding. The packaged-plugin browser flow verifies
picker consent is persisted under the new identity, and installation, writes and
reload still work. View remounting prevents the key-changing local-storage hook
from retaining a previous account's state; pending permission/picker promises are
cancelled on teardown. Old plugin-name grants are deliberately not migrated.

`store_host::destroy_identity_tests` checks the signer of the persisted destroy
commit. It failed with the server signer before `Resource::destroy_as` was used;
installation deletion must use the same selected identity as create/update.

Google Calendar one-way projection and its E2E (`google-calendar-import.spec.mts`)
were removed with the Calendar lens; there is no Calendar import coverage here.

## Google Calendar recurrence

- `browser/lib/src/calendar-recurrence.test.ts`: daily/weekly/monthly rule sets,
  COUNT/UNTIL, DST gaps and offset changes, exclusions/additions, moved/cancelled
  instances, cross-calendar identities, provider-expanded deduplication and
  date-only recurring spans. No real provider calls.
- `browser/data-browser/src/chunks/TablePage/Calendar/calendarOccurrences.test.ts`:
  imported/native property names, civil-day placement across offset boundaries,
  recurring all-day spans clipped to the visible grid, and moved instances
  (#1804): "moved from" on the new day, a placeholder on the original day with
  the same original-instance key (also when the new day is off the grid), and
  no mark for a same-day time change or a cancellation.

The bundled Google Calendar (Devonian) lens and its end-to-end coverage
(`browser/e2e/tests/google-calendar-import.spec.ts`, which drove the retired
`devonian-google-calendar` card) were removed along with the `devonian`
dependency. The Calendar drive app and its provider integration tests live in
[Atomic Plugins](https://github.com/ontola/atomic-plugins/tree/main/integrations/calendar).

The actionable fidelity audit is `docs/imports/google-calendar-gap-report.md`.
Live Google equivalence for historical/exotic recurrence rules remains outside
these fixtures; unsupported full-series rules are rejected before import.

Calendar view UI: `browser/e2e/tests/calendar.spec.ts` covers adding an item
on a day, grid alignment at desktop and phone width, and a crowded day (#1798):
"+N more" counts what doesn't fit, and the day list (from "+N more", the day
number by keyboard, or a click on the day's empty space) shows every event and
opens each row on top of it. How many chips fit is measured, so it needs a
real browser; jsdom can't cover it.

All-day ranges: `browser/utils/src/calendar-date.test.ts` covers civil-date
validation, exclusive single/multi-day ends, leap days, DST dates and year
boundaries; run under UTC, America/Los_Angeles and Pacific/Kiritimati.

## Metadata-driven platform extraction (2026-09-10, removed)

History: this section documented the Rust tests of the vendored Syncables
crate and its WASM bridge. Both were removed in #1618, together with the
browser-side OpenAPI-driven import they backed.

GitHub and Clockify implementations, fixture suites and
certification live in atomic-plugins.



Portable app definitions: `browser/lib/src/app-package.test.ts` loads a standalone
JSON fixture through the shared importer, planner and apply engine with in-memory
storage. It verifies nested placement, native localId, repeat import, conflicting
revision reuse, opaque source/setup text, and refusal of installation fields or
unsupported declarations. This is library coverage: marketplace UI, real-server
package persistence, schema/template graph import and sandbox activation remain
unverified/unimplemented by this slice.

### Assistant context failure recovery

`useCurrentSubject.test.ts` covers `/app` and nested app routes remaining UI
routes rather than becoming backend resource subjects.
`processAtomicResources.test.ts` verifies an unavailable attachment does not
discard a readable product attachment or abort context preparation.
`store.test.ts` covers a failed WebSocket GET settling concurrent readers and
subsequent reads of its error placeholder. Existing gap-recovery and ingress
tests cover missing-history and snapshot recovery; these are not proof that
every resource in a user's live session has recovered.
`sync-delta-local-base.test.ts` covers a sync delta for a resource the local
query hydrated from JSON-AD (no Loro history): it is replayed on the local
database's snapshot without a server round trip, and the rebuilt doc is not
written back over that history (#1905).
`useDriveApps.localBase.test.tsx` covers the "+ Add view" case of it: an app's
edit arriving that way while the menu is open (#1846). Editing a resource that
is still without its history (it is saved from the rebuilt doc) is not covered.

`toolHistory.test.ts` checks interrupted tool calls remain explicitly unknown
in outgoing model history, completed calls retain results, and persisted tool
errors and falsy outputs survive round trips. Recovery does not replay tools
or mutate the user's stored chat. Live provider recovery is not covered by
the scripted website E2E.

### Streamed Assistant message persistence

The AI chat partial-response E2E holds the model stream open, emits two text
updates, checks that a single Assistant message reached the backend through an
independent authenticated HTTP read, and reopens it after refresh.
`persistSidebarMessage.test.ts` requires the current message to persist even
when React does not run the state updater immediately. Streaming checkpoints
run once per second and serialize updates to the same message and parts;
refresh before the first completed checkpoint can still lose the newest text.

The AI rate-limit E2E emits received reasoning followed by a provider 429. It
checks the reasoning remains visible and that reopening the chat restores both
the reasoning and the provider error. Error replies do not launch follow-up
question generation or automatic compaction.

`prepareDriveSharing.test.ts` covers verified local transition before peer invitation, rejection on failed verification, preservation of an enrolled drive connection, and isolation from another drive enrollment. `local-drive-copy.test.ts` covers missing history, incomplete inventory, and missing or corrupt attachments. Full sharing UI acceptance remains pending.
## Signed-out local drive opened from the portal

`browser/data-browser/src/helpers/isDriveSignInError.test.ts` covers an unhosted missing-resource error with no app agent, including origins with a configured node. It also covers signed-out DID resources absent from the current node: their copy may be in the account vault, so they offer unlock. Signed-in users, ordinary HTTP 404s, and unrelated transport failures retain their error handling.

Paired SaaS `portal/e2e/passkey-open-drive.spec.ts` covers account/profile creation, passkey enrollment, recovery-code acknowledgement, completed app sign-out, portal passkey sign-in, and the Open link reaching the app unlock screen. It then unlocks and verifies the original drive title. Chromium virtual PRF state is tied to the original CDP target, so the unlock portion runs there after verifying the real popup handoff. Unlocking within the popup itself remains a physical-browser acceptance check.
## Ontology codegen (`@tomic/cli`) and DID fetch

| Flow | Where |
|---|---|
| HTTP path `https://host/did:ad:…` / `https://host/atomic:…` and `/resource?subject=` extract the same identifier | `browser/lib/src/subject.test.ts` |
| JSON-AD parse accepts `@id: did:ad:…` when the request used the HTTP path alias | `browser/lib/src/parse.test.ts` |
| `Client.fetchResourceHTTP` resolves identifiers via `/resource?subject=` and does not touch `window` in Node | `browser/lib/src/client.fetch.test.ts` |
| Store fetch by HTTP path alias returns the resource stored under the DID | `browser/lib/src/store.test.ts` |
| Writes collapse `did:ad:` / `atomic:` aliases; parent queries match either spelling; destroy-replay sees a legacy commit id | `lib/src/db/test.rs` `canonical_scheme_store_boundary` |
| Opening a store rewrites leftover `did:ad:` resource keys and reference values to `atomic:` | `lib/src/db/test.rs` `canonical_scheme_open_rewrites_legacy_keys` |
| Wire subjects follow `canonical-scheme` (empty caps emit `did:ad:`) | `browser/lib/src/subject.test.ts` `emitSubjectForCaps` |

Not covered: `ad-generate ontologies` end-to-end against a live server (no CLI test runner).

## Shell commands of `atomic-cli` (Rust)

`cli/tests/shell.rs` starts a real server in the test process, makes a drive with a folder, a `task` class, three tasks and a document, writes a config to a temporary `$HOME`, and runs the binary: `ls` (drive and folder, sorted, class shortnames), `cat` (shortname keys, `--full-urls`, several subjects, `--text` on a document), `query` (class shortname and URL, `--where`, `--sort`/`--desc`, `--limit`, `--parent`), `--as json` and `pretty`, error exits (a misspelled class or property gets a suggestion, another agent's drive names the agent, a missing config points at `connect`), `log` and `revert` (a revert is a new version and keeps the current rights), and `call` (signed, an unknown export is a 404 that points at `call --list`). Writes: `set` with a drive class's shortnames for each datatype (boolean, integer, float, date, string, subject, JSON array of subjects), several pairs as one version, the result read back through the server; wrong values, unknown names and a removed required property exit 1 and change nothing; `remove`, `create` (arguments, `--json`, NDJSON on stdin in order, a missing required property on any line creates nothing, a misspelled class), `destroy` of several subjects, and `share` (`--read`, `--write`, `--public`, `--revoke`) checked by a second agent's reads and writes, whose refused `set`, `destroy`, `create` and `share` name it. `tools/agent-bench/test/server.test.mjs` runs the release binary through the benchmark's bash variant for a bulk edit, a CSV import and two rights tasks. Not covered: `call` running a real export from the CLI (installing an app needs a published release; the server side is covered in `host_call_test.rs`), and a revert racing a concurrent edit.

## Agent shell in the browser (WASM, `@tomic/lib`, assistant)

`wasm/tests/shell.rs` (`cd wasm && wasm-pack test --node --test shell`) runs scripts through `ClientDb.sh`: a jq pipeline, nesting at the wasm32 limit (40 passes, 41 is refused), create, edit and read with the two commits returned, rights (another agent's data, a forged key, `share` refused, `destroy` handed back with nothing gone), scratch files per agent, and a runaway loop ending with exit 124. `browser/lib/tests/shell.integration.test.ts` runs `runShell` on the real WASM against a real server: a created and edited resource is in the store at once and a second client reads it from the server, an edit made in the app is read by the next script; an edit to an existing resource is on the server without anyone accepting it, a second store on the same database (a reload) reads what the server has and has nothing queued, `undo` brings the earlier state back on the server, and a drive reconcile afterwards leaves it there; Undo after the person changed another property (it stays, here and on the server), after the person changed the same property (the later value stays and nothing is sent), and after a change by a second client came in from the server (it stays); the same when the server cannot be reached until after the undo (the queue then empties and the server ends as it was); for a resource the app had not opened; on a drive no server hosts (the undo is in the database, nothing reaches the server); read-only and `share` are refused, a move to another folder is not, and `destroy` only comes back as `deletes`; and the commands in the tool description are those of the shell's `help`. The same test reads a resource by the short ref (`#…`) the assistant is given. `browser/lib/src/undo-span.test.ts` covers the undo itself on Loro documents, per kind of value: properties (another one set later, the same one set later with its datatype tag, a change from another device, nothing written when all of it was changed again, two edits undone newest first around an edit between them), lists (an item added in place, a list replaced as a whole and then left alone or changed), and a rich-text document (typing in another paragraph, in the edited paragraph, in a paragraph the edit added, and from another device). `useAtomicTools.shell.test.tsx` covers the assistant's tool wiring (always offered, and without a local database the answer says so; read-only unless the agent may write; the answer a model reads with the exit code; the description). `ai.spec.ts` "AI Tools" drives a create, an edit and a read through `sh` with a mocked model, including the review of the edit: shown as saved, and Undo takes it out of the store. `lib/src/verbs/tests.rs` covers a tag set and queried by its name and the short refs. `ai.spec.ts` "a script the assistant runs changes the drive, and the page and the server have it" is the one Playwright test. The recipes that replaced `describe_table`, `describe_dashboard` and `describe_app` are each run on real data: `table-tools.spec.ts` reads a table's views and columns after `configure_view` and a dashboard's blocks after `create_dashboard` (given the table as a `#ref`), and `shell.integration.test.ts` reads an app's fields, its source and its row class after `createApp`. What the assistant deletes: `deleteForAssistant.test.ts` (one question with the number, names and contents; No keeps all and is remembered until the next message; the Trash, and for good from there; nothing asked for what the chat made unless something else is in it; nobody there to answer, Stop, a drive), `codeMode.test.ts` (deletes of a `run_code` wait for its end), and `ai.spec.ts` "AI deletes" on a hosted drive and on one no server hosts: a loop over all rows is one question, No keeps them, Yes moves them. Not covered: the question in the desktop app's page (the Rust side is, in `host::shell`), and the removal of a form's question or page with the question on screen. `documentEditAgent.test.ts` runs `edit_document_resource` with a mocked edit model on a real document through the editor's own write path: the edit is saved, the review gets the state before, and after the person typed in another paragraph and added one, Undo restores the edited paragraph, removes the added one and keeps the person's. `ai.spec.ts` "AI document edit" does the same in the page with the document open: the server has the edit without anyone accepting it, the bar shows Saved, Undo, Keep, typing during the review is saved, and after Undo the server has the first paragraph as it was and the later typing. Not covered: a change that reaches the tab over the WebSocket between a script's edit and Undo (the test brings it in with a fetch), the Flutter app's bar undoing a saved document edit on a device, follower tabs (the key crossing the BroadcastChannel), Tauri/WKWebView, a tab closed between a script's flush and its outbox row (the reconcile is then what sends the edit), a real page reload after a script (the store-on-the-same-database test stands in for it), memory use (no limit in the browser), and a real model using `sh`.

## Agent shell in the Flutter app

`lib/src/host/shell.rs` tests (`cargo test -p atomic_lib --features db-redb,shell --lib -- host::shell`) run scripts on a device's node: a create and an edit are signed by the node's agent, raise the store's change event, are pending in the outbox and go to the write pusher; a write where the data gives the agent no right is refused before it is applied; `destroy`, sharing and every write of a read-only call are refused; the script size, the output cap and one script at a time. The bridge's `a_script_of_the_assistant_writes_as_the_agent_and_is_queued_for_sync` (`cargo test --manifest-path packages/atomic_sync_flutter/rust/Cargo.toml`) does the same through `run_shell`. `packages/atomic_chat/test/tool_use_test.dart` runs the chat's tool loop with `sh` against a fake API. Not covered: a script on a real device with the embedded page open (does the page's store show the write), the 10 s deadline through the bridge, and a real model.

## Apps over MCP (`app` in the `sh` tool)

`server/src/mcp/app_tests.rs` runs the commands as scripts of a connection: `app create` against `lib/tests/fixtures/app-create.json` (written by `browser/lib/src/plugin-app.test.ts` from `createApp`, so the two cannot drift apart), `--fields`, a source out, changed and in again, 180 KB at once and 400 KB in parts, the verdicts of `app check` (syntax, no `view`, own mistakes with their line, a missing browser API, an endless loop, no way to the store or the network), the rights (read-only connection, a drive shared for reading or adding only, every way to name another agent, the shape `grants_only` lets through, the key never in the output) and errors from `POST /app-errors` to `app errors`, refused for who may only read the app. `browser/data-browser/src/chunks/AppPage/appErrorReporter.test.ts` covers collecting and sending; `lib/src/db/app_errors.rs` the bounds.

Not covered in CI: the whole way in a browser (connect, create, open in the frame, click something that throws, read it back). It was run by hand with Playwright when this was built. The Dagger change for the shared files is untested outside CI.

## Agent shell in the desktop app

`a_script_for_the_page_*` in `lib/src/host/shell.rs`: only as the node's own agent, the commits come back and are announced once and queued nowhere, the refusals, and nothing outside the drives the page names. `nodeShell.test.ts` (data-browser) checks the page side with a fake `invoke`, `desktopDrive.test.ts` which drives count as shown from this computer. `browser/lib/tests/shell.integration.test.ts` runs a page without a local database against a real server that already has the script's commits: shown, not sent again, undone. Not covered: the Tauri command `run_script` itself (CI only compiles the desktop app for a release) and the whole route in the app's WebView.

## Websites over MCP (`website` in the `sh` tool)

`server/src/mcp/website_tests.rs` runs the commands as scripts of a connection: made empty, updated from scratch files with a broken page and then a good one, a file by stdin, renamed, removed and read back; tables, columns, options, documents, pictures and somebody else's resource in a page; short refs written out; refused for a stranger, a reader, a read-only connection, a drive that is not hosted here and a public place; no way to publish; version 1 and a drive's own old terms. `server/src/mcp/website_check.rs` has the check itself, and that deeply nested HTML does not outlast the script's time.

The check and the app's build (`buildWebsite.ts`, `cleanWebsite.ts`) are two implementations of the same rules. Both run the cases in `browser/data-browser/src/chunks/Website/websiteCases.json`. Not covered: that they agree on rules that need live data.

## Agent shell and the `sh` MCP tool (Rust)

The aggregate held-memory regression serializes its JSON seed once, then retains
distinct copies with index suffixes. This keeps JSON formatting speed from
deciding whether the memory guard or the separate time guard fires first.

Tasks, rows, people, short refs and class names in the data commands are in
`lib/src/verbs/tests.rs` (with a second drive and an agent that may not read
everything), the prefix lookup in `verbs/refs.rs`. `server/src/mcp/sh.rs`
checks them through the tools: a drive the node's sync policy refuses is not
editable and says why, a shared folder goes by its drive, the typed tools take
the same refs and class names as `sh`. Not covered: a real client.

The MCP tool's memory-cap regression checks the actual 256 MiB refusal and
then runs another script on the same connection to prove its turn was released.
It does not benchmark the whole tool call against ten seconds: that interval
also includes queueing and backend preparation under CI load. The separate
deadline regression continues to check the real execution-time limit.

`lib/src/shell/tests.rs` covers the grammar and the text commands with a fake host, and that a syntax error names the line and column where parsing stopped and that an escaped closing quote swallows up to the next one, as bash does; `lib/src/verbs/tests.rs` runs the data commands through the shell against a `Db` with three agents (owner, reader, stranger), and checks that a data command stops at the script's deadline before the next row and gives 2,000 rows at most. `lib/src/shell/hardening.rs` holds what a hostile script tries, one test per way in: every recursive shape (commands, `${...}`, `[[ ]]`, `test`, arithmetic, jq) at the depth limit and 20,000 deep on a 2 MiB stack, numbers at the edges (printf width and precision, brace ranges, sed occurrence, dates), expansion past the buffer, some fifty scripts whose time goes into one command or one expansion (each has to end within the deadline plus 1 s in release, 3 s in debug), a file named 30,000 times, jq numbers and pieces, and scripts that keep thousands of values that are each within their limit (stopped at 256 MiB, measured by `shell::Counted`). `lib/tests/shell_property.rs` generates scripts from a seed under a counting allocator and a 300 ms deadline and starts with the scripts found by hand; `SHELL_PROPERTY_CASES` and `SHELL_PROPERTY_SEED` run more. `server/src/mcp/sh.rs` tests the tool: rights, read-only connections, one script per connection with a clear refusal, the 10 s deadline, the memory limit, scratch files per connection. Run the lib ones in debug and with `--release` (release has no overflow checks). Not covered: the time of one store query behind a data command on a large drive, `call` into an app export under the script's deadline, and four heavy scripts at once on a real node.

`helpers/managed/vaultAutoBackup.test.ts` verifies successful vault restoration preserves known node absence as unhosted routing, while transport failures and failed restores do not disable node sync. Paired SaaS second-browser coverage verifies the original profile and vault-only canary after restore, with bounded pre-restore refusal diagnostics.

Paired SaaS `portal/e2e/identity-reconcile.spec.ts` exercises dev-drive creation while a managed account is active: reconciliation waits until the temporary identity has a drive, and creation must not enroll it in the account.

Session restore routing: `helpers/managed/reconcile.test.ts` covers connecting the
exact hosted drive before availability checks, clearing unhosted routing,
skipping Pending/Disabled placements and other drives, and ignoring discovery
that completes after its deadline. Staging phone restore latency and end-to-end
WebSocket query delivery remain unverified.

Cloud Vault download concurrency: `helpers/managed/vault.test.ts` holds network
responses open to verify concurrent downloads are bounded at four and that
reverse completion preserves listing order at import. Existing progress and
failure checks also pass. Actual staging phone restore latency remains unmeasured.


## Replication completion and CI tool installation

`lib/src/sync/replicate.rs` has scripted WebSocket peer tests covering
resource-only completion without the idle timeout, acknowledgement of every
chunk, unrelated-drive acknowledgements, an independently mismatching hash,
trailing blob requests and asynchronous storage errors, a blob that an older
server asked for and did not get, and the fallback for
peers without keepalive support. They exercise the real Rust WebSocket client
and snapshot/chunk encoding with an isolated in-memory source; the peer scripts
simulate replies and do not validate authentication or remote import policy.
The real-server `server/tests/it/replicate.rs` tests retain destination-data,
repeat-push, boot-reconcile and export-authorization assertions.

The pinned wasm-pack installer was executed in Dagger's `rust:bookworm` image
on Linux x86_64, including a cached install followed by changed downstream
source input and execution of the retained binary. Its aarch64 archive digest
is pinned to the upstream release; native aarch64 execution is not covered by
that check. Full CI wall-time savings require a completed hosted run.
## Query index consistency (2026-09-18)

`db::test::is_a_encodings_all_match_the_class_constraint` (formerly
`#[ignore]`d as an open bug) writes four rows whose `isA` names one class in
four encodings and asserts a drive-scoped, sorted, class-filtered query lists
all of them and that `Db::check_query_index` finds index and store in
agreement. `replicated_rows_reach_a_watched_scoped_sorted_query` watches that
query shape with 5 rows and then replicates 17 more through
`persist_replicated_resource` (the sync import path, propvals materialized
from a Loro doc), asserting the sorted, unsorted and differently scoped shapes
all answer 22. `first_build_cross_checks_the_unscanned_constraint` removes one
row's `isA` entry from `PropValSub` and asserts the first build still files
the row through the `parent` constraint.
`check_query_index_names_missing_and_stale_members` corrupts a member index in
both directions and asserts the report names each subject.
`did_rows_stamped_into_another_drive_stay_out_of_a_watched_query` covers the
audit's C17 on both the build and the commit path, including the unstamped
row that is deliberately not excluded. Not covered: the runtime `warn!` text
itself, and a UI-level comparison of a client's local answer with the
server's (see `planning/silent-failures.md`).



## Managed sync presentation and local transition

Table loading feedback: `browser/data-browser/src/chunks/TableEditor/TableEditor.test.tsx`
checks that a busy grid with only an entry row renders a visible spinner/status,
and that settled empty and populated grids remove it. This is a component render
check; real refresh/query timing remains a browser acceptance check.

`syncPresentation.test.ts` covers Vault-aware summaries and hiding unrelated
saved managed nodes. `enrollmentApi.test.ts` distinguishes unknown hosting from a
successful empty enrollment list. `client-db.test.ts` covers nested WASM Map
normalization, and `local-drive-copy.test.ts` rejects incomplete history and
missing/corrupt attachments.

`managed-sync-presentation.spec.ts` uses a real local node and OPFS with mocked
account/enrollment/Vault responses. It reproduces both reported connection states,
checks refusal when local history cannot be read, confirms the extra Sync-page
button is absent, switches to browser-only sync with the server-card toggle,
and verifies an edit plus attachment survive reload without HTTP/WS data writes.
It turns server sync back on and checks that the local edit is sent.
It also exercises the compiled Vault session error path (no React hook in an
error constructor). Actual staging billing/admission and multi-device migration
remain separate acceptance checks.

Standalone Rust library tests enable Tokio’s multithread runtime through a dev
dependency. `db::app_agent::store_tests::revocation_survives_process_exit_without_destructors`
exercises runtime construction in both the parent and its abruptly exiting child
with `cargo test -p atomic_lib --features db-redb --lib`, without workspace feature
unification or an extra Tokio feature on the command line.

Integration discovery preferences: `integrationVisibility.test.ts` covers absent
or malformed values and all four independent boolean combinations.
`integration-visibility.spec.ts` covers default-hidden discovery, settings links,
Atomic persistence across reloads, independent toggles, visible existing connections
and no community catalog fetch while disabled. Existing plugin browser tests explicitly opt in
through Settings. Cross-device preference sync uses normal private-drive sync;
a dedicated multi-device preference test is not yet present.

Portable app definitions: `browser/lib/src/app-package.test.ts` loads a standalone
JSON fixture through the shared importer, planner and apply engine with in-memory
storage. It verifies nested placement, native localId, repeat import, conflicting
revision reuse, opaque source/setup text, and refusal of installation fields or
unsupported declarations. This is library coverage: marketplace UI, real-server
package persistence, schema/template graph import and sandbox activation remain
unverified/unimplemented by this slice.

`prepareDriveSharing.test.ts` covers verified local transition before peer invitation, rejection on failed verification, preservation of an enrolled drive connection, and isolation from another drive enrollment. `local-drive-copy.test.ts` covers missing history, incomplete inventory, and missing or corrupt attachments. Full sharing UI acceptance remains pending.
Paired SaaS `portal/e2e/passkey-open-drive.spec.ts` covers account/profile creation, passkey enrollment, recovery-code acknowledgement, completed app sign-out, portal passkey sign-in, and the Open link reaching the app unlock screen. It then unlocks and verifies the original drive title. Chromium virtual PRF state is tied to the original CDP target, so the unlock portion runs there after verifying the real popup handoff. Unlocking within the popup itself remains a physical-browser acceptance check.

## Right-panel lifecycle

`EncryptionKeyPublisher.test.tsx`, `EncryptionKeyPublisher.queue.test.tsx` and
the conversation helper regressions distinguish the derived key's local value
from accepted publication. Connection and save-state events resume one current
owner's job after queued delivery; readiness delays do not exhaust a fixed retry
window. The tests cover held acknowledgements, obsolete identity continuations,
observer cleanup, and genuine blocked/storage errors.
`conversations.queue.test.ts` uses real Store/Loro state and a simulated server
to reproduce an ambiguous persisted receipt after acceptance. It checks raw
server-key evidence rather than a fetch merged with optimistic local values,
keeps pending writes owned by the outbox, and distinguishes local/host acceptance
from a server publication. These unit tests simulate transport timing; the full
browser suite provides live-server validation of the published candidate.

`components/RightPanel/panelState.test.ts` covers session-local initial state, exclusive panels, cleared meeting selection, account/drive scoping, stale callbacks, and missing/unauthorized versus temporarily unavailable targets. It also covers the comments panel's target: aiming it at another resource switches threads instead of toggling, the NavBar button (no target) returns to the page's own thread rather than closing a row's, the target is dropped when another panel takes over, and `closePanelState` closes the panel whatever it is aimed at — which a targetless toggle cannot express.

`e2e/tests/table-row-comments.spec.ts` checks that the comment button and clickable row number stay in place during hover and selection. From a data cell, ArrowLeft and Tab reach the row controls, Space toggles selection and Enter opens comments. The panel shows the row's title, updates only that row's count, switches threads between rows and closes on a second click. Comments survive a reload, opening the thread clears its unread marker, and the trailing entry row has no bubble.

`data-browser/src/table-row-comments-compiler.test.tsx` executes the actual row
comment component through the production React 19 compiler. Its mounted
draft-to-saved transition keeps the same Resource handle and exposes stale
memoization that static `rowIsCommentable` tests and plain JSX transforms miss.

`e2e/tests/right-panel-lifecycle.spec.ts` asserts visible panel state with legacy localStorage values for meeting/comments/AI, SPA navigation away from commentable resources, deletion of an explicitly opened meeting, and switching drives and back without resurrecting the panel. Existing `meetings.spec.ts` agenda/start/end coverage verifies that minutes and explicitly opened meeting chat still work. AI chat E2E (`ai.spec.ts`, `table-tools.spec.ts`) opens the assistant with the navbar button rather than `atomic.rightPanel.active`, because that key is no longer restored.

that check. Full CI wall-time savings require a completed hosted run.
## External cache access and authentication origins (#170)

Paired SaaS `portal/e2e/recovery-passkey.spec.ts` uses Chromium virtual PRF authenticators with the real control plane to verify app enrollment followed by portal login using one credential, reuse of a portal-created credential, and account-settings migration without replacing ciphertext or old wrappers. Physical Safari/iCloud, Android/password-manager and native-shell behavior remain device acceptance checks.

`db::test::cached_external_resources_keep_read_permissions` checks that a cached
external resource remains private in public collection queries (nested and
subject-only) and direct reads, while the authorized agent can still read it.
`client::helpers` origin tests reject lookalike hosts, userinfo-host confusion,
changed ports/schemes, malformed URLs and non-HTTP URLs; normalized same-origin
and localhost requests remain eligible for DID-agent authentication.

## Drive root queries

`sidebar-more.spec.ts` checks that an entire page of hidden AI chats leaves the first visible folder accessible. It expands both a nested folder and the drive root in place, including the mobile drawer. `useSidebarChildren.test.tsx` checks an entirely hidden tail, page reuse and switching drives. `useChildren.test.tsx` checks repeated updates past the read limit and a fixed query page size as more children are requested.

`useHiddenDriveSubjects.test.tsx` checks the drive page's child and folder-count queries when the selected drive differs from the displayed one. `browser/react/src/useChildren.test.tsx` checks that switching the drive scope clears a cached list for the same parent.

## Sharing by Atomic ID

`EmailInviteInput.test.tsx` covers pasted ID and email lists, case-sensitive keys, aliases, malformed IDs and sharing without email delivery. `useShareRights.test.ts` checks direct and inherited permissions, duplicate recipients and reader promotion in one save. The pasted Atomic ID case in `browser/e2e/tests/e2e.spec.ts` verifies that permission changes wait for confirmation, Read excludes Write and direct sharing leaves no pending invitation.

## Drive root file drops

`views/Drive/DrivePage.test.tsx` renders the drive page with its real dropzone
and upload hook, then delivers multiple files through the drop callback. It
verifies the upload targets the displayed drive even when the current drive
setting differs. Native drag events, overlay geometry and the refreshed child
list are not covered by this component test.

---

## Collection query authorization

| Flow | Where |
|---|---|
| Destroyed children don't inflate `parent=` `totalMembers` | `lib/src/db/test.rs` `destroy_clears_parent_index_count` |
| In-page auth-denied members: `count` equals `subjects.len()` | `unauthorized_query_count_matches_subjects` |
| Public child after a private streak still fills the page | `unauthorized_query_skips_denials_to_fill_the_page` (20 private, then one public) |
| Auth-denied listing does not full-decode ancestors; each member is still shallow-fetched | `unauthorized_collection_query_bounds_fetch_counts` (call counts, not wall clock) |

Not covered: wall-clock on a large real store (the 21.7KB-parent form from
`planning/slow-collection-queries.md`); per-GET rights walks on the invite-code
panel (memo is per-query, not per-request).

---

## Commit delivery and the Loro save cursor

The [invariant register](INVARIANTS.md) records the historical edit/delete delivery race, failed local save and stale datatype tag, with replay instructions pinned to the audited implementation.

The client exports each commit as a delta starting at its save cursor
(`_loroVersionAtLastSave`). If the cursor ever sits past ops the server never
received, every later delta is un-importable server-side — and Loro parks such
ops as *pending* (VV unchanged, empty diff), which without a guard is
indistinguishable from an idempotent replay. This lost a real user's
`form-pages` write in 2026-08.

| Flow | Where |
|---|---|
| Server rejects a delta whose deps it never received (pending import), and accepts the full-range re-send | `lib/src/commit.rs::commit_with_pending_loro_deps_is_rejected` |
| Idempotent replay of an already-applied commit is still accepted | `lib/src/commit.rs::idempotent_commit_replay_is_accepted` |
| Drain reacts to the pending-deps rejection by clearing the cursor and re-sending a self-contained snapshot | `browser/lib/src/store.test.ts` ("recovers from a server pending-deps rejection…") |
| A pending-deps refusal that repeats after the cursor was cleared is bounded: one retry, one recovery (refetch, replace the doc with the server's, re-apply the properties written by ops the server lacks), then park and report once. A shallow doc whose cut the server lacks is parked, not resent forever (Sentry ATOMIC-SERVER-R) | `browser/lib/src/local-outbox.test.ts` ("a repeated pending-deps refusal"), `browser/lib/src/store.pending-deps.test.ts` (server simulated by a Loro doc). The plain case, an own agent whose server lost an acknowledged edit and took another, lands on the second attempt with both sides kept (#2683). Not covered: a real server, and the durable (OPFS) checkpoint of the recovered doc |
| A resource (or its parent) that the server does not have, seen as `PENDING_DEPS` followed by a 404, or as a missing parent, is announced and reported once per drive across edits and reloads (`OutboxEntry.serverLacks`), stays queued with the 404 as its error, and is sent after a drive resync delivers it; another refusal is announced (Sentry ATOMIC-BROWSER-8K) | `browser/lib/src/store.pending-deps.test.ts` ("a resource the server does not have", 404 at the fetch layer), `store.blocked-toast.test.ts` ("when the server lacks the parent"), `local-outbox.test.ts` ("an entry the server said it does not have"), `local-outbox-database.test.ts`. Not covered: a real server, and the toast in the app |
| Any definite server refusal parks after `BLOCK_AFTER_FAILURES` with one `onBlocked`, also one this client has no code for (an HTTP 500 the server wrote, a WS `ERROR` with `UNKNOWN`, an HTTP 4xx; Sentry ATOMIC-SERVER-Z, "Import identity already exists"). No answer (fetch `TypeError`, a POST with no response, COMMIT timeout, a closed or unopened socket, a ClientDb timeout or crash), a proxy's 500 page, 502/504, 429, `BUSY` and `AUTH_REQUIRED` retry without end; `Client.postCommit` and the WS `ERROR` handler set `AtomicError.refusal` | `browser/lib/src/local-outbox.test.ts` ("an unknown server refusal"), `client-commit-pace.test.ts` ("marks server refusals"), `websockets.test.ts` ("an ERROR settles only the commit…"). Not covered: a real server (no integration test posts a refused commit through the store), and `commitTransport` (embed, native) errors, which carry no mark and so retry as before |
| `clone()` / `merge(replaceLoroDocs)` carries the cursor VALUE, not the current doc version | `browser/lib/src/resource.test.ts` ("clone preserves the save cursor value…") |
| Imports/echoes don't advance the cursor past unsigned local edits | `browser/lib/src/resource.test.ts` ("importLoroUpdate does not advance…") |

Not covered: the OPFS-suppression window (edits live only in memory between
`markDirty` and a successful drain — an app kill in that window still loses
them, `store.ts` `addResource`'s `!hasPendingCommits` gate); WS `COMMIT_OK`
acks carrying no server-side apply confirmation beyond the echoed commit.

---

## Forms

AI `create_form` resource graphs (standalone pages, typed properties and choice tags; existing-table schema preservation; invalid mappings rejected before writes) are covered by `browser/data-browser/src/chunks/FormBuilder/createFormFromSpec.test.ts`. `formOps.test.ts` covers inspection, partial JSON patches, page/field additions, ordering and deletion, choice Tag identity preservation, shared-schema protection, membership checks, and conditional-order validation. `formFieldSettings.test.ts` covers explicit option schemas in both creation/editing, persisted type-specific settings, numeric bounds enforced by renderer validation, clearing bounds, invalid patches rejected before writes, and shared-column selection limits. Model tool selection and live AI-to-published-form submission are not covered by these unit tests.

| Flow | Where |
|---|---|
| Existing table → form checklist → unused-column menu → label rename preserves Property → publish → anonymous submit → original table row | `browser/e2e/tests/forms-from-tables.spec.ts` |
| Column datatype/cardinality → compatible input types; unsupported types excluded; mapping creates only presentation and respects required columns | `browser/data-browser/src/chunks/FormBuilder/tableColumns.test.ts` |
| Removing a form destroys pages, questions and conditions while keeping columns and Tags | `browser/data-browser/src/chunks/FormBuilder/deleteForm.test.ts` |
| Pre-existing required column and named SelectProperty Tags validate without a form-owned schema | `server/src/forms.rs::existing_table_columns_validate_without_form_owned_schema` |
| Number presentation preserves integer storage and rejects fractions | `server/src/forms.rs::number_presentation_preserves_integer_columns` + `browser/form-renderer/src/validation.test.ts` |
| FormCondition evaluator (visibility + hidden-field validation skip) | Shared fixtures `testdata/form-conditions.json` loaded by `server/src/forms.rs::condition_fixtures_match_ts` **and** `browser/form-renderer/src/conditions.test.ts`. A fix to one is a fix to the other. |
| Definition serializer inlines FormCondition resources as `{field, operator, value}` | `server/src/forms.rs::definition_inlines_field_conditions` |
| Form ontology populate (incl. FormCondition) | `lib/src/store.rs::populate_forms_ontology` |
| Publish → anonymous submit of a branching follow-up | `browser/e2e/tests/forms-submission.spec.ts` ("branching hides a follow-up unless its condition matches") |
| Extended question types: validation + coercion per type (phone/url shape, currency bounds, dropdown membership, likert/rating range, matrix rows/columns + completeness, table columns/types/row bounds, address subfields), and all-empty composites reading as unanswered | `server/src/forms.rs` (`phone_field_accepts_common_shapes_and_rejects_junk` … `all_empty_composites_count_as_unanswered`) |
| Extended types route onto the existing summary shapes (choice counts / histogram / answer sample) | `server/src/forms.rs::extended_types_reuse_the_existing_summary_shapes` |
| `picture-choice` option images: subjects rewritten into `/form/{id}/image?file=`, and that route refuses files the form doesn't reference | `server/src/forms.rs::rewrite_option_images_only_touches_option_image_subjects` + `server/src/tests.rs::form_submission_flow` (step 3d) |
| Choice options resolve from the mapped SelectProperty's `allowsOnly` Tags into inline `{value,label,color,emoji,image}` objects, in order, with unset keys omitted | `server/src/forms.rs::resolves_choice_options_from_the_mapped_propertys_tags` |
| Option membership fails closed: a question with no options allows nothing, and a *label* is not an answer (answers are option subjects) | `server/src/forms.rs::choice_options_are_empty_when_the_property_allows_nothing` + `browser/form-renderer/src/validation.test.ts` ("choice option membership") |
| Non-choice questions keep their options bag untouched by option resolution | `server/src/forms.rs::non_choice_fields_keep_their_options_bag` |
| A question can borrow another column's Tags (`optionsSource.property`) — the source's list wins over the question's own | `server/src/forms.rs::choice_options_can_mirror_another_columns_tags` |
| A question can offer a table's *rows* (`optionsSource.table`) — answers are row subjects, a row *label* is not an answer | `server/src/forms.rs::choice_options_can_be_the_rows_of_a_table` |
| An `optionsSource` pointing at a deleted Property/Table fails closed (empty list) rather than falling back to the question's own tags | `server/src/forms.rs::an_unresolvable_options_source_allows_nothing` |
| A row whose label column is empty is left out of the options instead of falling back to its `name` | `server/src/forms.rs::rows_the_label_column_is_empty_for_are_not_offered` |
| A freshly added choice question has *no* options (no placeholder Tag resources) | `browser/e2e/tests/forms.spec.ts` ("create a form, add every field type…", step 4) |
| Every choice type stores a `resourceArray` of option subjects, single-pick included | `server/src/forms.rs::dropdowns_enforce_option_membership` |
| Multi-pick selection bounds (`minSelected`/`maxSelected`): too few / too many rejected, membership checked first, an empty answer still reads as unanswered, unusable bounds ignored | `server/src/forms.rs::multi_picks_enforce_selection_bounds` + `browser/form-renderer/src/validation.test.ts` ("multi-select selection bounds") |
| A maximum set in the builder reaches the rendered form: the hint line, options disabled at the cap, re-enabled on untick | `browser/e2e/tests/forms.spec.ts` ("a multi-select respects the maximum set in the builder") |
| Renaming an option in the builder rewrites the label in place (options are Tags, not copied strings) | `browser/e2e/tests/forms.spec.ts` ("create a form, add every field type…", step 4) |
| Builder can add every question type and they survive a reload | `browser/e2e/tests/forms.spec.ts` ("create a form, add every field type…") |
| `phone` accepts both the renderer's E.164 output and loosely formatted national numbers, and rejects a half-typed one | `browser/form-renderer/src/validation.test.ts` + `server/src/forms.rs::phone_field_accepts_common_shapes_and_rejects_junk` |
| `country` stores an ISO 3166-1 code: the list is complete and named, names localize, and a country *name* is rejected | `browser/form-renderer/src/validation.test.ts` + `server/src/forms.rs::country_field_takes_an_iso_code_and_rejects_a_name` |
| `country` summaries count picked codes by popularity (no configured option list to zero-fill) | `server/src/forms.rs::country_counts_rank_by_popularity_then_code` |
| Builder → publish → anonymous submit → row, for one type per value shape (dropdown/rating/address) | `browser/e2e/tests/forms-submission.spec.ts` ("extended field types round-trip from builder to submission") |
| Page transitions: off until the builder's Animate-page-transitions switch is on, then the page leaves in the right direction and the arriving page fades in one element at a time — a choice question's options included, each taking the slot after its own question — and `prefers-reduced-motion` still skips both | `browser/e2e/tests/forms.spec.ts` ("page transitions animate once switched on") + `browser/form-renderer/src/pageTransition.test.ts` |
| Every element in the cascade gets its own delay, in order, and a long page compresses the step rather than capping it (a cap made later options arrive with the question below them) | `browser/e2e/tests/forms.spec.ts` ("page transitions animate once switched on", computed-delay checks) + `pageTransition.test.ts::enterEnvelopeMs` |
| The animation opt-in survives the definition round-trip (unset = no animation, `true` = animated) | `server/src/forms.rs::definition_can_enable_page_animations` + `definition_includes_styling` |
| Drafts: what gets stored (answered values only, with each answer's field type), and what is dropped on load — another version, an expired draft, a deleted or retyped question, a page index the form no longer reaches. Storage that is absent or refuses (private mode, quota, partitioned iframe) leaves the form working | `browser/form-renderer/src/draft.test.ts` |
| Drafts end to end: returning to a half-filled form opens the resume dialog over the seeded answers, Continue keeps them, Reset wipes them on screen *and* on disk, and submitting clears the draft so the next visitor on that browser gets a blank form | `browser/e2e/tests/forms-submission.spec.ts` ("an unfinished form is restored from the visitor's own device") |
| The drafts opt-out survives the definition round-trip (unset = drafts on and the key absent from the wire format, `false` = off) | `server/src/forms.rs::definition_can_disable_drafts` |
| Scheduling: `form-published-at` stays the master switch (a schedule alone never publishes), half-open window edges, either bound alone, an inverted window never opening, and the UTC rendering of a bound | `server/src/forms.rs` (`unpublished_form_is_never_available` … `schedule_moment_renders_in_utc`) |
| Scheduling end to end: a close-at in the past and an open-at in the future each 410 the definition, the HTML page (still embeddable) and submit; clearing both bounds reopens the form, for a real anonymous visitor too | `server/src/tests.rs::form_submission_flow` (step 7b) + `browser/e2e/tests/forms-submission.spec.ts` ("a scheduled window opens and closes a published form") |
| A GET of a Form serves the *persisted* Loro snapshot: the class extender's `form-submission-summary` is in the JSON-AD but never as a Loro op the store does not have (the op that parked every later commit from a builder tab that had hydrated over HTTP) | `server/src/tests.rs::form_submission_flow` (step 2b) + `lib/src/class_extender.rs::extended_get_serves_the_persisted_snapshot` |
| Visitor-facing form routes forbid HTTP caching (`Cache-Control: no-store` on the definition, 200 and 410 alike) — a cached 410 is what made the builder's publish look like it never reached the server | `server/src/tests.rs::form_submission_flow` (steps 1 and 2) |
| Custom CSS is sanitized and minified on the way out: `@import` stripped (it would fetch a third-party sheet into every visitor's browser), `@font-face` kept, empty / unparseable / over-50 KB dropped whole, and brace breakouts re-serialized balanced so they cannot escape the renderer's `@layer`/`@scope` wrapper | `server/src/forms.rs` (`sanitize_custom_css_minifies_and_keeps_rules` … `sanitize_custom_css_reserializes_brace_breakouts`) |
| Sanitized custom CSS reaches `styling.customCss` in the definition, and the key is absent from the wire format when unset | `server/src/forms.rs::definition_carries_sanitized_custom_css` + `definition_omits_custom_css_when_unset` |
| The renderer wraps custom CSS in `@layer atomic-form-custom` + `@scope (.atomic-form-shell)` verbatim, and injects nothing at all when there is none | `browser/form-renderer/src/customCss.test.ts` |
| The builder's CSS editor catches what would silently lose an owner's work: unbalanced braces (ignoring braces inside comments and strings) and CSS past the server's byte cap | `browser/data-browser/src/chunks/CodeEditor/cssLint.test.ts` |
| Custom CSS end to end: written in the builder, published, and applied for an anonymous visitor on the real `/form/:id` route — including the layering claim itself, since a bare `h1` (0-0-1) overrides the renderer's `.atomic-form-title` (0-1-0), which only a later cascade layer can do; plus `:scope` re-theming through `--atomic-form-*`, `@import` gone from the served definition, and a `body` rule matching nothing (`@scope` held) | `browser/e2e/tests/forms-submission.spec.ts` ("a published form carries the owner's custom CSS") |

Previously listed here as "Not covered (scheduling, blocked by a sync bug)":
the reopen half of the scheduling e2e. Two things were going on, neither of
them the sync race it was filed as. The commit that got parked ("Commit's
Loro update depends on ops the server does not have") depended on a Loro op
the server had written into the response of an HTTP GET but never persisted
— the Form class extender used `set` for the summary, and the doc was
re-exported as the served `loroUpdate` (fixed in `get_resource_extended`, and
the extender now shapes the response without touching the doc). The client's
recovery for a parked commit (drop the save cursor, re-send a full snapshot)
did work, so the server converged; what kept the test — and a console
`fetch` — reporting the old state was Chromium replaying a cached `410` for
the definition URL. The e2e probe now fetches with `cache: 'no-store'` and the
server sends `Cache-Control: no-store` on those routes.

Not covered (custom CSS): only one browser. `@scope` sets the floor at Chrome
118 / Safari 17.4 / Firefox 128 and the suite is chromium-only, so a visitor
below that floor silently gets the base styling and no test would notice. The
e2e above deliberately asserts the *layer* rather than just "some CSS applied"
— an identical `h1` rule placed in `atomic-form-base` loses to
`.atomic-form-title`, and in `atomic-form-custom` wins, so that assertion fails
if the layering regresses rather than passing on a coincidence.

Not covered (extended types): the client-side mirror of the new validators in
`browser/form-renderer/src/validation.ts` is only unit-tested for `phone` (the
one rule that deliberately diverges — it is stricter than the server for E.164
values); every other type is tested on the Rust side only, and the two are
hand-mirrored, so they can drift (the
same known gap as `buildFormDefinition.ts` vs `build_form_definition`, and as
`chunks/FormBuilder/formSchedule.ts` vs `form_availability_at` — the builder's
schedule status line is hand-mirrored from the server rule and has no test of
its own, though the server side it mirrors is fully covered); the
option-image *picker* in `PictureChoiceOptions.tsx` (uploading or picking a file
for an option) is only exercised manually; `choice-matrix` / `table-input` /
`picture-choice` are rendered and validated but never submitted end-to-end in
e2e.

Not covered (options as resources): that a form's choice column is usable *as a
table column* — picking its tags in `SelectCell`, grouping a kanban by it — is
untested, even though making that work is the reason the mapped Property is a
real SelectProperty. `max` enforcement in `SelectCell` (how single-pick is
expressed) has no test either. Deleting an option that submissions already
reference folds those answers into the summary's "Other" bucket; that path is
reasoned about but not pinned by a test.

Not covered (options from another table): the whole builder side is manual —
`LinkOptionsDialog` (picking a table + column), the "linked to X" panel and
unlinking, and everything `applyOptionsSource` does to the mapped Property
(mirroring `allowsOnly`, switching to a relation column for row-sourced
questions, destroying the question's own orphaned Tags). The client mirror
`rowOptions`/`tagOptions` in `buildFormDefinition.ts` has no test either — the
same hand-mirroring drift as the rest of that file. `OPTIONS_ROW_LIMIT`
truncation (a table with more than 1,000 rows silently offering only the first
1,000, and rejecting a pick past the cap) is untested, and the preview
deliberately applies no cap at all.

Class constraints in tables, kanban and the ontology editor
(`planning/class-constraints-and-forms.md`, step 2): `getEffectiveConstraint` /
`setClassConstraint` are unit-tested in `browser/lib/src/effective-constraint.test.ts`
(merge across classes, per-keyword fallback to `allowsOnly` / `classtype` /
`min` / `max`, edit semantics). `createSelectProperty.test.ts` pins that a new
select column's options and single pick land in the row class's `constraints`
(not on the Property), that a reused property gets Tags of its own, and the
`constraintsOn: 'property'` mode the form builder still uses. `ontology.spec.ts`
drives linked class, options and instance restrictions through the class card;
`tables.spec.ts` creates and fills a select column. Not covered: editing an
existing select column's options in `EditPropertyDialog` (class save, legacy
dual-write), the number / text range and relation class going from the dialog
to the class map, `useTableColumns` re-reading columns when the class map
changes, `TagPropertyCard`'s class usage rows, and forms bound to a table column
whose options now live only in the class map (see the forms entry below).

Ontology graph position changes (2026-10-30):
`browser/data-browser/src/chunks/GraphViewer/useGraph.test.ts` reproduces the
`positionAbsolute` crash on a position notification before any drag. It covers
layout-only events, keyboard moves, coordinate-less drag stops, batched nodes
and callbacks before a render, final-position precedence, existing positions,
non-finite coordinates and empty batches. `browser/e2e/tests/ontology-graph.spec.ts`
opens an invented checklist ontology, moves a node first with the keyboard and
then by pointer, and checks that its saved position survives reload without errors.

Class constraints in forms (`planning/class-constraints-and-forms.md`, step 3):
`formFieldSettings.test.ts` and `formConstraints.test.ts` pin the limit
keywords, that old names read and are rewritten on edit, that a question can only
tighten its column's constraint (rejected before any write), and the
`describe_form` JSON Schema (class narrowed by the question, `enum` of Tags).
`createFormFromSpec.test.ts` / `formOps.test.ts` pin that a new choice question's
options and single pick land in the data class's constraints and that choice
edits write the class, not the Property. `server/src/forms.rs` tests cover
options from the class `enum` over legacy `allowsOnly`, legacy key renaming,
narrowing, exclusive bounds, `pattern` and row counts in `validate_submission`;
`class_constraints.rs` covers `effective_constraint` / `tighten`. The renderer
checks the same keywords in `validation.test.ts`. `forms.spec.ts` reads option
labels from the class map. Not covered: linking options to another table in the
builder writes the class (no unit test; the e2e links a table), the Rust and TS
narrowing are separate implementations without a shared fixture, a `pattern`
the Rust regex and the JS `RegExp` read differently, and legacy forms whose
Property keeps `allowsOnly` after a row link (the class `enum` is removed but the
Property fallback still lists the old tags in the builder).

Not covered (drafts): the debounce/flush wiring in `useFormDraft` — the
`pagehide` and `visibilitychange` flushes in particular — is only exercised
through the e2e (which waits for the debounced write rather than forcing a
flush); a tab closed mid-keystroke is reasoned about, not pinned. The
`saveDrafts` opt-out is tested at the definition layer but never toggled in
the builder UI, and multi-page draft resume (the stored `pageIndex`) is unit
tested only. The resume dialog is exercised through its buttons; dismissing it
with Escape (which maps to Continue) is not.

Not covered: builder UI for adding/removing conditions (the e2e walks it once as setup, not as its own assertion); page-level (not field-level) branching in e2e (unit fixtures cover it); add/delete-page write ordering in `PageTabBar` (both now `await` the form's `form-pages` save — add before selecting, delete before destroying — but no test pins that ordering).

---

## Files and image previews

| Flow | Where |
|---|---|
| Upload → blob stored → content-addressed download round-trip | `server/src/tests.rs::upload_download_test` |
| `/download/files/{hash}` answers with the File's real mimetype, not `application/octet-stream` | `server/src/tests.rs::upload_download_test` |
| An uploaded SVG actually decodes in the preview (local `blob:` URL **and** the server `downloadURL`) | `browser/e2e/tests/filePicker.spec.ts` ("uploaded SVG renders in the preview") |
| File picker lists files, filters by name, previews text | `browser/e2e/tests/filePicker.spec.ts` |
| Reduced-data mode asks before loading each large file, including after switching files | `browser/e2e/tests/filePicker.spec.ts`, `FilePreview.test.tsx` |
| Size boundaries, supported formats per view, stale responses and failed text previews | `browser/resource-ui/src/views/File/{fileTypeUtils.test.ts,TextPreview.test.tsx}` |
| Upload while offline, then reconnect | `browser/e2e/tests/file-upload-offline.spec.ts`, `browser/lib/tests/upload-offline-reconnect.integration.test.ts` |

Drive-app files: `AppPage/viewFiles.test.ts` checks local-first bytes, the exact
50 MB upload boundary, metadata/local/stream byte limits, connected-node URL
restrictions, credentials/redirect refusal, missing and fallback responses, and
canceling response bodies on session changes before or during a streamed read.
`AppPage/hostStore.test.ts` checks that upload scope is host-selected even when
the frame supplies another parent/app, and refuses unsigned, oversized and
fabricated uploads. `browser/plugin/src/store.test.ts` runs both actual SDK
clients through the shared File/Blob request/reply protocol without direct
network access. `apps.spec.ts` contains the real app upload/read journey; a
matching application/server run remains required for browser acceptance. Unit
and frontend builds alone do not prove opaque-frame structured cloning, local
WASM/OPFS persistence, a real node fallback, or rendered preview screenshots.

Both halves of the SVG row guard the same class of bug and neither implies the
other: a `blob:` URL takes its Content-Type from the `Blob`'s `type`, the
network URL from the response header, and an `<img>` renders SVG only when that
type is exactly `image/svg+xml` (raster formats it will sniff; SVG it never
will). `user_blob_response` also sets `nosniff`, so an `application/octet-stream`
answer breaks *every* image type on the network path, not just SVG.

Not covered: that the network `downloadURL` path is what actually renders once
the local bytes are evicted — the e2e asserts the header directly rather than
clearing the ClientDb and re-rendering. No test pins the `?w=`/`?f=` rendition
route's refusal to process SVG (`is_image_bytes` rejects it); the app avoids
that route for SVG, but nothing enforces that it keeps doing so.
## Private-drive sign-in availability regressions (2026-09-22)

Required outcome: a valid agent secret can open a writable private drive at
its deterministic DID even when no prior content can be recovered. Creating
that root must not be presented as successful recovery of previous content.

`browser/e2e/tests/sign-in-without-data.spec.ts` now requires:

- A fresh account with no recoverable data opens the exact derived home,
  reads it as a Drive, creates a document, and retains its title after reload
  (`@smoke`). This subsumes the old "not another workspace" assertion.
- An unavailable legacy home does not prevent that same writable-home outcome.
- A persisted identity with no home can initialize it on a direct link. The
  fixture seeds only the supported IndexedDB fallback identity record, so it
  does not depend on sign-in first creating the drive.
- An unrelated missing drive stays unreadable; Sync does not claim it is
  cached/offline-ready or known to exist on another device.

The old recovery-roadblock expectation and localStorage-DID-only "place to
write" assertions were removed. The label-only "sync page shows correct
status" test was removed; `sync-devices.spec.ts` retains device rendering,
provider isolation and pairing coverage.

`helpers/syncPresentation.test.ts` rejects an inferred remote copy in the
missing-drive summary. `helpers/driveData.test.ts` covers read failures and
refresh after a cached miss, alongside local/server refresh dispatch. These
boolean-helper tests do not establish why a read failed or where copies exist.
`private-drive-idempotence.test.ts` requires exactly one own-drive list entry
(previously zero passed); the duplicate same-subject test was removed because
`store.private-drive.test.ts` already checks repeated creation and identity.

The browser now recovers first, then initializes only the signed-in identity’s
derived home with an optional device/backup nudge. `openPrivateHome.test.ts`
covers existing/recovered data preservation, foreign subjects, concurrent
requests, recovery failure and identity switches. Mounted onboarding tests
cover the nonblocking own-home path and the foreign-workspace recovery gate.
Existing genesis, migration, sign-out/content preservation and successful
Vault restoration tests remain. The E2E fixture installs the commit watcher
so document persistence is checked for both HTTP and WebSocket saves.

Still missing: late failed reads invalidating a newly initialized home;
reconciliation preserving both old content and new fallback work; integrated
sign-in variants for empty Vault, failed restore, read timeout, offline nodes
and blocked local storage. Vault helper tests cover several return values,
but do not prove sign-in's next action. The real Vault E2E skips without its
control plane. Same-subject library tests are not persistence evidence, and
a second browser using the same populated server is not an unavailable-data
scenario.

Validation for this coverage change: 14 library tests passed; 14 presentation/
availability tests passed and the new missing-drive-summary assertion failed
on the unsupported "device that has it" claim. All four Chromium regressions
failed against the current app: both sign-in cases stayed at recovery, the
persisted-session home remained unreadable, and Sync displayed both false
claims. Document creation/reload assertions are downstream of these failures
and are not yet validated by this run. The smoke listing includes the new
no-data sign-in acceptance test. Focused lint/format checks passed. App and
E2E typechecks report errors in unchanged files (including RTE CommandsExtension,
AI, plugin, right-panel and website tests), not the edited coverage files.

## Mac app account handoff

`helpers/onboardingStorage.test.ts` covers the browser OPFS readiness check and
the Tauri embedded-node `/server` and WebSocket readiness checks.
`helpers/managed/reconcile.test.ts` protects an unreadable local identity from
being treated as disposable. Managed API and device-link tests cover bearer
requests without cookies from a native WebView. `lib/src/native-offline-writes.test.ts`
checks that native saves fail visibly when the embedded node is disconnected,
rather than reporting an OPFS-only offline save. The browser
`native-account-restore.spec.ts` covers the fresh native sign-in and recovery
entry, and `vault-backup-restore.spec.ts` checks Vault restore against a real
S3-compatible store when the acceptance services are available.

The packaged Mac app was launched and its embedded `/server` returned
`internal:/server`. Its welcome, sign-in, and account creation entry screens
were visually checked with their production styling; the native WebView had
previously held entry animations at opacity zero while unfocused. A full
account-first and Mac-first transfer
with a fresh macOS test user, Vault canary, relaunch, and cross-device edit is
still a manual acceptance check. See `desktop/ACCOUNT_ACCEPTANCE.md` for the
isolated service setup and exact journeys. Browser E2E and an ad-hoc signed
package do not establish production passkey, Developer ID, or update behavior.

## Rust build alignment

`scripts/test_rust_alignment.py` tests matching pairs, compiler/workflow pin drift,
development profile drift, transitive Loro versions, missing shared crates, extra
cryptography prereleases, and allowed unrelated dependency differences. Run
`python3 -m unittest discover -s scripts -p test_rust_alignment.py -v`.
The Rust build policy workflow runs these checks; downstream CI checks both
repositories and rejects dependency lockfile drift before builds.

## Mobile AI chat (#1591)

`browser/e2e/tests/ai-mobile.spec.ts` checks full-width phone layout and message bodies, long titles keeping the header menu on-screen, the chat resource menu targeting the saved conversation and opening its full-page view, a composer that fits above a simulated keyboard inset, options and token visibility, closing the panel, desktop composer bounds, and model selection with focus returning to the editor. A long-response regression reproduces the final sentence being clipped after keyboard resize, verifies bottom-following and the small gap above the composer, and preserves reading position when scrolled up. AI responses are mocked; a physical mobile keyboard is not exercised.

AI credit display: `helpers/managed/ai.test.ts` verifies usage notification when the SDK cancels a hosted stream; `components/AI/useHostedAI.test.tsx` verifies the immediate refresh and one delayed settlement refresh without ongoing polling. `HostedAICredits.test.tsx` covers fractional monthly and purchased balances and offers the purchase link only in a hosted distribution when SaaS reports checkout available. `ai-mobile.spec.ts` verifies the balance stays hidden until AI Chat options opens, refreshes from the account API, and does not offer checkout in a FOSS build. These use mocked account/provider responses and do not verify live billing or the chat error purchase action.

Recovery read fan-out: `recovery-fetch.test.ts` verifies concurrent reads share
one in-flight request per API/account, settled responses are not cached, failures
can be retried, and signed-out callers make no request. The SaaS legacy recovery
upgrade journey passes with the production per-account request limit.

## AI chat folder identity and discovery

`agent.test.ts` covers independent devices deriving the same valid folder certificate, separation by drive/account, and refusal to derive an identity using a nondeterministic signer. `agentStorage.test.ts` checks stable folder IDs survive non-extractable key storage and subsequent keypair updates. `standardLocations.test.ts` covers concurrent calls across stores, reuse without resetting folder metadata, legacy sessions, and refusal to initialize over transport failures or known deletion.

`ai-chat-discovery.spec.ts` checks that the visible sidebar includes chats from duplicate folders and the drive root before and after reload, excludes other drives and non-chat resources, and that two separately signed-in browser contexts create chats using the same folder ID. AI responses are mocked. Physical Safari and an offline two-device reconnect are not covered.

Unreadable workspace summaries: `syncPresentation.test.ts` rejects copy that assumes another device has the data or that local data is protected; the summary reports an unreadable workspace without asserting where its data resides.

## Compact presence and retry pressure (2026-09-22)

`NavBarButton.test.tsx` reproduces the compact navbar hiding span-based presence
triggers and verifies only action labels disappear. `presence-follow.spec.ts`
uses two tabs sharing one stored test identity, checks the avatar at 320px,
opens Follow and verifies subsequent navigation. The updated Chromium test
passed against the local app; cross-network staging presence was not certified.
`sidebar-layout.spec.ts` checks the resource menu stays inside 390px and 320px
viewports, action labels collapse, and the menu opens on tap.

`recovery-fetch.test.ts` verifies 429 cooldowns (Retry-After seconds and a
60-second fallback), retry after expiry, in-flight sharing and fresh successful
reads. `browser-peer-sync.test.ts` verifies increasing per-peer retry delays and
that repeated discovery notifications cannot bypass them. These mitigate retry
pressure; they do not prove the cause of the reported staging slowdown.

The sign-in/profile/sign-out smoke test also requires explicit sign-out to
clear the local identity and land on the welcome screen without an account
settings continuation, both immediately and after reload. The settings guard
must not override an intentional sign-out or device lock.


## Legacy HTTP compatibility

| Behavior | Tests | Scope |
| --- | --- | --- |
| Foreign HTTP parent/drive collections query their own origin despite an empty or partial local cache and disconnected home server | `browser/lib/src/legacy-http-collection.test.ts` | HTTP subjects preserved; unrelated default personal-drive scope omitted; explicit server respected; DID queries remain local-first |
| Pre-DID queries retry without unsupported parameters and filter locally | `browser/lib/src/legacy-http-collection.test.ts` | Preserves drive ancestry and AND filters, sorts before pagination, keeps undated rows; a loaded parent Drive overrides stale default scope |
| Migrated agents authenticate legacy HTTP reads at their original origin | `browser/lib/src/client-legacy-auth.test.ts` | Original HTTP identity, padded standard-base64 key/signature, real Ed25519 verification; other hosts, schemes, ports and lookalikes never receive the legacy identity |
| Public legacy HTTP drive and its children load from a nodeless home | `browser/lib/src/legacy-http-live-check.test.ts` | Opt-in `ATOMIC_LEGACY_LIVE=1`; live atomicdata.dev read verified 2026-09-23. Does not cover private legacy auth or browser sidebar rendering |

## Agent secrets from app.atomic.place (#1649)

`browser/lib/src/agent-secret-1649.test.ts` passes a synthetic secret in the
deployed app's base64 JSON format with an `atomic:agent:` subject through the
same `Agent.fromSecret` parser used by the local welcome form. It verifies
the identity and public key. Browser sign-in and data recovery are separate
flows.

## Hidden-tab liveness and presence after reconnect (#1800)

`browser/lib/src/liveness.test.ts` replays the WS liveness timer at a hidden
tab's once-a-minute cadence and checks that a socket whose probes are answered
is never closed, while a dead one still closes one tick after its probe times
out. It does not drive a real browser's throttling.
`server/tests/it/drive_presence.rs`
(`presence_sent_right_after_subscribe_is_delivered`) sends a presence update
right behind `PRESENCE_SUBSCRIBE`, as every reconnect does, and checks it
reaches the other subscriber without a retry, and that an update held for a
refused subscribe is dropped.

## Onboarding audit regressions

- `websockets.test.ts`: missing and unauthorized drives cannot SUB or automatically
  reconcile via a legacy DID when the read error is cached under its canonical ID.
- `helpers/readableDrive.test.ts`: explicit portal selection waits for a readable
  resource and discards results after navigation or identity changes.
- `helpers/managed/vaultAutoBackup.test.ts`: a confirmed missing canonical drive
  stays unhosted after recovery through its legacy alias; transport failures
  do not change routing.
- `helpers/managed/readCache.test.ts`: short metadata read sharing, expiry,
  independent response bodies, provider/token isolation, mutation invalidation,
  cancellation/cache-control bypass, and retryable error/anonymous responses.
- `oxc-react-compiler.test.ts`: the full app must avoid internal compiler invariants,
  including identity creation and the connect-device polling loop.
- The paired SaaS `portal/e2e/onboarding.spec.ts` closes the original context,
  downloads the vault into a fresh browser, verifies the saved document and
  profile, requires a clean console, and budgets metadata reads after reload.

## Flutter account package (draft)

`packages/atomic_sync_ui/test/account_test.dart` covers device approval, provider
origin binding, redirect refusal, account/backup mismatch, authenticated discovery,
AES-GCM envelope compatibility with an independently generated Node fixture,
tamper rejection, and closing during a pending request. Atomic Audio additionally
checks isolated native identity installation and actual bidirectional iroh/Loro
with BLAKE3 files introduced after pairing. Production account approval, Vault
transport and recovery on a physical device are not covered by these tests.

## Slots (`planning/slot-ids.md`)

IDs, seed peers and the bytes of a seed are fixed in
`lib/tests/fixtures/slots.json`, read by `slot::tests` in `lib/src/slot.rs` and
`browser/lib/src/slot.test.ts`, with a merge of one slot made by each language.
`lib/src/slot_tests.rs` covers rights, repeat genesis, deletion and re-creation,
what an outsider can learn, and two devices or agents meeting at a server or in
a reconcile. `e2e_a_slot_made_on_both_peers_merges` does it over Iroh, and
`vault::multi_device_tests` through the Vault in both lane orders.
`slot-ensure.test.ts` covers `ensureSlot` and the outbox, and
`browser/lib/tests/slot.integration.test.ts` two offline devices with the real
WASM database and a real server.

What the app makes with them has its keys and seeds in
`lib/tests/fixtures/standard-slots.json`, read by `standard_slots::tests` and
`standard-slots.test.ts`. Two devices that both make and use each of them, with
minting on (one) and off (two): `lib/src/host/standard_slot_tests.rs` (also
through a server, with two agents, and with only append rights),
`standard-slots.devices.test.ts` (every location, the task table, app tables) and
`newTask.devices.test.ts` in table-page (quick add, and waiting for a row class
that has not arrived). The task table that each language made is a fixture
(`task-table-by-rust.json`, `task-table-by-ts.json`) that the other one merges.
`browser/e2e/tests/standard-slots.spec.ts` adds a first task and a first AI chat
in two offline browsers, on a hosted and an unhosted drive; for the unhosted
drive the test carries the updates over itself. Not covered: the Flutter app,
browser to browser sync over WebRTC, and MCP's App identities folder in Rust.

## Lenses (`docs/src/schema/lenses.md`)

Both implementations run the cases in `lib/tests/fixtures/lenses.json`
(rename, wrap and head, enum map, string to integer with an unparseable value,
both properties present, no chaining): `lens::tests::shared_fixture` (JSON and
propvals paths) in `lib/src/lens.rs`, and `browser/lib/src/lens.test.ts`. Lens
ID vectors are asserted on both sides. Store level: `db::test::lenses` covers
derived values on read and in the value index (backfill when the Lens arrives,
an edit of the old property, a real value winning, index rebuild from stored Lens
resources), the `parent` authority check, ID mismatch and identity
immutability; `lens.test.ts` covers `ensureLens`, activation, and
re-materializing a loaded resource when a Lens arrives.

`lens_values_are_indexed_for_synced_resources` imports a Lens and its target
row in the same engine `SYNC_PUSH`, checking activation, backfill and the value
index under a timeout. It exercises releasing the batch's subject guards before
lens activation reacquires a target's guard.

Lenses cannot derive rights or hierarchy properties. The list is in the shared
fixture (`notDerivable`), and both sides check it against their own. Store
level: the commit is refused, a Lens stored without a commit stays inactive
(checked through `check_read` and `check_write`, on the resource and on a
child), and opening a store refreshes rows such a lens left behind. That row
check (`lib/src/db/row_rights.rs`): opening does not wait for it, a store
without such a lens never runs it, it resumes after an interruption, a failing
row is retried alone, a row without a document stays as it is, an old key keeps
its row, and it lets go of a dropped store. The browser worker's slices between
requests are tested against a mocked `ClientDb`
(`client-db.worker.migration.test.ts`). Not covered: the check in a real
browser, and in the Flutter web build, which does not run it.

Not covered: lens application over a real Iroh or WebSocket connection, a
browser reload with lenses loaded through
`loadLenses`, and the data-browser flows that mint a lens (datatype change,
form question shortname) end to end.

## Optional account sign-in after local identity unlock

`helpers/managed/agentSession.test.ts` checks that a local identity can unlock
without an account, avoids a redundant account read after that result, and
retains linked-account sign-in. Paired SaaS HTTP tests verify the optional
lookup returns a normal signed-out result only after a valid signature; explicit
unlinked sign-in remains 404 and tampered signatures remain 401.
`signout-signin-data.spec.ts` verifies content and the same encrypted database
key survive sign-out/sign-in with strict browser console checks enabled.

Paired SaaS `hosted-recovery-live.spec.ts` opts into isolated nodes and mock
billing. It onboards a fresh account, uploads its browser-only drive to a
managed node, reads a saved child directly over HTTP, queues an edit with WS
disconnected, reconnects, then signs in on a fresh browser and verifies the
edited child after reload. It does not certify real billing or a full network
partition.

Host ABI, first slice (2026-10-14, `planning/host-abi.md` step 1): `server/src/plugins/host_abi/tests.rs` runs real components (`plugin-examples/host-abi-counter` and `-caller`, prebuilt into `testdata/host-abi/` by `scripts/build-host-abi-fixtures.sh`) through real Installations and Releases in a temporary store. `bump_twice_calls_the_counter_twice_through_the_host` calls `bump-twice`, which calls the counter twice through `calls.call`, and checks the count is 2 although only the counter app (not the caller app) has write rights on the resource. Negative cases: a counter without write rights gets `proposed` and nothing is written (also when called by another app, which never lends its rights); the caller's missing rights give `refused`; an Installation or Release cannot be changed through `apply`; an undeclared interface or function is `not-found`; arguments failing the `inputSchema` are refused before the app runs; calls nest at most 8 deep; a paused Installation stops answering; reads need both the caller and the app's agent; `query` filters, pages with a cursor and reports `complete`; `events` are pulled and acknowledged; `net.fetch` refuses undeclared operations, external writes and private addresses. `handlers/host_call_test.rs` covers `POST /host/call`: the owner's call runs, an unsigned one gets 401, an agent without rights gets 403, bad arguments 400, an unknown interface 404; `GET /host/exports` lists the exports for a signed reader of the drive and refuses an unsigned caller or a stranger. `manifest.rs` `export_tests` cover `exports` in the manifest. Not covered: `net.fetch` reaching a real host (the egress guard refuses loopback), the browser or MCP calling `/host/call`, `search`/`undo` (unsupported), events fed by commits, triggers or cron, a component that traps or runs out of fuel, and publishing a `sandboxed-app` through `/plugin-release-package`.

Server modules (2026-10-16, class extenders on the host ABI): `server/src/plugins/host_abi/module_tests.rs` installs `plugin-examples/host-abi-module` (prebuilt into `testdata/host-abi/module.wasm`) through the zip install path and checks that a `before-commit` hook refuses a create and an update (a warning does not), that `on-get` extends what a reader gets without storing it, that a module's `calls` reach an app export through the node's registry (and are `forbidden` without write on the drive, or without `uses`), and that the module reads and writes only as far as its Installation's agent may: without `full-drive-access` the read is `forbidden` and the write `proposed` with nothing stored, with it the read is `ok` and the write is `committed` and signed by the module's agent. `browser/e2e/tests/fixtures/test-plugin.zip` (rebuilt for the new world, see `plugin-examples/test-plugin/README.md`) still drives the install tests in `plugin.rs` and `plugin_release_test.rs` and the Playwright `plugin.spec.ts`. Not covered: `after-commit` and a module's own commits not re-triggering it, `net.fetch` of a `write` operation from a module, a global module (the operator's folder) and the `storage` folder, a hook that traps or runs out of fuel, and the Playwright suite against the rebuilt zip (not run here).

Installation scopes (2026-10-16, host ABI step 2): `server/src/plugins/host_abi/tests.rs` (`a_read_scope_limits_reads_to_its_subtree`, `a_write_scope_limits_writes_to_its_subtree`, `a_call_scope_limits_the_interfaces_an_app_may_call`, `a_scope_must_name_something_that_exists`) installs the counter and caller apps with `readScope` / `writeScope` / `callScope` and checks that activation puts the agent on the subtree, that reads and writes inside it work and outside it are `forbidden` / `proposed` even when the agent was shared the outside resource by hand, that queries drop out-of-scope rows, and that a scope naming a missing resource refuses the Installation before anything is installed. `installation.rs` unit-tests `Scopes::of` (`full-drive-access` is the drive, nothing set limits nothing). Not covered: a scope outside the drive or one the installer may not write (needs a second drive and a second signer), a module or run plugin under a scope (same `Grant`, no own test), class scopes (not built), a shrinking scope, and the data browser's install dialog.

## Agent page

`browser/e2e/tests/agent-page.spec.ts` (full suite, not `@smoke`) opens another agent's page: the conversation started from its Send message button is listed, a private note typed there survives a reload and is not on the other agent's own page, and a resource that agent created in a shared folder shows under Created (as a resource row), and favoriting the agent from its page menu lists it in the sidebar Favorites. Your own agent page has no messages and no notes. `hasMember` is unit tested in `conversations.test.ts`. Not covered: the Created list is by creator, not by last editor (no index of who edited what, see `planning/auditability-loro-history.md` "Secondary indexes"), and the note's `PlainText` also shows in the private drive's resource list.

Sync probe hash cache: Rust unit tests in `lib/src/db/write_log.rs` check that an unchanged drive is served from the cache (hit counter) and equals a cold computation, and that an edit, a new child, a move out of and into the drive, a ring overflow, `clear_tree` and a committed batch each force a recompute, while a write in another drive and an uncommitted batch do not. Agents keep separate entries (Public and a stranger still get an error after the owner is cached). Not covered: a change to a `drive`-stamp resource outside the drive, and the HTTP-URL drive path (never cached).

Moves between drives: `derive_drive_tests::what_is_below_a_moved_resource_leaves_the_old_drive` in `lib/src/commit.rs` moves a folder and checks reading, new children, later edits and peer pushes for everything below it, with and without rights checks.

`lib/src/sync/engine.rs` tests that a missing blob is requested once even if the client is ahead. They check that the pull and removal lists match their metadata keys for both canonical and legacy identifiers.

## Batched SYNC_PUSH persistence

Search body extraction: `body_text_reuses_live_state_and_preserves_snapshot_fallback`
checks loaded and snapshot-only state, live edits ahead of the saved snapshot,
properties-only legacy docs, corrupt fallback bytes and empty resources.
`body_text_preserves_prosemirror_precedence_in_loaded_state` checks rich-text
precedence over the legacy body container. The ignored
`measure_body_text_state_reuse` compares extraction with the previous
export/reload path; it is a microbenchmark, not an initial-sync latency claim.
`lib/benches/sync_import_bench.rs` exercises the full native reconcile/import
pipeline with signed envelopes and a file-backed receiver, through LAST flush
and complete title/body searches. After timing it checks projections, document
state, version vectors, history metadata and envelope equality against the
sender, then repeats validation after reopening. It excludes network/TLS and
browser/OPFS; a normal reopen does not establish crash durability. See the
adjacent benchmark notes and per-run measurements for the comparison limits.

`db::test::sync_push_batches_local_ids_and_flushes_only_at_last` uses a counting
KV adapter to verify that localId resources share one projection transaction,
non-final chunks do not flush, and LAST flushes once. The test-only copy fails
on the pre-batch implementation (two unexpected per-resource flushes).
`sync_push_last_reports_a_durable_flush_failure_even_when_empty` injects a flush
failure and asserts rejection. `sync_push_staged_parent_accepts_an_unstamped_childs_second_delta`
checks a parent and repeated child arriving in the same batch. Existing sync
admission and envelope-retention tests cover rejected snapshots and envelope
subject/signature checks; the offline-duplicate identity test covers preserving
replica duplicates while rejecting a newly authored duplicate.
`sync_push_merges_independent_same_subject_deltas_and_keeps_history` merges two
independent updates onto staged state and verifies the stored replayable
snapshot. The watched scoped/sorted query regression adds its later 17 rows as
one replica batch; the public bulk helper's counting test checks that its
localId durability contract still uses one flush.

Manual acceptance measurements and their limits are recorded in PR #2361.
The private-dataset harness is kept outside the repository; it is not a CI
speed assertion. Crash durability is covered by the abort test above.

An app whose key is gone (2026-12-24): `missingAppKey.test.ts` covers an app made in a
drive without a server, once a server hosts it: a new key at the first refused write
and one retry, one key for writes at the same time, losing to another device, and
nothing for a reader, a packaged app or a revoked key. `plugin-app.test.ts` checks which
earlier identities it replaces. The server's answers are faked there. The whole route
(guest, Student starter, `promoteLocalDrive`, an answer, reload) was run by hand on a
real build and is not in CI.

An app that opens before the server has it (2026-12-24): `outbox-client-db.test.ts`
(lib) makes one while every commit hangs, reads it back in a second tab, and checks the
order of delivery, that the key comes last, and a refusal. `missingAppKey.test.ts` covers
writes waiting for that one key, a reload halfway and the message for a refusal. A slow
server (4 s each way), a reload halfway and a faked refusal were run by hand in a real
browser and are not in CI.

App identity handover recovery (2026-10-30):
`browser/data-browser/src/chunks/AppPage/appKeyHandover.test.ts` reproduces a
failed key handover losing its only copy, then covers an encrypted browser-local
queue, retry after reload and resource sync, account/node/lock isolation,
authenticated metadata, older-node compatibility, cancellation after revocation
or replacement, failed requests, and the successful recovery notification.
Since 2026-12-27 the key is kept from before the app names it: the same file covers
a reload between those rights and the handover, and that a key without its rights is
not sent. `missingAppKey.test.ts` covers a server that knows the app's identity but not
its key: this device sends the key it kept, and without one it makes and revokes nothing.
That holds for a write and for letting the app change a table, which then shows the
server's reason; `app_endpoints_test.rs` covers `knownAgent` in the server's answer.
A key of an app that is gone is dropped, one of an app that could not be read is kept.
`plugin-app.test.ts` covers that `createApp` and `createAppShell` give the key away first,
`instantiate.test.ts` and `useAtomicTools.appSource.test.tsx` that templates and the
assistant keep it.

A drive with an app that moves from a device to a server (2026-12-27):
`browser/lib/tests/unhosted-app-hosted.integration.test.ts` copies it to a real server,
although that never takes the profile of the app's agent, and gives the app a key and a
first write there. It also checks that a missing ordinary item still stops the move;
`unhosted-drive.test.ts` does so for more kinds, the person's own profile included.
`apps.spec.ts` does the move with the button on the Sync page, then lets the app save a
row on the server and reloads.
`websockets.test.ts` covers that a sync does not send another agent's profile to a server
that has none of it, and still sends a newer one to a server that has it.
`server/src/handlers/app_endpoints_test.rs` checks the initialization-only protocol
against a real store: first handover, an idempotent retry after a lost response,
replacement refusal and a revoked key staying revoked. The existing
`localDbKey.test.ts` checks the local cache key's wrapping primitive.
`browser/e2e/tests/apps.spec.ts` blocks the handover POST, reloads the page,
then unblocks it and verifies automatic frame recovery and a persisted app write.
Existing installs whose secret was already discarded require reinstalling;
this does not rotate an app identity or repair provider delegations. New online
installations still work with older nodes; automatic replay requires a node
that advertises the initialization-only protocol.

Table format extraction (#2539): `browser/table/src/schema/PropertyChoiceField.test.tsx`
checks controlled radio selection; `browser/table/src/chunks/TablePage/EditorCells/FloatCell.test.tsx`
checks decimal, exponent and comma input commit without truncation or writes while typing.
`browser/data-browser/src/chunks/TablePage/PropertyForm/NumberPropertyForm.test.tsx`
uses real Atomic Resources to preserve number-draft initialization without saving and
text-format changes with the clean host's explicit save. These are compatibility
checks for code moves, not new schema-validation or persistence semantics.
### Create-button field extraction

- `browser/table/src/QuickAddFields.test.tsx` preserves the existing flat draft, numeric conversion, single-preset behavior and input identity.
- `browser/data-browser/src/chunks/TablePage/quickAdd.test.ts` retains stored-spec parsing and completeness coverage; host dialog/save lifecycle stays unchanged.

Rust and browser tests cover issuer-signed invitation origins (including `atomic.localhost`), peer refusal for limited tokens, and the server's acceptance ledger. The Iroh invite integration test completes a device challenge before a peer receives the invitation.

Rust and TypeScript protocol tests cover the 100-entry SYNC_PUSH boundary and incomplete frames. Rust tests reject every truncated prefix of an enveloped SYNC_PUSH and a GET_MANY_RESULT. Sync engine tests cover reversed parent chains and repeated subject deltas. Plugin archive tests check expanded sizes and ordinary package reads. Flutter sign-in link tests cover accepting the verified account, declining it, and a concurrent local account change.

My tasks. `my-tasks.spec.ts` exercises the left checkbox with a mouse and
keyboard, search across statuses, switching back to the original filter,
opening the project, setting and removing a deadline and moving the shared
due date forward twice. A snoozed task stays visible in Open after a reload.
It also checks focus after one click on an empty task body,
types with the keyboard and verifies the saved text after a reload. Filling
the editor through a locator would give it focus and mask a regression.
The checkbox tests verify hover feedback, a checked state during the exit
animation and the reduced motion path. `IssueRow.test.tsx` covers repeated
clicks during completion, read-only rows and ordinary issues.
`TaskMenu.test.tsx` covers the entries of a row's menu, `useActionContext.test.tsx`
trashing and restoring in the task's own drive, and `my-tasks.spec.ts` opening
it by keyboard and right-click, the Trash of another unhosted drive, marking
done and the single line on a phone. Not covered: a touch long press.
This drive or All drives, also in the sidebar: `useTaskScope.test.ts` covers the
default, the saved choice and its use in the panel at once, `my-tasks.spec.ts`
the panel next to the page on unhosted drives, and `my_tasks_section_test.dart`
(atomic_chat) the app's Home. Not covered: the call from a real web view.
`useTaskSearch.test.ts` covers assigned messages and checklist lines, project
names and skipping source reads for empty queries. `TaskSchedule.test.tsx`
covers future and overdue dates, calendar boundaries and daylight saving.
`useToday.test.ts` checks local midnight and returning after sleep.

Subtasks. The round rules have the same cases in `task-routines.test.ts` and
`host::tasks::routines`; `useAssignedTasks.test.ts` covers hiding them with a
closed parent, `done.test.ts` stamping a stale tick again, `Subtasks.test.tsx`
the list component, and `host::tasks` the output, creation, ticking,
`check_off`, snoozing and skipping one of yours. `my_tasks_section_test.dart`
covers the phone's count and its touch target. `subtasks.spec.ts` runs on an unhosted drive: adding with Enter,
reordering by keyboard and mouse, the count on the board, the own row, unfolding
in My tasks, its place on a phone's line, closing and reopening the task, trash and deletion; and a weekly
task whose subtasks open again in the next week (by ageing the stored data).
Not covered in a browser: a read-only visitor, touch dragging and the count in
the table grid.

Reassign suggestions. `recentPeople.test.ts` checks the five-person limit,
per-account and per-drive history, one-to-one conversations, former members,
aliases and co-assignees. `my-tasks.spec.ts` selects a suggested writer by
name, checks the notification, switches drives and verifies the suggestion
follows the task in All drives. It also exercises
cancellation, arrow keys and a drive with nobody else in it.

Notification tests in `lib/src/notify/tests.rs` cover direct and inherited grants, changes after queueing, independently shared unread items, and the delivery channels. Mentions (`mention` kind): the same file covers a comment mention reaching the mentioned agent once (an edit without a new mention is quiet, a new one tells only the one it adds), own and muted mentions, a mention of someone who cannot read the thread, an Inbox made in the private drive of someone who had none, a mention right after the drive was shared, and the markup parser. `chatMention.test.ts` covers a re-picked mention storing the last pick, `mentionSearch.test.ts` people ranked before documents, `CommandList.test.tsx` (resource-ui) the highlight staying on its item when later results arrive. Playwright: `mention-notification.spec.ts` (the owner mentions an invited member in a comment; the member gets the server notification and opens the thread from it). Not covered: mentions in documents (no notification is sent for those), push or mail for a mention. Assigned comments (`assigned` kind through a comment's task resource): `notify/tests.rs` covers the notification being about the commented item with the entry as source and the message as body, no second mention when the entry gets its `task` link, and taking a comment yourself being quiet; `commentTask.test.ts` the task resource and entry link, `inbox.test.ts` opening the comments for it; Playwright `comment-assign.spec.ts` (the owner assigns a comment to an invited member, who finds it in My tasks, gets the notification, opens the comment from it and marks it done). Not covered: Assign to me on a comment by a member without write rights (the menu hides it). The native client helper tests cover the exact private push origin, including port matching. Server-side push requests use the filtered DNS resolver and disable redirects and proxies.

TablePage stack integration (#2666, #2672, #2673): `useTableView.debounce.test.tsx` now carries a rejected initial table-link save through another rejected retry and a successful later edit, without creating a second View; it also checks queued links and late failures after moving to another view/table. `browser/e2e/tests/tablepage-2673-review.spec.ts` exercises first-view filter persistence after reload, unchecked column deletion retaining the Property and row data, inferred timer Duration predicates shared by the table and dashboard, and preserving a saved date format until an explicit replacement. The review cases attach actual desktop/mobile PNGs to the browser report. They require a matching app/server build; static inventory and TypeScript checks alone are not browser acceptance.

Autonomous warm-worker regressions (`ci-fanout-cloud.test.py` and
`ci-fanout-warm.test.py`) cover separate controller/worker regions, all three
clone prices, explicit snapshot companions/pinned Dagger, actual producer-ledger
to independent-reaper compatibility, lost API responses, foreign attachments,
retained/source storage protection, bootstrap failure and expired deadlines.
Generated SSH collectors/shell setup are checked and verify pre-Docker nonempty
cache state plus mounted Docker/engine provenance without claiming cache hits.
These fixtures are not real-cloud warm-run acceptance.


Browser route lifecycle: `pnpm --filter @tomic/e2e test:route-lifecycle` runs a
controlled real-HTTP/headless Chromium regression without building the app. It
reproduces both an unowned route callback ending with the test and a live app
request escaping after its service mock is removed. A second unsafe control
shows why navigating away before active HTTP work completes hides a real 500.
Production fixtures keep page/context/extra-owned-context mocks through callback
and response completion, cache original-page failure evidence, then quiesce the
pages before removing routes. Positive controls cover held callbacks, completed
pass-through callbacks with pending responses, and route ordering, `times` and
removal by original handler. Genuine socket and partial-body failures, callback
exceptions and HTTP 500 browser diagnostics must remain failures, with original URL/load-state
evidence. This explicit browser regression needs the pinned Playwright Chromium
install; it is separate from the Node-only script unit suite and is not full-app
browser acceptance. `get-started.spec.ts` separately waits for the second
device's target drive heading before selecting it, verifies its drive subject,
and then checks that the saved folded-panel state was restored.
Global browser-export failures are covered separately from ordinary test failures:
runner/controller regressions use the observed 129-pass, one intentional-skip,
one blocked-case report. Verified global exports let unrelated checks and shards
finish while preserving aggregate failure and explicit unrun identities; such
shards never retry. Receipt/source/transport/malformed-export/deadline failures
still abort. Coverage is recomputed from raw reports at the full-union barrier,
and merged errors retain every shard's provenance.
Warm startup observations are preserved before validation, with per-field
diagnostics and strict evidence-path filtering when restoration is rejected.

Nov27 focused native validation of the seven affected/current regression journeys:
7/7 passed, then 35/35 passed across five repetitions with four workers and no
retries, skips, or global errors. This is targeted evidence, not a full CI result;
the isolated upstream Actix HTTP408 patch is not yet an Atomic dependency.

Catalog response compatibility (#2419): `pluginListings.test.ts` exercises both
legacy arrays and `{ entries, hostFeatures }` envelopes, unchanged row/search
normalization, empty catalogs, ignored host metadata and malformed top-level
responses. `integration-store-install.spec.ts` contains strict-diagnostic browser
journeys for searching and reviewing either format and keeping Apps usable after
an invalid response. These browser journeys still require matching-build CI.
The moved `table-page/src/TablePage/TableCell.test.tsx` fixture supplies edited
column and creation-timestamp metadata locally and rejects every HTTP request;
the real date commit still updates the value and records its creation timestamp.

Cold scratch cleanup: fake-provider regressions delay volume DELETE visibility
and simulate a lost response after independent reaper deletion. Terminal
`finished_at` publication waits for the storage cleanup hook and strict provider
absence; additional observation retries and sleeps use a 30-second window within the
original deadline plus existing cleanup reserve; individual provider calls keep
their existing timeouts. Foreign storage, malformed ownership and exhausted
cleanup windows remain failures. Genuine DELETE and account identity errors
fail immediately, including when another reaper independently removes the disk;
only lost DELETE timeouts can recover after strict absence verification. These
controls do not claim a new live DO acceptance run.

Drive-app host conveniences (#2737): `appLaunchInfo.test.ts` checks that launch
capture fields belong to the current installed app route, rejects duplicated or
oversized fields, and verifies browser preferences are isolated per installation
and account, can be removed, and preserve accepted state after entry-count,
per-value, total-size and storage-quota failures. `externalLink.test.ts` checks
absolute HTTP(S), resolved internationalized hosts, credential and scheme
refusal, and opener/referrer isolation. `appFrameDocument.test.ts` checks that
bundled data audio retains network and opaque-frame restrictions; the server's
`plugin_ui` CSP unit test covers the served shell. `apps.spec.ts` exercises host
confirmation/cancellation and restored preferences in a real iframe. The new
browser case and server test have not been rerun on this readiness commit;
exact-commit browser/shared CI acceptance remains required.

## Confirmed Drive app imports, exports and note links (#2740)

`HostUI/publicDocument.test.ts` checks that the exact fragment-free POST body is
signed for the configured node, local-only sessions never fetch, account/node
changes while signing reject before sending, frame replacement while signing
prevents fetching, account changes while reading the response reject it, and server errors or malformed replies reach the
app as errors. `appLaunchInfo.test.ts` checks own-app routing, duplicate subjects
and note parameters, length limits and note values containing URL syntax.
`browser/plugin/src/store.test.ts` runs import, cancellation, Blob export and
note replacement through both SDK clients and the shared request validator.

`HostUI/hostUI.session.test.tsx` drives the real `FrameBridge` generation change
while an import/export consent is open, then clicks the hook's confirmation and
checks that no fetch or download occurs. A real iframe load without any ready
message also cancels these pending asks; fresh requests after load remain usable.
These two new consent operations fail closed on any later iframe load, so an ask
made before the initial load completes may need to be requested again. Ordinary
bridge request lifetimes retain their existing initial-load behavior.
Generated and packaged adapters both
pass the session's active check into the shared host UI; an import rechecks it
after signing and after reading the response.

`apps.spec.ts` covers import/export consent and cancellation, generated download bytes,
and preserves an in-frame marker while changing and clearing a note link. These
browser cases require a matching app/server build; unit tests and TypeScript alone
do not certify the browser flows. The browser import response is stubbed, so that
case does not establish server authentication or external network policy.

`lib/src/client/helpers.rs::public_html_fetch_rejects_nonpublic_and_credentialed_urls`
checks the import-specific URL restrictions; `public_html_fetch_rejects_loopback_dns`
exercises the import client's public-only DNS wiring. `app_document_test.rs`
checks unsigned and body-tampered requests fail authentication and rejects
unknown payload fields (including caller-supplied headers) and oversized URLs.
Existing `ssrf_guard_tests` cover literal IP classification, loopback DNS refusal
and the public-only resolver;
`bounded_body_tests` exercise the shared bounded response reader. Redirect policy,
HTML media type and successful external fetching still need native integration
coverage; live-provider behavior and browser/native end-to-end import are not
certified by the SDK tests.

AI browser-test setup: `browser/e2e/tests/ai-init-scope.spec.ts` runs the real
AI initialization callback with strict browser diagnostics. It verifies all
expected host preferences, an opaque script-enabled iframe that still cannot
read storage or its parent, navigation through blank-page cleanup and back, and
propagation of a controlled storage failure on the actual host. Shared and
spec-specific AI setup callbacks only run in top-level HTTP(S) documents.
Test-specific Local DB, pairing, invitation, view-transition, and cloned-device
initializers follow the same host-only boundary; cloned sessions retain their
existing exact-origin restrictions.

### Browser workspace import boundaries

`browser/resource-ui/scripts/check-boundaries.mjs` follows literal production JavaScript/TypeScript imports under browser workspace package source directories, including undeclared package imports. Its fixture introduces a cycle between the UI and table packages and requires a diagnostic naming the import sites. Framework templates and computed import paths require separate checks. This source-graph check is independent of save behavior.

### Independent storage and UI observers

The paired Loro-only genesis regressions in `lib/src/db/test.rs` construct redb and sled explicitly, retrieve the saved resource by subject, and independently query its name index. A backend label does not prove which constructor was used. Run `cargo test --locked -p atomic_lib --features db-redb,db-sled --lib did_loro_only_commit_`; the workspace server dependency features enable both backends.

The chat-log browser test dismisses a destructive confirmation and reads the original message from the server. The sign-out test checks all three guest-warning actions at 390 × 844, then cancels and verifies the user remains signed in. Existing table/form specs pair suggested names with focus checks. These are behavior and viewport checks, not a full native Flutter or cross-theme visual audit.

Remaining UI checks from the save audit include aligning the two pending-change discard prompts and checking consequences, Escape cancellation and focus return. Account sign-in and completed backup are separate events: hold account linking past its timeout, retry by keyboard, and verify that success waits for the new attempt. For process and transport claims, preserve a second observer: an orderly close or mocked transport cannot substitute for an abrupt-exit/reopen test or a separate peer reading the result.

### Desktop virtual-drive save boundary and recovery

NFS writes first update in-memory staging. A flush writes the blob and File resource through `Resource::save_locally`; a successful final flush establishes a local database write, not an immediate-fsync guarantee or delivery to another device. This is separate from the durable node/outbox path in #2929 (which replaced #2819).

`desktop/src/vfs.rs` covers failed blob writes, retry, graceful reopen, failed unlink, and preservation of staged bytes. Partial writes and nonzero resizes need readable original bytes. Truncate-to-zero and a write covering the complete original file do not need the missing original blob; shorter prefix writes must retain the original tail. Abrupt process loss with bytes still only in staging remains outside these tests.

`VirtualDriveSettings.test.tsx` checks final-flush rejection after unmount: the service retains staged data, Settings refreshes its status and removes the stale mount path, and the user can retry stopping or mount again. The standard workspace gate excludes the Tauri crate; run `cargo test -p atomic-server-tauri --lib vfs::tests` on a desktop toolchain. A standalone harness importing the production VFS module validates its unit tests without establishing OS-level NFS mounting coverage.

### Save receipts and Article creation recovery

`NewArticleDialog.test.tsx` exercises held and rejected saves, repeated submission, preservation of the title, and retry. Identifier-based parents use an SDK-minted child identifier and retain the prepared resource across title edits. For an HTTP parent, changing the title to a different slug creates a draft at the new child subject; an unchanged slug reuses the draft. The shared creation helper retains its queued-save handling.

`browser/e2e/tests/article-creation.spec.ts` creates a child of an identifier-based article, then independently reads its name and parent through signed HTTP. A save receipt, an offline checkpoint, and a server read establish different boundaries; none alone proves replication or process-crash durability.

Cross-client save coverage still has these distinct limits:

| Entry point | Established boundary and remaining check |
| --- | --- |
| Browser SDK and storage worker | `Resource.saveWithReceipt()` distinguishes host/server acceptance, local writes, offline checkpoints and memory. Queued and no-op results carry no persistence acknowledgement. Receipt and offline-persistence tests cover those paths. Fault injection between snapshot/outbox writes and worker flush, followed by reopening both records, remains a separate check. |
| Flutter bridge | The bridge waits for a node save; the push helper can defer delivery. Existing real-server tests independently read the changed description. Offline restart followed by reconnect must be tested separately; the durable native node/outbox changes are reviewed in #2819. |
| HTTP and WebSocket | Both use the server commit handler. An ACK means the commit was applied; ordinary database writes may wait for a later durability flush. Lost-reply replay on both transports followed by an independent read remains a distinct check. |

The audit behind this coverage was performed on `b9e16447a`; it is coverage history, not a claim that every remaining scenario has now run.

Meeting transcripts (December 2026, `planning/meetings.md`): `views/Meeting/meetingTranscript.test.ts` checks that lines go into one `MeetingTranscript` child resource (saved empty before the first line so its genesis commit holds none, the oldest reused after, a deleted one skipped) and never the meeting's own document, and that only valid transcript entries are read. `meetingCapture.test.ts` covers splitting both inputs on their own pauses, the 20 s cap, releasing devices on every failure path and the silent/stalled/too-quiet level hints; `meetingListener.test.ts` the bounded queue, retries without paying twice and the recording edges; `generateMinutes.test.ts` excerpts, consent and error codes. Playwright `meeting-listener.spec.ts` runs the real browser audio pipeline on synthetic tones: two inputs, labels, minutes review, the recording banner for a second tab, the transcript absent from the meeting document and chat, no line in the transcript's sent genesis commit, Delete transcript destroying the resource, the extra confirmation on a public meeting, the phone mic path and ending a silent recording. Not covered: real microphones, a second agent recording into the same transcript at once, and rights set on the transcript apart from the meeting.

Queued edits and drive routes (#3134): `browser/lib/src/drive-routing.test.ts`
covers edits that follow a drive to another server, rows of older builds with
and without a drive (profiles included), a drive without a known server, a move
during an offline save (`local-outbox-database.test.ts`), attachments while turning
on server sync (slow, missing, refused) and `SaveQueuedError` for a file that
did not arrive. `store.refused-drive.test.ts` covers a queued delete on a
refused drive, `syncProblem.test.ts` what the Sync page says. `vaultOptIn.test.ts`
covers confirming an older opt-in and keeping an opt-out, `vaultRestore.test.ts` a document with an old
`drive` stamp. Not covered: a move between two real servers.

Cloud Vault from Flutter (December 2026, `planning/flutter-vault-backup.md`): `lib/src/host/vault_backup_tests.rs` runs backup, restore on an empty device (files included), two devices, the web app's own export and import on the other end, another identity or key, a failed and an unrecorded upload, and a copied database. `packages/atomic_sync_flutter/rust/src/api/vault.rs` does a round trip over the bridge's functions on disk. `packages/atomic_sync_ui/test/vault_backup_test.dart` covers the portal's answers, `packages/atomic_sync_flutter/test/vault_backup_test.dart` the service: when it runs, what counts as backed up, retries, sign-out halfway and restore, with a fake portal and a fake native side. Not covered: the Dart service on the real native library, a real portal with storage, and an app the system stops during an upload.

## Unsaved edits, embedded tables and live totals

- Leaving the page with an edit in flight (#2013): `saveBeforeLeaving.test.ts` checks the flush and the prompt, `local-save-persistence.test.ts` when an edit counts as stored. No Playwright spec reloads right after typing.
- Comment drafts (#2009): `ChatRoomView.test.tsx`. Restoring the reply target is not tested.
- A table inside a document (#2097): `TableEditor.keyboard.test.tsx` checks that a focused cell claims clipboard and input events. Not covered: pasting while a kanban card in an embed has focus.
- Pasting into Select columns (#2107): `useHandlePaste.test.tsx`.
- Grouping by a list (#2026): `lib/tests/query_aggregates.rs` and `tableAggregates.test.ts` for its browser twin.
- Live totals and hidden running timers (#2090, #2091): `useLiveOutcomes.test.tsx`, `TimerToolbar.test.tsx` and `timer.spec.ts`.

Cloud Vault in the Flutter app: `packages/atomic_sync_flutter/rust/src/api/vault.rs` reconciles two stores that both have the drive, with an edit, a new resource and a deletion on one side and an unsent edit on the other. `packages/atomic_sync_flutter/test/vault_backup_test.dart` covers the service, `vault_backup_rows_test.dart` its settings rows, and `flutter/test/atomic/vault_backup_host_test.dart` when the app starts and stops it and when files may go. Not covered: a real portal, a real phone, and the native side of `isMetered`.

Building an app with the assistant: `chatWork.test.ts` covers when the person is taken along (not after they navigated, not with following off), which app a new table goes under and the `building-since` renewals of a reply; `placeTable.test.ts` a table under the app, under a given parent, and a repeated request for the same table; `useAppBuilding.test.tsx` the change from building to ready and to stopped. `app-building.spec.ts` runs a scripted Ollama against a drive without a server: create the app and a second table at once, the loading screen, broken code, working code, the full-page chat that moves to the sidebar, a reply that is stopped, and a new version that opens by itself unless somebody is typing in the app (`viewClient.test.js` covers what counts as typing). A real model is not tested.

What a small model keeps writing into an app (round 6 of the live test): `appHabits.test.ts` runs reductions of apps it made with the frame's real client: `.property` on a column, a style that is drawn over, a `pageSize` above 100, a refused write that is caught (in a try and in the automatic check), the names in the form of the check, and a `select` step. `columnsForModel.test.ts` covers that `create_app` answers the shape an app sees. A canvas that is cut off needs layout, so only `app-building.spec.ts` covers it, with the style and the `pageSize` against the real host. Not covered: the same for a board that is no canvas.

The ready-made parts of an app: `appParts.test.ts` runs the frame's real client, the check's store and its form together in jsdom, with `store.ui.list` as the app: add, edit, delete, a date, a select, a relation, only the rows of one parent, a change from elsewhere, another language, and a table outside the app. `NewFormDialog.test.tsx` covers the host's own form for a row (names of columns, options, Cancel leaves the row alone, required, a new file or linked item goes under the row, a refused save leaves the row as it was), `formPlace.test.ts` for what an app may open it, `hostUIRequests.test.ts` that a form begins with no value the person would not see, `appLook.test.ts` that the default look has no weight, `lastPass.test.ts` the note on what was not seen. `appParts.test.ts` also covers `row.text` for each kind of column in two languages, the options and names a select takes, that nobody is asked to read what a row links to, five ways to use `onChange`, and that the buttons of a list count as seen. `unknownColumn.test.ts` runs an app that a local model wrote (`fixtures/seatingPlan.js`) and covers a column looked up in the wrong table, and that `columns` is otherwise an ordinary object. `appReads.test.ts` covers the refusal without a question, on another server too, `subscribeWithin.test.ts` what an app that follows a table is told, and `app-building.spec.ts` a row added, changed and deleted in the page while the app is open, on both kinds of drive, and in another tab on a hosted one. In a drive without a server another tab does not show the changes of this one before it is opened again, in an app or anywhere else. Not covered: the same from another device. `app-building.spec.ts` does it in a real frame with the real form, on a hosted drive and one without a server, a file that is added to a row and is there after a reload included, and compares the computed style of an app with a style of its own to that of one without. Not covered: the form in the WebView of the desktop app, and Safari and Firefox.

Trying out an app (`try_app`): `appTry.test.ts` covers the order of steps, what counts as failed or as unknown, waiting for a text, opening again on the same store, telling a `subscribe` of a change, the time limit, Stop, and the saved rows by name; `checkDriver.test.ts` finding buttons and fields by label, typing, keys, handlers in the HTML that never run, and what cannot be done, also a moment later. `useAtomicTools.tryApp.test.tsx` covers the count of failed tries of the same code. In a real frame, `app-building.spec.ts` saves in two tables and opens again, finds an app that forgets, drags with pointer capture, with drag and drop, and over a canvas, and answers a question of chance against the clock. `checkClock.test.ts` covers the numbers that are the same in every try and the time that can be skipped. `appFrameDocument.test.ts` checks that the client loads before the app. `noServerApp.test.tsx` checks that an app may go full screen on the web and not in the desktop app; going full screen itself is not tested. Not covered: touch events, Safari and Firefox. The same steps on the server (`app try`), also with `store.ui.list` and the form of the host, are in `server/src/mcp/app_tests.rs`; not covered: the same app side by side in a browser and on the server.

`browser/e2e/live/` lets a real model in Ollama build apps (`pnpm test-live-ai`) and is no test: it never runs in `test-e2e` or CI. `MODEL=fake` tries the suite itself, also the case that starts from a table that is there.

What the assistant's table and dashboard tools refuse before anything is made: `tableSpecErrors.test.ts` and `createDashboardFromSpec.test.ts`. A relation column to several rows: `sharedVocabulary.test.ts`.

What the assistant hears about an app (round 4 of the live test): `appCheck.test.ts` opens it empty and with made-up rows (`checkEmptyAndFilled`) and does not blame it for a made-up value, `appTry.test.ts` says when nothing was saved and when not to say so, `failedTries.test.ts` counts a step that keeps failing over edits, and `a_check_opens_an_app_with_rows_in_it_too` in `app_tests.rs` does the first two on the server. `shortenedHistory.test.ts` offers each tool that takes code or text a copied note of the shortened history, as text and as the object it is now.

What goes along with the first message: `firstRequest.test.tsx` keeps the system prompt and the tools under a size, and the start of the prompt the same over time and drives; `briefSchema.test.ts` leaves out what another tool explains without accepting more than before. That a model works as well with the shorter text is only seen in the live suite.

What an app or Installation may do is changed only by a person (`planning/app-table-access.md`): `lib/src/app_rights/applied_tests.rs` covers it on applied commits, per property, set and removed, from the hub and from a peer, deleting and moving, state sent without a commit, the person changing all of it, history from before, passed-on deletions, an agent whose identity was replaced or revoked, the rights on what holds an app or another app (deleting, moving, by state and by invite), an app that cleans up its own data, what that costs in reads, a person who is named as the agent, and a property that is not held here; `app_agent.rs` (`the_row_keeps_its_format`) the stored row, `peer.rs` (`a_live_update_of_an_app_…`) an UPDATE over a live link, applied and parked, `invite.rs` invites (refused outside its own data, accepted in it); `store_host.rs` (`an_installation_does_not_change_what_it_may_do`, `an_installation_does_not_delete_a_folder_with_another_app`) every server path that writes as it, `embed.rs` (`an_installation_on_this_device_…`) the device host, and `a_value_an_app_sends_back_is_not_written` there what is not written, `hostStore.test.ts`, `pluginRPC.test.ts` and `installed.test.ts` the page and packaged views on a drive no server hosts. A Rust test compares the browser's lists. The same file covers who may do what outside an app's own data: `read`, `write` and `append`, set, removed and together with a move, from the hub and from a peer, by commit and by state; something new with and without rights; values sent back; the agent's own resource; the `writeScope`; a parent that is not here; moving something into the app's own data (refused), and every other move, by commit and by state, also where a parent is not here; new data in one push; a commit from before the rule on a node that has it and one that has not; and what it costs in reads. Not covered: a browser test of a real packaged view that tries it, and a node that holds neither the key nor a stored `pluginAgent`, state about rights that waits for its base, and moves between two places outside an app's own data (`planning/app-table-access.md`, "Open"). `outbox.rs` (`a_missing_parent_is_tried_again_once_after_a_sync`), `replicate.rs`, `iroh_e2e.rs` and `save-acknowledgement.test.ts` cover that an edit parked for its parent goes again after a sync.

An app that changes a table of the person (`planning/app-table-access.md`): `tableQuestions.test.ts` covers, on a drive no server hosts and on a hosted one, one question for writes at once, no and asked again at the next opening, refused after taking it back, `apply` with several rows and undo, and what is never asked for: other resources, the table itself, its columns and views, rights, a row moved elsewhere, a table of another drive, an app from a catalog or made by another app; and who hears why instead of a question. It also covers one question for reading and changing, for an app that was seen changing the table, and that an app that only reads is asked nothing more. That the rights, place and origin of an app are changed only by the person is covered per way of writing: `tableQuestions.test.ts`, `pluginRPC.test.ts` (packaged views), `app_endpoints_test.rs` (background runs) and `embed.rs` (a device host). `appTableAccess.test.ts` covers a refused save, and `AppFrameReads.test.tsx` the list of what an app may do while the tables cannot be loaded. Certificates are faked in `tableQuestions.test.ts`. `embed.rs` (`an_app_granted_a_table_changes_its_rows_not_the_table_or_its_views`) and `app_endpoints_test.rs` (`a_grant_on_a_table_is_for_its_rows`) cover the same limit on the device and on the server. `app-building.spec.ts` does no, yes for reading and changing at once, reload, taking back and refused on both kinds of drive. `formPlace.test.ts` checks that a form asks to read first. Not covered end to end: someone else's app, and a drive that gets a server after a yes.

The check of an app the assistant made: `checkBridge.test.ts` runs the app's own store client (`viewClient.js`) against the in-memory store, and covers what is refused and the names `getColumns` knows a column by; `readCheckedApp.test.ts` compares everything that is handed over about the app's tables, so a field that is added has to be added there; `checkDriver.test.ts` pressing buttons (redraws, buttons that go away, the limit), naming those that stayed hidden or disabled, an id that is shown, and styles for classes that no element has (once in a real frame, in `app-building.spec.ts`), with the one class that all or most rules hang on; not on the server, whose page knows no style rules; `appCheck.test.ts` which errors count against the app. `useAtomicTools.appSource.test.tsx` covers the short refs a model copies into its code (`source`, both sides of `edits`), `sourceEdits.test.ts` what must stay as it is. `hostStoreSelect.test.ts` covers what an app hears that writes something else than an option in a select column, for real, that a refused write leaves no row or half a change, and that nothing is stored under a name that is no property, with a server and without; `checkBridge.test.ts` does so in the check. `app-building.spec.ts` has a save button that throws, is fixed with `edits` and then saves for real, a select option included, and that nothing of the check is left. The server's check has `a_check_knows_the_tables_of_the_app_and_not_what_is_in_them` in `server/src/mcp/app_tests.rs`. Not covered: pressing buttons on the server (it does not), and typing into fields (neither does). Rows of a table outside the app are made up: `checkBridge.test.ts` covers a value per datatype and the refusal to write there, `readCheckedApp.test.ts` that only a table named in the code is described and that no row of it is read. `viewClientForms.test.ts` covers `submit` in a form, and `app-building.spec.ts` both in a real frame. Not covered: such a table on a drive with a server.

Who is shown as present: `browser/lib/src/presence.test.ts` (`a session nobody is using`) covers leaving after a minute hidden or five minutes without input, as a second session sees it over the wire, coming back, a reconnect while away, and staying during a meeting. `viewClient.test.js`, `viewProtocol.test.ts` and `hostUI.session.test.tsx` cover that input inside an app's frame counts. Not covered: a real background tab whose timers the browser slows down.
