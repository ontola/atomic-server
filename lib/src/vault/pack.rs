//! The pack format — Phase 1 of
//! `atomic-saas/planning/CLOUD_VAULT_ARCHITECTURE.md`.
//!
//! A pack is a batch of Loro *updates*, never snapshots. That distinction is
//! the whole economic argument for the vault: `export_updates_since` output
//! grows with the size of the edit, whereas a snapshot grows with the size of
//! the document. Backing up a one-word change to a large resource must cost one
//! word, not the resource.
//!
//! Packs are also why resource *counts* stay hidden: many resources ride in one
//! sealed object, so the operator sees one object of some size rather than a
//! per-resource object stream they could count and correlate.

use crate::errors::AtomicResult;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// Pack layout version, independent of the envelope's. The envelope governs how
/// bytes are encrypted; this governs what those bytes mean once open.
///
/// **2 means "not necessarily self-sufficient".** A format-1 pack carried every
/// resource's whole oplog, so any one of them restored the drive alone. A
/// format-2 pack may be a *delta* against this lane's cursor, and restoring it
/// without the checkpoint it hangs off gives back part of a drive.
///
/// The bump exists so an older build refuses these rather than half-restoring
/// them. It skips `Checkpoint` objects by kind before it ever decodes one, so a
/// pre-Phase-2 client pointed at a Phase-2 vault would otherwise import the
/// deltas, skip the anchor, and report a successful restore of a drive that is
/// missing most of itself. Refusing to parse is the loud failure; the quiet one
/// is what this vault keeps producing when we let it.
pub const PACK_FORMAT: u8 = 2;

/// Formats this build can read. Writing is always [`PACK_FORMAT`].
const READABLE_FORMATS: &[u8] = &[1, 2];

/// One resource's worth of CRDT history in a pack.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PackEntry {
    /// The resource's `pure_id()` — the same key `Tree::LoroSnapshots` uses, so
    /// a restore does not have to reconstruct subjects from query params.
    pub subject: String,
    /// `AtomicLoroDoc::export_updates_since` output. Opaque here on purpose:
    /// the pack layer never interprets CRDT bytes.
    pub update: Vec<u8>,
    /// The resource's retained signed envelopes (commit JSON-AD), so a
    /// restore can attribute the history it replays. Absent from packs
    /// written before 2026-09-15; a reader that predates the field ignores
    /// it, and an empty list is not written.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub envelopes: Vec<String>,
}

/// A batch of updates plus the deletions that happened alongside them.
///
/// Tombstones travel *with* the updates rather than in a separate object
/// because a restore that applied updates without them would resurrect deleted
/// resources — a delete is not an absence of data, it is data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pack {
    pub format: u8,
    /// One verified Property inventory for this encrypted segment.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub schema: crate::sync::protocol::PropertySchema,
    pub entries: Vec<PackEntry>,
    /// Subjects deleted in this segment, as `pure_id()` strings.
    pub tombstones: Vec<String>,
    /// Checkpoints only: lanes whose ops this checkpoint provably contains,
    /// device pubkey → last inclusive segment. **Prunable** — the control plane
    /// deletes covered segments, so a lane may only appear here when the
    /// publisher can show it holds those ops (it wrote them, or it imported
    /// them). Empty on a lane pack.
    #[serde(default)]
    pub coverage: BTreeMap<String, u32>,
    /// Checkpoints only: the newest segment each lane had when this checkpoint
    /// was published, device pubkey → segment.
    ///
    /// Weaker than [`Self::coverage`] and used for a different job: coverage
    /// decides what may be *deleted*, observed decides replay *order*. A
    /// segment at or below the observed mark predates the checkpoint and must
    /// be applied before it; one above it came after and must be applied
    /// after. Without that split a checkpoint's tombstone would be undone by an
    /// older segment that still holds the resource — a backup resurrecting
    /// deleted data, which is the one failure this format must not have.
    #[serde(default)]
    pub observed: BTreeMap<String, u32>,
    /// Entries for a subject that was deleted and exists again: subject →
    /// the deletions its writer had applied when it wrote the entry, each
    /// named by the lane segment that stores it (device pubkey → segment).
    ///
    /// A tombstone is not a CRDT op, so nothing in an update says whether it
    /// was written before or after a deletion in another lane. This does: a
    /// tombstone removes a subject and every entry for it, except an entry
    /// that names that tombstone here. Absent for a subject that was never
    /// deleted, which is nearly all of them, so it costs nothing then.
    ///
    /// Added 2026-12-10. Optional and additive: a reader that predates it
    /// ignores the key (packs are named maps), and a pack without it reads as
    /// "saw no deletion in another lane".
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub recreated_after: BTreeMap<String, Deletions>,
    /// Checkpoints only: subject → where each deletion of it among
    /// [`Self::tombstones`] is stored, as in [`Self::recreated_after`]. A
    /// deletion that first reached the vault in a checkpoint is named by the
    /// checkpoint (lane `checkpoint:<device pubkey>`, its number), one that
    /// came from a segment keeps that segment's name, so a pruned segment's
    /// deletion keeps its name too. Without a name, a reader cannot tell an
    /// edit made without knowing of the deletion from a re-creation.
    ///
    /// Added 2026-12-11, optional and additive like `recreated_after`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub deleted_at: BTreeMap<String, Deletions>,
    /// When each slot (`atomic:slot:`) among [`Self::tombstones`] was
    /// destroyed, in Unix ms. A slot's id comes back when it is made again,
    /// also on a device that never heard of the deletion. The lanes cannot
    /// tell that from an old copy; the time of making can.
    ///
    /// Added 2026-12-26, optional and additive like `recreated_after`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub slots_destroyed_at: BTreeMap<String, i64>,
    /// Checkpoints only: the numbers of earlier checkpoints this one provably
    /// holds, because its writer wrote or applied each of them (and what each
    /// of those declared in turn). **Prunable**, like [`Self::coverage`]: the
    /// control plane deletes a contained checkpoint, and a restore skips it.
    ///
    /// Added 2026-12-14. Optional and additive: a reader that predates it
    /// ignores the key, and a checkpoint without it contains nothing.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub contains: BTreeSet<u64>,
    /// The plugin Releases that Installations in the drive pin, as JSON by
    /// release id. They live in a node's release cache and not in the drive
    /// (`db::plugin_release`), so no entry carries them. Kept as JSON so that
    /// a Release this build cannot read does not make the pack unreadable.
    ///
    /// Added 2026-12-23. Optional and additive like `recreated_after`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub releases: BTreeMap<String, String>,
    /// The key logs ([`crate::agent_log`]) of the agents that may read or write
    /// the drive. Each names its own agent. Without them a restored drive would
    /// refuse who has replaced their key.
    ///
    /// Added 2027-01-02. Optional and additive like `recreated_after`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_logs: Vec<Vec<u8>>,
}

/// Deletions of one subject, each named by the lane segment that stores its
/// tombstone: device pubkey → segment.
pub type Deletions = BTreeMap<String, u32>;

impl Pack {
    pub fn new(entries: Vec<PackEntry>, tombstones: Vec<String>) -> Self {
        Self {
            schema: BTreeMap::new(),
            format: PACK_FORMAT,
            entries,
            tombstones,
            coverage: BTreeMap::new(),
            observed: BTreeMap::new(),
            recreated_after: BTreeMap::new(),
            deleted_at: BTreeMap::new(),
            slots_destroyed_at: BTreeMap::new(),
            contains: BTreeSet::new(),
            releases: BTreeMap::new(),
            agent_logs: Vec::new(),
        }
    }

    /// A checkpoint's pack: the same batch, plus the two lane maps that make it
    /// an anchor rather than another segment.
    pub fn checkpoint(
        entries: Vec<PackEntry>,
        tombstones: Vec<String>,
        coverage: BTreeMap<String, u32>,
        observed: BTreeMap<String, u32>,
    ) -> Self {
        Self {
            schema: BTreeMap::new(),
            format: PACK_FORMAT,
            entries,
            tombstones,
            coverage,
            observed,
            recreated_after: BTreeMap::new(),
            deleted_at: BTreeMap::new(),
            slots_destroyed_at: BTreeMap::new(),
            contains: BTreeSet::new(),
            releases: BTreeMap::new(),
            agent_logs: Vec::new(),
        }
    }

    /// Nothing changed since the last segment — worth checking before sealing,
    /// so an idle device does not upload an object per backup tick.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
            && self.tombstones.is_empty()
            && self.releases.is_empty()
            && self.agent_logs.is_empty()
    }

    /// MessagePack rather than JSON: these are byte payloads, and base64ing
    /// every CRDT update into JSON would inflate the one thing the format
    /// exists to keep small.
    pub fn encode(&self) -> AtomicResult<Vec<u8>> {
        rmp_serde::to_vec_named(self)
            .map_err(|e| format!("failed to encode vault pack: {e}").into())
    }

    pub fn decode(bytes: &[u8]) -> AtomicResult<Self> {
        let pack: Pack = rmp_serde::from_slice(bytes)
            .map_err(|e| format!("failed to decode vault pack: {e}"))?;
        if !READABLE_FORMATS.contains(&pack.format) {
            return Err(format!(
                "unsupported vault pack format {}, this build reads {READABLE_FORMATS:?}",
                pack.format
            )
            .into());
        }
        Ok(pack)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Pack {
        Pack::new(
            vec![
                PackEntry {
                    subject: "did:ad:drive/resource-a".to_string(),
                    update: vec![1, 2, 3, 4],
                    envelopes: Vec::new(),
                },
                PackEntry {
                    subject: "did:ad:drive/resource-b".to_string(),
                    update: vec![5, 6],
                    envelopes: Vec::new(),
                },
            ],
            vec!["did:ad:drive/deleted".to_string()],
        )
    }

    #[test]
    fn round_trips() {
        let pack = sample();
        let decoded = Pack::decode(&pack.encode().unwrap()).unwrap();
        assert_eq!(decoded, pack);
    }

    #[test]
    fn preserves_update_bytes_exactly() {
        // CRDT bytes must survive verbatim; a lossy encoding would corrupt
        // history in a way that only shows up at restore time.
        let update: Vec<u8> = (0u8..=255).collect();
        let pack = Pack::new(
            vec![PackEntry {
                subject: "s".into(),
                update: update.clone(),
                envelopes: Vec::new(),
            }],
            vec![],
        );
        let decoded = Pack::decode(&pack.encode().unwrap()).unwrap();
        assert_eq!(decoded.entries[0].update, update);
    }

    #[test]
    fn an_unknown_format_is_refused() {
        let mut pack = sample();
        pack.format = 99;
        let encoded = pack.encode().unwrap();
        let err = Pack::decode(&encoded).unwrap_err().to_string();
        assert!(err.contains("format"), "{err}");
    }

    #[test]
    fn a_format_1_pack_still_opens() {
        // Vaults written before Phase 2 hold format-1 packs, and a build that
        // could not read them would make every existing backup unrestorable.
        let mut pack = sample();
        pack.format = 1;
        let decoded = Pack::decode(&pack.encode().unwrap()).unwrap();
        assert_eq!(decoded.format, 1);
        assert_eq!(decoded.entries.len(), 2);
        assert!(
            decoded.coverage.is_empty() && decoded.observed.is_empty(),
            "the lane maps did not exist in format 1 and must default to empty"
        );
    }

    #[test]
    fn a_checkpoint_carries_its_lane_maps() {
        let coverage = BTreeMap::from([("dev-a".to_string(), 7u32)]);
        let observed = BTreeMap::from([("dev-a".to_string(), 7u32), ("dev-b".to_string(), 3)]);
        let pack = Pack::checkpoint(vec![], vec!["gone".into()], coverage, observed);
        let decoded = Pack::decode(&pack.encode().unwrap()).unwrap();

        assert_eq!(decoded.coverage.get("dev-a"), Some(&7));
        assert_eq!(
            decoded.observed.get("dev-b"),
            Some(&3),
            "a lane can be observed without being covered: seen in the vault, \
             not provably held by the publisher"
        );
        assert_eq!(
            decoded.coverage.get("dev-b"),
            None,
            "claiming coverage the publisher cannot prove would let the control \
             plane delete segments nothing else holds"
        );
    }

    /// `recreated_after` is the one field added after 0.41.3. A build that
    /// predates it must read a pack that carries it, and this build a pack
    /// that does not.
    #[test]
    fn a_reader_without_recreated_after_reads_a_pack_that_has_it() {
        // The pack as 0.41.3 declares it.
        #[derive(Deserialize)]
        struct OldPack {
            format: u8,
            entries: Vec<PackEntry>,
            tombstones: Vec<String>,
            #[serde(default)]
            coverage: BTreeMap<String, u32>,
            #[serde(default)]
            observed: BTreeMap<String, u32>,
        }

        let mut pack = sample();
        pack.recreated_after.insert(
            "did:ad:drive/resource-a".into(),
            BTreeMap::from([("dev-a".to_string(), 3u32)]),
        );
        let encoded = pack.encode().unwrap();
        let old: OldPack = rmp_serde::from_slice(&encoded).unwrap();
        assert_eq!(old.format, PACK_FORMAT);
        assert_eq!(old.entries, pack.entries);
        assert_eq!(old.tombstones, pack.tombstones);
        assert!(old.coverage.is_empty() && old.observed.is_empty());
        assert_eq!(Pack::decode(&encoded).unwrap(), pack);

        // Not written when empty: a pack that re-creates nothing is byte for
        // byte what it was before the field existed.
        let plain = sample();
        let bytes = plain.encode().unwrap();
        assert!(!bytes.windows(15).any(|w| w == b"recreated_after"));
        assert!(Pack::decode(&bytes).unwrap().recreated_after.is_empty());
    }

    /// `deleted_at` came after `recreated_after`: a reader that knows only
    /// that one (or neither) still reads a checkpoint that carries it.
    #[test]
    fn a_reader_without_deleted_at_reads_a_checkpoint_that_has_it() {
        #[derive(Deserialize)]
        struct PreviousPack {
            format: u8,
            entries: Vec<PackEntry>,
            tombstones: Vec<String>,
            #[serde(default)]
            coverage: BTreeMap<String, u32>,
            #[serde(default)]
            observed: BTreeMap<String, u32>,
            #[serde(default)]
            recreated_after: BTreeMap<String, Deletions>,
        }

        let mut pack = Pack::checkpoint(
            sample().entries,
            vec!["did:ad:drive/gone".into()],
            BTreeMap::from([("dev-a".to_string(), 2u32)]),
            BTreeMap::from([("dev-a".to_string(), 2u32)]),
        );
        pack.deleted_at.insert(
            "did:ad:drive/gone".into(),
            BTreeMap::from([("checkpoint:dev-a".to_string(), 4u32)]),
        );
        let encoded = pack.encode().unwrap();
        let previous: PreviousPack = rmp_serde::from_slice(&encoded).unwrap();
        assert_eq!(previous.format, PACK_FORMAT);
        assert_eq!(previous.entries, pack.entries);
        assert_eq!(previous.tombstones, pack.tombstones);
        assert_eq!(previous.coverage, pack.coverage);
        assert_eq!(previous.observed, pack.observed);
        assert!(previous.recreated_after.is_empty());
        assert_eq!(Pack::decode(&encoded).unwrap(), pack);

        let plain = sample();
        let bytes = plain.encode().unwrap();
        assert!(!bytes.windows(10).any(|w| w == b"deleted_at"));
        assert!(Pack::decode(&bytes).unwrap().deleted_at.is_empty());
    }

    /// `contains` is additive too: an older reader reads a checkpoint that
    /// declares it, and a checkpoint without it contains nothing.
    #[test]
    fn a_reader_without_contains_reads_a_checkpoint_that_has_it() {
        #[derive(Deserialize)]
        struct PreviousPack {
            format: u8,
            #[serde(default)]
            coverage: BTreeMap<String, u32>,
        }

        let mut pack = Pack::checkpoint(
            sample().entries,
            Vec::new(),
            BTreeMap::from([("dev-a".to_string(), 2u32)]),
            BTreeMap::new(),
        );
        pack.contains = BTreeSet::from([3, 4]);
        let encoded = pack.encode().unwrap();
        let previous: PreviousPack = rmp_serde::from_slice(&encoded).unwrap();
        assert_eq!(previous.format, PACK_FORMAT);
        assert_eq!(previous.coverage, pack.coverage);
        assert_eq!(Pack::decode(&encoded).unwrap().contains, pack.contains);

        let bytes = sample().encode().unwrap();
        assert!(!bytes.windows(8).any(|w| w == b"contains"));
        assert!(Pack::decode(&bytes).unwrap().contains.is_empty());
    }

    #[test]
    fn garbage_errors_rather_than_panics() {
        assert!(Pack::decode(b"not a pack").is_err());
        assert!(Pack::decode(&[]).is_err());
    }

    #[test]
    fn empty_is_detected() {
        assert!(Pack::new(vec![], vec![]).is_empty());
        assert!(!sample().is_empty());
        // A pack carrying only deletions still has to be uploaded.
        assert!(!Pack::new(vec![], vec!["gone".into()]).is_empty());
    }
}
