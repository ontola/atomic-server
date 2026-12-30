# Notifications

Status: **Proposal, 2026-09-28; first server part built 2026-11-20.** Builds
on #1859 (toasts, OS notifications, Inbox in the private drive).

## Built (2026-11-20)

- [x] Server notifier `lib/src/notify.rs`, run by `server/src/notifier.rs`
  every `--notify-interval` seconds (default 30). Reads the event stream of
  every drive that holds something followed, with its own checkpoint.
- [x] `Follow` as a child of the Inbox (not an array on it: one resource per
  follow syncs and merges better), with `followLevel` `everything` /
  `newItems` / `muted`, plus `followClasses` and `followProperties` to narrow
  it. Nearest follow wins. Kinds `created` and `changed`.
- [x] Batching (quiet 10 minutes, at most an hour) and coalescing into the
  unread Notification (`notificationCount`, `changedProperties`).
- [x] `Announcement`: an explicit message to chosen `recipients` about a
  resource, optionally `actionRequired`. Only someone who may write where it is
  can send one.
- [x] Preferences on the Inbox: `notifyEmail`, `emailFrequency` (`instant`,
  `daily`, `off`), `mutedNotificationKinds`, `notifyLanguage`.
- [x] Push: `PushRegistration` children of the Inbox with a `pushEndpoint`;
  the server POSTs JSON there (UnifiedPush / ntfy). No FCM or Web Push
  encryption yet. Device endpoints use public addresses. An operator may configure one private push origin with `--notify-private-push-origin`.
- [x] Mail: no mailer in the server. An embedder installs a sink
  (`notifier::set_sink`); otherwise `--notify-webhook` receives each delivery
  as JSON. Daily digests are computed here.
- [x] Kind `mention` (2026-12-13): a ChatLog entry (comment or chat message)
  that gains an `[@ id="<agent>" ...]` mention tells that agent, follow or
  not, if they can read the message and what it is about. Entries before and
  after the commit are compared, so an edit only tells someone it newly names.
  The Notification is `about` the commented resource (or the chat), its
  `notificationSource` is `<page>#<entry key>`. Muted with `mention` in
  `mutedNotificationKinds`.
- [x] Kind `mention` in documents (2026-12-15): an `@` person in a document
  body (an `atomic-data-resource(-inline)` node whose `subject` is an agent)
  tells that agent the same way. The body before and after the commit is
  compared (`DriveEvent::states`), per mention like comments: someone
  mentioned more often than before is told, wherever the new mention is, so
  a second mention in another section tells them again, and moving or
  editing around one tells nobody; mentions of documents or rows tell
  nobody. The Notification is `about` the document, with the line around the
  new mention (each `@` as its name, at most 280 characters) as body and no
  source of its own (paragraphs have no id), so it opens the document. A
  mention on a checklist item assigned to that person is told only as
  `assigned`; when the item's task is not stored yet (the editor saves the
  document first), the mention waits a minute for it (`Queued::item`) and
  the task's `assigned` drops it for its assignees only. An `assigned` about
  a document item is only delivered when the document is readable too. Cost:
  the body is read only after a commit that wrote a resource node
  (`DriveEvent::resource_nodes`, set from the commit's own ops in
  `with_commit`), not after every keystroke. Not yet: scrolling to the
  mentioned line, and a mention typed in one commit and assigned in a later
  one is told twice (as `mention`, then `assigned`).
- Owner rule: the server only delivers to an Inbox in a drive that exactly one
  agent reads and writes. The destination and every parent or drive granting access must also be private to that agent. So the private drive has to live on (sync to) the
  server; that is the "only Inboxes this server hosts" decision below.
  Mail and push go only to addresses in a private drive: the one derived from
  the agent's key, or an older one they made that their Agent's `personalDrive`
  names. With an Inbox in both, the derived one is used (`InboxDrive`).
- Dart: `Inbox.open` (`packages/atomic_sync`) opens the Inbox of the derived
  drive when the store holds it, else that of the drive the app passes. It
  never copies an address from another Inbox; `Inbox.addressElsewhere` lets
  the app ask the person to enter it again.
- [x] System notifications of the Flutter app (2026-12-26), decided by the
  phone itself from what it has synced, because most private drives are on no
  server and a direct message can only be read on a device.
  `lib/src/host/news.rs` lists what is new (one item per conversation, chat,
  comment and task) and remembers what was told per agent in
  `Tree::PluginMeta`; an event that is in the Inbox too is one item.
  `flutter/lib/atomic/notifications.dart` shows it. `lookForNews()` is the
  one entry point: after a background sync, on a store change while the app is
  in the background, and for a push message. What was there before the first
  look is not told. Of a drive that arrives whole, the tasks and mentions for
  the person are told when they are newer than that look, and its other chat
  lines are not. What is in the Trash is silent.
  - The same look writes the mentions, replies and comments for the person in
    the Inbox (`host/notifications.rs`), as an open web app does and with the
    same `notificationSource`, so one event is one item in every list. Also
    with the app open. Not written: plain chat lines (Messages and the chat
    show those), tasks (My tasks), a muted kind, a line that was on the
    screen, and a mention when the private drive and the drive of the mention
    are on one server, whose notifier writes it. Two devices that look at the
    same moment can both write; readers show one item per source.
  - Android: the lines of a folded group are one button, so the app posts its
    own group summary. A tap opens the page when all are about one, else the
    Notifications, My tasks or Messages list, and takes nothing away.
  - Who assigned a task is read from the change that added the assignee: made
    with the task (then its creator), signed in a kept envelope, or asked from
    `/history-attribution`. A server sync sends no signers and a server keeps
    only the newest one, so it can stay unknown: the task is then told without
    a name. All questions to the server in one look share four seconds.
  - A background run (the periodic task or a push) does nothing while the app
    is in the foreground, and closes only the session it opened itself. The
    host decides both under the lock of the session (`SyncSession::begin_run`
    and `close_run`): an app that signs in, or comes to the foreground, during
    a run keeps its session.
  - Opening a page by hand marks what the Inbox says about it read: the web
    page in the app does it (`MessageNotifier`), and nothing else about news.
  - Not yet: drives on another server than the one signed in to, taking a
    notification away because it was read on another device, `created` and
    `changed` of what someone follows.
- [x] Waking a phone (2026-12-26, server part): `POST` and `DELETE
  /push-devices` (`server/src/push_devices.rs`) keep push endpoints per agent
  in `Tree::PluginMeta`, because most private drives, and so most
  `PushRegistration`s, are on no server. `lib/src/host/wake.rs` decides whose
  phone a commit or a synced state concerns, with the rules of `news.rs`;
  `server/src/wake.rs` sends `{"wake":"sync"}`, at once and then at most once
  per ten seconds per agent.
  - Chat room lines and sealed messages wake the members named in the rights,
    not everyone who may read a public chat. Other chat lines and comments
    wake who is mentioned, answered, or made what is commented on. Tasks wake
    the newly assigned only.
  - A synced state has no signer and does not say what is new. What was made
    in the last 24 hours counts, once per process, so a restart can cause one
    extra wake-up.
  - The notifier wakes phones for mentions in documents and announcements in
    an Inbox it hosts, and does not push to a phone that is woken already.
  - The queue holds 10,000 changes and one host gets 300 requests per minute
    (3000 for the push gateways the server knows: its own, the app's default
    and the configured private one). What is over that is dropped, because a
    phone also looks every 15 minutes.
  - Not yet: trying again when the push service fails (the 15 minute task
    finds it), and mentions in documents for someone whose private drive is on
    no server.
- [x] Kind `access-granted` (2026-12-28): someone added by Atomic ID gets
  "Joep shared Household with you". One mechanism for a private drive on a
  server and in Cloud Vault: the recipient's app asks for it, `notify.rs` does
  nothing.
  - `lib/src/host/shares.rs` decides who is told and keeps a note per agent in
    `Tree::PluginMeta`, off the write path (`server/src/wake.rs`). Signed `GET
    /shared-with-me` lists the notes of the signed-in agent, and checks the
    right again at each request, so no name leaves the server for someone who
    lost access. The notes are server state, not resources.
  - Not told: the one who shares, the maker, someone named on a parent, a
    second right on the same thing, conversations, app agents, public rights
    and accepted invites. Someone who has it in their lists already is skipped
    by their own app.
  - Limits: one note per target in 24 hours, twenty per recipient per day,
    gone after 90 days. A commit that names more than a hundred new
    agents tells nobody. There is no limit per sender yet.
  - The app asks where it asks `/conversations` already, and writes the
    Notification with the granting commit as `notificationSource`. Opening
    that Notification adds the target to `sharedWithMe` and its drive to
    `drives` (`openShared` on the web, `open_notification` in the bridge).
    Marking it read, "mark all as read" and opening the page by hand add
    nothing: a stranger who knows an Atomic ID cannot fill someone's lists.
  - Access taken away: before the app asked, nothing is told. After, the
    Notification stays and opening it adds nothing.
  - Known gaps: the web app cannot read the block list (`host/blocked.rs`),
    so it also tells about shares by blocked people. The Flutter app asks only
    the server it is signed in to. A right that reaches a server through sync
    has no signer and is not told. A crash or full queue right after the share
    loses the note. A drive on no server tells nobody; the Share dialog says so.
  - Open: someone who uses only Cloud Vault and has no server at all does not
    ask anywhere. Asking an atomic.place node is one more address in
    `fetchShares` and `record_shares`; whether to do that is up to the owner.
- Not yet: auto-follows, the client listening to the Inbox instead of
  recording, meeting kinds, server Inbox `append` right (the
  server writes as itself, locally).

## Where #1859 leaves us

Today the recipient's own open app decides what is news. `MessageNotifier`
listens to `ResourceUpdated` for `Message` resources and writes a
`Notification` into the Inbox of the private drive. That has limits that no
client change can remove:

- **Only the open drive notifies.** The WebSocket subscribes to one drive at a
  time (`subscribeToDrive` in `browser/lib/src/websockets.ts`), so a message in
  a team drive never arrives while you are in your private drive.
- **Nothing is recorded while every app is closed**, so the Inbox has gaps and
  push has nothing to send.
- **Several open devices each record the same event**, and dedupe afterwards.
- **Most events worth telling someone about are not messages**: being given
  access, someone accepting your invite, a new row in a table you care about,
  a meeting starting. The app of the person concerned usually never sees them.

So the server should decide who is told what, and deliver it into the
recipient's Inbox. The client keeps showing it: toast, OS notification,
Notifications page.

## Model

### Delivery: the server appends to the Inbox

- The Inbox (`notifications:inbox` on the private drive) gets
  `append: [<server agent>]`, `read` and `write` stay the owner's. This is the
  constrained append-only inbox from
  [`authorization-sync.md`](./authorization-sync.md#constrained-append-only-inbox-first-contact-and-bridges),
  granted to the server rather than the public. Servers that predate this keep
  the client-side recording from #1859 as a fallback.
- A **server notifier** runs as an after-apply hook (the `after_commit` path of
  `ClassExtender` in `lib/src/db.rs`, but for every applied commit rather than
  per class). For each commit it computes recipients and kinds, and creates or
  updates a `Notification` in each recipient's Inbox, signed by the server
  agent.
- The recipient must be able to read the thing the notification is about.
  Rights are checked at delivery time, so a notification never leaks a title
  or excerpt the recipient could not open.
- **Only Inboxes this server hosts** (decided 2026-09-28: skip the rest for
  now). Recipients whose private drive lives elsewhere, or only on their
  device, get nothing from this server; cross-server delivery is the same
  append, sent as a commit to the other server, later.

### Following: who cares about what

Following does not exist yet; this is new. A per-person, private list of what they follow, stored in their own private
drive (a `following` array on the Inbox) and indexed by the server into a
reverse map `resource → followers`. Nothing on the followed resource reveals
who follows it.

Each follow has a level:

| Level | Tells you about |
| --- | --- |
| **Everything** | new children, changes, messages and comments |
| **New items** | new children only (a table's rows, a folder's files) |
| **Mentions only** | only when you are @mentioned or replied to |
| **Muted** | nothing, not even what an ancestor follow would send |

A follow covers descendants: following a folder at *New items* tells you about
new resources anywhere below it. The nearest follow wins, so *Muted* on one
chat inside a followed drive silences just that chat.

You follow automatically, at a sensible level:

- what you create: *Everything*
- a chat you post in, a document you comment on: *Everything*
- a resource or drive you are given access to: *Mentions only*
- a meeting you are invited to or join: *Everything* until it ends

A Follow button (bell) in the resource's top bar shows and changes the level.

### Notification, extended

`Notification` keeps its properties and gains:

- `notificationCount`: how many events this item stands for.
- structured fields instead of baked text: `notificationKind`, `actor`,
  `about`, `notificationSource`, plus an excerpt in `description`. The client
  writes the headline at display time, in the reader's language and with
  current titles. `name` stays as a plain-text fallback for other clients.

**Batching.** Nothing about edits is sent per commit (decided 2026-09-28:
every change, but no spam). The notifier queues `changed` and `created`
events per recipient and resource (for `created`: per parent) in a tree of its
own, so a restart loses nothing, and delivers once the resource has been
quiet for 10 minutes, or at the latest an hour after the first queued event.
One delivery is one notification: "Sanne and Polle edited Roadmap (12
changes)", "Sanne added 8 rows to Tasks". Messages, mentions, replies,
access and meetings are not queued: they are conversations or time-bound.

**Coalescing.** While a notification is unread, a new event with the same
`about` and `kind` updates it (count + 1, newest excerpt, `occurredAt` moves
up, `actor` becomes the latest) instead of adding a row. So five messages in
Team chat are one row, "Sanne and Polle: 5 new messages in Team chat", and a
burst of edits is "Sanne edited Roadmap (12 changes)". Once read, the next
event starts a new item.

## Kinds

| Kind | Who is told | Trigger | Opens |
| --- | --- | --- | --- |
| `chat` | followers of the chat room (not *Mentions only*) | new `Message` with a chat room parent | the chat |
| `reply` | the author of the message replied to | `replyTo` set | the chat or the comments panel |
| `comment` | followers of the commented resource | new `Message` with `about` | the resource, comments panel open |
| `mention` | the mentioned agent, if they can read it | an agent mention added to a message, document or comment | the place of the mention |
| `access-granted` | the agent added | an agent added to `read` or `write` of a resource | the resource |
| `invite-accepted` | the signer of the invite | `/invite` POST accepted | the resource, with who joined |
| `access-request` | agents with `write` on the resource | new `AccessRequest` (below) | the request, with Allow and Deny |
| `access-answered` | the requester | the request is allowed or denied | the resource, or the reason |
| `created` | followers at *New items* or *Everything* of an ancestor | new resource | the new resource |
| `changed` | followers at *Everything* | a commit changing a followed resource, by someone else | the resource |
| `meeting-started` | everyone with read access to the drive, and invitees | `meetingStartedAt` set | the meeting, joining the leader |
| `meeting-invite` | the invited agents | added to `meetingAttendees` | the meeting |
| `meeting-reminder` | attendees | scheduled time minus 5 minutes | the meeting |
| `meeting-minutes` | attendees | `meetingEndedAt` set | the minutes |

Nobody is notified about their own actions, and `FollowEvent` trail messages
("Viewing …") never notify.

### Invites and access

- **Shared with you.** Adding an agent to `read` / `write` is already a commit
  the server applies; the notifier diffs the rights and tells each added agent.
  Today the invitee only learns about it if someone sends the link.
- **Your invite was used.** Invite links are bearer tokens not bound to a
  person (`server/src/invite_token.rs`), so the only one who can be told is the
  signer: "Polle joined Roadmap with your invite link".
- **Access requests** are new. The "no access" screen gets **Request access**,
  which creates an `AccessRequest` (`target`, `requestedRight`, optional
  `message`) in the requester's own private drive and delivers
  `access-request` to everyone with `write` on the target. Allow adds the
  right (and the requester gets `access-granted`); Deny sends
  `access-answered`. Rate-limited per requester and target.

### Meetings

Meetings today have no attendees and no scheduled time
(`lib/defaults/meeting.json`); starting one only posts a `FollowEvent` into
the drive chat and adds it to `currentMeetings`. Proposed:

- `meetingAttendees` (agents) and `meetingScheduledAt` (timestamp) on
  `Meeting`. Adding someone sends `meeting-invite`; the server scheduler
  (`server/src/plugins/scheduler.rs`) sends `meeting-reminder`.
- Starting a meeting notifies attendees and everyone with access to the
  drive (decided 2026-09-28), except whoever muted the drive. A
  meeting-started notification is **urgent**: it shows as a toast even on the
  page you are on, and as an OS notification with a Join action.
- When it ends, attendees get the minutes.
- Imported calendar events (Google Calendar integration) can become scheduled
  meetings later; out of scope here.

## Client

- **Listen to the Inbox, not to messages.** The client subscribes to the Inbox
  resource on its private drive regardless of which drive is open, and shows
  a toast or OS notification for each new or updated unread `Notification`.
  One code path for every kind, and no device writes duplicates.
  `MessageNotifier`'s own recording stays only for servers without the
  notifier.
- **The unread count in the account menu** (#1915), next to its
  Notifications entry. No separate bell in the top bar: it would show the same
  number twice.
- **Grouped rows** from `notificationCount`, headline written at display time.
- **Reading.** Opening the thing reads its notifications, and so does coming
  back to the window while already on it.
- **Asking for OS permission in context**, the first time something arrives
  while the app is in the background: a toast on return saying "You missed 2
  messages while away. Show them as system notifications?", instead of only
  a checkbox in Settings.
- **Settings per kind** (chat, mentions and replies, access, changes,
  meetings), stored on the Inbox so they apply on every device; the per-device
  OS switch stays.

## Local-first FOSS and hosted

One notifier, in both. It lives in `lib`, next to commit apply, not in a
hosted-only service, so a self-hosted atomic-server computes exactly what
atomic.place computes. Notifications are ordinary resources in the person's
own private drive: there is no separate notification database, and moving
your drive to another host takes your Inbox and follows with it. The FOSS
release depends on nothing hosted; hosting only adds delivery channels.

| | Self-hosted FOSS server | atomic.place |
| --- | --- | --- |
| Notifier, Inbox, follows, batching | yes | yes, same code |
| Toast and OS notification while the app is open | yes | yes |
| Web Push when closed (browsers, desktop app) | yes, with the server's own VAPID keys; no account anywhere | yes |
| Android push when closed | only through a configurable push gateway (for example UnifiedPush / ntfy); FCM credentials belong to the official build | FCM |
| Email (digest of unread, or instant for access requests) | a hook the notifier calls; no mailer in the server | sent by the hosting layer |

**Unhosted and offline.**

- An unhosted drive (`registerUnhostedDrive`) has no
  server to run the notifier, and usually nobody else writing to it. When
  others do reach it (peer sync), the client applies their commits, so the
  client runs the same rules: that is #1859's client-side recording, kept for
  drives whose host does not run the notifier. A host announces that it does,
  and the client then stops recording for its drives, so nothing is written
  twice.
- Offline, nothing is lost: the server keeps writing your Inbox, and on
  reconnect the client syncs it like any other resource. What arrived while
  you were away is summarized once ("12 new notifications") instead of
  replayed as a burst of toasts.
- Read state is a property on the Notification, so reading on one device
  reads it everywhere, online or after the next sync.

## Push and email

With the server writing the Inbox, push is "send the new Notification to the
recipient's registered devices". Device registrations live in the private
drive. What each deployment can use is in the table above.

## Phases

1. **Client polish on today's model.** Reading on window focus, grouping,
   headline at display time, OS permission in context.
   Small, independent of the server.
2. **Server notifier, Inbox append and live Inbox subscription.** Kinds `chat`,
   `reply`, `comment`, `mention`, `access-granted`, `invite-accepted`,
   `meeting-started`. Auto-follows only; no follow UI yet.
3. **Follow button and levels.** Kinds `created` and `changed`, muting.
4. **Access requests.**
5. **Meeting attendees and scheduling.** `meeting-invite`, `meeting-reminder`,
   `meeting-minutes`.
6. **Push when closed.** Web Push, FCM.

## Decisions (2026-09-28, Joep)

- Recipients whose private drive is on another server or only on a device:
  skip for now.
- A meeting starting notifies everyone with access to the drive.
- Changes to things you follow: every change, batched rather than sent one by
  one.

## Open questions

- The push gateway for self-hosted Android: pick one (UnifiedPush is the
  FOSS-friendly default), or leave Android push to atomic.place for now?
