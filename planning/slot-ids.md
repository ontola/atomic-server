# Slot ids: standard folders and tables that cannot exist twice

Status: built, with minting off. Nothing mints a slot id until step 3 of the rollout.

## Why

When the app itself makes a folder or table (Trash, Comments, the task table,
"AI Chats"), it used to give it a random id. Two devices that are both offline
then each make one, and after a sync there are two. A query cannot prevent
this: it only sees what is on the device. A pointer on the drive cannot either:
both devices create, and last-writer-wins picks one pointer.

An operating system does not have this problem, because the path is the
identity: a second `mkdir ~/Documents` finds the first. A slot id does the same
for a graph, and keeps two things a path cannot give: the folder is a resource
that describes itself, and it keeps its id when it is moved or renamed.

## Rule

- **Made by the app without being asked: a slot id.** One per place and key.
- **Made by a person: a random (signed) id**, as before. Five task tables are fine.
- Queries stay for choosing (a person's own task table goes before the standard
  one) and for lists that cut across everything (My tasks).

## The id

    atomic:slot:{blake3-hex}

BLAKE3 in derive-key mode, context `atomic slot identity v1`, over the JCS form
of exactly `{"key": <key>, "origin": <origin>}`.

- `origin`: the resource the slot was first made in: a drive, or another slot.
  `did:ad:` ids are canonicalized to `atomic:` first, as for property ids.
- `key`: segments of `[a-z0-9]+(-[a-z0-9]+)*`, joined by `/`. Never a display
  name, never translated, and permanent once released.

Both are stored on the resource as immutable properties, so anyone can check the
id offline. `did:ad:slot:` parses to the same id. Fixed test vectors are shared
by Rust and TypeScript.

`parent` is ordinary and may change: moving keeps the id. (A Property id differs:
its parent is part of what it means and can never change.)

## The start content

The same id is not enough. If two devices each write the same start content as
ordinary edits, both make their own Loro list, and on merge one list wins and
the other device's additions are lost (tested with loro-crdt).

So a slot starts with a **seed**: the origin, key, parent, class, English default
name and standard lists, written as Loro ops in a fixed order with
timestamp 0 under a peer id taken from the seed itself: the first 8 bytes, big
endian, of BLAKE3 (derive-key, context `atomic slot seed v1`) over the JCS form
of `{"datatypes": …, "properties": …}`. The type tags are in it because they are
operations too. Loro reserves the highest peer id, so that one becomes one less.

- Same seed on two devices: the same ops, so a merge is a no-op, and everything
  added afterwards by either is kept.
- The order: origin, key, parent, name, then the other properties sorted. For
  each: its type tag, when it has one, then its value. With all keys sorted, a
  longer seed of a later release could give `name` or `parent` a higher Lamport
  time than an early rename or move, and undo it. The other scalars still have
  that weakness.
- A seed holds text, dates, booleans, references, lists of references and JSON
  objects. No numbers: Rust and JavaScript store those differently. No rights,
  drive, maker or time either.
- A later release with another seed gets another peer id. It can never collide
  with the old ops (reusing a peer id with other ops makes the import fail);
  scalars then merge last-writer-wins, and lists fall back to one winner. So
  prefer an ordinary edit after the seed over changing a seed.
- A translated name, or anything per device, is an ordinary edit after the seed.
- Because the seed is causally first, a rename or move always wins over another
  device that makes the slot later.

## Who made it, and when

The seed is the same on every device, so it cannot say. Right after it, the
device that makes the slot writes a **mark**: the `drive`, as an ordinary edit
with the real time and the agent as its message.

- `createdAt` and `createdBy` come from the oldest mark (then the lowest peer
  id). Every replica with the same operations reads the same, whichever genesis
  came in first. They are for display: someone who may append can back-date one.
- The newest mark says when the slot was last made. Deletions compare with it.

Rust and TypeScript must produce the same ops. A shared fixture checks this in
both directions, including a merge of one made by each.

## Rules for commits

- Genesis: the id must be the hash of the stored origin and key, `parent` must be
  the origin, and the signer needs append rights on the origin.
- Repeat genesis (another device made it too): merges. It needs append rights on
  the origin, and also write rights on the slot when the update holds more than
  the seed. Rights properties (`read`, `write`, ...) are never part of a seed.
- Origin and key never change afterwards.
- The first genesis may not set rights properties, unless the signer may write
  the origin. The maker gets no `write` grant either: whoever may only append can
  make the slot and use it, but not rename it.
- Destroy and re-create follow the existing tombstone rule
  (`GENESIS_BEFORE_DESTROY`): a genesis must postdate the destroy. For slots the
  two times are compared exactly, without the 10 seconds other ids get, in
  commits, bulk sync and the Vault alike. The app can make a slot again within
  seconds, and an allowance would then let the old deletion take the new slot.
- So a tombstone of a slot keeps the time of the deletion, also when it was
  deleted along with its folder.
- A `DESTROY` frame for a slot says when the deletion was. It can come in after
  the slot was made again, and must not take the new one.
- After a deletion, a device that still held the old copy merges it with the new
  slot. Old list items can come back that way; nothing new is ever lost.
- Knowing a drive's id lets anyone compute its slot ids. Reads stay
  rights-checked, and a refusal must not say whether the slot exists.

## Finding and making

`ensureSlot(origin, key, seed)` in TypeScript and Rust:

0. Nothing is made while the switch is off; finding works.
1. An existing pointer on the drive (older drives) wins, so nothing moves.
2. Otherwise the computed id, when the device or the server has it.
3. Otherwise make it. No server needed, and no waiting for one.

In the Trash: put back when something new has to go in it. Destroyed: made again.
The drive pointer is still written, for older clients.

## What gets a slot

| Slot | Origin | Key |
| --- | --- | --- |
| Trash | drive | `trash` |
| Comments | drive | `comments` |
| Contacts | private drive | `contacts` |
| Inbox | private drive | `inbox` |
| Follow sessions | drive | `follow-sessions` |
| App identities | drive | `app-identities` |
| Default ontology | drive | `ontology` |
| AI Chats | private drive | `ai-chats` |
| Task table | drive | `tasks` |
| Row class, own columns, views of a standard table | the table | `row`, `column/{key}`, `view/{key}` |
| What an app makes at installation | the app's resource | the app's own keys |

The seeds are in `browser/lib/src/standard-slots.ts` and
`lib/src/standard_slots.rs`, held together by
`lib/tests/fixtures/standard-slots.json`.

### The task table

One seed for all devices, instead of the web's "Project tasks" template and the
plain table of native devices:

- Columns: name, status, due date, assignees and description, all shared
  properties. No Estimate, which is an own property of a table; so there is no
  `column/{key}` slot yet.
- Views: `view/board`, `view/mine`, `view/schedule`, `view/all`. The filter of
  `view/mine` is a list with an object, which a seed cannot hold, so it is an
  ordinary edit. Someone without write rights does not make that view: without
  its filter it would show everything.
- The row class sits under the table and is not listed in the drive's ontology.
- A person's own task table goes first. A table whose row class is not here yet
  is waited for, for a day at most, also while minting is off.

### Apps

The tables that a manifest declares (`provisionDestination`) get the keys `table`
and `tables/{name}` under the app, and `view/default` under each table. A capital
in a name becomes a dash and the small letter, so no two names share a key. They
also carry the localId that older apps find them by.

A table is only made as a slot when its row class is one too, which no app has
yet. Otherwise two devices share one table with two row classes, one class wins,
and the rows of the other device disappear from view. Not done:

- The schema of an app (its classes in the drive's ontology) is still found by
  localId, so two offline devices can each make one.
- `resumableInstallation` (the Task time table, the practice board) derives its
  ids from the whole input, names in the person's language included, and has no
  app resource to be the origin. It needs fixed keys and seeds of its own.

## Rollout

1. All readers accept slot ids: server, browser, WASM, Flutter, Cloud Vault, peers.
2. Consumers call `ensureSlot`, with minting behind one switch that is off.
3. A release later the switch goes on, so that released apps can already read them.

Before the switch goes on:

- [ ] Everything that makes a default ontology uses the `ontology` slot, also
      `ensure_default_ontology` in `lib/src/host/create.rs` (#3317). Otherwise the
      Flutter app and the web app still make two.
- [ ] The switch looks at the connected server. A self-hosted one from before slot
      ids does not know them, so there the app keeps making random ids.
- [ ] Row classes of apps are slots, or app tables stay out (as they do now).

Existing data stays where it is. Duplicates that exist are not merged.

## Cloud Vault

- Lanes cannot tell a copy of a deleted slot from one that was made again without
  knowing of the deletion, so packs carry `slots_destroyed_at` (additive) and
  slots go by time.
- A slot always travels with its whole history, also in a checkpoint of the
  current state and in a delta. Another device's copy has to merge into it, and
  after a deletion devices do not all hold the same old operations.

## Progress

- [x] Ids and seeds in Rust and TypeScript, shared vectors
- [x] Commit, rights, sync, tombstones, Vault
- [x] `ensureSlot`, behind a switch that is off
- [x] The standard folders on it
- [x] Task table (web and Rust) and "AI Chats"
- [x] Tables that an app declares, waiting for slots for their row classes
- [ ] App schemas and `resumableInstallation`, see "Apps"
- [x] Two offline devices: with a server, without one, two accounts on a shared drive
- [x] `docs/` page, CHANGELOG
- [ ] Switch on, one release later
