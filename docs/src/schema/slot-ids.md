{{#title Atomic Data: Slot ids}}

# Slot ids

_status: draft_

Some resources are made by an app without anyone asking for them: the Trash of a drive, its Comments folder, the table for a first task. There should be one of each. If two devices that cannot reach each other both make one with a random ID, there are two after they sync.

A slot ID prevents that. It is computed from the place and a fixed name, so every device arrives at the same ID. That is how a path works on an operating system. Unlike a path, the ID stays the same when the resource is renamed or moved, and the resource can describe itself.

Use a slot only for what an app makes by itself. What a person makes gets an ordinary [ID](../identifiers.md), so nothing stops anyone from having five task tables.

## Identifier form

```
atomic:slot:{hex}
```

`{hex}` is the 64 character lowercase hex output of BLAKE3. Parsers also accept `did:ad:slot:{hex}`. Both name the same resource, and `atomic:slot:` is the canonical form.

## What is hashed

The JSON Canonicalization Scheme (JCS, RFC 8785) serialization of exactly this object:

```json
{
  "key": "<key>",
  "origin": "<origin ID>"
}
```

BLAKE3 runs in derive-key mode, with this context string:

```
atomic slot identity v1
```

- **Origin.** The resource the slot is first made in: a resource with an Atomic ID, or another slot. A `did:ad:` ID is first rewritten to its `atomic:` form. A resource with a web address cannot be an origin, because that address is not the same everywhere.
- **Key.** One or more segments of `[a-z0-9]+(-[a-z0-9]+)*`, joined by `/`, such as `trash` or `view/board`. It is not a display name, it is never translated, and it is permanent once released.

Both are stored on the resource, as `https://atomicdata.dev/properties/slotOrigin` and `https://atomicdata.dev/properties/slotKey`, and can never change. So anyone can check the ID offline. The `parent` is ordinary: moving a slot does not change its ID.

## Start content

The same ID is not enough. If two devices each write the same first content, those are different edits to the CRDT, and one of the two lists wins.

So the first content, the _seed_, is the same edit on every device. It is written in a fixed order, with timestamp 0, under a Loro peer ID that comes from the content itself: the first 8 bytes, big endian, of BLAKE3 (derive-key, context `atomic slot seed v1`) over the JCS form of `{"datatypes": …, "properties": …}`. The value `2^64 - 1` is reserved by Loro and becomes one less.

The order is: origin, key, parent, name, then the other properties sorted by URL. For each: its datatype tag when it has one, then its value. A seed holds text, dates, booleans, references, lists of references and JSON objects. It holds no numbers, rights, drive, maker or time.

Everything else is an ordinary edit after the seed: a translated name, a filter, what is put in it. When two devices meet, the seeds are one and all later edits are merged.

## Who made it, and when

Right after the seed, the device that makes the slot writes its `drive`, with the real time and the agent. The oldest of these edits gives `createdAt` and `createdBy`. They are for display, because someone who may append can back-date one.

## Rules for commits

- The ID must be the hash of the stored origin and key, and the first `parent` is the origin.
- The signer needs `append` rights on the origin. Making a slot gives no `write` rights on it.
- A second first commit for the same slot is merged. If it holds more than the seed and the mark, the signer also needs `write` rights on the slot.
- The first commit may only set rights if the signer may write the origin.
- A deleted slot can be made again. The new first commit must be later than the deletion.
- Anyone who knows a drive's ID can compute its slot IDs. A server must not tell an outsider whether a slot exists.

## Standard keys

| Origin | Key | What it is |
| --- | --- | --- |
| Drive | `trash` | Folder |
| Drive | `comments` | Folder |
| Drive | `follow-sessions` | ChatRoom |
| Drive | `app-identities` | Folder |
| Drive | `ontology` | The default Ontology |
| Drive | `tasks` | The standard task Table |
| Personal drive | `contacts` | Table |
| Personal drive | `inbox` | Inbox |
| Personal drive | `ai-chats` | Folder |
| The task table | `row` | The Class of its rows |
| The task table | `view/board`, `view/mine`, `view/schedule`, `view/all` | Views |
| An app | `table`, `tables/{name}` | Tables that its manifest declares (not made yet) |
| A table of an app | `view/default` | View |

An older drive can name another resource with a property such as `https://atomicdata.dev/properties/trashFolder`. That resource stays in use: look at the property first, then at the slot.

The exact seeds are in [`standard-slots.json`](https://github.com/ontola/atomic-server/blob/develop/lib/tests/fixtures/standard-slots.json), and general test vectors in [`slots.json`](https://github.com/ontola/atomic-server/blob/develop/lib/tests/fixtures/slots.json).
