# Encrypted vault format (open spec)

> **Status:** v1 implemented in `lib/src/vault/` (2026-08-04). Phase 2 landed
> 2026-09-05: incremental per-lane cursors and checkpoints, described below.
> Compression and per-object signatures remain.
>
> Phase 2 changed two things a third-party implementation must know about:
> **pack format 2** (a lane pack may be a delta, so it is no longer
> self-sufficient on its own) and **zero-padded checkpoint numbers**. Both are
> written up in place rather than as an appendix.

This is the **format** half of Cloud Vault. The product plan and the hosted
control plane are internal to atomic-saas; the format is deliberately not,
because a blind backup you cannot independently verify or restore is a promise
rather than a property. Everything needed to write a third-party restore tool
is in this file and in `lib/src/vault/`.

## What the vault is

Encrypted, append-only backup of a drive's CRDT history, stored as opaque
objects. The party holding the objects can see how many objects exist, how big
they are, when they arrived and which device lane they belong to. It cannot see
subjects, property values, resource contents, resource counts, or file bytes.

Clients encrypt locally and talk to object storage directly via presigned URLs.
The hosted control plane brokers those URLs, quota and checkpoint publication;
object bytes never pass through it.

## Key hierarchy

```text
agent Ed25519 identity ──wraps──▶ DriveVaultKey (random 256-bit, per drive, epoch-numbered)
                                        │ BLAKE3 derive_key
                                        ├─▶ pack/envelope subkey
                                        ├─▶ blob-chunk subkey
                                        ├─▶ blob-id subkey (keyed hashing)
                                        └─▶ index/checkpoint-metadata subkey
```

Subkeys are `blake3::derive_key(context, drive_key)` with these exact context
strings — they are format, not implementation detail, and changing one changes
every subkey derived from it:

| Purpose | Context string |
| --- | --- |
| Pack / checkpoint | `atomic-vault 2026 pack envelope` |
| Blob chunk | `atomic-vault 2026 blob chunk` |
| Blob id | `atomic-vault 2026 blob id` |
| Index / checkpoint metadata | `atomic-vault 2026 index metadata` |

Notes that matter for anyone reimplementing this:

- **The agent key never encrypts bulk data.** Key rotation, drive sharing and
  multi-agent drives all depend on the wrapping key being separable from the
  data key. It *wraps* the `DriveVaultKey` — the KEK is
  `blake3::derive_key("atomic-vault 2026 agent secret wrapper", agent_secret)`,
  derived rather than used directly so the same bytes never both sign commits
  and decrypt backups.

  This is what lets a device be wiped and recovered with no extra secret:
  whatever restores the identity restores every drive key. Additional wrappers
  (a passkey PRF assertion, a generated recovery code) can be added to the same
  envelope later without re-encrypting anything, because what is wrapped is a
  32-byte DEK rather than the data.
- **Blob ids are keyed hashes**, `blake3::keyed_hash(blob_id_subkey, plaintext)`.
  Keyed rather than plain so two drives holding identical bytes produce
  different ids — a plain content hash would let the storage operator detect
  that two users hold the same file.
- **Blob ids derive from the drive key, not the epoch key**, so re-keying does
  not orphan every chunk already uploaded.
- **Epochs travel with the object**, never inferred. A key at epoch N refuses
  objects sealed at epoch N-1 rather than attempting them.

## Object envelope

Every stored object is `header ‖ nonce ‖ ciphertext+tag`.

| Field | Bytes | Notes |
| --- | --- | --- |
| version | 1 | `1`, or `2` for the head and parts of an object in parts (see "Objects in parts"). Unknown versions are refused, not partially parsed. |
| kind | 1 | `1` pack, `2` checkpoint, `3` index, `4` blob |
| key_epoch | 4 | big-endian |
| nonce | 24 | random per seal |
| ciphertext | rest | XChaCha20-Poly1305, includes the 16-byte tag |

**Cipher:** XChaCha20-Poly1305 over the subkey for `kind`'s purpose.
XChaCha rather than ChaCha because its 192-bit nonce is safe to draw at random
with no counter state. Vault objects are produced by several devices that never
coordinate, so any scheme requiring globally unique counters would be a
correctness hazard the first time two devices backed up at once.

**The 6-byte header is authenticated as AEAD associated data.** It is
cleartext, because the storage operator must be able to route and garbage-
collect objects without a key, but it cannot be altered: relabelling a pack as
an index makes the object fail to open rather than be reinterpreted under a
different subkey.

The header is deliberately dull. Everything in it is visible to the operator,
so anything identifying a resource, subject or count belongs in the ciphertext.

## Pack format

The plaintext inside a `kind = pack` object is MessagePack:

```rust
struct Pack {
    format: u8,            // 2; readers must still accept 1
    entries: Vec<PackEntry>,
    tombstones: Vec<String>,  // deleted subjects, pure_id() form
    coverage: BTreeMap<String, u32>, // checkpoints only; format 2
    observed: BTreeMap<String, u32>, // checkpoints only; format 2
    // Optional, omitted when empty. subject -> lane -> segment: the deletions
    // of that subject this pack's entry was written after. See "Deletions".
    recreated_after: BTreeMap<String, BTreeMap<String, u32>>,
    // Optional, omitted when empty; checkpoints only. subject -> lane ->
    // segment: where each of `tombstones` is stored. See "Deletions".
    deleted_at: BTreeMap<String, BTreeMap<String, u32>>,
    // Optional, omitted when empty. release id -> JSON: the plugin Releases
    // that the drive's Installations pin and the writer's node has cached.
    releases: BTreeMap<String, String>,
}

struct PackEntry {
    subject: String,       // pure_id(), matching Tree::LoroSnapshots keys
    update: Vec<u8>,       // AtomicLoroDoc::export_updates_since output
}
```

**Format 2 means "not necessarily self-sufficient".** A format-1 pack carried
every resource's whole oplog, so any single one of them restored the drive. A
format-2 *lane* pack carries only what changed since that lane's cursor. A
reader that understands only format 1 must refuse these rather than import them,
because it also skips `Checkpoint` objects by kind before it decodes one — so it
would import the deltas, skip the anchor they hang off, and report a successful
restore of a drive missing most of itself. Refusing to parse is the loud
failure. Readers that do understand format 2 must still accept format 1: vaults
written before this exist and have to stay restorable.

`coverage` and `observed` are empty on a lane pack and meaningful only on a
checkpoint; see "Checkpoints" below.

Two invariants carry the design:

1. **Entries hold Loro *updates*, never snapshots.** Update size tracks edit
   size; snapshot size tracks document size. Backing up a one-word change must
   cost one word. A restore imports these with `import_update`.
2. **Tombstones travel with the updates they accompany.** A restore applying
   updates without them would resurrect deleted resources — a delete is data,
   not an absence of it.

   A deletion is detected by comparing the drive walk against what this lane
   backed up last time, held in each device's local `Db` and never uploaded
   (decision 2: incremental cursors are local, never shared metadata). Only
   subjects carrying a local tombstone are claimed: a subject that merely
   vanished could be a transient read failure, and an invented tombstone would
   *delete real data* on restore. A restorer applying a tombstone must remove
   the resource and its children, not merely record a marker — the marker alone
   leaves an earlier segment's oplog free to bring it back.

**`recreated_after` is an additive field, not a format bump.** A pack is a
MessagePack map with named keys, and readers ignore keys they do not know, so
a 0.41.3 client reads a pack that has the field exactly as before
(`a_reader_without_recreated_after_reads_a_pack_that_has_it`). A pack without
it, from an older writer or because nothing in it was re-created, reads as
"written without having seen any deletion in another lane". `format` stays 2.
`deleted_at` is added the same way
(`a_reader_without_deleted_at_reads_a_checkpoint_that_has_it` decodes it with
the struct that has only `recreated_after`); a checkpoint without it reads as
before: its deletions have no name.

`releases` is additive too. A Release lives in a node's release cache, not in
the drive, so no entry carries it. A checkpoint carries every pinned one, a
delta each one once; a restore recomputes the id, which is the content's hash,
and leaves out what does not match. The package of a Release is stored with the
drive's files. A browser has no release cache of its own. Before a backup it
asks the drive's server for the pinned Releases and their packages
(`helpers/managed/vaultReleases.ts`), checks both hashes and keeps them; one it
cannot get is left out of that backup. A Release published on another server is
not served by the drive's own, so it is left out too.

MessagePack rather than JSON because these are byte payloads, and base64ing
every CRDT update into JSON would inflate the one thing the format exists to
keep small.

Batching many resources into one object is also what hides resource counts:
the operator sees one object of some size, not a countable per-resource stream.

## Object layout

```text
vault/<drive-pseudonym>/
  lanes/<lane>/seg-000001.pack            ← append-only per device
  lanes/<lane>/seg-000001.part/000000     ← a part, when the segment is in parts
  checkpoints/ckpt-000001.loro            ← self-sufficient anchor
  checkpoints/ckpt-000001.image/000000    ← a part, when the checkpoint is in parts
  indexes/ckpt-000001.idx                 ← not yet written
  blobs/<keyed-hash>/<chunk:06>           ← sealed file chunks (kind Blob)
```

File chunks are sealed like everything else and addressed by the keyed `blob id`
hash of the file's plaintext, so the same file is stored once per vault and two
vaults holding identical bytes share nothing. See
`planning/vault-file-blobs.md`.

The drive pseudonym is a salted hash of the drive DID, computed by the control
plane; a self-hosted vault may use any stable string.

**Segment and checkpoint numbers are zero-padded to six digits** so lexical
listing order matches numeric order. Both S3 listing and filesystem traversal
sort lexically, and `seg-10` sorting before `seg-2` would replay history
backwards. The padding matters as much for checkpoints: `checkpoints/` sorts
before `lanes/`, so a listing hands a restore every checkpoint before any
segment, and `ckpt-10` ahead of `ckpt-2` would make it anchor on a stale view
of the drive.

**Each device appends only to its own lane.** No shared manifest, no
compare-and-swap, no merge-retry path. Concurrent backup from several devices
is correct by construction because Loro deduplicates ops by `(peerId, counter)`:
importing the same pack twice, or importing overlapping lanes in any order,
converges on the same state.

**The lane id is random and kept in the database** (`lib/src/vault/lane.rs`,
one rule for the browser, the desktop app and Flutter). A checkpoint covers its
writer's own lane, and a pull never fetches it, so both are only true while
nobody else writes that lane. The id used to come from the device id in
localStorage, which is copied along with a browser profile or a data folder:
two computers then wrote one lane, and a checkpoint of one deleted edits of the
other. Now a store keeps `{lane, last confirmed segment}` per vault, and before
every pull, backup and import `begin_lane` compares it with the heads in
`GET /state`, under the drive's lock:

| The vault's head for the lane | What it means | The store |
| --- | --- | --- |
| the same | nobody else wrote it | goes on |
| higher | a copy wrote it, an old copy of the data was put back, or the app stopped between an upload and recording it | takes a new lane, keeps its cursors, and pulls the segments it did not write |
| lower, or an imported lane is shorter than recorded | the vault was emptied, or the newest checkpoint is from a device that did not read the others first; the heads look the same | takes a new lane and trusts nothing it had on record |
| there is no record (an app from before this rule) | anybody may have written the old lane | the same: it reads the vault once and ships what the vault lacks |

In the last two cases the old lane is *unsure* (`LaneState::unsure_lanes`). A
copy that was not updated yet still covers the whole old lane, also segments it
never read. So what the updated store reads from it does not count as shipped:
the store ships it again in its own lane. That holds for edits. A deletion that
was already sent is not named again, so it can come back when a device that has
not read it publishes a checkpoint and the older segments are pruned.

A segment number that turns out to be stored already is another copy's, so the
pass takes a new lane instead of skipping the number. There is no record of an
upload in progress: the listing shows a size and no hash, so a store could not
tell its own object from a copy's, and a new lane costs only the download of
that one segment. One gap is left: two copies at the same head that both upload
the same number within seconds of each other get the same reservation from the
control plane, and the last upload wins. The other edit is then only on its own
device until that device publishes a checkpoint.

## Incremental export

A pass exports only what moved. Each device keeps, in its own local `Db` and
never in the vault, a **cursor**: subject → the Loro version vector this lane
has already shipped. A resource whose current version vector still equals its
cursor contributes nothing, and the check is a read of the stored blob's header
rather than a rebuild of the CRDT document, so an unchanged drive costs a header
read per resource and produces no object at all.

Measured on a native release build (`lib/tests/vault_incremental_cost.rs`):

| resources | full export | idle pass | one-resource edit |
| --- | --- | --- | --- |
| 100 | 437 KB / 28 ms | 0 B / 6 ms | 3.3 KB / 6 ms |
| 500 | 2.17 MB / 157 ms | 0 B / 33 ms | 3.3 KB / 41 ms |
| 2,000 | 8.68 MB / 759 ms | 0 B / 125 ms | 3.3 KB / 154 ms |

(The anchor and one-edit figures now include signed envelopes, which the
earlier numbers predate.) Bytes per pass are flat in drive size; wall clock is
still linear in it, at roughly 60 µs per resource, because the walk visits every subject to read its
version vector.

Cursors are **local, never uploaded** — the metadata invariant is that no stored
object is O(resources). A device with no cursor (a fresh install, or one
upgrading from a format-1 vault) exports everything, which is always safe
because a full export is a superset of any delta. It is never safe to invent a
cursor for history that was never recorded as shipped.

**An import moves the cursor too.** Ops that came out of a vault object are in
the vault, so the lane that imported them must not ship them again. After an
import (a restore or a pull), each subject's cursor is raised, peer by peer, to
the version the imported update *itself* reaches (the end of its blob range,
`AtomicLoroDoc::update_range`), and only for entries that applied in full. It
is never raised to the document's own version: ops this device authored and
has not uploaded are in no object, so they stay above the cursor and the next
pass ships them. A subject an imported object deleted loses its cursor, since
the deletion is already in the vault. The data is stored first and the cursors
recorded after (`record_restore_progress`), so a crash in between costs a
duplicate upload and never a skipped one. `commit_lane_state` keeps the higher
of the parked and the recorded cursor per peer, so an upload confirmed while an
import ran does not put the cursors back. Envelope cursors are not moved by an
import: they are timestamps, and an unsent local envelope can be older than an
imported one.

So a device that restores a drive uploads nothing afterwards, except the stub
its own store made for the agent (a few hundred bytes, once, until some device
has shipped it), and a device that pulls ships only its own edits. The price is
that a lane's delta can now build on another lane's segment; see Restore.

Bytes per pass are also flat in the size of the edited document. Signed
commits carry the Loro delta since the resource's previous state, not a full
snapshot (`sign_at` in `lib/src/commit.rs`); before that, every envelope held
the whole document, so under `all` retention a 40-edit run grew from 7.1 KB to
32.1 KB per pass (`latest`: 4.2 KB to 16.3 KB). Now, over the same 40 edits of
one note (`vault_envelope_growth`): `latest` stays at about 1.9 KB per pass and
`all` at about 3.1 KB (first pass 4.8 KB, which includes the genesis). The
extra ~1.2 KB under `all` is the previous pass's newest envelope, re-shipped
because the envelope floor is `>=` (two commits can share a millisecond).

## Checkpoints

A checkpoint is a pack sealed under `kind = 2` holding every resource's whole
oplog. It restores the drive on its own, and it is what lets the storage
operator delete the delta chain before it.

It carries two maps, and the split between them is load-bearing:

| Field | Claim | Used for |
| --- | --- | --- |
| `coverage` | "I provably hold every op in these lanes up to this segment" | Deleting. The control plane prunes covered segments. |
| `observed` | "These lanes were this long when I published" | Ordering. Decides which segments predate the anchor. |

A publisher may only claim coverage for lanes it can show it holds: its own,
which it wrote, and any it has imported. A lane it has merely seen listed is not
covered, however likely it is that the publisher synced those ops through a
node. The cost of being wrong is deleting the only copy of some history, so the
claim is deliberately conservative — with the consequence that a lane belonging
to a device that is gone for good is never pruned until some device restores
from it.

Checkpoint numbers are allocated by the client as `max(existing) + 1`. Two
devices over an anchorless vault will pick the same one; the control plane
rejects the second publication rather than letting two records claim different
coverage over one set of stored bytes, and the loser retries at the next number.

### Current-state checkpoints ("Discard history")

`CheckpointPolicy.history` chooses what a checkpoint keeps of each resource's
edit history. `Full` (the default, used by the automatic cadence and by
"Compress now") ships the whole oplog plus the signed commit envelopes.
`CurrentStateOnly` ("Discard history") ships a Loro **shallow snapshot** at the
resource's current frontiers instead, and **no envelopes**: they attribute ops
the pack no longer holds. The vault then holds current values only; delta packs
written after it carry just the new ops, as always. It saves space only where
there is history to drop: for a resource stored without any (one written
through `putResource`, which re-seeds its document from the values), a shallow
snapshot is larger than its updates. Measured on one note
(`vault_checkpoint_history_cost`): 10 edits 11.2 KB vs 4.5 KB, 100 edits 47.8 KB
vs 11.8 KB, 400 edits 171 KB vs 34.6 KB. What remains grows with the number of
distinct Loro peers (the browser edits under a fresh peer id per session).

Properties, verified by tests in `vault/sync.rs`:

- A vault holding only such a checkpoint restores values, children and
  deletions; the restored docs accept edits.
- No format change and no flag. The pack entry is still opaque Loro bytes and
  `import_update` accepts a shallow snapshot, so an older client of this format
  restores it unchanged (it needs a `loro` that knows shallow snapshots, 1.0+).
- Sync with a device holding the full history works both ways without pending
  ops: ops after the cut import on either side, and the full side's history
  imports onto the shallow doc as a no-op for what it cut.
- A peer behind the cut (version vector not covering the shallow start) cannot
  be sent a delta. `AtomicLoroDoc::export_updates_since` answers it with a
  shallow snapshot, which merges into any doc sharing the ancestry.
- Past versions of a shallow doc cannot be read (`fork_at` is unsupported by
  Loro on shallow docs); `at_version` returns an error, the History page lists
  only what exists and does not throw.
- Devices keep the history they hold. Because a device's local doc is still
  full, a later *Full* checkpoint from that device would put the history back in
  the vault; a lane that wants the vault to stay shallow must keep requesting
  `CurrentStateOnly` (not yet sticky, see below).

## Restore

```rust
import_vault_batch(store, key, vault, prefix, lane)
```

Reads the objects under `prefix`, opens them, decodes each pack, and merges each
entry into the store. Restore **merges rather than overwrites**, so running it
over a partially-synced device converges instead of clobbering local edits.

**Entries are merged in memory and written in batches.** Every write of a
resource also writes its index entries, and packs keep coming back to the same
resources, so the importer (`lib/src/vault/staged.rs`) reads a document once,
merges the entries for it, and writes up to 256 documents or 8 MiB in one
transaction. Just before that write it takes the lock of every subject in the
batch and merges in what was saved to the store since. Whatever needs the store
to be up to date (a deletion, a re-creation) writes the batch first. One import
runs per store at a time. An entry that does not merge is counted as waiting and
the rest goes on.

**Order is planned, not taken from the listing.** With no checkpoint present the
plan is "everything, in key order" — what a format-1 vault needs. With one, the
newest checkpoint is opened first (for its maps, not to apply it first) and the
timeline splits in three:

1. Segments at or below the anchor's `observed` mark that it does not `cover`.
2. The anchor.
3. Segments above the observed mark, and every segment of a lane the anchor
   never saw.

Segments the anchor covers are skipped entirely — they are also what the
operator deletes, so a restore must not need them.

Applying the anchor first instead would let an old segment from group 1 put back
a resource the anchor recorded as deleted. Applying it last would let it delete
a resource created after it. Loro makes the *updates* commute; tombstones are
applied by this code, so this code has to order them.

**An update that waits is tried again.** A delta one device wrote on top of
another device's segment can be replayed before that segment, because lanes
replay in key order. Loro parks such an update and does not keep it once the
document is stored, so entries that waited are applied again after the rest of
the batch, until a round brings nothing new. Only what still waits then counts
as unreadable.

### Deletions

Lanes are read in key order, which is the order of the lane ids and says
nothing about time. Tombstones are applied by this code, not by Loro, so
until this rule existed the result of "A edits, B deletes" depended on which
of the two lane ids sorted first: one order left the note deleted, the
other brought it back, and a third device could end up with either.

The rule is the one two peers follow in the sync engine. There a replica that
deleted a subject refuses every update for it (`import_sync_push` skips a
tombstoned subject), a re-creation lifts the tombstone, and a deletion that
was applied before the subject was re-created is refused as a replay
(`Db::apply_commit`). For the vault:

**A deletion wins over every entry, except an entry whose writer had applied
that deletion.**

- A deletion in a lane segment is named by where it is stored: `(lane,
  segment)`. Each device keeps, locally and per subject, the deletions it has
  applied (`LaneState.deleted_at`), its own included.
- A writer that exports an entry for a subject it holds such a record for
  stamps the record into the pack (`recreated_after`). A later segment of the
  deleting lane itself counts as having seen the deletion without a stamp.
- An importer drops an entry that does not account for every deletion it has
  applied for that subject, merges one that does, and when an entry names a
  deletion the importer has not applied yet, puts the entry in the place of
  what is stored (the stored document is the resource from before the
  deletion). A tombstone from a segment is skipped when the stored subject was
  re-created after that very deletion.
- A deletion made here and not uploaded yet beats incoming entries, so a pull
  cannot undo it before it is backed up.
- A checkpoint keeps the place the plan gives it: its entries apply over
  deletions from before it and lose to a deletion stored above its `observed`
  mark.
- A checkpoint names where each of its deletions is stored (`deleted_at`). A
  deletion made since the writer's last pass is in no segment, so it is named
  by the checkpoint itself: lane `checkpoint:<device>`, the checkpoint's
  number. One that came from a segment keeps that segment's name, which also
  keeps it once the control plane prunes the segment. An importer treats such
  a tombstone as one from a segment: it records the names, and skips the
  tombstone when the subject was re-created after every deletion it names.
  So an edit made without knowing of a deletion that is only in a checkpoint
  loses to it on every reader. Before, the device that made the edit applied
  the checkpoint's tombstone and kept the note deleted, while every other
  device and a fresh restore kept the edit
  (`a_deletion_only_in_a_checkpoint_wins_over_an_edit_made_without_it`, red
  before; `a_recreation_after_a_deletion_only_in_a_checkpoint_survives`). A
  deletion named by an older checkpoint does not decide over a newer
  checkpoint's entries: only the newest checkpoint is read, so that stays the
  plan's.

So the outcome is a property of the objects, not of the order they are read
in. `multi_device_tests.rs` runs each case with the lane ids in both orders
and compares restore and pull.

**A re-creation is reported apart from an edit.** An import that stores a
re-created subject (an entry that took the place of what was stored, or one
stored over a tombstone, including a deletion and re-creation within the same
import) lists it in `RestoreSummary.replaced` as well as `changed`; the wasm
`vaultImport` result carries it as `replacedSubjects`, and a pull that imports
in batches joins them (deleted by one batch, stored again by a later one counts
too). A tab's open copy of such a subject is the resource that was deleted, so
`Store.mergeFromLocalDatabase` does not merge into it: it empties the copy and
reads the stored document in its place (`Resource.replaceWithStoredDocument`),
dropping an edit of the deleted resource that was not saved yet, as the
deletion rule drops one that was. Merging would have kept the deleted
resource's ops in the tab, and its next save would have merged them into the
re-creation (`merge_if_stored_is_ahead`), and so would
`importLoroUpdate(bytes, true)`, whose heal pass copies cached values the
bytes lack back into the document. The tab's next write descends from the
stored document and is stored the ordinary way. A subject the store had
destroyed is no longer kept out (`clearDestroyed`), unless its destroy is still
unsent. Tests: `a_pull_reports_the_document_a_recreation_took_the_place_of`
(both lane orders), `a_pull_reports_a_recreated_subject_as_replaced`
(`wasm/tests/vault.rs`) and `store-merge-local.test.ts`.

Not done here:

- A checkpoint written before `deleted_at` names none of its deletions; for
  those the plan order still decides, as before.
- A writer that keeps no record does not stamp: the desktop node (it never
  pulls) and 0.41.3 clients. Their edit of a subject another device deleted
  and re-created is dropped by a current reader, and a re-creation they write
  after another lane's deletion loses to that deletion. Both are the same on
  every reader, whatever the lane order.
- Another tab of the same device that holds the deleted resource open is not
  told: only the tab that imported reads the re-creation in place. Its next
  save is merged into the stored document as any write that is behind, which
  brings its copy's content into the re-creation. The database cannot tell
  that write from one of a tab that is merely behind.
- A subject re-created and deleted again before any export names only the
  first deletion.
- `deleted_at` is never pruned, on purpose. A record is shared knowledge: the
  re-creating device stamps with it, and every device that applied the
  deletion requires the stamp. When one device drops its record, its next
  edit of a re-created subject carries no stamp and a device that kept the
  record drops that edit
  (`a_recreator_that_forgot_the_deletion_would_lose_its_later_edits` pins
  this). For a subject that is still deleted, the record is what drops an
  edit from a writer that has not pulled the deletion yet, and no local
  state (coverage, the applied anchor) bounds when the last such writer
  backs up: a lane's later segments are not proof its writer saw the
  deletion. Pruning needs something every device agrees on, for example a
  checkpoint that declares the deletions before it settled and that every
  lane acknowledges, which is not built. The cost: one entry per deleted
  subject (a lane id and a number per deleting device) in the lane state,
  the same growth as `checkpoint_tombstones` and the tombstone tree.

Restore imports with validation disabled. It replays history that was already
valid when written, and re-imposing today's required-property rules on old data
would make a schema change retroactively unrestorable — precisely when a backup
matters most.

## Pull: catching up on a device that has the drive

```rust
plan_pull(lane_state, device, lane_heads, keys, published_checkpoint) -> PullPlan
import_vault_objects(store, key, vault, &plan.objects, lane)
```

A device that already holds the drive does not restore; it pulls. Its
**download cursor** is local, like the export cursor: per remote lane the
highest segment imported without a gap (`imported_lanes`, the same record a
checkpoint's coverage is built from), plus the newest checkpoint it holds in
full (`applied_checkpoint`): one it applied, or one it wrote itself. Nothing in
a checkpoint's key says who published it, so a device records its own number
when the upload is confirmed (`commit_lane_state`). A pass that was sealed and
never confirmed records nothing, which at worst costs one download of the
device's own checkpoint and never skips another device's.

- `lane_heads` is the control plane's `{lane: newest segment}` map from
  `GET /state`, and `published_checkpoint` the highest `checkpoint_n` in that
  same answer. When no other lane's head is above the cursor and no published
  checkpoint is above `applied_checkpoint`, the pull is done: one request, no
  listing, no download.
- Otherwise the listing is read and every segment above the cursor, from lanes
  other than the device's own, is downloaded and imported in key order (the
  browser imports 16 objects per call, so a long catch-up is not held in
  memory whole).
- The newest listed checkpoint is downloaded whenever its number is above
  `applied_checkpoint`. It has to be: a backup pass is a delta **or** a
  checkpoint, and a checkpoint takes no segment number. Edits its writer had
  not shipped yet are in that checkpoint and in no segment, and no lane head
  moved, so a pull that looked at segments only would call itself up to date
  without them. The same checkpoint is what closes a hole in a chain (the
  control plane pruned what it covers). That import takes the checkpoint and
  the segments in one batch, because the checkpoint's maps decide the order,
  exactly as in a restore. Once it applied in full its number is recorded and
  it is not fetched again. Older checkpoints are never downloaded by a pull.
- The cost: every checkpoint another device publishes is downloaded once by
  each other device, and a checkpoint is as large as the drive, also when it
  carries nothing beyond the segments already pulled. A marker on the
  published record saying "this checkpoint holds nothing that is not in its
  segments" would let a pull skip those. That needs a field in the control
  plane and is not built.
- A pull that still has updates waiting is reported as partial, not as synced,
  and is not repeated until the vault's state changes.

The import is the restore's own. In the browser it writes the local database
directly, so two more things happen. The tab that pulled merges the changed
subjects into the copies it has open (`Store.mergeFromLocalDatabase`), and
reads a re-created one in place of its copy (see "Deletions"). And
because any tab that still holds an older copy would write it back whole, the
database never lets a tab's snapshot drop what is stored: when the stored
document holds ops the incoming snapshot lacks, the two are merged
(`merge_if_stored_is_ahead` in `wasm/src/lib.rs`). The check compares the
stored version vector row with the snapshot's header, so it costs two small
reads per write and builds documents only when it has to merge. Nothing is
kept in memory, so it holds after a leader change or a worker restart, and it
covers a second tab's save as well as a pull. A document that is meant to take
the stored one's place and does not descend from it (the tab swapped its copy
for an authoritative one: a query answered again, a forced refresh) says so
with `replace` on `putLoroSnapshot`; `Resource` sets it once, on the first
write after such a swap. A history discard or a `revertTo` restore needs no
flag: those documents hold every stored op, so they are written as they are.

The browser pulls before a backup pass at start, on `online`, on the periodic
pass, and on becoming visible when the last pull is at least a minute old
(`vaultAutoBackup.ts`), never after an edit alone, and only with an account
session. Pull and backup hold one Web Lock per drive (`withVaultLock`), so two
tabs never write the same segment or the same parked lane state. A pass that
pulls takes the lock once for the pull and the backup, and the backup uses the
vault state the pull read (one `GET /state` per pass). Every request under the
lock has a deadline: 30 s for the control plane, a size-based one for an
upload, and two minutes without a byte for a download. A request that hangs
fails the pass with `VaultTimeoutError`, which releases the lock; the pass
counts as failed and is retried on the normal schedule.

The desktop app pulls the same way, into its embedded node
(`desktop/src/vault_pull.rs`). An import holds each resource's subject lock
from reading the stored document to writing the merged one, so a commit that
lands meanwhile is kept. The node announces the imported changes over the
websocket; `Store.mergeFromLocalDatabase` then settles what that can miss
(removals, re-created resources) by asking the node. A pull does not fetch
file bytes, so the desktop app does that apart from it (`fetchMissingFiles`):
once per session and after a pull that brought changes, outside the lock, and
again every ten minutes while a file is not in the vault yet.

Not done: in browsers file bytes are not fetched by a pull (finding one file
still scans the stored files); other tabs are protected from overwriting a
pull but do not show it until they reload the resource; and a lane whose
missing segments no checkpoint newer than the applied one covers stays
"partial". Only the newest checkpoint is pulled: when two devices each publish
one without pulling the other's in between, edits that are only in the older
one reach the others with its writer's next checkpoint, not before. The same
holds for a device that publishes its own checkpoint in the moment between its
pull and another device's checkpoint landing under a lower number. Pulling
before every backup pass keeps both windows to seconds. And when the newest
published checkpoint is no longer stored (its snapshot was deleted), a
no-change pull costs the listing as well as the state, until the next
checkpoint.

## Objects in parts

The control plane stores at most 64 MiB in one object. A checkpoint holds the
whole drive and a drive's first backup is a checkpoint, so before this a drive
whose history sealed to more than that was never backed up. A segment hits the
same limit after a large import.

**Layout: one logical object, cut by bytes.** The pack is encoded exactly as
before; when the sealed result would exceed 64 MiB the encoded plaintext is cut
into parts of 32 MiB, each sealed on its own. The object's own key holds a small
sealed **head**; the parts sit next to it:

```text
checkpoints/ckpt-000007.loro            head: {format 1, parts, length, object id}
checkpoints/ckpt-000007.image/000000    part 0 (key shape from PR 325, never used before)
lanes/<lane>/seg-000012.pack            head
lanes/<lane>/seg-000012.part/000000     part 0
```

Cutting by bytes rather than by content (several self-contained packs) was
chosen because it changes nothing that reasons about objects: restore ordering,
`coverage`/`observed`, lane contiguity, pull cursors and prune all still see
one checkpoint `N` or one segment `N`. A content split would turn one
checkpoint into several anchors whose coverage only holds together, which
restore, pull and retention would all have to learn, and it still could not
hold a single resource larger than one part. Here a resource simply spans
parts. The parts are reassembled before the pack is decoded, so nothing past
the reader changes and the pack `format` stays 2.

**Sealing.** Head and parts use envelope version 2: the same header, cipher,
subkeys and epoch as version 1, with extra associated data after the header.
The head binds `"atomic-vault 2026 parts head"`; part `i` of `n` binds
`"atomic-vault 2026 part" ‖ object-id(16) ‖ i (u32 BE) ‖ n (u32 BE)`, where the
object id is random per sealing and carried in the head. A part therefore opens
only at its own index, in an object of its own part count, of this upload of
this object: a reordered, dropped, duplicated or foreign part fails to open.
An object that fits stays one version-1 object, byte for byte as before, so
nothing changes for a drive under the limit.

**Atomicity.** A writer uploads every part, then the head, and confirms them in
that order; the head carries `part_count` to the control plane, which refuses
to confirm a head (or publish a checkpoint on it) until parts `0..n` are
confirmed. A reader only ever starts from a head: parts with no head (a crash
mid-upload) are ignored, and a head whose parts do not all open (a missing,
damaged or swapped part) is counted as unreadable, so the restore or pull is
reported as partial and never as synced, and nothing is credited for it.
Racing devices: any part of a checkpoint number already being stored marks the
number as taken, exactly like the head, and the writer moves to the next
number. Retention prunes a segment's parts with its head or not at all, deletes
a pruned checkpoint's parts, and never takes a checkpoint whose parts are
incomplete as the anchor. Quota counts every part.

**Limits and capability.** The control plane says how many parts it takes:
`max_object_parts` in `GET /cloud-vault/<drive>/state` (32). A control plane
without the field takes none, so a client writes parts only when the field is
there; otherwise it behaves as before. The client cuts into at most
`min(max_object_parts, MAX_PARTS)` parts. `MAX_PARTS` is 32 natively (1 GiB)
and 8 in a browser (wasm32, 256 MiB): see "Memory". Beyond that, and only
then, `VaultObjectTooLargeError` reports "too large" and the panel shows its
existing line with the limit the export applied (`maxBytes` in the
`vaultExport` result), "at most 256 MB in one backup" in a browser.

A reader reassembles at most `READ_MAX_BYTES` of plaintext from one object:
4 GiB natively, 512 MiB in a browser. A head that says more (or more than its
parts can hold) is refused before any part is read or any memory reserved,
and counted as an unreadable object: the restore or pull is partial, as for a
missing part. So a browser reads anything a browser writes, and a larger
object written natively restores on a native client.

**Memory.** The browser's WASM export encodes the pack and drops it, seals
every part and drops the plaintext, and hands the sealed parts to the staging
store without copying them, so about two copies of the object are in WASM
memory at the peak (plaintext and sealed). The staging store moves into a slot
keyed by the object's key; JS takes and uploads one part at a time
(`vaultExportPart`, with its own stall deadline), so JS never holds more than
one part, and closing an export drops only its own parts (two drives may back
up at once). Import moves the downloaded objects into a read-once staging
store; each part leaves it as it is appended to the reassembled buffer, which
is reserved once at the head's checked length. Then the pack is decoded, so
again about two copies at the peak. A failed allocation aborts a WASM module
rather than returning an error, hence the lower browser limits. Restore still
downloads the whole checkpoint into JS before importing. Streaming the seal
itself would need an incremental encoder and was not worth it at these caps.

**What a 0.41.3 client sees.** It refuses envelope version 2, so a head or a
part is an object it cannot open: never imported, never decoded as a pack.
Restore and pull report partial and do not credit the object: coverage is only
claimed for contiguous segments and the anchor actually applied, so an unread
segment in parts stops that lane's cursor and an unread checkpoint in parts is
not an anchor for it. It cannot write parts (it sends no `part_count`), so
it cannot make the control plane prune anything; prune is decided by the
control plane from confirmed objects, as before. The one residual: an old
client that cannot read checkpoint `N` in parts may publish its own,
smaller checkpoint `N+1` from what it holds; that is no worse than an old
client publishing today.

**Desktop and self-hosted.** The desktop backup still exports whole objects
(`ObjectSplit::WHOLE`) and so still reports too-large above 64 MiB; it reads
objects in parts through the shared import path.

## What this does not do yet

- **Indexes.** The `kind` byte already reserves the value; nothing writes them.
- **Streaming file bytes.** The hosted client backs up and restores files
  (`export_vault_blobs` / `import_vault_blobs`, WASM `vaultBlob*`, browser
  `backupBlobs` / `restoreDriveBlobs`), but the browser file store hands out a
  file as one value, so one whole file is held in WASM memory at a time (JS
  holds one sealed 8 MiB chunk, and up to four single-chunk files in a restore). Files over about 4 GiB (64 chunks of 63 MiB)
  are skipped. A backup file downloaded from the vault holds sealed history
  only.
- **Per-object signatures.** Integrity today comes from the AEAD tag, which
  proves the object was sealed by someone holding the drive key. Signing
  objects with the agent key is a planned addition for provenance across
  multi-agent drives.
- **Objects over 256 MiB in a browser, 1 GiB natively.** An object in parts
  holds at most 8 (browser) or 32 (native) parts of 32 MiB (see "Objects in
  parts"). A larger checkpoint or segment is reported as
  `VaultObjectTooLargeError` before anything is uploaded; the automatic pass
  still seals it again on each attempt. A browser reads at most 512 MiB in one
  object. The desktop backup does not write parts yet, so its limit is still
  64 MiB.
- **A sticky "history discarded" preference.** After "Discard history" the
  automatic cadence still takes `Full` checkpoints, which re-ship the history a
  device holds locally. The lane does not remember the choice.
- **Compression.** Per-drive trained zstd dictionaries are Phase 2 and will
  apply before encryption (compress-then-encrypt, pack-level).

## Verifying this yourself

`lib/src/vault/` is the reference implementation, and its tests are written to
be readable as claims about the format:

- `a_wiped_store_is_restored_from_the_vault` — back up, discard the store
  entirely, restore into an empty one, compare materialized contents.
- `a_restore_without_the_right_key_fails` — the blind-vault claim.
- `sealed_packs_do_not_reveal_subjects` / `ciphertext_does_not_contain_the_plaintext`.
- `importing_the_same_pack_twice_is_idempotent`.
- `tampering_with_the_header_breaks_decryption`.
- `an_unchanged_drive_costs_nothing` / `one_edit_costs_one_edit` — the
  incremental claim, as bytes rather than as prose.
- `a_delta_chain_restores_the_drive` and
  `a_broken_delta_chain_loses_the_edits_in_the_missing_link` — the chain works,
  and what it costs when a link is missing. The second is why coverage exists.
- `the_newest_checkpoint_alone_restores_the_drive` — the self-sufficiency claim,
  moved from segments to checkpoints where Phase 2 put it.

- `a_current_state_checkpoint_restores_state_without_history`,
  `a_restored_shallow_doc_syncs_with_a_full_history_device` and
  `deltas_continue_after_a_current_state_checkpoint` — Discard history.

Run them with `cargo test --features db-redb vault::`. No server, bucket or
network required — which is the point: a restore path that needs the vendor's
infrastructure is not an independent restore path.

## Related

- `encryption.md` — the broader E2EE exploration this specialises.
- `opfs-per-agent-encryption.md` — local encryption at rest, a different layer.
- `cloud-sync-managed-node.md` — the non-blind hosted tier above this one.
- The hosted control plane, quota model and product strategy live in
  atomic-saas `planning/CLOUD_VAULT_ARCHITECTURE.md` (internal).
