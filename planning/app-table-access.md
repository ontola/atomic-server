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
- **An app's own `read`, `write`, `parent` and catalog entry are changed only by
  the person**, wherever the app runs. `refuse_app_itself`
  (`lib/src/app_rights.rs`) says so for the server, background runs included,
  and for the device host; `refuseAppItself` (`hostStore.ts`) for the host page,
  and `changesInstalled` (`legacyViewAdapter.ts`) for packaged views. The same
  value sent back is no change. The rest of the app, such as its name, is its
  own.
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
own tab, its columns (they are elsewhere in the drive), and `read`, `write` and
`parent` of anything outside the app, so a row cannot be moved or shared.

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

- An unhosted drive that gets a server: the app gets a new key there, so it asks
  once more. The old agent stays in `write` and has no key.
- Whether apps from the catalog, and apps by a person's own connected agent,
  should get the question too.
