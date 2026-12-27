# An app changes a table the person already has

Status: built (26 Dec 2026).

An app writes only its own data. Someone who asks the assistant for "an app to
water the plants in My plants" expects the button to change that table. The
owner decided: it may, after one question per table, and it can be taken back.

## Design

- **The grant is a right.** A yes puts the app's own agent in the table's
  `write`, as adding the app as a tab on that table already did
  (`grantAppTable`). There is no second list. Every write is checked against
  that right: by the server (`/app-write`), by the device host
  (`lib/src/host/app_write.rs`), and in the host page for a drive no server
  hosts, where the person signs.
- **No server needed.** In an unhosted drive nobody has the app's key, but the
  app does have an agent, in the drive's "App identities" folder
  (`appIdentityOf`). Its place in `write` says what is allowed.
- **The host page asks**, never the frame (`tableQuestions.ts`,
  `TableAccessDialog.tsx`). The write that was refused waits for the answer and
  is then checked again. A table is asked about once per opening of the app.
- **One question for reading and changing.** An app reads a table long before it
  changes it. `changesSeen.ts` keeps, on this device, which tables an app
  changed while it was checked or tried, so the first read can ask for both
  (`TableQuestions.read`). It only decides what the question says; without it
  (another device, an app that was never checked) reading and changing are asked
  apart. An app that only reads is only asked about for reading.
  `useAppAccess.tsx` puts all questions of one app in one line.
- **`write` includes reading**, for the server and for `AppReads.allows`. In an
  unhosted drive the agent in `write` is the one of `appIdentityOf`, found
  through the app's own `read` and `write`.
- **What an app or Installation may do is changed only by a person**, wherever
  the app runs and whichever way the write comes: its `read`, `write`,
  `append` and `parent`, `grants`, the read, write and call scopes, `installationStatus`,
  the release and agent it is bound to, its catalog entry, version and download
  (`INSTALLATION_PROPERTIES`, `ORIGIN_SHORTNAMES`). Taking one away counts too,
  and so does deleting or moving the Installation, and deleting, moving or
  changing the rights (`read`, `write`, `append`) of what holds it. The same
  value sent back is no change. The rest, such as its name or settings, is its
  own.
  - One rule: `Db::refuse_installed` (`lib/src/app_rights.rs`). It compares the
    resource before and after, so neither the operation nor the right that
    allowed it matters. `StoreApplyHost` and the device host ask it before they
    sign, `Db::refuse_app_commit` on every commit that is applied, and
    `Db::refuse_app_state` on state a peer sends without a commit.
  - Who is an app: the agents in `Tree::AppAgent`, kept in memory
    (`Db::apps_of_agent`), so a person's commit costs no read. Replaced and
    revoked ones stay an app's: `Tree::AppAgentNames` keeps their names. That is
    a tree of its own because the rows of `Tree::AppAgent` are also read by
    other versions of the program; their format does not change.
  - A node without the app's key goes by what is stored on the Installation:
    its `pluginAgent`. A node that knows an agent of the app does not use it.
    The node's own agent, and whoever signed the genesis of the Installation or
    of its drive, is a person whatever is stored. Such a node judges changes to
    the Installation; for what holds it, or another app, that app's key has to
    be known.
    Activation does not store `pluginAgent`.
  - What holds an app: its parents, or the `drive` it names where a parent is
    not here (the walk of `hierarchy::check_rights`). That goes for the other
    apps in the drive too, also in a folder: deleting, moving or changing the
    rights of what one is in is for a person. An app cleans up its own data,
    whatever is in it, but not an Installation itself.
  - Who may do what outside an app's own data (`read`, `write`, `append`) is
    held to in the same two places, for a commit and for state
    (`Db::refuse_outside_own_data`). Its own data is the same as for the hosts:
    what is below it, for an Installation also what its `writeScope` lists. The
    agent's own resource is its own too: it is public and only that agent signs
    it.
    - With `full-drive-access` its own data is the whole drive, so such an
      Installation may share anything in it.
    - An app does not move something from outside its own data into it:
      that would make it the app's own. A move between two places outside it is
      allowed on a commit, and so are moves of its own data. Something new in
      its own data is no move. The hosts that write as an app are stricter: they
      refuse every move outside its own data.
    - The Notion sync gives a page the place it has in Notion: under the account
      in the service's Platform, which is in the root of the drive. It makes
      nothing in the Installation. Only when a person puts synced data in the
      Installation can something else have to go there; the hosts refuse that
      already, and the sync says which page could not be saved.
    - Something new gets no rights from an app outside its own data. That
      `write` names the agent that made it is what every node adds by itself,
      so that is no change.
    - Where a parent is not here it is not known whose data it is, so rights
      and a move to or from there are refused until it is (`MISSING_PARENT`);
      other changes are not. A move that leads to the same missing parent on
      both sides stays on its side, and is not refused. Something new is refused
      without its parent anyway, for everyone, with the same code.
    - An outbox tries `MISSING_PARENT` eight times, in about a minute and a half,
      and then parks it. When a sync of the drive has finished it tries once
      more, until the next edit (`Outbox::retry_missing_parent`,
      `rearmParentBlocked` in the browser). `UNAUTHORIZED_WRITE` waits for an
      edit or another server. State that is refused comes again with the next
      reconcile.
    - In one push, parents that come along count as being here. When a parent
      comes in a later one, its child with rights waits for the next reconcile.
    - Two nodes can differ until a person's device or server syncs with both.
      A node takes an older commit it already applied as before, but not one
      that is new there, and state that an app's agent brings is refused as a
      whole when it changes rights outside its own data, whoever changed them
      first. State that a person or a server brings has it, and is not judged
      by who signed its parts. That is how it was for what is installed and
      what holds an app; it now goes for every page. When an app's agent is the
      only one that syncs with a node, the difference stays.
    - State that waits for its base is judged for what is installed and what
      holds an app only: what it changes is not known yet.
    - A person's commit, and one of an app that changes none of the three and
      moves nothing, costs no extra read.
  - An invite signed by an app's agent is only for that app's own data
    (`Db::refuse_app_invite`), when it is shown and when it is accepted.
  - What that costs: the other apps are looked up only when an app's agent
    deletes or moves something outside its own data, or changes its rights. Then
    each app this node knows in the drive is read once, and each folder they are
    in. A person's commit, an app writing data and an app deleting its own data
    read nothing for it.
  - The origin properties belong to the drive and are looked up in this store
    only. One that is not here counts as an origin when the app already has it,
    because installing may have put it there. One that the app adds is its own
    setting, which can be there before its property is.
  - A host does not write a value that is sent back as it was
    (`app_rights::sends_back`; `valuesToWrite` in the browser, for what a person
    decides), so it does not compete with a change made elsewhere. A signed
    commit that holds one is accepted.
  - What was applied before stays: a snapshot is not judged by who once signed
    its parts, a commit that was applied before changes nothing, and a signed
    deletion is passed on by whoever may delete it.
  - `helpers/extensions/installed.ts` is the same rule for the host page
    (`hostStore.ts`) and packaged views (`legacyViewAdapter.ts`), for a drive no
    server hosts, where the person signs. A Rust test compares the lists.
- **One question at a time.** Questions about a table, about reading and about
  another server stand in one line (`TableQuestions.inTurn`). A write to a
  resource on another server is refused before anything is looked up there.
- **Refusals name no table.** An app that may not read a table also does not
  hear its title from a refused write.
- **Forms and lists.** `store.ui.form` first asks to read the row (or the table,
  for a new one), before anything tells whether it exists or what it is. The app
  only gets the subject back. `store.ui.list` uses the ordinary reads. A value
  the app fills in always has a field, also when it is no column; one that has
  none (`formMistake` in `checkAnswers.js`) is refused, in a check too.
- **Taking back**: the menu of the app, "What it can read and change". One list:
  the tables whose `write` names the app, so it includes those with a tab, and
  what the person let it read on this device. Taking back ends both. Writes
  are refused from then on. The next one asks again, unless this opening of the
  app already did. When the tables cannot be loaded the list says so, with a
  retry, and offers no table or page to take back. The other servers the app may
  contact are listed below it. They are kept on this device, so those show and
  can be taken back also then. When it is not known which agent the
  app uses, taking back says so too.
- **A refused save changes nothing here either** (`saveValues.ts`): the old
  rights are put back, so a second try is a real one.

## What a yes allows

Adding, changing and deleting what is under the table. `app_rights.rs` and
`hostStore.ts` refuse the rest: the table itself, its views other than the app's
own tab, its columns (they are elsewhere in the drive), and `read`, `write`,
`append` and `parent` (`RIGHTS_PROPERTIES`) of anything outside the app, so a row
cannot be moved or shared and only a person changes who may add things.

What remains: a row's class can be changed, things other than rows can be put
under the table, and an app that runs on a server can use the right while it is
closed.

## Who is asked

| | |
| --- | --- |
| The person made the app (or the assistant, which signs as them), same drive, may edit the table | asked |
| Someone else made the app | told that only the maker can allow it |
| May not edit the table | told so |
| App from a catalog, a plugin, an app made by another app, a table in another drive | refused, no question |

Who made an app is read from its birth certificate, not from a value that can be
edited. An app from a catalog can still be a tab on a table.

In an unhosted drive an app also has an agent in "App identities", which it gets
when a person or the assistant makes it (`makerOf`). An app makes another one
only in its own data.

A connected agent (MCP) signs as itself, so an app it made counts as made by
someone else.

## Open

- Moves between two places outside an app's own data. The hosts that write as an
  app refuse them; a commit may do it. The Notion sync moves rows and pages
  (`applyPage` in the Syncables app of atomic-plugins) under a service that is in
  the drive and not in the Installation. First decide whether the data of a
  service counts as the Installation's own; then the rule can be the same. Weigh in
  that a page takes over who can read it from what it is in, so a move can
  change that. A middle way: allow such a move only when both places are in the
  same service.
- An unhosted drive that gets a server: the app gets a new key there, so it asks
  once more. The old agent stays in `write` and has no key.
- A drive that moves from one server to another: the profiles of its app agents do
  not come along, so the second server cannot tell that the app had an identity.
  The app gets a new key there and the old identity loses its rights. That is
  right when the first server is given up, and wrong when it keeps running the
  app on the same drive.
- Whether apps from the catalog, and apps by a person's own connected agent,
  should get the question too.
