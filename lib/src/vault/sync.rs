//! Backup and restore — Phases 1 and 2 of
//! `atomic-saas/planning/CLOUD_VAULT_ARCHITECTURE.md`.
//!
//! One pass produces one object. Usually a **delta pack**: the resources whose
//! Loro version vector moved since this lane's cursor, exported as updates
//! against that cursor. Periodically a **checkpoint**: every resource's whole
//! oplog, self-sufficient, the anchor a delta chain hangs off and the thing
//! that lets the control plane delete what came before it.
//!
//! The Phase 1 shape exported every resource's whole oplog on every pass, so a
//! drive's stored bytes tracked how often somebody pressed "Back up now" rather
//! than how much data they had — five backups of an unchanged drive cost five
//! copies of it. Now an unchanged drive costs nothing at all: a pass whose
//! version vectors all match the cursor produces no object.
//!
//! Restore is order-independent and idempotent within a group, and that is a
//! property of Loro rather than of this code: ops are deduplicated by
//! `(peerId, counter)`, so importing the same pack twice, or importing lanes
//! from several devices in any order, converges on the same state. That is what
//! makes per-device lanes safe without a shared manifest or compare-and-swap.
//!
//! What Loro does *not* make order-independent is a delete racing a create for
//! the same subject, because a tombstone is applied by this code and not by the
//! CRDT. [`plan_restore`] decides the order around a checkpoint. Between two
//! lanes no order is right, so there the result must not depend on one: see
//! [`admit`].

use super::dek::DriveVaultKey;
use super::envelope::{self, ObjectKind};
use super::lane::OwnLane;
pub use super::object_key::{
    blob_object_key, blob_prefix, checkpoint_key, checkpoint_prefix, drive_prefix, lane_prefix,
    parse_blob_key, parse_checkpoint_key, parse_segment_key, segment_key,
};
use super::pack::{Deletions, Pack, PackEntry};
use super::parts::{self, ObjectSplit, Sealed};
use super::staged::{keep_envelopes, write_rows, Merged, Staged, StagedDoc};
use super::store::VaultObjectStore;
use crate::db::{plugin_release::PluginRelease, Db};
use crate::errors::AtomicResult;
use crate::loro::AtomicLoroDoc;
use crate::resources::Resource;
use crate::storelike::Storelike;
use crate::sync::engine::{parents_in_drive, Chain};
use crate::Subject;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{btree_map::Entry, BTreeMap, BTreeSet, HashSet};
use tokio::sync::OwnedMutexGuard;

/// A resource's Loro oplog version vector, as peer-id string → counter.
///
/// The same shape `AtomicLoroDoc::oplog_vv_map` and the sync engine already
/// use, kept as a `BTreeMap` here so a serialized cursor is byte-stable.
pub type VersionVectorMap = BTreeMap<String, i32>;

/// Local record of what a lane has already backed up.
///
/// Not uploaded and not part of the format — purely this device's memory,
/// which is `CLOUD_VAULT_ARCHITECTURE.md` decision 2 holding: incremental
/// cursors live in each device's local `Db`, never in shared metadata, so no
/// uploaded object is ever O(resources).
///
/// It does two jobs. The cursors are what makes a pass incremental: a resource
/// whose version vector still matches its cursor has not changed since this
/// lane last shipped it, and costs nothing. And the cursor set is how a
/// deletion is *detected* — a subject that was in the cursor and is gone from
/// this walk was removed, and a backup that cannot express that would restore
/// data its owner deleted.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LaneState {
    /// Subject `pure_id()` → the oplog version vector this lane has shipped.
    ///
    /// An absent subject, or an empty vector, means "ship the whole oplog" —
    /// which is what a brand-new resource and a freshly-upgraded device both
    /// need, and is always safe because it is a superset of what is missing.
    #[serde(default)]
    pub cursors: BTreeMap<String, VersionVectorMap>,
    /// Subject `pure_id()` → the newest envelope `createdAt` (Unix ms) this
    /// lane has shipped. A delta pack carries only envelopes at or after it,
    /// so under `all` retention an edit does not re-ship every earlier
    /// envelope. Absent means "ship every envelope", which is what a lane
    /// written before this field existed needs; checkpoints always ship all.
    #[serde(default)]
    pub envelope_cursors: BTreeMap<String, i64>,
    /// Segments this lane has written since the last checkpoint it took part in.
    #[serde(default)]
    pub segments_since_checkpoint: u32,
    /// Sealed bytes written since then. Drives the "a checkpoint would pay for
    /// itself" half of [`CheckpointPolicy`].
    #[serde(default)]
    pub bytes_since_checkpoint: u64,
    /// Sealed size of the last checkpoint this device wrote, or 0 if it has
    /// never written one.
    #[serde(default)]
    pub last_checkpoint_bytes: u64,
    /// Lanes this device has provably imported, device pubkey → highest
    /// segment. A checkpoint may claim coverage for these, because importing a
    /// segment means holding its ops; it may not claim coverage for a lane it
    /// has only seen listed.
    // Old coverage records lack the corresponding deletion inventory.
    // Rebuild coverage on the next restore, while keeping export cursors.
    #[serde(default, rename = "imported_lanes_with_tombstones")]
    pub imported_lanes: BTreeMap<String, u32>,
    /// Deletions applied from a pack or acknowledged by an upload. Subsequent
    /// checkpoints must retain them while previous checkpoints can replay.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub checkpoint_tombstones: BTreeSet<String>,
    /// The newest checkpoint this device holds in full: one it applied, or
    /// one it wrote itself (recorded by [`commit_lane_state`], once the upload
    /// under that number is confirmed). Together with
    /// [`Self::imported_lanes`] this is the download cursor of a pull
    /// ([`plan_pull`]): a checkpoint at or below this number is never fetched
    /// again.
    #[serde(default)]
    pub applied_checkpoint: u64,
    /// Subject → the deletions of it this device has applied, each named by
    /// the lane segment that stores its tombstone. While the subject is gone
    /// these are what an entry has to name to bring it back; once it exists
    /// again they are what its entries are stamped with
    /// ([`Pack::recreated_after`]). Only subjects that were ever deleted are
    /// here. A deletion that reached the vault inside a checkpoint is named by
    /// that checkpoint ([`Pack::deleted_at`]); one in a checkpoint that does
    /// not name it (written before that field) is not recorded.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub deleted_at: BTreeMap<String, Deletions>,
    /// Checkpoints whose content this device holds: each one it wrote
    /// (recorded by [`commit_lane_state`], once confirmed) or applied in full,
    /// plus every checkpoint those declared they contain ([`Pack::contains`]).
    /// The next checkpoint it writes declares these, so the control plane can
    /// delete them and a restore can skip them. Kept to the newest
    /// [`MAX_CONTAINED_CHECKPOINTS`].
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub held_checkpoints: BTreeSet<u64>,
    /// Ids of the pinned plugin Releases that are in the vault already
    /// ([`Pack::releases`]), so a delta carries each one once.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub releases: BTreeSet<String>,
    /// How much of the key log of each agent (in hex) is in the vault already
    /// ([`Pack::agent_logs`]). A log only grows.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub agent_logs: BTreeMap<String, usize>,
    /// Lanes this store wrote before it kept a lane of its own. Copies of the
    /// data on other computers may still write such a lane, and their
    /// checkpoints cover segments they never read. So what is read from these
    /// lanes does not count as stored: this device ships it again in its own.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub unsure_lanes: BTreeSet<String>,
    /// This store let go of data it had read or written here
    /// ([`super::lane::distrust_lanes`]), so its own lane is read like any
    /// other, and covered only as far as [`Self::imported_lanes`] says.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reread_own: bool,
    /// How often that happened. A pass or an import that was under way then
    /// saw data that is gone, and may not record what it did.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub resets: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// How many earlier checkpoints one checkpoint declares it contains
/// ([`Pack::contains`]): the newest that many it holds. The control plane
/// refuses a longer list. Older ones are long pruned by then.
pub const MAX_CONTAINED_CHECKPOINTS: usize = 256;

impl LaneState {
    /// Record checkpoints as held, keeping the newest
    /// [`MAX_CONTAINED_CHECKPOINTS`].
    fn hold_checkpoints(&mut self, numbers: impl IntoIterator<Item = u64>) {
        self.held_checkpoints
            .extend(numbers.into_iter().filter(|&n| n > 0));
        while self.held_checkpoints.len() > MAX_CONTAINED_CHECKPOINTS {
            self.held_checkpoints.pop_first();
        }
    }

    /// What a checkpoint numbered `n` written now provably contains: the held
    /// checkpoints below it. [`Self::applied_checkpoint`] counts too, so a
    /// lane recorded before [`Self::held_checkpoints`] existed still declares
    /// the newest one it holds. That assumes older builds only raised
    /// `applied_checkpoint` once a checkpoint had applied in full: the
    /// control plane deletes what a checkpoint `contains` without waiting.
    fn contained_before(&self, n: u64) -> BTreeSet<u64> {
        let mut held = self.held_checkpoints.clone();
        held.insert(self.applied_checkpoint);
        held.into_iter()
            .filter(|&k| k > 0 && k < n)
            .rev()
            .take(MAX_CONTAINED_CHECKPOINTS)
            .collect()
    }

    /// The checkpoint a pull applies late to catch up, of `numbers` (the
    /// older checkpoints the control plane keeps because nothing contains
    /// them): the oldest that is older than the newest this device holds and
    /// that it does not hold. None once it holds them all. Below the oldest
    /// held one, when [`Self::held_checkpoints`] is full, nothing is: holding
    /// it would push it straight out again.
    fn catch_up_checkpoint(&self, numbers: impl IntoIterator<Item = u64>) -> Option<u64> {
        let full = self.held_checkpoints.len() >= MAX_CONTAINED_CHECKPOINTS;
        let oldest_held = self.held_checkpoints.first().copied().unwrap_or(0);
        numbers
            .into_iter()
            .filter(|&n| {
                n > 0
                    && n < self.applied_checkpoint
                    && !self.held_checkpoints.contains(&n)
                    && !(full && n < oldest_held)
            })
            .min()
    }

    /// Read what a pre-Phase-2 build wrote, or a fresh state.
    ///
    /// Phase 1 stored a bare `Vec<String>` of the subjects the last pack held.
    /// Those become cursors with no version vector — "ship everything" — so the
    /// first pass after an upgrade is a full export and every pass after it is
    /// incremental. The alternative would be inventing version vectors for
    /// history we never recorded, which would silently skip ops that were never
    /// backed up.
    pub(super) fn decode(bytes: &[u8]) -> Self {
        if let Ok(state) = serde_json::from_slice::<LaneState>(bytes) {
            return state;
        }
        if let Ok(subjects) = serde_json::from_slice::<Vec<String>>(bytes) {
            return Self {
                cursors: subjects
                    .into_iter()
                    .map(|subject| (subject, VersionVectorMap::new()))
                    .collect(),
                ..Default::default()
            };
        }
        Self::default()
    }

    fn remember_tombstones(&mut self, store: &Db, subjects: impl IntoIterator<Item = String>) {
        self.checkpoint_tombstones.extend(subjects);
        self.checkpoint_tombstones
            .retain(|subject| crate::sync::tombstones::is_tombstoned(store, subject));
    }

    /// Subjects this lane believes it has backed up.
    fn known_subjects(&self) -> impl Iterator<Item = &String> {
        self.cursors.keys()
    }
}

pub(super) fn lane_state_prefix(drive_pseudonym: &str) -> Vec<u8> {
    format!("vault-lane:{drive_pseudonym}:").into_bytes()
}

pub(super) fn lane_state_key(drive_pseudonym: &str, device_pubkey: &str) -> Vec<u8> {
    [
        lane_state_prefix(drive_pseudonym),
        device_pubkey.as_bytes().to_vec(),
    ]
    .concat()
}

pub(super) fn pending_lane_state_prefix(drive_pseudonym: &str) -> Vec<u8> {
    format!("vault-lane-pending:{drive_pseudonym}:").into_bytes()
}

/// Where a not-yet-uploaded export parks its lane state.
///
/// Sealing and *storing* are two steps for a hosted vault: the client seals
/// locally and something else pushes the bytes at object storage afterwards.
/// Recording the lane as backed up at seal time would mean a failed upload
/// still advanced the cursor, and the next pass would export deltas against a
/// segment that does not exist in the vault — a hole no later pass would ever
/// fill. So the export writes here, and [`commit_lane_state`] promotes it once
/// the upload is confirmed.
fn pending_lane_state_key(drive_pseudonym: &str, device_pubkey: &str, segment: u32) -> Vec<u8> {
    [
        pending_lane_state_prefix(drive_pseudonym),
        format!("{device_pubkey}:{segment}").into_bytes(),
    ]
    .concat()
}

pub fn read_lane_state(store: &Db, drive_pseudonym: &str, device_pubkey: &str) -> LaneState {
    store
        .kv
        .get(
            crate::db::trees::Tree::PluginMeta,
            &lane_state_key(drive_pseudonym, device_pubkey),
        )
        .ok()
        .flatten()
        .map(|bytes| LaneState::decode(&bytes))
        .unwrap_or_default()
}

/// Forget which ops this lane shipped, because they are under a key that is
/// no longer read. The next import records again what the vault holds, and the
/// export after it brings the rest. The subjects stay known, so a deletion
/// that was not shipped yet still is.
pub(crate) fn forget_shipped(
    store: &Db,
    drive_pseudonym: &str,
    device_pubkey: &str,
) -> AtomicResult<()> {
    let _guard = LANE_STATE_WRITE
        .lock()
        .map_err(|_| "vault lane lock poisoned")?;
    let mut state = read_lane_state(store, drive_pseudonym, device_pubkey);
    state.cursors.values_mut().for_each(VersionVectorMap::clear);
    state.envelope_cursors.clear();
    store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        &lane_state_key(drive_pseudonym, device_pubkey),
        &serde_json::to_vec(&state)?,
    )
}

/// Overwrite this lane's committed state, for tests that need a state no
/// pass produces.
#[cfg(test)]
pub(crate) fn write_lane_state(
    store: &Db,
    drive_pseudonym: &str,
    device_pubkey: &str,
    state: &LaneState,
) {
    store
        .kv
        .insert(
            crate::db::trees::Tree::PluginMeta,
            &lane_state_key(drive_pseudonym, device_pubkey),
            &serde_json::to_vec(state).unwrap(),
        )
        .unwrap();
}

// Confirmation and restore both modify the same lane metadata. Hold this
// only across synchronous metadata operations, never while replaying packs.
static LANE_STATE_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(super) fn lock_lane_state() -> AtomicResult<std::sync::MutexGuard<'static, ()>> {
    Ok(LANE_STATE_WRITE
        .lock()
        .map_err(|_| "vault lane lock poisoned")?)
}

/// Promote a parked export to this lane's committed state.
///
/// Call once the segment is durably in the vault. Until then the previous
/// state stands, so a failed upload is retried against the same view of what
/// has been backed up rather than one that assumed success.
///
/// A no-op when nothing was parked for that segment, so a caller that
/// double-confirms does no harm. A segment is recorded in [`OwnLane`] in the
/// same step; a checkpoint takes no segment number.
pub fn commit_lane_state(
    store: &Db,
    drive_pseudonym: &str,
    device_pubkey: &str,
    segment: u32,
) -> AtomicResult<()> {
    use crate::db::trees::{Method, Operation, Tree};

    let _guard = lock_lane_state()?;
    let pending_key = pending_lane_state_key(drive_pseudonym, device_pubkey, segment);
    let Some(bytes) = store.kv.get(Tree::PluginMeta, &pending_key)? else {
        return Ok(());
    };

    let mut state: LaneState =
        serde_json::from_slice(&bytes).map_err(|e| format!("malformed pending lane state: {e}"))?;
    // Only the export cursors belong to the parked snapshot. Imports may have
    // finished while its upload was in flight.
    let committed = read_lane_state(store, drive_pseudonym, device_pubkey);
    // An import that finished meanwhile may have raised a cursor past what was
    // parked. Both are claims about ops that are in the vault, so keep the
    // higher of the two per peer.
    // An empty one says to ship the whole resource, also after an import: see
    // `carry` in the export.
    for (subject, cursor) in &mut state.cursors {
        if cursor.is_empty() {
            continue;
        }
        if let Some(imported) = committed.cursors.get(subject) {
            raise_cursor(cursor, imported);
        }
    }
    // The parked number is the checkpoint this pass wrote, if it wrote one:
    // confirmed now, and held here by definition. Recorded only at this point,
    // so a pass that never got confirmed under that number (a failed upload, a
    // crash, a number another device took) leaves it unrecorded, which costs
    // one download of this device's own checkpoint and never skips another's.
    state.applied_checkpoint = state.applied_checkpoint.max(committed.applied_checkpoint);
    // Likewise held: the parked state adds the checkpoint this pass wrote.
    state.hold_checkpoints(committed.held_checkpoints);
    state.imported_lanes = committed.imported_lanes;
    // A lane read back up to its head stays read with each segment it adds.
    if state.reread_own && state.segments_since_checkpoint > 0 {
        let read = state
            .imported_lanes
            .get(device_pubkey)
            .copied()
            .unwrap_or(0);
        if read.checked_add(1) == Some(segment) {
            state
                .imported_lanes
                .insert(device_pubkey.to_string(), segment);
        }
    }
    // The parked record adds one thing: the segment (or the checkpoint) this
    // pass stored its own tombstones in. Everything else is what the imports
    // recorded.
    let parked = std::mem::replace(&mut state.deleted_at, committed.deleted_at);
    let own_checkpoint = checkpoint_seat(device_pubkey);
    for (subject, deletions) in parked {
        for lane in [device_pubkey, own_checkpoint.as_str()] {
            if let Some(at) = deletions.get(lane) {
                raise_deletion(
                    state.deleted_at.entry(subject.clone()).or_default(),
                    lane,
                    *at,
                );
            }
        }
    }
    state.remember_tombstones(store, committed.checkpoint_tombstones);
    let mut operations = vec![
        Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: lane_state_key(drive_pseudonym, device_pubkey),
            val: Some(serde_json::to_vec(&state)?),
        },
        Operation {
            tree: Tree::PluginMeta,
            method: Method::Delete,
            key: pending_key,
            val: None,
        },
    ];
    // A checkpoint pass sets this to 0, a segment raises it.
    let wrote_segment = state.segments_since_checkpoint > 0;
    if let Some(mut own) = OwnLane::read(store, drive_pseudonym)
        .filter(|own| wrote_segment && own.lane == device_pubkey)
    {
        own.segment = segment;
        operations.push(own.write(drive_pseudonym)?);
    }
    store.kv.apply_batch(&operations)
}

/// Raise `cursor` to at least `to`, peer by peer.
fn raise_cursor(cursor: &mut VersionVectorMap, to: &VersionVectorMap) {
    for (peer, counter) in to {
        let at = cursor.entry(peer.clone()).or_default();
        *at = (*at).max(*counter);
    }
}

pub(super) fn raise_deletion(deletions: &mut Deletions, lane: &str, segment: u32) {
    let at = deletions.entry(lane.to_string()).or_default();
    *at = (*at).max(segment);
}

/// The lane a deletion that first reached the vault in `device`'s checkpoint
/// is named by, with the checkpoint's number ([`Pack::deleted_at`]). Never a
/// device pubkey, so it never names a segment.
fn checkpoint_seat(device: &str) -> String {
    format!("checkpoint:{device}")
}

pub(super) fn is_checkpoint_seat(lane: &str) -> bool {
    lane.starts_with("checkpoint:")
}

/// What one import learned, recorded in the lane state once it is done.
#[derive(Default)]
struct ImportProgress {
    /// Coverage of the anchor checkpoint, when it applied in full.
    checkpoint: BTreeMap<String, u32>,
    /// The number of that anchor.
    applied_checkpoint: Option<u64>,
    /// Checkpoints that applied in full, anchor or older, and what each
    /// declared it contains ([`LaneState::held_checkpoints`]).
    held_checkpoints: BTreeSet<u64>,
    /// Lane → segments that applied in full.
    segments: BTreeMap<String, Vec<u32>>,
    tombstones: BTreeSet<String>,
    /// Subject → the version the imported objects reach, peer by peer. Only
    /// from entries that applied in full, so every op below it is both in the
    /// vault (it came out of a vault object) and in this store.
    shipped: BTreeMap<String, VersionVectorMap>,
    /// Subjects an imported object deleted. The deletion is in the vault, so
    /// this lane has nothing left to say about them.
    deleted: BTreeSet<String>,
    /// Subjects whose stored document an entry took the place of
    /// ([`Admit::Fresh`]). Their old cursor describes the document that was
    /// deleted, so it goes, as for a deletion.
    replaced: BTreeSet<String>,
    /// [`LaneState::deleted_at`] of every subject this import changed it for.
    /// Empty means the record is dropped.
    deleted_at: BTreeMap<String, Deletions>,
    /// Plugin Releases an imported object carried ([`LaneState::releases`]).
    releases: BTreeSet<String>,
    /// Key logs an imported object carried ([`LaneState::agent_logs`]).
    agent_logs: BTreeMap<String, usize>,
}

impl ImportProgress {
    fn credit(&mut self, credit: Credit) {
        match credit {
            Credit::Segment(lane, segment) => self.segments.entry(lane).or_default().push(segment),
            Credit::Anchor(n, coverage, contains) => {
                self.applied_checkpoint = Some(n);
                self.checkpoint = coverage;
                self.held_checkpoints.insert(n);
                self.held_checkpoints.extend(contains);
            }
            Credit::Checkpoint(n, contains) => {
                self.held_checkpoints.insert(n);
                self.held_checkpoints.extend(contains);
            }
            Credit::None => {}
        }
    }
}

/// Record what an import proved, after the data itself is stored.
///
/// Coverage is recorded only through an applied checkpoint or a contiguous run
/// of imported segments. A later delta can apply independently without filling
/// a gap, and claiming that gap would let the control plane delete it.
///
/// The export cursors move here too: ops that came out of a vault object are in
/// the vault, so the next pass must not ship them again. A cursor is raised
/// only to what the imported objects themselves reach, never to the document's
/// own version: ops this device authored and has not uploaded are in no object,
/// so they stay above the cursor and the next pass ships them. This runs after
/// the import stored its data; a crash in between leaves the cursors behind,
/// which costs a duplicate upload and never a skipped one.
fn record_restore_progress(
    store: &Db,
    drive_pseudonym: &str,
    device_pubkey: &str,
    resets: u32,
    progress: ImportProgress,
) -> AtomicResult<()> {
    use crate::db::trees::Tree;

    let _guard = lock_lane_state()?;
    let mut state = read_lane_state(store, drive_pseudonym, device_pubkey);
    if state.resets != resets {
        return Err("Data left this device during the import; read the vault again".into());
    }
    for (lane, segment) in progress.checkpoint {
        let covered = state.imported_lanes.entry(lane).or_default();
        *covered = (*covered).max(segment);
    }
    for (lane, mut imported) in progress.segments {
        imported.sort_unstable();
        let covered = state.imported_lanes.entry(lane).or_default();
        for segment in imported {
            if covered.checked_add(1) == Some(segment) {
                *covered = segment;
            }
        }
    }
    state.imported_lanes.retain(|_, covered| *covered > 0);
    if let Some(n) = progress.applied_checkpoint {
        state.applied_checkpoint = state.applied_checkpoint.max(n);
        // It takes the place of what came before, and a device that knows no
        // key logs writes it without them.
        state.agent_logs.clear();
    }
    state.hold_checkpoints(progress.held_checkpoints);
    for subject in progress.deleted.iter().chain(&progress.replaced) {
        state.cursors.remove(subject);
        state.envelope_cursors.remove(subject);
    }
    for (subject, reached) in &progress.shipped {
        raise_cursor(state.cursors.entry(subject.clone()).or_default(), reached);
    }
    for (subject, deletions) in progress.deleted_at {
        if deletions.is_empty() {
            state.deleted_at.remove(&subject);
        } else {
            state.deleted_at.insert(subject, deletions);
        }
    }
    state.remember_tombstones(store, progress.tombstones);
    state.releases.extend(progress.releases);
    for (agent, len) in progress.agent_logs {
        let known = state.agent_logs.entry(agent).or_default();
        *known = len.max(*known);
    }
    store.kv.insert(
        Tree::PluginMeta,
        &lane_state_key(drive_pseudonym, device_pubkey),
        &serde_json::to_vec(&state)?,
    )
}

/// What kind of object a pass produced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SegmentKind {
    /// A delta against this lane's cursor. Needs the checkpoint it hangs off.
    Pack,
    /// Every resource's whole oplog. Restores the drive on its own.
    Checkpoint,
}

/// When a pass should write a checkpoint instead of a delta.
///
/// Both thresholds bound something real. `max_segments` bounds *restore cost*:
/// a restore replays the anchor plus every delta after it, so an unbounded
/// chain is an unbounded restore, and a chain with one missing link is a
/// restore that comes up short. `bytes_ratio` bounds *stored size*: once the
/// deltas since the last checkpoint outweigh the checkpoint itself, taking a
/// new one and letting the control plane drop the chain is strictly cheaper.
///
/// An idle drive trips neither, which is the point — it writes nothing at all.
#[derive(Debug, Clone, Copy)]
pub struct CheckpointPolicy {
    pub max_segments: u32,
    pub bytes_ratio: f64,
    /// How much edit history a checkpoint keeps. Only consulted when the pass
    /// *is* a checkpoint; delta packs always carry exactly the new ops.
    pub history: HistoryKeep,
}

/// What a checkpoint keeps of each resource's edit history.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum HistoryKeep {
    /// Every resource's whole oplog, plus the signed commit envelopes that
    /// attribute it. What "Compress now" and the automatic cadence write.
    #[default]
    Full,
    /// A Loro *shallow snapshot* per resource at its current frontiers: all
    /// current values, none of the edit history before them. No envelopes are
    /// shipped either, since they attribute changes that are no longer in the
    /// pack. This is "Discard history": the vault keeps only the current
    /// state. Devices keep whatever history they hold locally.
    CurrentStateOnly,
}

impl Default for CheckpointPolicy {
    fn default() -> Self {
        Self {
            max_segments: 64,
            bytes_ratio: 1.0,
            history: HistoryKeep::Full,
        }
    }
}

impl CheckpointPolicy {
    fn wants_checkpoint(&self, state: &LaneState, drive_has_checkpoint: bool) -> bool {
        // No anchor in the vault at all: this pass has to be one, or every
        // delta it writes hangs off nothing. Also the upgrade path — a lane
        // whose cursors came from Phase 1 has no version vectors, so this pass
        // is a full export regardless and may as well be published as the
        // anchor it already is.
        if !drive_has_checkpoint {
            return true;
        }
        if state.segments_since_checkpoint >= self.max_segments {
            return true;
        }
        state.last_checkpoint_bytes > 0
            && state.bytes_since_checkpoint as f64
                >= state.last_checkpoint_bytes as f64 * self.bytes_ratio
    }
}

/// Outcome of one backup pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupSummary {
    pub kind: SegmentKind,
    pub object_key: String,
    /// Resources whose history this object carries.
    pub resources: usize,
    /// Resources the walk found and skipped because their version vector still
    /// matched the cursor. The whole point of Phase 2, and worth surfacing: on
    /// a healthy incremental pass this is nearly the whole drive.
    pub unchanged: usize,
    pub tombstones: usize,
    pub sealed_bytes: u64,
    /// Checkpoints only — the lanes this object provably subsumes, which is
    /// what the control plane prunes against. Empty for a delta pack.
    pub coverage: BTreeMap<String, u32>,
    /// Checkpoints only — earlier checkpoints this one provably contains
    /// ([`Pack::contains`]), ascending. Published with the coverage; the
    /// control plane deletes them. Empty for a delta pack.
    pub contains: Vec<u64>,
    /// Keys of the parts the object was cut into, in order, when it did not
    /// fit in one ([`parts`]). Empty for a whole object. The parts are stored
    /// before the head at `object_key`.
    pub parts: Vec<String>,
    /// The object needs more parts than allowed. Nothing was stored and the
    /// lane did not move; `sealed_bytes` is what it would have taken.
    pub too_large: bool,
}

/// Outcome of one restore pass.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RestoreSummary {
    pub packs_read: usize,
    pub resources_restored: usize,
    pub tombstones_applied: usize,
    /// Objects the plan deliberately did not read because a checkpoint already
    /// subsumes them.
    pub objects_skipped: usize,
    /// Objects that could not be opened or fully applied. A non-zero count
    /// indicates a partial restore even when other objects were applied.
    pub objects_unreadable: usize,
    /// Entries and deletions left out because they are about a subject
    /// outside the drive being restored. Only counted when the caller named
    /// the drive (see [`import_vault_batch_into`]).
    pub out_of_scope: usize,
    /// Of [`Self::out_of_scope`], the entries whose drive could not be told:
    /// a DID resource that is not stamped with the drive, and whose `parent`
    /// chain, in this store and in the restored data, does not reach it.
    pub drive_unknown: usize,
    /// Subjects an object wrote to, as `pure_id()`. A host that keeps its own
    /// copy of a resource in memory (the browser store) has to merge these, or
    /// its next write puts the older document back. Entries left out of the
    /// drive are not in it: nothing was written for them.
    pub changed: BTreeSet<String>,
    /// Subjects an object deleted.
    pub removed: BTreeSet<String>,
    /// The subjects among `changed` whose stored document is not a
    /// continuation of the one this device held: an entry took the place of
    /// what was stored ([`Admit::Fresh`]), or a deleted subject was stored
    /// again (re-created by another device, or deleted and re-created within
    /// this import). A host's copy in memory is then the resource that was
    /// deleted. Merging the stored document into it, or it into the stored
    /// document, would bring the deleted content back, so the host drops its
    /// copy and reads the stored one.
    pub replaced: BTreeSet<String>,
}

/// What a restore of one drive may touch: the drive, what is stamped as
/// belonging to it, and the agents that travel with it (see
/// [`drive_agent_subjects`]). The same rule a peer session holds incoming
/// data to. A vault is written by every device that has the drive key, so a
/// pack is held to its drive rather than trusted to stay inside it.
struct RestoreScope {
    usage: VaultUse,
    drive: Subject,
    drive_id: String,
    base_domain: Option<String>,
}

impl RestoreScope {
    fn new(store: &Db, drive: &Subject, usage: VaultUse) -> Self {
        let drive = store.normalize_subject(drive);
        Self {
            usage,
            drive_id: crate::identifiers::canonicalize_scheme(&drive.pure_id()),
            drive,
            base_domain: store.get_base_domain(),
        }
    }

    fn is_drive(&self, subject: &Subject) -> bool {
        let subject = Subject::from_raw(subject.as_str(), self.base_domain.as_deref());
        crate::identifiers::canonicalize_scheme(&subject.pure_id()) == self.drive_id
    }

    /// Whether `resource` belongs to the drive by what it says itself: its
    /// subject, its `drive` stamp, or being a drive itself. A stamp that names
    /// something else can be behind (see [`Self::place_stamped`]). `None` for a
    /// DID resource with none of these, whose drive only its `parent` chain can
    /// tell (see [`Self::place`]).
    fn by_stamp(&self, resource: &Resource) -> Option<bool> {
        let subject = resource.get_subject();
        if self.is_drive(subject) {
            return Some(true);
        }
        if let Some(drive) = resource.get_drive() {
            return Some(self.is_drive(&drive));
        }
        // No stamp: an agent, or a URL subject from before stamps, which is
        // in a drive through `parent` and is judged on what the store holds.
        if subject.is_agent_did() || !subject.is_did() {
            return Some(true);
        }
        None
    }

    /// Where `resource` stands: by its own stamp, or else by the first
    /// resource up its `parent` chain that says, looked up among `pending`
    /// and `staged` (restored data not yet written) and then in the store.
    async fn place(
        &self,
        store: &Db,
        resource: &Resource,
        pending: &BTreeMap<String, PendingEntry>,
        staged: &mut Staged,
    ) -> AtomicResult<Placement> {
        if self.by_stamp(resource).is_some() {
            return Ok(self.place_stamped(store, resource, pending, staged));
        }
        let mut current = resource.clone();
        for _ in 0..crate::hierarchy::MAX_PARENT_DEPTH {
            let Ok(parent) = current.get(crate::urls::PARENT) else {
                return Ok(Placement::Unknown);
            };
            let parent = store.normalize_subject(&Subject::from(parent.to_string()));
            if self.is_drive(&parent) {
                return Ok(Placement::Inside);
            }
            let next = match pending.get(&pending_key(store, &parent)) {
                Some(held) => held.resource.clone(),
                None => match staged.resource(&parent.pure_id()) {
                    Some(staged) => staged,
                    None => match store.get_resource(&parent).await {
                        Ok(stored) => stored,
                        Err(_) => return Ok(Placement::Unknown),
                    },
                },
            };
            let next_subject = next.get_subject();
            if next.get_drive().is_some() {
                return Ok(self.place_stamped(store, &next, pending, staged));
            }
            if !next_subject.is_did() {
                return self.place_url(store, next_subject, staged).await;
            }
            if next_subject.is_agent_did() {
                return Ok(Placement::Unknown);
            }
            current = next;
        }
        Ok(Placement::Unknown)
    }

    /// By the stamp when it names the drive, else by the parents, which can be
    /// in the drive all the same (see [`parents_in_drive`]).
    fn place_stamped(
        &self,
        store: &Db,
        resource: &Resource,
        pending: &BTreeMap<String, PendingEntry>,
        staged: &Staged,
    ) -> Placement {
        if self.by_stamp(resource) == Some(true) {
            return Placement::Inside;
        }
        let known = |key: &str| known(key, pending, staged);
        match parents_in_drive(store, resource, &self.drive_id, known) {
            Chain::InDrive => Placement::Inside,
            Chain::Elsewhere => Placement::Outside,
            Chain::Missing(_) => Placement::Unknown,
        }
    }

    /// A URL subject without a stamp is in the drive through the `parent`
    /// chain the store holds.
    async fn place_url(
        &self,
        store: &Db,
        subject: &Subject,
        staged: &mut Staged,
    ) -> AtomicResult<Placement> {
        // The chain is read from the store alone.
        staged.flush(store).await?;
        if crate::sync::engine::drive_owner_chain(store, subject)
            .iter()
            .any(|owner| owner.is_within_drive(&self.drive))
        {
            Ok(Placement::Inside)
        } else {
            Ok(Placement::Outside)
        }
    }

    /// Whether a resource this store already has belongs to the drive. Its
    /// stored `parent` decides, not what the restore would make of it, nor a
    /// stamp from before a folder above it moved to another drive.
    async fn holds_stored(
        &self,
        store: &Db,
        resource: &Resource,
        staged: &mut Staged,
    ) -> AtomicResult<bool> {
        let subject = resource.get_subject();
        Ok(match self.by_stamp(resource) {
            Some(false) | None => {
                self.place(store, resource, &BTreeMap::new(), staged)
                    .await?
                    == Placement::Inside
            }
            Some(true) if resource.get(crate::urls::DRIVE_PROP).is_ok() => {
                self.is_drive(subject)
                    || crate::hierarchy::current_drive(store, resource)
                        .await
                        .is_some_and(|drive| self.is_drive(&drive))
            }
            Some(true) => {
                subject.is_did()
                    || self.place_url(store, subject, staged).await? == Placement::Inside
            }
        })
    }
}

/// Where a restored resource stands against the drive being restored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Placement {
    Inside,
    Outside,
    /// Nothing up its `parent` chain says yet: its parent may still come
    /// later in the restore.
    Unknown,
}

/// A restored resource whose drive is not known yet, kept until its parent
/// has been read.
///
/// `resource` is what was read of it so far, merged in memory, and only
/// answers where it stands. What gets written are the `entries` themselves,
/// through the same path as every other entry ([`write_admitted`]), so a held
/// entry that waits on history is retried like any other.
struct PendingEntry {
    subject: String,
    resource: Resource,
    /// The entries read for this subject, in replay order, each with the
    /// index of the object it came from (its credit waits on it).
    entries: Vec<(usize, PackEntry)>,
}

/// Restored data that is not in the store yet. A held item that names no
/// parent may still lack history that does, so it does not answer.
fn known<'a>(
    key: &str,
    pending: &'a BTreeMap<String, PendingEntry>,
    staged: &Staged,
) -> Option<Cow<'a, Resource>> {
    pending
        .get(key)
        .map(|held| &held.resource)
        .filter(|held| held.get(crate::urls::PARENT).is_ok())
        .map(Cow::Borrowed)
        .or_else(|| staged.resource(key).map(Cow::Owned))
}

fn pending_key(store: &Db, subject: &Subject) -> String {
    crate::identifiers::canonicalize_scheme(&store.normalize_subject(subject).pure_id())
}

/// What a scoped restore does with one entry.
enum Admission {
    /// In the drive, and merged into the staged document of its subject. The
    /// entry comes back when it waits on history this store does not hold.
    Staged(Merged, Option<PackEntry>),
    /// In the drive: write these entries (the held ones for this subject, then
    /// this one), each with the index of its object.
    Write(Vec<(usize, PackEntry)>),
    /// Its drive is not known yet; held until its parent has been read.
    Held,
    /// Not in the drive: left out.
    Outside,
}

impl RestoreScope {
    /// Decide whether `entry`, read from object number `object`, may be
    /// written. Merges it, in memory, into what this store or the held entries
    /// already have for that subject, and places the result.
    ///
    /// `merges` says that the deletion rule ([`admit`]) has nothing against
    /// the entry. The document merged here is then the one to write, and is
    /// staged instead of being read and merged a second time.
    async fn admit(
        &self,
        store: &Db,
        entry: PackEntry,
        object: usize,
        held: &mut BTreeMap<String, PendingEntry>,
        staged: &mut Staged,
        merges: bool,
    ) -> AtomicResult<Admission> {
        let subject = Subject::from_raw(&entry.subject, None);
        if self.usage != VaultUse::Personal && subject.is_agent_did() {
            return Ok(Admission::Outside);
        }
        let key = pending_key(store, &subject);

        // One still waiting for its parent carries on from what was read of
        // it so far. A stored one is judged by what the store holds.
        let (resource, entries, placement) = if let Some(pending) = held.remove(&key) {
            let (mut resource, mut entries) = (pending.resource, pending.entries);
            let doc = resource.build_state_doc()?;
            // One that does not import is reported when it is written.
            let _ = doc.import_update(&entry.update);
            resource.apply_state_doc(doc)?;
            entries.push((object, entry));
            let placement = self.place(store, &resource, held, staged).await?;
            (resource, entries, placement)
        } else {
            let staged_key = staged.key(&entry.subject);
            if staged.contains(&staged_key) && !subject.is_did() {
                // Whether a URL subject is in the drive is read from the store.
                staged.flush(store).await?;
            }
            let earlier = staged.take(&staged_key);
            let was_staged = earlier.is_some();
            let mut doc = match earlier {
                // An earlier entry of this import got it admitted.
                Some(doc) => doc,
                None => {
                    let stored = store.get_resource(&subject).await.ok();
                    if let Some(existing) = &stored {
                        if !self.holds_stored(store, existing, staged).await? {
                            tracing::warn!(
                                "Cloud Vault restore: {} is kept in another drive here; \
                                 left as it is",
                                entry.subject
                            );
                            return Ok(Admission::Outside);
                        }
                    }
                    StagedDoc::new(&entry.subject, stored)?
                }
            };
            let merged = doc.merge(&entry);
            let placement = self.place(store, &doc.resource(), held, staged).await?;
            if merges && placement == Placement::Inside {
                let waiting = staged
                    .put(store, staged_key, doc, (object, entry), merged)
                    .await?;
                return Ok(Admission::Staged(merged, waiting));
            }
            if was_staged {
                staged
                    .put_back(store, staged_key, &entry.subject, doc.take_merged())
                    .await?;
            }
            (doc.into_resource()?, vec![(object, entry)], placement)
        };

        match placement {
            Placement::Inside => Ok(Admission::Write(entries)),
            Placement::Outside => {
                tracing::warn!(
                    "Cloud Vault restore: {subject} is not in the drive being restored; left out"
                );
                Ok(Admission::Outside)
            }
            // Its parent may come later: decided after the last object.
            Placement::Unknown => {
                held.insert(
                    key,
                    PendingEntry {
                        subject: subject.to_string(),
                        resource,
                        entries,
                    },
                );
                Ok(Admission::Held)
            }
        }
    }
}

/// The agents named in a drive's `read` and `write` rights.
///
/// A drive walk never reaches them: an agent resource has no parent, it is
/// nobody's child. Yet the name typed on the first device lives there, and on
/// an origin without a node — the hosted app — nowhere else. Restored from a
/// pack that leaves it out, the drive opens fine and settings shows an empty
/// name: the account came back, the person did not. So the agents a drive
/// grants rights to travel with it.
///
/// Rights the drive cannot be read for are treated as no agents: a drive that
/// exports at all has already been read once, and a missing property is the
/// ordinary case for a drive nobody was ever invited to.
async fn drive_agent_subjects(store: &Db, drive: &Subject) -> Vec<String> {
    let Ok(resource) = store.get_resource(drive).await else {
        return Vec::new();
    };

    [crate::urls::READ, crate::urls::WRITE]
        .iter()
        .filter_map(|right| resource.get(right).ok())
        .filter_map(|value| value.to_subjects(None).ok())
        .flatten()
        .filter(|subject| Subject::from_raw(subject, None).is_agent_did())
        .collect()
}

/// The plugin Releases that Installations among `subjects` pin, by id, as far
/// as this node's release cache holds them. A browser's store holds what a
/// vault brought it and what it fetched before a backup ([`seal_releases`]).
async fn pinned_releases(
    store: &Db,
    subjects: &HashSet<String>,
) -> BTreeMap<String, PluginRelease> {
    let mut query = crate::storelike::Query::new_class(crate::urls::INSTALLATION);
    query.for_agent = crate::agents::ForAgent::Sudo;
    query.include_nested = false;
    let installations = match store.query(&query).await {
        Ok(found) => found.subjects,
        Err(e) => {
            tracing::warn!("Cloud Vault: cannot list plugin installations: {e}");
            return BTreeMap::new();
        }
    };

    let mut releases = BTreeMap::new();
    for subject in installations {
        if !subjects.contains(&subject.pure_id()) {
            continue;
        }
        let Ok(installation) = store.get_resource(&subject).await else {
            continue;
        };
        let Ok(id) = installation.get(crate::urls::RELEASE_ID) else {
            continue;
        };
        let id = id.to_string();
        if let Ok(release) = store.get_plugin_release(&id) {
            releases.insert(id, release);
        }
    }
    releases
}

/// The key logs held here of who may read or write `drive`, by agent in hex.
/// None when this store takes none.
fn drive_agent_logs<'a>(
    store: &'a Db,
    drive: &Subject,
) -> impl Iterator<Item = AtomicResult<(String, Vec<u8>)>> + 'a {
    let sends = store.accepts_agent_logs();
    let agents = sends.then(|| crate::sync::agent_logs::named_agents(store, drive.as_str()));
    agents.into_iter().flatten().filter_map(|agent| {
        let log = store.agent_log(&agent).transpose()?;
        Some(log.map(|log| (hex::encode(agent), log)))
    })
}

/// Put a Release from a pack in this node's release cache, if it is the one
/// `id` names. An Installation pins the id, and the id is the content's hash,
/// so nothing else can take its place.
fn restore_release(store: &Db, id: &str, json: &str) -> AtomicResult<()> {
    let release: PluginRelease = serde_json::from_str(json)?;
    if release.id()? != id {
        return Err("its content does not match its id".into());
    }
    store.publish_plugin_release(&release)?;
    Ok(())
}

/// The plugin Releases that Installations in `drive` pin and this store holds,
/// as JSON by release id: what a backup of the drive would carry.
pub async fn drive_releases(store: &Db, drive: &Subject) -> AtomicResult<BTreeMap<String, String>> {
    let subjects = crate::sync::engine::collect_drive_subjects(store, drive).await;
    pinned_releases(store, &subjects)
        .await
        .into_iter()
        .map(|(id, release)| Ok((id, serde_json::to_string(&release)?)))
        .collect()
}

/// A pack with only plugin Releases (JSON by release id), sealed.
///
/// A browser's database runs in a worker that takes Releases one way: from a
/// vault object. A Release that came from the drive's server goes in through
/// that same door, and is checked against its id there. The object is never
/// uploaded, so it belongs under a throwaway pseudonym and key: under the
/// drive's own, the import would count the Releases as backed up.
pub fn seal_releases(
    key: &DriveVaultKey,
    releases: BTreeMap<String, String>,
) -> AtomicResult<Vec<u8>> {
    let mut pack = Pack::new(Vec::new(), Vec::new());
    pack.releases = releases;
    envelope::seal(key, ObjectKind::Pack, &pack.encode()?)
}

/// This resource's current oplog version vector, read without rebuilding it.
///
/// `vv_map_from_snapshot` parses the stored blob's header instead of replaying
/// the whole CRDT document, which is what makes an incremental pass cheap: an
/// unchanged drive is a header read per resource rather than a doc build per
/// resource. `None` means we could not read it cheaply, and the caller falls
/// back to building the doc — never to assuming nothing changed.
fn cheap_version_vector(store: &Db, subject: &str) -> Option<VersionVectorMap> {
    let snapshot = store
        .kv
        .get(crate::db::trees::Tree::LoroSnapshots, subject.as_bytes())
        .ok()
        .flatten()?;
    let vv = AtomicLoroDoc::vv_map_from_snapshot(&snapshot).ok()?;
    Some(vv.into_iter().collect())
}

/// Which version of what a whole export of `drive` would hold, for telling
/// whether it changed. `None` for a resource that cannot be read cheaply.
#[cfg(feature = "ws")]
pub(crate) async fn drive_versions(
    store: &Db,
    drive: &Subject,
) -> BTreeMap<String, Option<VersionVectorMap>> {
    let mut subjects = crate::sync::engine::collect_drive_subjects(store, drive).await;
    subjects.extend(drive_agent_subjects(store, drive).await);
    let versions = subjects.into_iter().map(|subject| {
        let version = cheap_version_vector(store, &subject);
        (subject, version)
    });
    let mut versions: BTreeMap<_, _> = versions.collect();
    for (agent, log) in drive_agent_logs(store, drive).flatten() {
        let len = i32::try_from(log.len()).unwrap_or(i32::MAX);
        let version = VersionVectorMap::from_iter([(agent.clone(), len)]);
        versions.insert(format!("agent-log:{agent}"), Some(version));
    }
    versions
}

/// One resource's contribution to this pass.
enum Contribution {
    /// Ship these bytes and advance the cursor to this vector.
    Update(Vec<u8>, VersionVectorMap),
    /// Nothing moved since the cursor.
    Unchanged,
    /// The store could not produce it; leave the cursor alone.
    Unreadable,
}

async fn contribution(
    store: &Db,
    subject_str: &str,
    cursor: Option<&VersionVectorMap>,
    full: bool,
    history: HistoryKeep,
) -> Contribution {
    // The cheap path, and the one that carries the whole win: if this
    // resource's version vector still matches what the lane shipped, there is
    // nothing to export and no reason to build the document to find that out.
    if !full {
        if let Some(cursor) = cursor {
            if cheap_version_vector(store, subject_str).as_ref() == Some(cursor) {
                return Contribution::Unchanged;
            }
        }
    }

    let subject = Subject::from_raw(subject_str, None);

    // A subject the drive walk found but the store cannot produce is not
    // fatal: the walk reads an index, and a resource deleted between the two
    // is an ordinary race rather than a corrupt drive.
    let Ok(resource) = store.get_resource(&subject).await else {
        return Contribution::Unreadable;
    };
    let Ok(doc) = resource.build_state_doc() else {
        return Contribution::Unreadable;
    };

    // A checkpoint exports against an empty vector — the whole oplog, still a
    // stream of updates rather than a snapshot. A delta exports against the
    // cursor, so its size tracks the edit rather than the document.
    let since = match (full, cursor) {
        (false, Some(cursor)) => AtomicLoroDoc::vv_from_map(&cursor.clone().into_iter().collect()),
        _ => Default::default(),
    };
    // A slot keeps its history: another device's copy starts with the same
    // seed, and could not merge into a document that has lost it.
    let is_slot = crate::identifiers::is_slot_id(subject_str);
    let shallow = full && history == HistoryKeep::CurrentStateOnly && !is_slot;
    let update = if is_slot && !doc.export_updates_since(&since).is_empty() {
        // Always whole. After a deletion one device may have let go of
        // operations that another merged into the slot as it was made again;
        // an edit of the other then builds on what the first no longer has.
        // Slots are small: what is in one has it as parent.
        doc.export_all_updates()
    } else if shallow && !doc.oplog_vv_map().is_empty() {
        doc.export_shallow_snapshot()
    } else {
        doc.export_updates_since(&since)
    };
    let reached: VersionVectorMap = doc.oplog_vv_map().into_iter().collect();

    if update.is_empty() {
        // Empty against a real cursor means "nothing new"; empty against an
        // empty cursor means the resource has no history to ship at all. Both
        // are "contribute nothing", but only the first may advance a cursor —
        // and it advances to a vector we just read, not one we assumed.
        return Contribution::Unchanged;
    }

    Contribution::Update(update, reached)
}

/// Export one pass of a drive's history into `vault`.
///
/// Writes a **delta pack** at `segment`, or a **checkpoint** at `checkpoint_n`
/// when [`CheckpointPolicy`] says the chain needs a fresh anchor. The caller
/// does not choose: the policy lives here so every host that drives the vault
/// makes the same decision, which is decision 5 of the architecture doc
/// ("one implementation everywhere") applied to cadence rather than crypto.
///
/// `observed_lanes` is the control plane's `{device → newest segment}` map,
/// which a checkpoint records so a restore can tell which segments predate it.
/// Pass an empty map when it is unavailable; the checkpoint is still correct,
/// it simply orders every segment after itself.
///
/// Returns `None` when the drive has nothing to back up — which, unlike
/// Phase 1, is now the *normal* outcome for an idle device rather than a rare
/// one.
#[allow(clippy::too_many_arguments)]
pub async fn export_vault_segment(
    store: &Db,
    drive: &Subject,
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    drive_pseudonym: &str,
    device_pubkey: &str,
    segment: u32,
    checkpoint_n: u64,
    drive_has_checkpoint: bool,
    observed_lanes: &BTreeMap<String, u32>,
    policy: CheckpointPolicy,
) -> AtomicResult<Option<BackupSummary>> {
    export_vault_segment_split(
        store,
        drive,
        key,
        vault,
        drive_pseudonym,
        device_pubkey,
        segment,
        checkpoint_n,
        drive_has_checkpoint,
        observed_lanes,
        policy,
        ObjectSplit::WHOLE,
    )
    .await
}

/// [`export_vault_segment`], storing an object larger than
/// `split.max_object_bytes` in parts ([`parts`]). One larger than the parts
/// allow is not stored: the summary says `too_large` and the lane stays as it
/// was, so the next pass tries again.
#[allow(clippy::too_many_arguments)]
pub async fn export_vault_segment_split(
    store: &Db,
    drive: &Subject,
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    drive_pseudonym: &str,
    device_pubkey: &str,
    segment: u32,
    checkpoint_n: u64,
    drive_has_checkpoint: bool,
    observed_lanes: &BTreeMap<String, u32>,
    policy: CheckpointPolicy,
    split: ObjectSplit,
) -> AtomicResult<Option<BackupSummary>> {
    export_scoped(
        store,
        drive,
        key,
        vault,
        drive_pseudonym,
        device_pubkey,
        segment,
        checkpoint_n,
        drive_has_checkpoint,
        observed_lanes,
        policy,
        split,
        VaultUse::Personal,
    )
    .await
}

/// A personal backup also restores agent profiles. These are outside a
/// shared drive's authority. Only the designated publisher takes checkpoints.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum VaultUse {
    Personal,
    SharedPublisher,
    SharedWriter,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn export_scoped(
    store: &Db,
    drive: &Subject,
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    drive_pseudonym: &str,
    device_pubkey: &str,
    segment: u32,
    checkpoint_n: u64,
    drive_has_checkpoint: bool,
    observed_lanes: &BTreeMap<String, u32>,
    policy: CheckpointPolicy,
    split: ObjectSplit,
    usage: VaultUse,
) -> AtomicResult<Option<BackupSummary>> {
    let mut state = read_lane_state(store, drive_pseudonym, device_pubkey);
    let full =
        usage != VaultUse::SharedWriter && policy.wants_checkpoint(&state, drive_has_checkpoint);

    let mut subjects: HashSet<String> =
        crate::sync::engine::collect_drive_subjects(store, drive).await;
    if usage == VaultUse::Personal {
        subjects.extend(drive_agent_subjects(store, drive).await);
    } else {
        let shared = |id: &String| !Subject::from_raw(id, None).is_agent_did();
        subjects.retain(shared);
        // The lane may have been a personal backup's, which has profiles. One
        // that was deleted since is no news for a shared drive.
        state.cursors.retain(|id, _| shared(id));
        state.checkpoint_tombstones.retain(shared);
    }

    let mut entries = Vec::new();
    let mut cursors: BTreeMap<String, VersionVectorMap> = BTreeMap::new();
    let mut envelope_cursors: BTreeMap<String, i64> = BTreeMap::new();
    let mut unchanged = 0usize;
    let mut unreadable = 0usize;
    // Keep knowing a subject this pass has no entry for. After a delta its
    // cursor stands. A checkpoint covers, and so deletes, the segments that
    // had its history while not having it itself, so should the subject come
    // back it ships whole. A delta on the old cursor would depend on history
    // that is in no object any more.
    let carry = |cursor: &VersionVectorMap| match full {
        true => VersionVectorMap::new(),
        false => cursor.clone(),
    };

    for subject_str in &subjects {
        match contribution(
            store,
            subject_str,
            state.cursors.get(subject_str),
            full,
            policy.history,
        )
        .await
        {
            Contribution::Update(update, reached) => {
                // Envelopes attribute ops; a shallow checkpoint no longer
                // carries those ops, so it ships none.
                let stored = if full
                    && policy.history == HistoryKeep::CurrentStateOnly
                    && !crate::identifiers::is_slot_id(subject_str)
                {
                    Vec::new()
                } else {
                    let found = crate::envelopes::envelopes_checked(store, subject_str);
                    if found.unreadable > 0 {
                        tracing::warn!(
                            "Vault pack: {subject_str} has {} kept commit row(s) that could not be read; the pack ships without them",
                            found.unreadable
                        );
                    }
                    found.rows
                };
                // `>=`, not `>`: two commits can share a millisecond, and
                // re-shipping one envelope is cheaper than losing one.
                let floor = if full {
                    None
                } else {
                    state.envelope_cursors.get(subject_str).copied()
                };
                let newest = if stored.is_empty() {
                    // Nothing shipped: leave the marker as it was.
                    None
                } else {
                    stored.iter().map(|e| e.created_at).max()
                };
                entries.push(PackEntry {
                    subject: subject_str.clone(),
                    update,
                    envelopes: stored
                        .into_iter()
                        .filter(|e| floor.is_none_or(|f| e.created_at >= f))
                        .map(|e| e.json)
                        .collect(),
                });
                if let Some(newest) = newest.or(floor) {
                    envelope_cursors.insert(subject_str.clone(), newest);
                }
                cursors.insert(subject_str.clone(), reached);
            }
            Contribution::Unchanged => {
                unchanged += 1;
                // Carry the cursor forward unchanged. Dropping it would make
                // the next pass re-export the resource, and — worse — make it
                // look deleted to the tombstone check below.
                if let Some(existing) = state.cursors.get(subject_str) {
                    cursors.insert(subject_str.clone(), existing.clone());
                } else if let Some(current) = cheap_version_vector(store, subject_str) {
                    cursors.insert(subject_str.clone(), current);
                }
            }
            Contribution::Unreadable => {
                // Keep whatever the lane knew. A resource we failed to read is
                // not a resource that was deleted, and forgetting it here would
                // make the next pass claim a tombstone for it.
                unreadable += 1;
                if let Some(existing) = state.cursors.get(subject_str) {
                    cursors.insert(subject_str.clone(), carry(existing));
                }
            }
        }
    }

    if full && unreadable > 0 && drive_has_checkpoint {
        // A checkpoint without them may not claim the segments that have them,
        // and one that claims nothing drops the lane heads below what every
        // device has read, so all of them would start over ([`super::lane`]).
        // Ship what changed instead, and try again after as much more.
        tracing::warn!("Cloud Vault: no checkpoint, {unreadable} resource(s) could not be read");
        put_off_checkpoint(store, drive_pseudonym, device_pubkey)?;
        let deltas = CheckpointPolicy {
            max_segments: u32::MAX,
            bytes_ratio: f64::INFINITY,
            ..policy
        };
        return Box::pin(export_scoped(
            store,
            drive,
            key,
            vault,
            drive_pseudonym,
            device_pubkey,
            segment,
            checkpoint_n,
            drive_has_checkpoint,
            observed_lanes,
            deltas,
            split,
            usage,
        ))
        .await;
    }

    // Stable order so two passes over the same change produce identical
    // plaintext. The sealed bytes still differ (fresh nonce per seal), but a
    // deterministic plaintext keeps the format debuggable and makes a
    // content-addressed layer possible later.
    entries.sort_by(|a, b| a.subject.cmp(&b.subject));

    // Anything this lane backed up before and cannot see now was deleted.
    // Without this the deletion is simply absent from the vault: the resource
    // still lives in an earlier segment's pack, and a restore brings it back.
    // Restoring data its owner deleted is the one failure a backup must not
    // have.
    //
    // Only subjects with a local tombstone are claimed. A subject that merely
    // vanished from the walk could be a transient read failure or an
    // authorization change, and a tombstone we invent would *delete real data*
    // on restore — far worse than carrying a stale resource for another cycle.
    let mut tombstones = Vec::new();
    let mut carried = Vec::new();
    for subject in state.known_subjects() {
        if cursors.contains_key(subject) {
            continue;
        }
        if crate::sync::tombstones::is_tombstoned(store, subject) {
            tombstones.push(subject.clone());
        } else {
            // Gone from the walk with no tombstone to explain it. Keep the
            // cursor rather than forgetting the subject: forgetting it means
            // this lane no longer knows it ever backed it up, so if the
            // resource is deleted later the deletion is never claimed and a
            // restore brings it back. Carrying a stale cursor costs a
            // re-export if the resource returns; forgetting costs a deletion
            // that never reaches the vault.
            carried.push(subject.clone());
        }
    }
    for subject in carried {
        if let Some(cursor) = state.cursors.get(&subject) {
            cursors.insert(subject, carry(cursor));
        }
    }

    state.remember_tombstones(store, tombstones.iter().cloned());
    // A subject that was deleted and is in the walk again was re-created
    // here, or re-created elsewhere and imported. Say which deletions this
    // device had applied, so no reader takes the entry for an edit of the
    // resource that was deleted. See `admit`.
    let recreated_after: BTreeMap<String, Deletions> = entries
        .iter()
        .filter_map(|entry| {
            let deletions = state.deleted_at.get(&entry.subject)?;
            Some((entry.subject.clone(), deletions.clone()))
        })
        .collect();
    // Deleted since this lane's last pass: in no object yet.
    let deleted_this_pass: BTreeSet<String> = tombstones.iter().cloned().collect();
    let mut contains = BTreeSet::new();
    let (mut pack, kind, object_key, coverage) = if full {
        // Coverage is a claim the control plane acts on by deleting, so it
        // names only lanes whose ops this device can show it holds: its own,
        // which nobody else writes ([`super::lane`]), and any it has imported.
        // Every other lane keeps its full history until its own device
        // publishes a checkpoint.
        let mut coverage = state.imported_lanes.clone();
        if segment > 1 && !state.reread_own {
            coverage.insert(device_pubkey.to_string(), segment - 1);
        }
        let observed = observed_lanes.clone();
        // Likewise the checkpoints it declares it contains: those it wrote or
        // applied, never one it has only seen listed.
        contains = state.contained_before(checkpoint_n);
        // The checkpoint before this one is another device's that this one
        // does not hold. It can have edits that are in no segment, and the
        // control plane also deletes an older checkpoint whose coverage this
        // one reaches. Claim nothing, so it is kept and caught up on; the next
        // checkpoint claims again.
        if checkpoint_n > 1 && !contains.contains(&(checkpoint_n - 1)) {
            tracing::warn!("Cloud Vault: checkpoint {checkpoint_n} follows one not read here");
            coverage.clear();
        }
        // Written all the same when the vault has no checkpoint yet, but what
        // could not be read is only in the older objects.
        if unreadable > 0 {
            coverage.clear();
            contains.clear();
        }
        (
            Pack::checkpoint(
                entries,
                state.checkpoint_tombstones.iter().cloned().collect(),
                coverage.clone(),
                observed,
            ),
            SegmentKind::Checkpoint,
            checkpoint_key(drive_pseudonym, checkpoint_n),
            coverage,
        )
    } else {
        (
            Pack::new(entries, tombstones),
            SegmentKind::Pack,
            segment_key(drive_pseudonym, device_pubkey, segment),
            BTreeMap::new(),
        )
    };

    // Pins this device has no Release for are not marked as shipped: a later
    // pass carries them once the node has them.
    let pinned = pinned_releases(store, &subjects).await;
    state.releases.retain(|id| !full && pinned.contains_key(id));
    for (id, release) in &pinned {
        if state.releases.insert(id.clone()) {
            pack.releases
                .insert(id.clone(), serde_json::to_string(release)?);
        }
    }
    if full {
        state.agent_logs.clear();
    }
    for log in drive_agent_logs(store, drive) {
        let (agent, log) = log?;
        let shipped = state.agent_logs.entry(agent).or_default();
        if *shipped < log.len() {
            *shipped = log.len();
            pack.agent_logs.push(log);
        }
    }
    pack.recreated_after = recreated_after;
    pack.slots_destroyed_at = pack
        .tombstones
        .iter()
        .filter(|subject| crate::identifiers::is_slot_id(subject))
        .filter_map(|subject| {
            let at = crate::sync::tombstones::destroyed_at(store, subject)?;
            Some((subject.clone(), at))
        })
        .collect();
    pack.contains = contains.clone();
    let contains: Vec<u64> = contains.into_iter().collect();
    if kind == SegmentKind::Pack {
        // This segment is where these deletions are stored from now on.
        for subject in &pack.tombstones {
            raise_deletion(
                state.deleted_at.entry(subject.clone()).or_default(),
                device_pubkey,
                segment,
            );
        }
    } else {
        // A deletion made since this lane's last pass is in no segment: this
        // checkpoint is where it is stored. The others keep the name they
        // have, also once the segment that named them is pruned.
        let seat = checkpoint_seat(device_pubkey);
        let n = u32::try_from(checkpoint_n).unwrap_or(u32::MAX);
        for subject in &pack.tombstones {
            if deleted_this_pass.contains(subject) {
                raise_deletion(
                    state.deleted_at.entry(subject.clone()).or_default(),
                    &seat,
                    n,
                );
            }
            if let Some(deletions) = state.deleted_at.get(subject) {
                pack.deleted_at.insert(subject.clone(), deletions.clone());
            }
        }
    }

    if pack.is_empty() {
        return Ok(None);
    }

    pack.schema = store.drive_schema(drive.as_str()).await?;
    let resources = pack.entries.len();
    let tombstone_count = pack.tombstones.len();
    let object_kind = match kind {
        SegmentKind::Pack => ObjectKind::Pack,
        SegmentKind::Checkpoint => ObjectKind::Checkpoint,
    };
    // Each copy of the drive goes as soon as the next exists: the pack once it
    // is encoded, the plaintext once it is sealed, the sealed bytes as they are
    // handed to the store. A browser holds all of this in linear memory.
    let plaintext = pack.encode()?;
    drop(pack);
    let sealed = parts::seal_object(key, object_kind, &object_key, &plaintext, split)?;
    drop(plaintext);
    let sealed_bytes = sealed.total_bytes();
    let part_keys: Vec<String> = match &sealed {
        Sealed::Parts { parts, .. } => parts.iter().map(|(at, _)| at.clone()).collect(),
        Sealed::Whole(_) => Vec::new(),
        Sealed::TooLarge { .. } => {
            // Nothing stored, nothing parked: the lane is as it was.
            return Ok(Some(BackupSummary {
                kind,
                object_key,
                resources,
                unchanged,
                tombstones: tombstone_count,
                sealed_bytes,
                coverage,
                contains,
                parts: Vec::new(),
                too_large: true,
            }));
        }
    };
    parts::put_sealed(vault, &object_key, sealed)?;

    // Subjects this pass did not ship keep their marker, unless they are to
    // ship whole.
    for (subject, at) in &state.envelope_cursors {
        if !full && cursors.contains_key(subject) {
            envelope_cursors.entry(subject.clone()).or_insert(*at);
        }
    }
    state.cursors = cursors;
    state.envelope_cursors = envelope_cursors;
    match kind {
        SegmentKind::Checkpoint => {
            // Nothing in a checkpoint's key says who wrote it, so remember
            // this one as held. Official only once `commit_lane_state` runs.
            state.applied_checkpoint = state.applied_checkpoint.max(checkpoint_n);
            state.hold_checkpoints([checkpoint_n]);
            state.segments_since_checkpoint = 0;
            state.bytes_since_checkpoint = 0;
            state.last_checkpoint_bytes = sealed_bytes;
        }
        SegmentKind::Pack => {
            state.segments_since_checkpoint = state.segments_since_checkpoint.saturating_add(1);
            state.bytes_since_checkpoint =
                state.bytes_since_checkpoint.saturating_add(sealed_bytes);
        }
    }

    // Parked, not committed. `vault.put` above may be a staging buffer whose
    // real upload happens elsewhere and can still fail; only
    // `commit_lane_state` — called once the object is durably stored — makes
    // this lane's progress official. Getting this wrong matters more now than
    // it did in Phase 1: an advanced cursor whose segment never landed leaves
    // ops that no future delta will ever ship again.
    let guard = lock_lane_state()?;
    if read_lane_state(store, drive_pseudonym, device_pubkey).resets != state.resets {
        return Err("Data left this device during the backup; read the vault again".into());
    }
    if let Ok(bytes) = serde_json::to_vec(&state) {
        let _ = store.kv.insert(
            crate::db::trees::Tree::PluginMeta,
            &pending_lane_state_key(drive_pseudonym, device_pubkey, segment),
            &bytes,
        );
    }
    drop(guard);

    Ok(Some(BackupSummary {
        kind,
        object_key,
        resources,
        unchanged,
        tombstones: tombstone_count,
        sealed_bytes,
        coverage,
        contains,
        parts: part_keys,
        too_large: false,
    }))
}

/// Count towards the next checkpoint from here.
fn put_off_checkpoint(store: &Db, pseudonym: &str, device_pubkey: &str) -> AtomicResult<()> {
    let _guard = lock_lane_state()?;
    let mut state = read_lane_state(store, pseudonym, device_pubkey);
    state.segments_since_checkpoint = 0;
    state.bytes_since_checkpoint = 0;
    store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        &lane_state_key(pseudonym, device_pubkey),
        &serde_json::to_vec(&state)?,
    )
}

/// Which objects a restore reads, and in what order.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RestorePlan {
    /// Object keys in application order.
    pub order: Vec<String>,
    /// Object keys a checkpoint already subsumes. Not read, not downloaded.
    pub skipped: Vec<String>,
}

/// Decide what to replay from what the vault holds.
///
/// Without an anchor this is just "everything, in key order" — Phase 1's
/// behaviour, and still correct for a vault written before checkpoints existed.
///
/// With one, the anchor splits the timeline in three, and the split is the
/// whole reason `observed` is recorded separately from `coverage`:
///
/// 1. **Before the anchor.** Older checkpoints the anchor does not declare it
///    contains, and lane segments at or below the anchor's observed mark that
///    it does not actually cover.
/// 2. **The anchor**, whose tombstones therefore win over everything in (1).
/// 3. **After the anchor.** Segments above the observed mark, and every
///    segment of a lane the anchor never saw — those are the ones that may
///    legitimately re-create something the anchor recorded as deleted.
///
/// Applying the anchor first instead would let an old segment from (1) put back
/// a resource the anchor knows was deleted. Applying it last would let it
/// delete a resource created after it. Loro makes the *updates* commute; the
/// tombstones are applied by this code, so this code has to order them.
pub fn plan_restore(
    keys: &[String],
    anchor: Option<&str>,
    coverage: &BTreeMap<String, u32>,
    observed: &BTreeMap<String, u32>,
    contains: &BTreeSet<u64>,
) -> RestorePlan {
    let Some(anchor) = anchor else {
        let mut order = keys.to_vec();
        order.sort();
        return RestorePlan {
            order,
            skipped: Vec::new(),
        };
    };

    let mut before = Vec::new();
    let mut after = Vec::new();
    let mut skipped = Vec::new();

    for object_key in keys {
        if object_key == anchor {
            continue;
        }
        match parse_segment_key(object_key) {
            Some((lane, segment)) => {
                // Covered means the anchor provably holds these ops. Reading
                // them again would be harmless but pointless, and the control
                // plane deletes them, so a restore must not need them.
                if coverage.get(&lane).is_some_and(|&c| segment <= c) {
                    skipped.push(object_key.clone());
                } else if observed.get(&lane).is_some_and(|&o| segment <= o) {
                    before.push(object_key.clone());
                } else {
                    // Either newer than the anchor, or from a lane the anchor
                    // never saw. Both belong after it: an unseen lane's history
                    // cannot be assumed older than a checkpoint that never
                    // mentioned it.
                    after.push(object_key.clone());
                }
            }
            // Another checkpoint. The anchor has the highest number, so any
            // other one predates it. One the anchor contains holds nothing the
            // anchor lacks, and the control plane deletes it.
            None => match parse_checkpoint_key(object_key) {
                Some(n) if contains.contains(&n) => skipped.push(object_key.clone()),
                _ => before.push(object_key.clone()),
            },
        }
    }

    before.sort();
    after.sort();
    skipped.sort();

    let mut order = before;
    order.push(anchor.to_string());
    order.extend(after);

    RestorePlan { order, skipped }
}

/// The anchor a restore should hang off: the highest-numbered checkpoint.
fn newest_checkpoint(keys: &[String]) -> Option<String> {
    keys.iter()
        .filter_map(|key| parse_checkpoint_key(key).map(|n| (n, key)))
        .max_by_key(|(n, _)| *n)
        .map(|(_, key)| key.clone())
}

/// Open the objects under `prefix` and merge them into `store`.
///
/// Safe to run against a populated store as well as an empty one: Loro merges
/// rather than overwrites, so a restore over a partially-synced device
/// converges instead of clobbering local edits.
///
/// `device_pubkey` is this device's lane, used only to record which other lanes
/// were imported — that is what lets a checkpoint this device publishes later
/// claim coverage for them. Pass `None` from a tool that is not a vault client
/// (a one-shot recovery command, say); the restore is identical, it simply
/// teaches this device nothing about what it now holds.
pub async fn import_vault_batch(
    store: &Db,
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    prefix: &str,
    drive_pseudonym: Option<(&str, &str)>,
) -> AtomicResult<RestoreSummary> {
    import_vault_batch_into(store, key, vault, prefix, drive_pseudonym, None).await
}

/// [`import_vault_batch`] for a caller that knows which drive it is
/// restoring. With `drive`, entries and deletions are applied only to
/// subjects inside that drive; anything else is left out, logged and counted
/// in [`RestoreSummary::out_of_scope`]. Without it nothing is left out: the
/// objects themselves do not say which drive they are for.
pub async fn import_vault_batch_into(
    store: &Db,
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    prefix: &str,
    drive_pseudonym: Option<(&str, &str)>,
    drive: Option<&Subject>,
) -> AtomicResult<RestoreSummary> {
    // Sorted by the store contract, so segments replay in the order written.
    // File chunks live under the same drive prefix but are not history; they
    // are restored separately (`import_vault_blobs`), and opening them here
    // would decrypt every file only to skip it.
    let keys: Vec<String> = vault
        .list(prefix)?
        .into_iter()
        .filter(|key| parse_blob_key(key).is_none())
        .collect();
    import_vault_objects_into(store, key, vault, &keys, drive_pseudonym, drive).await
}

/// Merge one pack entry into the store at once, for an entry that cannot be
/// staged ([`Staged`]). When nothing of it merges, the store stays as it is.
///
/// `fresh` puts the entry in the place of what is stored instead of merging
/// into it: the entry re-creates a subject whose deletion has not been applied
/// here yet, so what is stored is the resource that was deleted.
///
/// `guard` is the subject's write lock ([`lock_subject`]). The write replaces
/// the stored document, so a commit landing after the read would be lost.
///
/// `drive` is the drive the entry was admitted to, if the import is held to one.
async fn apply_entry(
    store: &Db,
    entry: &PackEntry,
    fresh: bool,
    guard: OwnedMutexGuard<()>,
    drive: Option<&str>,
) -> AtomicResult<Merged> {
    let subject = Subject::from_raw(&entry.subject, None);

    // An existing resource contributes its history; a missing one starts from
    // an empty doc.
    let stored = match store.get_resource(&subject).await {
        Ok(existing) if !fresh => Some(existing),
        _ => None,
    };
    let mut doc = StagedDoc::new(&entry.subject, stored)?;
    let merged = doc.merge(entry);
    if merged == Merged::Nothing {
        return Ok(merged);
    }
    let rows = match doc.changed {
        true => vec![doc.into_row()?],
        false => Vec::new(),
    };
    // A subject this device had destroyed is being re-created by the
    // backup. Leaving the tombstone in place would keep `is_tombstoned`
    // suppressing it from every future bulk sync, so the restored
    // resource would exist locally and never reach another replica —
    // the same stale-invariant bug `clear_tombstone` exists for (F11).
    // Objects replay in plan order, so a later tombstone still wins.
    // Clear it even when part of this update waits on missing history:
    // the resource is stored either way, and a tombstone left on a stored
    // resource would ride along in the next checkpoint's deletions, so
    // a restore from that checkpoint would delete it again.
    write_rows(store, rows, vec![guard], drive, Some(&entry.subject)).await?;
    keep_envelopes(store, std::iter::once(entry)).await;
    Ok(merged)
}

/// The write lock of `subject`, under the name every other writer uses. Never
/// take it while holding it: see [`crate::subject_lock`].
async fn lock_subject(store: &Db, subject: &str) -> OwnedMutexGuard<()> {
    let subject = Subject::from_raw(subject, store.get_base_domain().as_deref());
    store.subject_locks.lock(&subject.pure_id()).await
}

/// Whether the document stored for `subject` (a `pure_id`) holds ops that the
/// Loro blob `snapshot` lacks, so that writing `snapshot` over it would drop
/// them.
///
/// Cheap enough for every write: the stored side is its `Tree::VersionVectors`
/// row and the incoming side the blob's header; neither document is built.
/// False when nothing is stored, and when either side cannot be read: the
/// ordinary write then decides, and rejects a snapshot that does not import.
pub fn stored_holds_ops_missing_from(store: &Db, subject: &str, snapshot: &[u8]) -> bool {
    let Some(stored) = crate::db::version_vectors::read(&*store.kv, subject.as_bytes()) else {
        return false;
    };
    let Ok(incoming) = AtomicLoroDoc::vv_map_from_snapshot(snapshot) else {
        return false;
    };
    stored
        .iter()
        .any(|(peer, counter)| *counter > 0 && incoming.get(peer).is_none_or(|have| have < counter))
}

/// Merge a document into the one stored for `subject`, instead of replacing it.
///
/// For a host that keeps its own copy of a document (a browser tab) and writes
/// whole snapshots back. Its copy can be behind what is stored: an import
/// wrote ops behind its back, or another tab saved first. A plain write would
/// put the older document back and drop those ops; see
/// [`stored_holds_ops_missing_from`].
pub async fn merge_into_stored(store: &Db, subject: &str, snapshot: &[u8]) -> AtomicResult<()> {
    AtomicLoroDoc::vv_map_from_snapshot(snapshot)?;
    let guard = lock_subject(store, subject).await;
    let merged = apply_entry(
        store,
        &PackEntry {
            subject: subject.to_string(),
            update: snapshot.to_vec(),
            envelopes: Vec::new(),
        },
        false,
        guard,
        None,
    )
    .await?;
    match merged {
        Merged::All => Ok(()),
        _ => Err("the document could not be merged into the stored one".into()),
    }
}

/// The version an update reaches, as a cursor. `None` when its header cannot be
/// read, which leaves the cursor where it was.
fn reached_by(update: &[u8]) -> Option<VersionVectorMap> {
    let (_, end) = AtomicLoroDoc::update_range(update).ok()?;
    Some(
        end.iter()
            .map(|(peer, counter)| (peer.to_string(), *counter))
            .collect(),
    )
}

/// How many ops are missing right before those in `entry`, for each author it
/// continues: a gap in what that author wrote to the document. None when the
/// entry waits on the ops of an author it has none of.
fn missing_before(store: &Db, entry: &PackEntry) -> Vec<i64> {
    let Ok((start, _)) = AtomicLoroDoc::update_range(&entry.update) else {
        return Vec::new();
    };
    let key = Subject::from_raw(&entry.subject, store.get_base_domain().as_deref()).pure_id();
    let stored = crate::db::version_vectors::read(&*store.kv, key.as_bytes()).unwrap_or_default();
    start
        .iter()
        .map(|(peer, from)| {
            let have = stored.get(&peer.to_string()).copied().unwrap_or(0);
            i64::from(*from) - i64::from(have)
        })
        .filter(|gap| *gap > 0)
        .collect()
}

/// Where an entry or a tombstone comes from, as far as deletions care.
struct Origin {
    /// The number of the object in this import.
    object: usize,
    /// The lane segment it is stored in. `None` for a checkpoint.
    seat: Option<(String, u32)>,
    /// The pack's [`Pack::recreated_after`].
    recreated_after: BTreeMap<String, Deletions>,
    /// The pack's `observed`; only a checkpoint has one.
    observed: BTreeMap<String, u32>,
    /// The pack's [`Pack::deleted_at`]; only a checkpoint has one.
    deleted_at: BTreeMap<String, Deletions>,
    /// The pack's [`Pack::slots_destroyed_at`].
    slots_destroyed_at: BTreeMap<String, i64>,
    /// A checkpoint older than the newest one this device holds, applied late
    /// to catch up ([`plan_pull`]). It takes the place [`plan_restore`] would
    /// give it, before everything this device holds: see [`admit`].
    late: bool,
    /// From a segment that may be deleted without anybody holding it: see
    /// [`LaneState::unsure_lanes`].
    unsure: bool,
    /// Its entries waited on history and are tried again, after everything
    /// else in the import.
    retried: bool,
}

impl Origin {
    /// Whether the entry for `subject` was written by a device that had
    /// applied the deletion stored at `lane`'s `segment`: a later segment of
    /// that same lane, or an entry that names it.
    fn saw(&self, subject: &str, lane: &str, segment: u32) -> bool {
        self.seat
            .as_ref()
            .is_some_and(|(own, at)| own == lane && *at > segment)
            || self
                .recreated_after
                .get(subject)
                .and_then(|deletions| deletions.get(lane))
                .is_some_and(|at| *at >= segment)
    }
}

/// What to do with one entry.
#[derive(Debug, PartialEq, Eq)]
enum Admit {
    /// Merge it into what is stored.
    Merge,
    /// Put it in the place of what is stored: see [`apply_entry`].
    Fresh,
    /// It belongs to a resource that was deleted.
    Drop,
}

/// What an import knows about deletions while it runs.
struct DeletionLedger {
    /// [`LaneState::deleted_at`], plus what this import applied.
    deleted_at: BTreeMap<String, Deletions>,
    /// Subjects whose record this import changed.
    touched: BTreeSet<String>,
    /// Deletions the vault holds without a segment to name them by: applied
    /// from a checkpoint, or recorded before segments were.
    in_vault: BTreeSet<String>,
    /// False for a tool that is not a vault client. It keeps no record, so
    /// every deletion it holds is treated as one the vault knows.
    has_lane: bool,
}

impl DeletionLedger {
    fn set(&mut self, subject: &str, deletions: Deletions) {
        if deletions.is_empty() {
            self.deleted_at.remove(subject);
        } else {
            self.deleted_at.insert(subject.to_string(), deletions);
        }
        self.touched.insert(subject.to_string());
    }

    /// Note that the entry `origin` has for `subject` is written. What is
    /// stored now comes after every deletion the entry names. A checkpoint
    /// states it outright. A late one comes before what is stored, so it says
    /// nothing about where that stands, unless nothing is stored
    /// (`tombstoned`): then its entry is a re-creation that saw every deletion
    /// on record ([`admit`]), and becomes what is stored. A checkpoint's entry
    /// that is retried comes after what later objects noted, so it adds to that.
    fn note_written(&mut self, subject: &str, origin: &Origin, tombstoned: bool) {
        let deletions = if origin.seat.is_some() || (origin.late && tombstoned) {
            self.joined(subject, origin)
        } else if origin.late {
            return;
        } else if origin.retried {
            self.joined(subject, origin)
        } else {
            origin
                .recreated_after
                .get(subject)
                .cloned()
                .unwrap_or_default()
        };
        if self.deleted_at.get(subject).unwrap_or(&Deletions::new()) != &deletions {
            self.set(subject, deletions);
        }
    }

    /// The record of `subject` raised by what `origin` says it came after.
    fn joined(&self, subject: &str, origin: &Origin) -> Deletions {
        let mut deletions = self.deleted_at.get(subject).cloned().unwrap_or_default();
        for (lane, at) in origin.recreated_after.get(subject).into_iter().flatten() {
            raise_deletion(&mut deletions, lane, *at);
        }
        deletions
    }
}

/// Decide whether an entry applies, given the deletions applied here.
///
/// The rule is the one two peers follow. There, a replica that deleted a
/// subject refuses every update for it (`import_sync_push` skips a tombstoned
/// subject), a re-creation lifts the tombstone, and a deletion that was
/// applied before the subject was re-created is refused as a replay
/// (`Db::apply_commit`). So: **a deletion wins over every entry, except an
/// entry whose writer had applied that deletion.** The writer says so in the
/// pack ([`Pack::recreated_after`]); a later segment of the deleting lane
/// itself needs no saying.
///
/// That makes the outcome a property of the objects and not of the order they
/// are read in. Lanes are read in key order, which is the order of the device
/// ids and says nothing about time.
///
/// A checkpoint keeps the place [`plan_restore`] gives it: its entries apply
/// over deletions from before it, and lose to a deletion stored after it.
///
/// A slot goes by time instead, see [`decide`]: what is stored of one is never
/// older than a deletion.
fn admit(tombstoned: bool, ledger: &DeletionLedger, subject: &str, origin: &Origin) -> Admit {
    if crate::identifiers::is_slot_id(subject) && !tombstoned {
        return Admit::Merge;
    }
    let known = ledger.deleted_at.get(subject);

    if origin.late {
        // An older checkpoint applied after everything this device holds goes
        // where a restore puts it: before all of it. So every deletion known
        // here is newer than it and wins, unless its writer had applied that
        // deletion (then the entry is a re-creation's, and it gets in, also
        // over the tombstone: this checkpoint is credited as held, the next
        // one names it in `contains`, the control plane deletes it, and a
        // re-creation that lived only there would be gone). A tombstone with
        // no deletion on record (made here and not uploaded yet, or applied
        // from a checkpoint that did not name it) no writer can be shown to
        // have seen, so it wins. It never replaces what is stored, which is
        // newer than it.
        let saw_all = known.is_none_or(|deletions| {
            deletions
                .iter()
                .all(|(lane, at)| origin.saw(subject, lane, *at))
        });
        return if !saw_all || (tombstoned && known.is_none()) {
            Admit::Drop
        } else {
            Admit::Merge
        };
    }

    if origin.seat.is_none() {
        if !tombstoned {
            return Admit::Merge;
        }
        return match known {
            // Stored above the checkpoint's mark for that lane: newer than it.
            // A checkpoint's place among other checkpoints is the plan's to
            // decide (only the newest is read), so a deletion named by an
            // older checkpoint does not count here.
            Some(deletions)
                if deletions.iter().any(|(lane, at)| {
                    !is_checkpoint_seat(lane)
                        && *at > origin.observed.get(lane).copied().unwrap_or(0)
                        && !origin.saw(subject, lane, *at)
                }) =>
            {
                Admit::Drop
            }
            Some(_) => Admit::Merge,
            None if ledger.has_lane && !ledger.in_vault.contains(subject) => Admit::Drop,
            None => Admit::Merge,
        };
    }

    let saw_all = known.is_none_or(|deletions| {
        deletions
            .iter()
            .all(|(lane, at)| origin.saw(subject, lane, *at))
    });
    if !saw_all {
        // Written without knowing of a deletion applied here: an edit of the
        // resource that was deleted, whether or not it exists again.
        return Admit::Drop;
    }
    if tombstoned {
        return match known {
            Some(_) => Admit::Merge,
            // Deleted here and not uploaded yet, so no writer can have seen it.
            None if ledger.has_lane && !ledger.in_vault.contains(subject) => Admit::Drop,
            None => Admit::Merge,
        };
    }
    // It names a deletion that has not been applied here: what is stored is
    // the resource from before it.
    let names_a_new_deletion = origin
        .recreated_after
        .get(subject)
        .into_iter()
        .flatten()
        .any(|(lane, at)| known.and_then(|d| d.get(lane)).is_none_or(|have| have < at));
    if names_a_new_deletion {
        Admit::Fresh
    } else {
        Admit::Merge
    }
}

/// What an object earns once every entry in it has applied.
enum Credit {
    Segment(String, u32),
    /// The anchor: its number, coverage and [`Pack::contains`].
    Anchor(u64, BTreeMap<String, u32>, BTreeSet<u64>),
    /// An older checkpoint: held once applied, like the anchor.
    Checkpoint(u64, BTreeSet<u64>),
    None,
}

/// [`import_vault_batch`] over exactly `keys`: a restore passes everything the
/// vault lists, a pull only what [`plan_pull`] chose.
pub async fn import_vault_objects(
    store: &Db,
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    keys: &[String],
    drive_pseudonym: Option<(&str, &str)>,
) -> AtomicResult<RestoreSummary> {
    import_vault_objects_into(store, key, vault, keys, drive_pseudonym, None).await
}

/// The canonical spelling of an entry's subject, under which the ledger and
/// the tombstones are kept. A pack from an older build may still say
/// `did:ad:`.
fn ledger_key(subject: &str) -> String {
    Subject::from_raw(subject, None).pure_id()
}

/// Write one entry the drive's scope admitted, if the deletion rule
/// ([`admit`]) lets it, and note what it proves. Gives the entry back when its
/// update waits on history this store does not hold. If nothing of it could be
/// merged, nothing is written or noted either: what is stored stays, and so
/// does a tombstone.
///
/// Runs only after the scope check, so an entry outside the drive never
/// reaches the ledger. `origin` is that of the object the entry was read from,
/// also for an entry that was held until its parent was read.
async fn write_admitted(
    store: &Db,
    entry: PackEntry,
    origin: &Origin,
    ledger: &mut DeletionLedger,
    summary: &mut RestoreSummary,
    progress: &mut ImportProgress,
    staged: &mut Staged,
) -> AtomicResult<Option<PackEntry>> {
    let subject = entry.subject.clone();
    let key = ledger_key(&subject);
    let (admitted, tombstoned, guard) =
        decide(store, ledger, &key, &entry.update, origin, staged).await?;
    if admitted == Admit::Drop {
        return Ok(None);
    }
    let applied = Applied::of(&entry, origin);
    let at_once = guard.is_some();
    let (merged, waiting) = match guard {
        Some(guard) => {
            let fresh = admitted == Admit::Fresh;
            let merged = apply_entry(store, &entry, fresh, guard, staged.drive.as_deref()).await?;
            (merged, (merged != Merged::All).then_some(entry))
        }
        None => staged.merge(store, origin.object, entry).await?,
    };
    if merged == Merged::Nothing {
        return Ok(waiting);
    }
    if at_once {
        // What could not be read is not stored any more.
        staged.unwritten.remove(&staged.key(&subject));
    }
    ledger.note_written(&key, origin, tombstoned);
    // A tombstoned subject that is stored again was re-created after
    // its deletion, by another device or earlier in this import.
    if admitted == Admit::Fresh || tombstoned {
        summary.replaced.insert(subject.clone());
    }
    if admitted == Admit::Fresh {
        progress.shipped.remove(&subject);
        progress.replaced.insert(subject);
    }
    applied.note(waiting.is_some(), summary, progress);
    Ok(waiting)
}

/// What [`admit`] says about `subject` (its [`ledger_key`]), whether it is
/// tombstoned, and its write lock when the entry has to be written at once:
/// it takes the place of what is stored, or lifts a tombstone. The lock is
/// taken before the decision, so a deletion made here meanwhile is not undone.
/// Everything else is staged, and [`Staged::flush`] looks again.
///
/// Two devices can make the same slot without knowing of each other, so a lane
/// that did not see a deletion can hold a slot that was made after it. Its
/// entry then comes in, and an older one does not.
async fn decide(
    store: &Db,
    ledger: &DeletionLedger,
    subject: &str,
    update: &[u8],
    origin: &Origin,
    staged: &mut Staged,
) -> AtomicResult<(Admit, bool, Option<OwnedMutexGuard<()>>)> {
    let look = || {
        let tombstoned = crate::sync::tombstones::is_tombstoned(store, subject);
        if tombstoned && crate::identifiers::is_slot_id(subject) {
            let admitted = match crate::sync::tombstones::refuses(store, subject, update) {
                true => Admit::Drop,
                false => Admit::Merge,
            };
            return (admitted, tombstoned);
        }
        (admit(tombstoned, ledger, subject, origin), tombstoned)
    };
    let (admitted, tombstoned) = look();
    if admitted == Admit::Drop || (admitted == Admit::Merge && !tombstoned) {
        return Ok((admitted, tombstoned, None));
    }
    // First, because writing takes the same lock.
    if staged.contains(&staged.key(subject)) {
        staged.flush(store).await?;
    }
    let guard = lock_subject(store, subject).await;
    let (admitted, tombstoned) = look();
    Ok((admitted, tombstoned, Some(guard)))
}

/// What an entry proves once it has applied. Read before it is handed over.
struct Applied {
    subject: String,
    /// `None` also when the vault may lose it: [`Origin::unsure`].
    reached: Option<VersionVectorMap>,
}

impl Applied {
    fn of(entry: &PackEntry, origin: &Origin) -> Self {
        Self {
            subject: entry.subject.clone(),
            reached: reached_by(&entry.update).filter(|_| !origin.unsure),
        }
    }

    fn note(self, waits: bool, summary: &mut RestoreSummary, progress: &mut ImportProgress) {
        summary.removed.remove(&self.subject);
        summary.changed.insert(self.subject.clone());
        if waits {
            return;
        }
        summary.resources_restored += 1;
        if let Some(reached) = self.reached {
            raise_cursor(progress.shipped.entry(self.subject).or_default(), &reached);
        }
    }
}

/// [`import_vault_objects`] held to one drive, as in
/// [`import_vault_batch_into`]. A restore and a pull both come through here,
/// so a pull is held to the drive just like a full restore.
pub async fn import_vault_objects_into(
    store: &Db,
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    keys: &[String],
    drive_pseudonym: Option<(&str, &str)>,
    drive: Option<&Subject>,
) -> AtomicResult<RestoreSummary> {
    import_scoped(
        store,
        key,
        vault,
        keys,
        drive_pseudonym,
        drive,
        VaultUse::Personal,
    )
    .await
}

pub(crate) async fn import_scoped(
    store: &Db,
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    keys: &[String],
    drive_pseudonym: Option<(&str, &str)>,
    drive: Option<&Subject>,
    usage: VaultUse,
) -> AtomicResult<RestoreSummary> {
    // One import into a store at a time. A second one that starts meanwhile (a
    // restore pressed twice, a pull during a restore) would do the same work
    // again next to the first, and record its progress from a lane state it
    // read before the first one was done. Held as a subject lock because those
    // belong to the store; no subject has this name.
    let _import = store.subject_locks.lock("vault-import").await;
    let mut summary = RestoreSummary::default();
    let scope = drive.map(|drive| RestoreScope::new(store, drive, usage));
    // Merged and not written yet. Flushed before anything reads the store for
    // them, and at the end, before what the import proved is recorded.
    let mut staged = Staged::new(store, scope.as_ref().map(|scope| scope.drive_id.clone()));
    // Entries whose drive is not known until their parent is read. Only
    // filled when `drive` is given.
    let mut held: BTreeMap<String, PendingEntry> = BTreeMap::new();
    // A part is read through its head, never on its own. A part whose head is
    // not here (an upload that never finished) is ignored, like the head.
    let keys: Vec<String> = keys
        .iter()
        .filter(|key| parts::parse_part_key(key).is_none())
        .cloned()
        .collect();
    let keys = keys.as_slice();

    let lane_state = drive_pseudonym
        .map(|(pseudonym, device)| read_lane_state(store, pseudonym, device))
        .unwrap_or_default();
    let resets = lane_state.resets;
    // A checkpoint older than the newest one this device holds is a catch-up
    // ([`plan_pull`]), not an anchor: what is stored here is newer than it,
    // so it applies late, as if before everything else ([`Origin::late`]).
    let newest = newest_checkpoint(keys);
    let late = drive_pseudonym.is_some()
        && newest
            .as_deref()
            .and_then(parse_checkpoint_key)
            .is_some_and(|n| n < lane_state.applied_checkpoint);

    // Read the anchor first — not to apply it first, but because its own
    // coverage and observed maps are what decide the order everything else is
    // applied in. It is the one object whose contents the plan depends on.
    let mut anchor = newest.filter(|_| !late).and_then(|candidate| {
        match read_history_pack(key, vault, &candidate) {
            Ok(HistoryRead::Pack(pack)) => Some((candidate, pack)),
            Ok(HistoryRead::Skip) => None,
            Ok(HistoryRead::Incomplete(err))
            | Err(crate::errors::AtomicError { message: err, .. }) => {
                tracing::warn!(
                    "Cloud Vault restore: checkpoint {candidate} could not be read ({err}); \
                     replaying every object instead"
                );
                None
            }
        }
    });
    let empty = BTreeMap::new();
    let plan = match &anchor {
        Some((object_key, pack)) => plan_restore(
            keys,
            Some(object_key),
            &pack.coverage,
            &pack.observed,
            &pack.contains,
        ),
        None => plan_restore(keys, None, &empty, &empty, &BTreeSet::new()),
    };
    summary.objects_skipped = plan.skipped.len();
    let mut progress = ImportProgress::default();
    let mut ledger = DeletionLedger {
        deleted_at: lane_state.deleted_at,
        touched: BTreeSet::new(),
        in_vault: lane_state.checkpoint_tombstones,
        has_lane: drive_pseudonym.is_some(),
    };
    // Every object read, with what it earns and its entries that waited on
    // history: `(object key, credit, waiting entries)`. Credited only once the
    // held entries are settled, because a held entry written late can still
    // wait on history and then its object has not applied in full.
    let mut read: Vec<(String, Credit, Vec<PackEntry>)> = Vec::new();
    // Where each object in `read` comes from, by the same index: the deletion
    // rule judges an entry by its own object, also when it was held.
    let mut origins: Vec<Origin> = Vec::new();
    // Objects whose head opened and whose parts did not add up.
    let mut incomplete = 0usize;

    for object_key in &plan.order {
        let applies_anchor = anchor.as_ref().is_some_and(|(key, _)| key == object_key);
        let pack = if applies_anchor {
            anchor.take().expect("restore plan anchor exists").1
        } else {
            match read_history_pack(key, vault, object_key) {
                Ok(HistoryRead::Pack(pack)) => pack,
                Ok(HistoryRead::Skip) => continue,
                Ok(HistoryRead::Incomplete(why)) => {
                    // The key opened its head: this is not a wrong key.
                    tracing::warn!("Cloud Vault restore: {why}");
                    summary.objects_unreadable += 1;
                    incomplete += 1;
                    continue;
                }
                Err(err) => {
                    tracing::warn!("Cloud Vault restore: {object_key} could not be read ({err})");
                    summary.objects_unreadable += 1;
                    continue;
                }
            }
        };
        summary.packs_read += 1;

        let credit = if !pack.agent_logs.is_empty() && !store.accepts_agent_logs() {
            // Not read in full: a device that takes no key logs reads this
            // object again once it does, and never says it can be deleted.
            Credit::None
        } else if let Some((lane, segment)) = parse_segment_key(object_key) {
            Credit::Segment(lane, segment)
        } else {
            match parse_checkpoint_key(object_key) {
                Some(n) if applies_anchor => {
                    Credit::Anchor(n, pack.coverage.clone(), pack.contains.clone())
                }
                Some(n) => Credit::Checkpoint(n, pack.contains.clone()),
                None => Credit::None,
            }
        };
        let object = read.len();
        read.push((object_key.clone(), credit, Vec::new()));
        let seat = parse_segment_key(object_key);
        origins.push(Origin {
            object,
            retried: false,
            unsure: seat
                .as_ref()
                .is_some_and(|(lane, _)| lane_state.unsure_lanes.contains(lane)),
            seat,
            recreated_after: pack.recreated_after,
            observed: pack.observed,
            deleted_at: pack.deleted_at,
            slots_destroyed_at: pack.slots_destroyed_at,
            late: late && parse_checkpoint_key(object_key).is_some(),
        });

        // The drive's scope first, then the deletion rule: an entry outside
        // the drive is never written and never moves the ledger.
        store.cache_property_schema(&pack.schema)?;
        for (id, json) in &pack.releases {
            match restore_release(store, id, json) {
                Ok(()) => {
                    progress.releases.insert(id.clone());
                }
                Err(e) => tracing::warn!("Cloud Vault restore: plugin release {id} rejected: {e}"),
            }
        }
        // Before the entries: their signatures can need these.
        for log in &pack.agent_logs {
            let held = crate::agent_log::claimed_agent(log).and_then(|agent| {
                store.merge_agent_log(log, true)?;
                Ok((agent, store.agent_log(&agent)?))
            });
            match held {
                // A copy with other signatures says the same and is no use to
                // anyone, so that one does not count as stored in the vault.
                Ok((agent, Some(held))) if held.starts_with(log) => {
                    let known = progress.agent_logs.entry(hex::encode(agent)).or_default();
                    *known = log.len().max(*known);
                }
                Ok(_) => {}
                Err(e) => tracing::warn!("Cloud Vault restore: a key log was rejected: {e}"),
            }
        }
        for entry in pack.entries {
            // No history at all: there is nothing to store, and it must not
            // take the place of what is stored.
            if reached_by(&entry.update).is_some_and(|reached| reached.is_empty()) {
                continue;
            }
            let admitted = match &scope {
                None => vec![(object, entry)],
                Some(scope) => {
                    let key = ledger_key(&entry.subject);
                    let merges = !crate::sync::tombstones::is_tombstoned(store, &key)
                        && admit(false, &ledger, &key, &origins[object]) == Admit::Merge;
                    let applied = Applied::of(&entry, &origins[object]);
                    match scope
                        .admit(store, entry, object, &mut held, &mut staged, merges)
                        .await?
                    {
                        Admission::Staged(merged, waiting) => {
                            if merged != Merged::Nothing {
                                ledger.note_written(&key, &origins[object], false);
                                applied.note(waiting.is_some(), &mut summary, &mut progress);
                            }
                            read[object].2.extend(waiting);
                            continue;
                        }
                        Admission::Write(entries) => entries,
                        Admission::Held => continue,
                        Admission::Outside => {
                            summary.out_of_scope += 1;
                            continue;
                        }
                    }
                }
            };
            for (from, entry) in admitted {
                if let Some(waiting) = write_admitted(
                    store,
                    entry,
                    &origins[from],
                    &mut ledger,
                    &mut summary,
                    &mut progress,
                    &mut staged,
                )
                .await?
                {
                    read[from].2.push(waiting);
                }
            }
        }

        // A deletion is about what the store holds.
        if !pack.tombstones.is_empty() {
            staged.flush(store).await?;
        }
        for subject_str in pack.tombstones {
            // `remove_resource` rather than a bare `record_tombstone`: the
            // marker alone leaves the resource's data and index entries in
            // place, so an earlier segment's oplog would restore a deleted
            // resource and the tombstone would only stop it propagating. A
            // delete must actually delete. `remove_resource` recurses into
            // children and records tombstones for everything it removes.
            let subject = Subject::from_raw(&subject_str, None);
            let slot_gone_at = origins[object]
                .slots_destroyed_at
                .get(&subject_str)
                .copied();
            if let Some(at) = slot_gone_at {
                let made_at = store
                    .get_resource(&subject)
                    .await
                    .and_then(|slot| slot.build_state_doc())
                    .ok()
                    .and_then(|doc| crate::slot::made_at(&doc));
                if made_at.is_some_and(|made| made > at) {
                    // Made again after this deletion, here or on a device that
                    // never heard of it.
                    continue;
                }
            }
            if origins[object].late {
                // Before everything stored here: a resource stored here is
                // newer than this deletion (its re-creation, as a restore
                // would apply it), so nothing is removed. One that is absent
                // is recorded as deleted, so the deletion goes on in this
                // device's next checkpoint once this one is pruned.
                let pure = subject.pure_id();
                if store.get_resource(&subject).await.is_err()
                    && !crate::sync::tombstones::is_tombstoned(store, &pure)
                {
                    crate::sync::tombstones::record_tombstone_at(
                        store,
                        &subject_str,
                        slot_gone_at.unwrap_or_else(crate::utils::now),
                    );
                    ledger.in_vault.insert(pure.clone());
                    progress.tombstones.insert(pure);
                }
                continue;
            }
            // A deletion only removes what this store holds in the drive.
            if let (Some(scope), Ok(existing)) = (&scope, store.get_resource(&subject).await) {
                if !scope.holds_stored(store, &existing, &mut staged).await?
                    || subject.is_agent_did()
                {
                    tracing::warn!(
                        "Cloud Vault restore: deletion of {subject_str} is outside the drive \
                         being restored; left as it is"
                    );
                    summary.out_of_scope += 1;
                    continue;
                }
            }
            let origin = &origins[object];
            let pure = subject.pure_id();
            // Where this deletion is stored, for telling the held entries
            // written after it from those it removes. Empty when it names no
            // place, as a checkpoint from before deletions were named.
            let named: Vec<(String, u32)>;
            if let Some((lane, at)) = &origin.seat {
                let answered = ledger
                    .deleted_at
                    .get(&pure)
                    .and_then(|deletions| deletions.get(lane))
                    .is_some_and(|have| have >= at);
                if answered && !crate::sync::tombstones::is_tombstoned(store, &pure) {
                    // The subject was re-created after this very deletion.
                    // Applying it again would be a replay.
                    continue;
                }
                let mut deletions = ledger.deleted_at.get(&pure).cloned().unwrap_or_default();
                raise_deletion(&mut deletions, lane, *at);
                ledger.set(&pure, deletions);
                named = vec![(lane.clone(), *at)];
            } else if let Some(seats) = origin.deleted_at.get(&pure).filter(|s| !s.is_empty()) {
                // A checkpoint that names where its deletion is stored: the
                // same as a segment's, for each name it gives.
                let known = ledger.deleted_at.get(&pure);
                let answered = seats.iter().all(|(lane, at)| {
                    known
                        .and_then(|deletions| deletions.get(lane))
                        .is_some_and(|have| have >= at)
                });
                if answered && !crate::sync::tombstones::is_tombstoned(store, &pure) {
                    continue;
                }
                let mut deletions = known.cloned().unwrap_or_default();
                for (lane, at) in seats {
                    raise_deletion(&mut deletions, lane, *at);
                }
                ledger.set(&pure, deletions);
                ledger.in_vault.insert(pure.clone());
                named = seats.iter().map(|(lane, at)| (lane.clone(), *at)).collect();
            } else {
                ledger.in_vault.insert(pure.clone());
                named = Vec::new();
            }
            // What waits for its parent and was written before this deletion
            // is not written at all. What was written after it, by a device
            // that had applied it, is a re-creation and keeps waiting: when
            // its parent arrives it is written over the tombstone, just as
            // when it is read after the deletion. Dropping it here would make
            // the outcome depend on which lane sorts first. The same goes for
            // what waits on history.
            let saw_it = |from: usize, entry: &PackEntry| {
                if let Some(at) = slot_gone_at {
                    return crate::slot::made_at_of(&entry.update).is_none_or(|made| made > at);
                }
                !named.is_empty()
                    && named
                        .iter()
                        .all(|(lane, at)| origins[from].saw(&entry.subject, lane, *at))
            };
            for (from, (_, _, waiting)) in read.iter_mut().enumerate() {
                waiting.retain(|entry| ledger_key(&entry.subject) != pure || saw_it(from, entry));
            }
            let key = pending_key(store, &subject);
            if let Some(pending) = held.remove(&key) {
                let kept: Vec<(usize, PackEntry)> = pending
                    .entries
                    .into_iter()
                    .filter(|(from, entry)| saw_it(*from, entry))
                    .collect();
                if !kept.is_empty() {
                    // Judged from what was kept alone, as it would be had the
                    // deletion been read first.
                    let mut resource = Resource::new(pending.subject.clone());
                    let doc = resource.build_state_doc()?;
                    for (_, entry) in &kept {
                        let _ = doc.import_update(&entry.update);
                    }
                    resource.apply_state_doc(doc)?;
                    held.insert(
                        key,
                        PendingEntry {
                            subject: pending.subject,
                            resource,
                            entries: kept,
                        },
                    );
                }
            }
            {
                // A commit that read the resource before this removal and
                // wrote it after would leave it stored and tombstoned, and
                // the next checkpoint would carry both.
                let _guard = lock_subject(store, &subject_str).await;
                if let Some(at) = slot_gone_at {
                    crate::sync::tombstones::record_tombstone_at(store, &subject_str, at);
                }
                match store.remove_resource(&subject).await {
                    Ok(()) => {}
                    // Already absent is the normal case when restoring into an
                    // empty store: the tombstone still has to be recorded so a
                    // later bulk sync does not pull the resource back from a peer.
                    Err(_) => crate::sync::tombstones::record_tombstone(store, &subject_str),
                }
            }
            staged.unwritten.remove(&staged.key(&subject_str));
            let subject = subject.pure_id();
            progress.shipped.remove(&subject);
            progress.deleted.insert(subject.clone());
            summary.changed.remove(&subject);
            summary.replaced.remove(&subject);
            summary.removed.insert(subject.clone());
            progress.tombstones.insert(subject);
            summary.tombstones_applied += 1;
        }
    }

    // What waited for a parent: each pass writes those whose chain now
    // reaches a resource that says where it is, until a pass decides none.
    if let Some(scope) = &scope {
        loop {
            let mut decided = Vec::new();
            for (key, pending) in &held {
                match scope
                    .place(store, &pending.resource, &held, &mut staged)
                    .await?
                {
                    Placement::Unknown => {}
                    placement => decided.push((key.clone(), placement)),
                }
            }
            if decided.is_empty() {
                break;
            }
            for (key, placement) in decided {
                let Some(pending) = held.remove(&key) else {
                    continue;
                };
                if placement != Placement::Inside {
                    tracing::warn!(
                        "Cloud Vault restore: {} is not in the drive being restored; left out",
                        pending.subject
                    );
                    summary.out_of_scope += 1;
                    continue;
                }
                for (from, entry) in pending.entries {
                    if let Some(waiting) = write_admitted(
                        store,
                        entry,
                        &origins[from],
                        &mut ledger,
                        &mut summary,
                        &mut progress,
                        &mut staged,
                    )
                    .await?
                    {
                        read[from].2.push(waiting);
                    }
                }
            }
        }
    }
    // Left out, and its object is not credited: the entry may belong to this
    // drive after all (its parent can arrive with a later pull), and a
    // credited object can be claimed by a checkpoint and pruned. The lane
    // stops before it, as it does at an object that could not be read.
    let mut undecided: HashSet<usize> = HashSet::new();
    for pending in held.values() {
        tracing::warn!(
            "Cloud Vault restore: the drive of {} could not be told from its parents; left out",
            pending.subject
        );
        summary.out_of_scope += 1;
        summary.drive_unknown += 1;
        undecided.extend(pending.entries.iter().map(|(from, _)| *from));
    }

    // Objects of which every entry applied. Credited after the last write.
    let mut done = Vec::new();
    let mut waiting = Vec::new();
    for (object, ((object_key, credit, entries), origin)) in
        read.into_iter().zip(origins).enumerate()
    {
        if undecided.contains(&object) {
            continue;
        }
        if entries.is_empty() {
            done.push((object, object_key, credit));
        } else {
            let origin = Origin {
                retried: true,
                ..origin
            };
            waiting.push((object_key, credit, origin, entries));
        }
    }

    // An update that waited may only have been early: lanes are replayed in
    // key order, and a delta one device wrote on top of another device's
    // segment sorts before it as often as after. Loro does not keep a parked
    // op once the document is stored, so apply those entries again now that
    // the rest of the batch is in, until a round brings nothing new. Every
    // entry here was admitted to the drive already.
    loop {
        let mut applied_any = false;
        let mut still_waiting = Vec::new();
        for (object_key, credit, origin, entries) in waiting {
            let mut pending_entries = Vec::new();
            for entry in entries {
                if let Some(entry) = write_admitted(
                    store,
                    entry,
                    &origin,
                    &mut ledger,
                    &mut summary,
                    &mut progress,
                    &mut staged,
                )
                .await?
                {
                    pending_entries.push(entry);
                    continue;
                }
                applied_any = true;
            }
            if pending_entries.is_empty() {
                done.push((origin.object, object_key, credit));
            } else {
                still_waiting.push((object_key, credit, origin, pending_entries));
            }
        }
        waiting = still_waiting;
        if !applied_any || waiting.is_empty() {
            break;
        }
    }
    staged.flush(store).await?;
    for subject in &staged.deleted_here {
        if crate::sync::tombstones::is_tombstoned(store, subject) {
            summary.changed.remove(subject);
        }
    }
    let mut unwritten = HashSet::new();
    for (object, entry) in staged.unwritten.values().flatten() {
        unwritten.insert(*object);
        summary.changed.remove(&entry.subject);
        progress.shipped.remove(&entry.subject);
        ledger.touched.remove(&ledger_key(&entry.subject));
    }
    for (object, object_key, credit) in done {
        if unwritten.contains(&object) {
            tracing::warn!("Cloud Vault restore: {object_key} could not be applied in full");
            summary.objects_unreadable += 1;
        } else {
            progress.credit(credit);
        }
    }
    for (object_key, _, _, entries) in &waiting {
        let missing: Vec<i64> = entries
            .iter()
            .flat_map(|entry| missing_before(store, entry))
            .collect();
        tracing::warn!(
            "Cloud Vault restore: {object_key} depends on history not available during replay: \
             {} of its entries wait, for {} missing ranges with {} ops",
            entries.len(),
            missing.len(),
            missing.iter().sum::<i64>()
        );
        summary.objects_unreadable += 1;
    }

    // Nothing opened, but there was something to open: the key is wrong. Say so
    // rather than returning a summary that reads like a successful restore of a
    // drive that happens to be empty.
    if summary.packs_read == 0 && summary.objects_unreadable > incomplete {
        return Err(format!(
            "could not decrypt any of the {} vault objects for this drive — wrong drive key",
            summary.objects_unreadable
        )
        .into());
    }

    if let Some((pseudonym, device)) = drive_pseudonym {
        for subject in ledger.touched {
            let deletions = ledger.deleted_at.remove(&subject).unwrap_or_default();
            progress.deleted_at.insert(subject, deletions);
        }
        record_restore_progress(store, pseudonym, device, resets, progress)?;
    }

    Ok(summary)
}

/// What a pull downloads.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PullPlan {
    /// The vault holds a segment or a checkpoint of another device that this
    /// device has not imported.
    pub behind: bool,
    /// Object keys to download and hand to [`import_vault_objects`], sorted.
    /// Empty while `behind` means the listing holds nothing that would help.
    pub objects: Vec<String>,
    /// The checkpoint among `objects`, when the pull needs one.
    pub anchor: Option<String>,
}

/// Decide what a device that already holds the drive downloads to catch up.
///
/// The download cursor is [`LaneState::imported_lanes`] (per remote lane, the
/// highest segment imported without a gap) plus
/// [`LaneState::applied_checkpoint`]. `lane_heads` is the control plane's
/// `{device → newest segment}` map; `keys` is the listing of what is stored.
///
/// Segments above the cursor, from lanes other than this device's own, are
/// fetched. So is the newest checkpoint, when its number is above
/// `applied_checkpoint`. It has to be: a backup pass is a delta or a
/// checkpoint, and a checkpoint takes no segment number, so what its writer
/// had not shipped yet is in that checkpoint and in no segment, and no lane
/// head moved. The same checkpoint is what repairs a chain with a hole
/// (pruned segments). The cost is one drive-sized download per checkpoint
/// another device publishes; a device's own are recorded as held when their
/// upload is confirmed, and never fetched.
///
/// `published_checkpoint` is the newest checkpoint number the control plane
/// reports (0 when unknown). It is read only while `keys` is empty, which is
/// the cheap first question "is there anything to list at all"; with a listing
/// the listing decides, because a published checkpoint may no longer be stored.
///
/// **Catch-up.** `unsuperseded` are the older checkpoints the control plane
/// keeps because the newest neither contains nor covers them (its
/// `unsuperseded_checkpoints`): written before checkpoints declared what they
/// contain, a vault can hold dozens. When no newer checkpoint is to be
/// fetched, a pull takes one of those this device does not hold
/// ([`LaneState::catch_up_checkpoint`]), as `anchor`. Also next to segments:
/// those can wait on an edit that only that checkpoint has. The import
/// applies it late ([`Origin::late`]) and records it as held, so this
/// device's next checkpoint contains it and the control plane prunes it. One
/// per pass bounds the cost: a checkpoint is as large as the drive, and a
/// browser holds one at a time. Oldest first: the oldest are the first
/// checkpoints of their devices, published with empty coverage, which nothing
/// but `contains` ever supersedes, and the ones most likely to hold what no
/// later object does.
pub fn plan_pull(
    state: &LaneState,
    device_pubkey: &str,
    lane_heads: &BTreeMap<String, u32>,
    keys: &[String],
    published_checkpoint: u64,
    unsuperseded: &[u64],
) -> PullPlan {
    // Lane → segment → the key it is listed under. The listed key is what gets
    // downloaded, so a pull asks for exactly what the control plane named.
    // Parts travel with their head: planned as the head, appended below.
    let mut parts_of: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut heads_only = Vec::with_capacity(keys.len());
    for object_key in keys {
        match parts::parse_part_key(object_key) {
            Some((head, _)) => parts_of.entry(head).or_default().push(object_key.clone()),
            None => heads_only.push(object_key.clone()),
        }
    }
    let keys = heads_only.as_slice();
    let mut listed: BTreeMap<String, BTreeMap<u32, &String>> = BTreeMap::new();
    for object_key in keys {
        if let Some((lane, segment)) = parse_segment_key(object_key) {
            listed.entry(lane).or_default().insert(segment, object_key);
        }
    }
    let mut heads = lane_heads.clone();
    for (lane, segments) in &listed {
        let head = heads.entry(lane.clone()).or_default();
        *head = (*head).max(segments.keys().next_back().copied().unwrap_or(0));
    }

    let mut plan = PullPlan::default();
    for (lane, head) in &heads {
        let have = state.imported_lanes.get(lane).copied().unwrap_or(0);
        if (lane == device_pubkey && !state.reread_own) || *head <= have {
            continue;
        }
        plan.behind = true;
        plan.objects.extend(
            listed
                .get(lane)
                .into_iter()
                .flatten()
                .filter(|(segment, _)| **segment > have)
                .map(|(_, object_key)| (*object_key).clone()),
        );
    }

    plan.anchor = newest_checkpoint(keys)
        .filter(|key| parse_checkpoint_key(key).is_some_and(|n| n > state.applied_checkpoint));
    plan.behind |= plan.anchor.is_some()
        || (keys.is_empty() && published_checkpoint > state.applied_checkpoint);
    plan.objects.extend(plan.anchor.clone());
    if plan.anchor.is_none() {
        let unsuperseded = unsuperseded.iter().copied();
        if keys.is_empty() {
            plan.behind |= state.catch_up_checkpoint(unsuperseded).is_some();
        } else {
            let listed: BTreeMap<u64, &String> = keys
                .iter()
                .filter_map(|key| parse_checkpoint_key(key).map(|n| (n, key)))
                .collect();
            let candidate =
                state.catch_up_checkpoint(unsuperseded.filter(|n| listed.contains_key(n)));
            if let Some(key) = candidate.and_then(|n| listed.get(&n)) {
                plan.behind = true;
                plan.anchor = Some((*key).clone());
                plan.objects.push((*key).clone());
            }
        }
    }
    let with_parts: Vec<String> = plan
        .objects
        .iter()
        .flat_map(|head| parts_of.get(head).into_iter().flatten().cloned())
        .collect();
    plan.objects.extend(with_parts);
    plan.objects.sort();
    plan
}

/// What reading one history object gave.
enum HistoryRead {
    Pack(Box<Pack>),
    /// Not history (an index, say).
    Skip,
    /// A head whose parts do not add up, or that is larger than this client
    /// reads. Unreadable, but not a wrong key.
    Incomplete(String),
}

fn read_history_pack(
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    object_key: &str,
) -> AtomicResult<HistoryRead> {
    let sealed = vault.get(object_key)?;
    // A head reads its parts from the same store; all of them or none.
    let (header, plaintext) = match parts::open_stored(key, vault, object_key, &sealed)? {
        parts::Opened::Object(header, plaintext) => (header, plaintext),
        parts::Opened::Incomplete(why) | parts::Opened::TooLarge(why) => {
            return Ok(HistoryRead::Incomplete(why))
        }
    };
    if parse_checkpoint_key(object_key).is_some() && header.kind != ObjectKind::Checkpoint {
        return Err("vault checkpoint has an unexpected object kind".into());
    }
    if !matches!(header.kind, ObjectKind::Pack | ObjectKind::Checkpoint) {
        return Ok(HistoryRead::Skip);
    }
    Ok(HistoryRead::Pack(Box::new(Pack::decode(&plaintext)?)))
}

// ── File contents ───────────────────────────────────────────────────────────
//
// Packs carry File *resources*. File *bytes* are sealed like everything else:
// each chunk is an envelope of kind `Blob`, encrypted under the drive key's
// blob subkey. A file is addressed by `DriveVaultKey::blob_id`, a keyed hash of
// its plaintext, so the same bytes are stored once *within* a vault and two
// vaults holding identical bytes produce unrelated ids. Nothing in the bucket
// is readable without the drive key, and nothing links two vaults. See
// `planning/vault-file-blobs.md`.

/// Largest slice of a file stored as one object. Well under the control
/// plane's 64 MiB per-object ceiling.
pub const BLOB_CHUNK_BYTES: usize = 8 * 1024 * 1024;

/// One `upload-urls` call carries at most 64 objects, and a file's chunks go in
/// one call, so a file is at most this many chunks.
pub const BLOB_MAX_CHUNKS: usize = 64;

/// Largest plaintext chunk. A sealed chunk is [`BLOB_SEAL_OVERHEAD`] bytes
/// larger and must stay under the control plane's 64 MiB object ceiling.
pub const BLOB_MAX_CHUNK_BYTES: usize = 63 * 1024 * 1024;

/// What sealing adds to a chunk: header (6) + XChaCha20 nonce (24) + Poly1305
/// tag (16). The control plane is told the sealed size, so JS needs it before
/// the chunk is sealed. A test pins this to `envelope::seal`.
pub const BLOB_SEAL_OVERHEAD: usize = 46;

/// The storage id of a file's bytes in this vault: keyed BLAKE3, lower-case hex.
pub fn blob_id_hex(key: &DriveVaultKey, plaintext: &[u8]) -> String {
    key.blob_id(plaintext)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// One slice of a file, as stored: `bytes[offset..offset + length]` is chunk
/// `index`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlobChunk {
    pub index: u32,
    pub offset: u64,
    pub length: u64,
}

/// How a file of `len` bytes is cut into chunks, or `None` for an empty file
/// or one too large to store (over `BLOB_MAX_CHUNKS * BLOB_MAX_CHUNK_BYTES`).
///
/// Chunks are [`BLOB_CHUNK_BYTES`] until that would need more than
/// [`BLOB_MAX_CHUNKS`], then the chunk size grows in whole MiB.
pub fn blob_chunks(len: u64) -> Option<Vec<BlobChunk>> {
    const MIB: u64 = 1024 * 1024;
    if len == 0 {
        return None;
    }
    let mut size = BLOB_CHUNK_BYTES as u64;
    if len.div_ceil(size) > BLOB_MAX_CHUNKS as u64 {
        size = len.div_ceil(BLOB_MAX_CHUNKS as u64).div_ceil(MIB) * MIB;
    }
    if size > BLOB_MAX_CHUNK_BYTES as u64 {
        return None;
    }
    Some(
        (0..len.div_ceil(size))
            .map(|i| BlobChunk {
                index: i as u32,
                offset: i * size,
                length: size.min(len - i * size),
            })
            .collect(),
    )
}

/// Seal one plaintext chunk of a file.
pub fn seal_blob_chunk(key: &DriveVaultKey, plaintext: &[u8]) -> AtomicResult<Vec<u8>> {
    envelope::seal(key, ObjectKind::Blob, plaintext)
}

/// Open a file's sealed chunks (in chunk order) and return its bytes and their
/// plain BLAKE3 hash (lower-case hex).
///
/// Fails when a chunk does not open (wrong key, corrupt, not a blob), or when
/// the joined bytes do not produce `id_hex`: chunks swapped between files,
/// reordered or cut short never pass as the file they claim to be.
pub fn open_blob(
    key: &DriveVaultKey,
    id_hex: &str,
    sealed_chunks: &[&[u8]],
) -> AtomicResult<(Vec<u8>, String)> {
    let mut bytes = Vec::new();
    for sealed in sealed_chunks {
        let (header, plaintext) = envelope::open(key, sealed)?;
        if header.kind != ObjectKind::Blob {
            return Err("vault object is not a file chunk".into());
        }
        bytes.extend_from_slice(&plaintext);
    }
    if bytes.is_empty() || blob_id_hex(key, &bytes) != id_hex.to_ascii_lowercase() {
        return Err("file bytes do not match their vault id".into());
    }
    let plain = blake3::hash(&bytes).to_hex().to_string();
    Ok((bytes, plain))
}

/// The local bytes of a File, only if they hash to `hash_hex` and are not
/// empty. `None` means this device cannot back that file up.
pub async fn read_verified_blob(store: &Db, hash_hex: &str) -> AtomicResult<Option<Vec<u8>>> {
    let hash = blake3::Hash::from_hex(hash_hex).map_err(|e| e.to_string())?;
    Ok(match store.get_blob(hash.as_bytes()).await? {
        Some(bytes) if !bytes.is_empty() && blake3::hash(&bytes) == hash => Some(bytes),
        _ => None,
    })
}

/// Outcome of uploading a drive's files.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BlobBackupSummary {
    /// Distinct blobs (a file, or a chunk of one) written this pass.
    pub blobs_uploaded: usize,
    /// Distinct blobs already in this vault, not written again.
    pub blobs_already_stored: usize,
    /// Referenced files whose bytes this device does not have (or that do not
    /// match their hash). They cannot be backed up from here.
    pub blobs_missing: usize,
    /// Larger than a vault can store (see [`blob_chunks`]).
    pub blobs_too_large: usize,
    /// Sealed bytes written.
    pub bytes_uploaded: u64,
}

/// Outcome of restoring a drive's files.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BlobRestoreSummary {
    /// Files, not chunks, like the other counts here.
    pub blobs_restored: usize,
    /// Already in the local blob store, nothing to fetch.
    pub blobs_present: usize,
    /// Referenced by a File resource but not found in the vault.
    pub blobs_missing: usize,
    /// Stored files that could not be opened or did not add up (wrong key,
    /// corrupt, a chunk gone). Nothing from them is written.
    pub blobs_unreadable: usize,
}

/// What became of one stored file during a restore.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlobGroupOutcome {
    /// Opened, matched a wanted file and was stored.
    Restored(String),
    /// Opened fine but no File resource in the drive references it (a deleted
    /// file still in the vault). Holds its hash, so a caller can remember
    /// which file this is.
    Unreferenced(String),
    /// Did not open, or did not reassemble into the file its id claims.
    Unreadable,
}

/// Open one stored file and, if a wanted File resource references it, put it
/// in the blob store. `wanted` holds plain BLAKE3 hashes (lower-case hex), the
/// `File.internalId` values: the match is made by computing the hash of the
/// decrypted bytes, since the vault id says nothing about it.
/// For a file in chunks these are the hashes of its chunks ([`MissingFiles`]).
pub async fn restore_blob_group(
    store: &Db,
    key: &DriveVaultKey,
    id_hex: &str,
    sealed_chunks: &[&[u8]],
    wanted: &HashSet<String>,
) -> AtomicResult<BlobGroupOutcome> {
    let Ok((bytes, plain)) = open_blob(key, id_hex, sealed_chunks) else {
        return Ok(BlobGroupOutcome::Unreadable);
    };
    if !wanted.contains(&plain) {
        return Ok(BlobGroupOutcome::Unreferenced(plain));
    }
    let hash = blake3::Hash::from_hex(&plain).map_err(|e| e.to_string())?;
    store.put_blob(hash.as_bytes(), &bytes).await?;
    Ok(BlobGroupOutcome::Restored(plain))
}

/// Files by the hash of all their bytes (lower-case hex BLAKE3), each with the
/// blobs it is cut into. None: the whole is one blob.
///
/// A file in chunks (the desktop app's virtual drive) is normally stored
/// nowhere under its own hash, so a vault holds its chunks, each as a file of
/// its own. It can also be here or in a vault as one blob, and everything that
/// reads a file in chunks takes that too.
pub type FileChunks = BTreeMap<String, BTreeSet<String>>;

/// The files that File resources under `drive` name by `internalId`, and the
/// packages of the plugin Releases its Installations pin.
pub async fn drive_file_chunks(store: &Db, drive: &Subject) -> FileChunks {
    let mut files = FileChunks::new();
    for file in drive_files(store, drive).await {
        let (true, Some(whole)) = (file.in_blobs, file.whole) else {
            continue;
        };
        match files.entry(whole) {
            Entry::Vacant(new) => {
                new.insert(file.chunks.into_iter().collect());
            }
            // The same bytes in two resources. One without chunks can only be
            // read from the whole.
            Entry::Occupied(mut known) => {
                if known.get().is_empty() || file.chunks.is_empty() {
                    known.get_mut().clear();
                } else {
                    known.get_mut().extend(file.chunks);
                }
            }
        }
    }
    files
}

/// The blobs a backup of `drive` has to store: the chunks of a file that is in
/// chunks here, and otherwise the whole.
///
/// A file that is not completely here is listed by its own hash, which then
/// has no bytes either, next to the chunks that are here. So the entries
/// without bytes are exactly the files that cannot be backed up.
pub async fn blobs_to_back_up(store: &Db, drive: &Subject) -> AtomicResult<Vec<String>> {
    let files = drive_file_chunks(store, drive).await;
    let blobs = blobs_to_store(store, &files, |_| false).await?;
    Ok(blobs.into_iter().collect())
}

/// See [`blobs_to_back_up`]. What the backup already has counts as here, and
/// a file it has as a whole needs nothing else.
pub(crate) async fn blobs_to_store(
    store: &Db,
    files: &FileChunks,
    is_stored: impl Fn(&str) -> bool,
) -> AtomicResult<BTreeSet<String>> {
    let mut blobs = BTreeSet::new();
    for (whole, chunks) in files {
        if is_stored(whole) {
            blobs.insert(whole.clone());
            continue;
        }
        let mut here = BTreeSet::new();
        for chunk in chunks {
            if is_stored(chunk) || has_blob_hex(store, chunk).await? {
                here.insert(chunk.clone());
            }
        }
        if chunks.is_empty() || here.len() < chunks.len() {
            if has_blob_hex(store, whole).await? {
                here.clear();
            }
            here.insert(whole.clone());
        }
        blobs.extend(here);
    }
    Ok(blobs)
}

async fn has_blob_hex(store: &Db, hash_hex: &str) -> AtomicResult<bool> {
    let hash = blake3::Hash::from_hex(hash_hex).map_err(|e| e.to_string())?;
    store.has_blob(hash.as_bytes()).await
}

/// The files of a drive whose bytes are not all on this device, each with the
/// chunks that are not.
#[derive(Debug, Default)]
pub struct MissingFiles(FileChunks);

impl MissingFiles {
    /// Those among `files`.
    pub async fn among(store: &Db, files: FileChunks) -> AtomicResult<Self> {
        let mut missing = FileChunks::new();
        for (whole, chunks) in files {
            if has_blob_hex(store, &whole).await? {
                continue;
            }
            let in_chunks = !chunks.is_empty();
            let mut absent = BTreeSet::new();
            for chunk in chunks {
                if !has_blob_hex(store, &chunk).await? {
                    absent.insert(chunk);
                }
            }
            if !in_chunks || !absent.is_empty() {
                missing.insert(whole, absent);
            }
        }
        Ok(Self(missing))
    }

    /// Those among `files` of which `has` does not know all bytes.
    #[cfg(feature = "ws")]
    pub(crate) fn without(mut files: FileChunks, has: impl Fn(&str) -> bool) -> Self {
        files.retain(|whole, chunks| {
            let in_chunks = !chunks.is_empty();
            chunks.retain(|chunk| !has(chunk));
            !has(whole) && !(in_chunks && chunks.is_empty())
        });
        Self(files)
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// The hashes of the files.
    pub fn files(&self) -> impl Iterator<Item = &String> {
        self.0.keys()
    }

    /// Every blob that helps to complete one of `files`: the whole, or a chunk.
    pub fn blobs_of<'a>(&self, files: impl IntoIterator<Item = &'a String>) -> HashSet<String> {
        let mut blobs = HashSet::new();
        for file in files {
            blobs.extend(self.0.get(file).into_iter().flatten().cloned());
            blobs.insert(file.clone());
        }
        blobs
    }

    /// This blob is here now. Returns the files that it completes, which are
    /// no longer missing.
    pub fn arrived(&mut self, blob: &str) -> Vec<String> {
        let mut complete = Vec::new();
        self.0.retain(|file, chunks| {
            let done = file == blob || (chunks.remove(blob) && chunks.is_empty());
            if done {
                complete.push(file.clone());
            }
            !done
        });
        complete
    }

    /// [`Self::arrived`], which also keeps `wanted` equal to the blobs of all
    /// files that are still missing.
    pub(crate) fn take(&mut self, blob: &str, wanted: &mut HashSet<String>) -> Vec<String> {
        let had_chunks = self.0.get(blob).is_some_and(|absent| !absent.is_empty());
        let complete = self.arrived(blob);
        if had_chunks || complete.iter().any(|file| file != blob) {
            *wanted = self.blobs_of(self.files());
        } else {
            wanted.remove(blob);
        }
        complete
    }

    /// The chunks of `file` that are not here yet. `None` once it is complete.
    #[cfg(feature = "ws")]
    pub(crate) fn chunks_of(&self, file: &str) -> Option<&BTreeSet<String>> {
        self.0.get(file)
    }
}

/// A file the drive refers to, and which blobs hold its bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DriveFile {
    pub name: String,
    /// Hash of all its bytes.
    pub whole: Option<String>,
    /// The blobs its bytes are cut into, in order. Such a file is normally not
    /// stored under `whole`.
    pub chunks: Vec<String>,
    /// Whether the resource says that its bytes are blobs. A file from before
    /// that, or one that only links to an address elsewhere, does not.
    pub in_blobs: bool,
}

impl DriveFile {
    /// Every blob that can hold bytes of this file: the whole and the chunks.
    /// None when nothing says which.
    #[cfg(feature = "ws")]
    pub fn blobs(&self) -> impl Iterator<Item = &String> {
        self.whole.iter().chain(&self.chunks)
    }

    /// Whether the blobs that `has` knows make up all of it: the whole, or
    /// every chunk.
    #[cfg(feature = "ws")]
    pub fn is_held(&self, has: impl Fn(&str) -> bool) -> bool {
        self.whole.as_deref().is_some_and(&has)
            || (!self.chunks.is_empty() && self.chunks.iter().all(|chunk| has(chunk)))
    }
}

/// Every File under `drive` and every package of a plugin Release that its
/// Installations pin.
pub(crate) async fn drive_files(store: &Db, drive: &Subject) -> Vec<DriveFile> {
    let subjects = crate::sync::engine::collect_drive_subjects(store, drive).await;
    let mut files: Vec<DriveFile> = pinned_releases(store, &subjects)
        .await
        .into_values()
        .filter_map(|release| release.package)
        .map(|package| DriveFile {
            name: "App".into(),
            whole: Some(package.to_ascii_lowercase()),
            chunks: Vec::new(),
            in_blobs: true,
        })
        .collect();
    for subject_str in subjects {
        let subject = Subject::from_raw(&subject_str, store.get_base_domain().as_deref());
        let Ok(resource) = store.get_resource(&subject).await else {
            continue;
        };
        let in_blobs = resource.get(crate::urls::BLOB).is_ok();
        if !in_blobs && resource.get(crate::urls::DOWNLOAD_URL).is_err() {
            continue;
        }
        let whole = resource
            .get(crate::urls::INTERNAL_ID)
            .ok()
            .map(|id| id.to_string().to_ascii_lowercase())
            .filter(|id| blake3::Hash::from_hex(id).is_ok());
        let chunks = resource.chunk_hashes().iter().map(hex::encode).collect();
        files.push(DriveFile {
            name: resource
                .get(crate::urls::NAME)
                .map(|name| name.to_string())
                .unwrap_or_default(),
            whole,
            chunks,
            in_blobs,
        });
    }
    files
}

/// What a stored history object claims about others, after reading it whole.
/// An error when it does not open, or not completely.
#[cfg(feature = "ws")]
pub(crate) fn read_claims(
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    object_key: &str,
) -> AtomicResult<Claims> {
    match read_history_pack(key, vault, object_key)? {
        HistoryRead::Pack(pack) => Ok(Claims {
            coverage: pack.coverage,
            contains: pack.contains,
        }),
        HistoryRead::Skip => Err(format!("{object_key} holds no history").into()),
        HistoryRead::Incomplete(why) => Err(why.into()),
    }
}

/// See [`Pack::coverage`] and [`Pack::contains`]. Empty for a segment.
#[cfg(feature = "ws")]
#[derive(Debug, Clone, Default)]
pub(crate) struct Claims {
    coverage: BTreeMap<String, u32>,
    contains: BTreeSet<u64>,
}

#[cfg(feature = "ws")]
impl Claims {
    /// Whether the checkpoint holds everything `object_key` does.
    pub fn include(&self, object_key: &str) -> bool {
        if let Some((lane, segment)) = parse_segment_key(object_key) {
            return self.coverage.get(&lane).is_some_and(|to| segment <= *to);
        }
        parse_checkpoint_key(object_key).is_some_and(|n| self.contains.contains(&n))
    }
}

/// Upload the sealed bytes of every File in `drive` that this vault does not
/// hold yet. Each chunk of a file in chunks goes as a file of its own, so an
/// edit uploads only the chunks it changed.
///
/// Each distinct blob is written once, however many File resources point at
/// it: the id is the keyed hash of its bytes, so identical files collapse to
/// one object set. Existing objects are found by listing, so a second pass or
/// a second device never re-uploads.
pub async fn export_vault_blobs(
    store: &Db,
    drive: &Subject,
    key: &DriveVaultKey,
    drive_pseudonym: &str,
    vault: &dyn VaultObjectStore,
) -> AtomicResult<BlobBackupSummary> {
    let mut summary = BlobBackupSummary::default();
    for hash_hex in blobs_to_back_up(store, drive).await? {
        let Some(bytes) = read_verified_blob(store, &hash_hex).await? else {
            summary.blobs_missing += 1;
            continue;
        };
        let Some(chunks) = blob_chunks(bytes.len() as u64) else {
            summary.blobs_too_large += 1;
            continue;
        };
        let id = blob_id_hex(key, &bytes);
        if !vault
            .list(&blob_object_key(drive_pseudonym, &id, 0))?
            .is_empty()
        {
            summary.blobs_already_stored += 1;
            continue;
        }
        for chunk in chunks {
            let start = chunk.offset as usize;
            let sealed = seal_blob_chunk(key, &bytes[start..start + chunk.length as usize])?;
            summary.bytes_uploaded += sealed.len() as u64;
            vault.put(&blob_object_key(drive_pseudonym, &id, chunk.index), &sealed)?;
        }
        summary.blobs_uploaded += 1;
    }
    Ok(summary)
}

/// Fetch the bytes of every File in `drive` that this store lacks.
///
/// Run after the resources are restored. Stored files are opened, reassembled
/// per keyed id and matched to File resources by their plain BLAKE3 hash; one is
/// stored only when it hashes to the `File.internalId` that names it, or to one
/// of a File's `chunks`.
pub async fn import_vault_blobs(
    store: &Db,
    drive: &Subject,
    key: &DriveVaultKey,
    drive_pseudonym: &str,
    vault: &dyn VaultObjectStore,
) -> AtomicResult<BlobRestoreSummary> {
    let mut summary = BlobRestoreSummary::default();
    let files = drive_file_chunks(store, drive).await;
    let total = files.len();
    let mut missing = MissingFiles::among(store, files).await?;
    summary.blobs_present = total - missing.len();
    let mut wanted = missing.blobs_of(missing.files());

    // Listing is sorted, so one file's chunks are adjacent and in order.
    let mut groups: Vec<(String, Vec<(u32, String)>)> = Vec::new();
    for object_key in vault.list(&blob_prefix(drive_pseudonym))? {
        let Some((id, chunk)) = parse_blob_key(&object_key) else {
            continue;
        };
        match groups.last_mut() {
            Some((last, chunks)) if *last == id => chunks.push((chunk, object_key)),
            _ => groups.push((id, vec![(chunk, object_key)])),
        }
    }

    for (id, chunks) in groups {
        if wanted.is_empty() {
            break;
        }
        // Chunks must be 0.. without a gap, or the file is short.
        let mut parts = Vec::with_capacity(chunks.len());
        let mut complete = true;
        for (n, (chunk, object_key)) in chunks.iter().enumerate() {
            match (*chunk == n as u32).then(|| vault.get(object_key)) {
                Some(Ok(sealed)) => parts.push(sealed),
                _ => {
                    complete = false;
                    break;
                }
            }
        }
        let refs: Vec<&[u8]> = parts.iter().map(|p| p.as_slice()).collect();
        let outcome = if complete {
            restore_blob_group(store, key, &id, &refs, &wanted).await?
        } else {
            BlobGroupOutcome::Unreadable
        };
        match outcome {
            BlobGroupOutcome::Restored(hash) => {
                summary.blobs_restored += missing.take(&hash, &mut wanted).len();
            }
            BlobGroupOutcome::Unreferenced(_) => {}
            BlobGroupOutcome::Unreadable => summary.blobs_unreadable += 1,
        }
    }
    // A file that failed to open is one wanted file we know about; do not
    // count it twice. Several can be chunks of one file.
    summary.blobs_unreadable = summary.blobs_unreadable.min(missing.len());
    summary.blobs_missing = missing.len() - summary.blobs_unreadable;
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::store::MemoryVaultStore;

    const PSEUDONYM: &str = "testpseudonym";
    const DEVICE: &str = "testdevice";

    fn key() -> DriveVaultKey {
        DriveVaultKey::from_bytes([5u8; 32], 1)
    }

    #[test]
    fn segment_keys_sort_in_replay_order() {
        let mut keys = vec![
            segment_key(PSEUDONYM, DEVICE, 10),
            segment_key(PSEUDONYM, DEVICE, 2),
            segment_key(PSEUDONYM, DEVICE, 1),
        ];
        keys.sort();
        assert_eq!(
            keys,
            vec![
                segment_key(PSEUDONYM, DEVICE, 1),
                segment_key(PSEUDONYM, DEVICE, 2),
                segment_key(PSEUDONYM, DEVICE, 10),
            ],
            "lexical order must match segment order, or replay applies packs backwards"
        );
    }

    /// Pin the wire format independently of the shared key builders.
    #[test]
    fn segment_key_matches_the_published_format() {
        let device = "0303030303030303030303030303030303030303030303030303030303030303";
        let key = segment_key("testpseudonym", device, 1);
        assert_eq!(
            key,
            "vault/testpseudonym/lanes/0303030303030303030303030303030303030303030303030303030303030303/seg-000001.pack"
        );

        // Six-digit zero padding is load-bearing: both S3 listing and the
        // filesystem store sort lexically, and seg-10 ordering before seg-2
        // would replay a lane's history backwards.
        assert!(
            key < segment_key("testpseudonym", device, 10),
            "lexical order must match segment order"
        );
    }

    #[test]
    fn segment_keys_live_under_the_device_lane() {
        let k = segment_key(PSEUDONYM, DEVICE, 1);
        assert_eq!(k, "vault/testpseudonym/lanes/testdevice/seg-000001.pack");
        assert!(k.starts_with(&lane_prefix(PSEUDONYM, DEVICE)));
    }

    /// Without an anchor the plan is Phase 1's: everything, in key order.
    #[test]
    fn a_vault_with_no_checkpoint_replays_everything() {
        let keys = vec![
            segment_key(PSEUDONYM, DEVICE, 2),
            segment_key(PSEUDONYM, DEVICE, 1),
        ];
        let plan = plan_restore(
            &keys,
            None,
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeSet::new(),
        );

        assert_eq!(
            plan.order,
            vec![
                segment_key(PSEUDONYM, DEVICE, 1),
                segment_key(PSEUDONYM, DEVICE, 2),
            ]
        );
        assert!(plan.skipped.is_empty());
    }

    /// The ordering rule the whole checkpoint design rests on.
    ///
    /// A segment the anchor *observed* predates it and must be applied first,
    /// or the anchor's tombstone is undone by an older segment that still holds
    /// the resource. A segment above the observed mark came after and must be
    /// applied last, or the anchor deletes something created since. A segment
    /// the anchor *covers* is not read at all — the control plane deletes those,
    /// so a restore must never need them.
    #[test]
    fn a_checkpoint_orders_the_segments_around_itself() {
        let other = "ff".repeat(32);
        let anchor = checkpoint_key(PSEUDONYM, 7);
        let keys = vec![
            checkpoint_key(PSEUDONYM, 3),
            anchor.clone(),
            segment_key(PSEUDONYM, DEVICE, 1),
            segment_key(PSEUDONYM, DEVICE, 4),
            segment_key(PSEUDONYM, DEVICE, 9),
            segment_key(PSEUDONYM, &other, 2),
        ];

        let plan = plan_restore(
            &keys,
            Some(&anchor),
            // Provably held through segment 1 of this device's lane.
            &BTreeMap::from([(DEVICE.to_string(), 1u32)]),
            // Seen up to segment 4 when it was published. Nothing was known
            // about the other device's lane at all.
            &BTreeMap::from([(DEVICE.to_string(), 4u32)]),
            &BTreeSet::new(),
        );

        assert_eq!(
            plan.skipped,
            vec![segment_key(PSEUDONYM, DEVICE, 1)],
            "a covered segment is not read"
        );
        assert_eq!(
            plan.order,
            vec![
                // Predates the anchor: an older checkpoint, and a segment the
                // anchor saw but cannot prove it holds.
                checkpoint_key(PSEUDONYM, 3),
                segment_key(PSEUDONYM, DEVICE, 4),
                anchor.clone(),
                // Everything after the anchor, in key order. The other lane
                // sorts first only because `ff…` < `testdevice`; across lanes
                // there is no true ordering to recover, and Loro makes the
                // updates commute anyway.
                //
                // A lane the anchor never mentioned belongs *after* it: its
                // history cannot be assumed older than a checkpoint that never
                // saw it, and the safe side of that guess is the one where the
                // anchor does not delete resources this lane created.
                segment_key(PSEUDONYM, &other, 2),
                segment_key(PSEUDONYM, DEVICE, 9),
            ]
        );
    }

    /// An older checkpoint the anchor declares it contains holds nothing the
    /// anchor lacks: a restore skips it, and reads one it does not contain.
    #[test]
    fn a_restore_skips_the_checkpoints_the_anchor_contains() {
        let anchor = checkpoint_key(PSEUDONYM, 7);
        let keys = vec![
            checkpoint_key(PSEUDONYM, 2),
            checkpoint_key(PSEUDONYM, 3),
            checkpoint_key(PSEUDONYM, 5),
            anchor.clone(),
        ];

        let plan = plan_restore(
            &keys,
            Some(&anchor),
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeSet::from([2, 5]),
        );

        assert_eq!(
            plan.skipped,
            vec![checkpoint_key(PSEUDONYM, 2), checkpoint_key(PSEUDONYM, 5)]
        );
        assert_eq!(plan.order, vec![checkpoint_key(PSEUDONYM, 3), anchor]);
    }

    /// Nothing is skipped on the word of a checkpoint that could not be opened.
    ///
    /// Replaying everything restores strictly more than trusting coverage read
    /// from an object we never decrypted.
    #[tokio::test]
    async fn an_unopenable_checkpoint_falls_back_to_replaying_everything() {
        let source = Db::init_temp("vault_bad_anchor_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        rename(&source, &drive, "renamed").await;
        backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        // A checkpoint number this key cannot open: garbage where the anchor
        // should be.
        let mangled = MemoryVaultStore::new();
        for object_key in vault.list(&drive_prefix(PSEUDONYM)).unwrap() {
            mangled
                .put(&object_key, &vault.get(&object_key).unwrap())
                .unwrap();
        }
        mangled
            .put(&checkpoint_key(PSEUDONYM, 9), b"not a vault object")
            .unwrap();

        let target = Db::init_temp("vault_bad_anchor_target").await.unwrap();
        let summary = restore(&target, &key, &mangled).await;

        assert_eq!(
            summary.objects_skipped, 0,
            "an anchor that could not be opened must not decide what to skip"
        );
        assert_eq!(
            summary.packs_read, 2,
            "both real objects still replay: {summary:?}"
        );
    }

    #[tokio::test]
    async fn an_unreadable_delta_cannot_be_covered_by_a_later_delta() {
        let source = Db::init_temp("audit_coverage_source").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive = Subject::from_raw(&drive, None);
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive, &key, &vault, DEVICE).await.unwrap();

        let missing = source
            .create_resource(FOLDER, drive.as_str(), "original recoverable folder", None)
            .await
            .unwrap();
        let first = backup_delta(&source, &drive, &key, &vault, DEVICE)
            .await
            .unwrap();
        source
            .create_resource(FOLDER, drive.as_str(), "independent later folder", None)
            .await
            .unwrap();
        let _second = backup_delta(&source, &drive, &key, &vault, DEVICE)
            .await
            .unwrap();
        let original = vault.get(&first.object_key).unwrap();
        vault
            .put(&first.object_key, b"temporarily unreadable")
            .unwrap();
        let target = Db::init_temp("audit_coverage_target").await.unwrap();
        let receiver = "fd".repeat(32);
        let summary = import_vault_batch(
            &target,
            &key,
            &vault,
            &drive_prefix(PSEUDONYM),
            Some((PSEUDONYM, &receiver)),
        )
        .await
        .unwrap();
        assert_eq!(summary.objects_unreadable, 1);
        assert_eq!(
            read_lane_state(&target, PSEUDONYM, &receiver)
                .imported_lanes
                .get(DEVICE),
            None
        );
        let missing = Subject::from_raw(&missing, None);
        assert!(target.get_resource(&missing).await.is_err());

        let checkpoint = backup_with(
            &target,
            &drive,
            &key,
            &vault,
            &receiver,
            CheckpointPolicy {
                max_segments: 0,
                bytes_ratio: 0.0,
                history: HistoryKeep::Full,
            },
            true,
        )
        .await
        .unwrap();
        assert_eq!(checkpoint.coverage.get(DEVICE), None);

        // A fresh restore can still read the original history after it returns.
        vault.put(&first.object_key, &original).unwrap();
        let next = Db::init_temp("audit_coverage_next").await.unwrap();
        let replay = restore(&next, &key, &vault).await;
        assert_eq!(replay.objects_unreadable, 0);
        assert!(next.get_resource(&missing).await.is_ok());
    }

    #[tokio::test]
    async fn a_checkpoint_keeps_deletions_learned_from_another_device() {
        let source = Db::init_temp("vault_tombstones_source").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive = Subject::from_raw(&drive, None);
        let note = source
            .create_resource(FOLDER, drive.as_str(), "deleted note", None)
            .await
            .unwrap();
        let note = Subject::from_raw(&note, None);
        let original_note = source.get_resource(&note).await.unwrap();
        let key = key();
        let vault = MemoryVaultStore::new();

        backup(&source, &drive, &key, &vault, DEVICE).await.unwrap();
        source.remove_resource(&note).await.unwrap();
        let deletion = backup_delta(&source, &drive, &key, &vault, DEVICE)
            .await
            .unwrap();
        assert_eq!(deletion.tombstones, 1);

        let second = Db::init_temp("vault_tombstones_second").await.unwrap();
        let other_lane = "ef".repeat(32);
        import_vault_batch(
            &second,
            &key,
            &vault,
            &drive_prefix(PSEUDONYM),
            Some((PSEUDONYM, &other_lane)),
        )
        .await
        .unwrap();
        assert!(second.get_resource(&note).await.is_err());

        let newer = backup_with(
            &second,
            &drive,
            &key,
            &vault,
            &other_lane,
            CheckpointPolicy {
                max_segments: 0,
                bytes_ratio: 0.0,
                history: HistoryKeep::Full,
            },
            true,
        )
        .await
        .unwrap();
        assert_eq!(newer.coverage.get(DEVICE), Some(&1));

        // The old checkpoint still contains the note during the recovery
        // window. The new checkpoint contains it, and covers its deletion
        // delta, so a restore skips both and the deletion still holds.
        let third = Db::init_temp("vault_tombstones_third").await.unwrap();
        let outcome = restore(&third, &key, &vault).await;
        assert_eq!(newer.contains, vec![1]);
        assert_eq!(outcome.objects_skipped, 2);
        assert!(third.get_resource(&note).await.is_err());

        // A later restore can legitimately restore the note. Its checkpoint
        // must no longer carry the earlier tombstone.
        source
            .add_resource_opts(&original_note, false, true, true)
            .await
            .unwrap();
        crate::sync::tombstones::clear_tombstone(&source, &note.pure_id());
        backup_delta(&source, &drive, &key, &vault, DEVICE)
            .await
            .unwrap();
        import_vault_batch(
            &second,
            &key,
            &vault,
            &drive_prefix(PSEUDONYM),
            Some((PSEUDONYM, &other_lane)),
        )
        .await
        .unwrap();
        assert!(second.get_resource(&note).await.is_ok());
        assert!(read_lane_state(&second, PSEUDONYM, &other_lane)
            .checkpoint_tombstones
            .is_empty());
    }

    #[test]
    fn legacy_coverage_without_tombstones_is_rebuilt_from_restore() {
        let state = LaneState::decode(
            br#"{"cursors":{"did:ad:example":{"12":3}},"contiguous_imported_lanes":{"foreign":5}}"#,
        );
        assert_eq!(state.cursors["did:ad:example"]["12"], 3);
        assert!(state.imported_lanes.is_empty());
    }

    #[tokio::test]
    async fn upload_confirmation_preserves_import_progress() {
        let source = Db::init_temp("audit_lane_confirmation").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive = Subject::from_raw(&drive, None);
        let vault = MemoryVaultStore::new();
        let key = key();
        let foreign_lane = "ef".repeat(32);
        let parked = backup_with(
            &source,
            &drive,
            &key,
            &vault,
            DEVICE,
            CheckpointPolicy::default(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(parked.kind, SegmentKind::Checkpoint);

        let deleted = "did:ad:document-deleted-on-other-device";
        crate::sync::tombstones::record_tombstone(&source, deleted);
        record_restore_progress(
            &source,
            PSEUDONYM,
            DEVICE,
            0,
            ImportProgress {
                checkpoint: BTreeMap::from([(foreign_lane.clone(), 7)]),
                tombstones: BTreeSet::from([deleted.to_string()]),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            read_lane_state(&source, PSEUDONYM, DEVICE)
                .imported_lanes
                .get(&foreign_lane),
            Some(&7)
        );
        commit_lane_state(&source, PSEUDONYM, DEVICE, 1).unwrap();
        let state = read_lane_state(&source, PSEUDONYM, DEVICE);
        assert_eq!(state.imported_lanes.get(&foreign_lane), Some(&7));
        assert!(state.checkpoint_tombstones.contains(deleted));
    }

    /// A sealed pack must not leak the subjects it carries: subject visibility
    /// is exactly what the privacy budget promises to hide.
    #[test]
    fn sealed_packs_do_not_reveal_subjects() {
        let pack = Pack::new(
            vec![PackEntry {
                subject: "did:ad:drive/secret-resource".into(),
                update: vec![1, 2, 3],
                envelopes: Vec::new(),
            }],
            vec![],
        );
        let sealed = envelope::seal(&key(), ObjectKind::Pack, &pack.encode().unwrap()).unwrap();
        let needle = b"secret-resource";
        assert!(
            !sealed.windows(needle.len()).any(|w| w == needle),
            "subject leaked into the sealed pack"
        );
    }

    const FOLDER: &str = "https://atomicdata.dev/classes/Folder";

    /// What a host driver does around one pass: ask the vault what it already
    /// holds, export against that, and — unless told otherwise — confirm.
    ///
    /// Tests drive the real decision path rather than pinning a segment number,
    /// because *which* object a pass produces is now part of the behaviour under
    /// test. The first pass over a vault with no anchor is a checkpoint; every
    /// pass after it is a delta.
    async fn backup_with(
        store: &Db,
        drive: &Subject,
        key: &DriveVaultKey,
        vault: &dyn VaultObjectStore,
        device: &str,
        policy: CheckpointPolicy,
        confirm: bool,
    ) -> Option<BackupSummary> {
        let keys = vault.list(&drive_prefix(PSEUDONYM)).unwrap();

        let mut observed: BTreeMap<String, u32> = BTreeMap::new();
        let mut highest_checkpoint = 0u64;
        for object_key in &keys {
            if let Some((lane, segment)) = parse_segment_key(object_key) {
                let slot = observed.entry(lane).or_insert(0);
                *slot = (*slot).max(segment);
            }
            if let Some(n) = parse_checkpoint_key(object_key) {
                highest_checkpoint = highest_checkpoint.max(n);
            }
        }
        let segment = observed.get(device).copied().unwrap_or(0) + 1;

        let summary = export_vault_segment(
            store,
            drive,
            key,
            vault,
            PSEUDONYM,
            device,
            segment,
            highest_checkpoint + 1,
            highest_checkpoint > 0,
            &observed,
            policy,
        )
        .await
        .unwrap();

        if confirm && summary.is_some() {
            commit_lane_state(store, PSEUDONYM, device, segment).unwrap();
        }
        summary
    }

    /// Change one resource, the way a user would.
    async fn rename(store: &Db, subject_str: &str, name: &str) {
        let subject = Subject::from_raw(subject_str, store.get_base_domain().as_deref());
        let mut resource = store.get_resource(&subject).await.unwrap();
        let doc = resource.build_state_doc().unwrap();
        doc.set_property(crate::urls::NAME, &crate::Value::String(name.into()))
            .unwrap();
        doc.commit_with_message(&format!("rename to {name}"));
        resource.apply_state_doc(doc).unwrap();
        store
            .add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
    }

    /// One confirmed pass on the default cadence.
    async fn backup(
        store: &Db,
        drive: &Subject,
        key: &DriveVaultKey,
        vault: &dyn VaultObjectStore,
        device: &str,
    ) -> Option<BackupSummary> {
        backup_with(
            store,
            drive,
            key,
            vault,
            device,
            CheckpointPolicy::default(),
            true,
        )
        .await
    }

    /// A pass that never takes a checkpoint, for tests about delta chains.
    async fn backup_delta(
        store: &Db,
        drive: &Subject,
        key: &DriveVaultKey,
        vault: &dyn VaultObjectStore,
        device: &str,
    ) -> Option<BackupSummary> {
        backup_with(
            store,
            drive,
            key,
            vault,
            device,
            CheckpointPolicy {
                max_segments: u32::MAX,
                bytes_ratio: f64::INFINITY,
                history: HistoryKeep::Full,
            },
            true,
        )
        .await
    }

    /// Restore everything the vault holds for this drive into `store`.
    async fn restore(
        store: &Db,
        key: &DriveVaultKey,
        vault: &dyn VaultObjectStore,
    ) -> RestoreSummary {
        import_vault_batch(store, key, vault, &drive_prefix(PSEUDONYM), None)
            .await
            .unwrap()
    }

    /// Read a drive's resources as `(subject, propvals-debug)` pairs, for
    /// comparing two stores. Compares the *materialized projection*, not the
    /// CRDT bytes: a restore that reproduced the oplog but not the derived
    /// state would still be a broken restore from the user's point of view.
    async fn drive_contents(store: &Db, drive: &Subject) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for subject_str in crate::sync::engine::collect_drive_subjects(store, drive).await {
            let subject = Subject::from_raw(&subject_str, None);
            if let Ok(resource) = store.get_resource(&subject).await {
                let mut props: Vec<String> = resource
                    .get_propvals()
                    .iter()
                    .filter(|(k, _)| k.as_str() != crate::urls::LORO_UPDATE)
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect();
                props.sort();
                out.push((subject_str, props.join("|")));
            }
        }
        out.sort();
        out
    }

    /// The whole point of the feature, headless: make changes, back them up,
    /// lose the device entirely, restore into an empty store, and get the same
    /// drive back. This is the "clear browser storage and sign in again" flow
    /// with the browser and the network taken out of the picture.
    #[tokio::test]
    async fn a_wiped_store_is_restored_from_the_vault() {
        let source = Db::init_temp("vault_round_trip_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        for i in 0..3 {
            source
                .create_resource(FOLDER, &drive, &format!("note-{i}"), None)
                .await
                .unwrap();
        }
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let before = drive_contents(&source, &drive_subject).await;
        assert!(
            before.len() >= 4,
            "expected a drive plus children: {before:?}"
        );

        let key = key();
        let vault = MemoryVaultStore::new();
        let backup = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("a populated drive must produce a pack");
        // The drive, its children, and the one agent the drive grants rights to.
        assert_eq!(backup.resources, before.len() + 1);

        // The device is gone: a brand new store, sharing nothing with the old.
        let restored = Db::init_temp("vault_round_trip_restored").await.unwrap();
        let result = restore(&restored, &key, &vault).await;
        assert_eq!(result.packs_read, 1);
        assert_eq!(result.resources_restored, before.len() + 1);

        let after = drive_contents(&restored, &drive_subject).await;
        assert_eq!(after, before, "restored drive must match the original");
    }

    #[tokio::test]
    async fn restore_preserves_conflicting_import_identities_for_review() {
        use crate::{import_identity, urls, Value};

        let source = Db::init_temp("vault_identity_source").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive = Subject::from_raw(&drive, None);
        for name in ["first", "second"] {
            let id = source
                .create_resource(FOLDER, drive.as_str(), name, None)
                .await
                .unwrap();
            let mut note = source
                .get_resource(&Subject::from_raw(&id, None))
                .await
                .unwrap();
            note.set_unsafe(urls::LOCAL_ID.into(), Value::String("provider:one".into()))
                .unwrap();
            if name == "second" {
                // Only replication can introduce this conflict.
                let err = source
                    .add_resource_opts(&note, false, true, true)
                    .await
                    .unwrap_err();
                assert!(err.to_string().contains("Import identity already exists"));
            }
            source.persist_replicated_resource(&note).await.unwrap();
        }

        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive, &key, &vault, DEVICE).await.unwrap();
        let expected = drive_contents(&source, &drive).await;
        let restored = Db::init_temp("vault_identity_restored").await.unwrap();
        for _ in 0..2 {
            restore(&restored, &key, &vault).await;
            assert_eq!(drive_contents(&restored, &drive).await, expected);
            let err = import_identity::find_existing(&restored, &drive, "provider:one")
                .await
                .unwrap_err();
            assert!(err.to_string().contains("Ambiguous import identity"));
        }
    }

    /// The person comes back with the account, not just the files.
    ///
    /// An agent resource is nobody's child, so the drive walk never sees it;
    /// on the hosted app there is no node to fetch it from either. Left out of
    /// the pack, a restore on a second browser opened the drive with an empty
    /// name in settings — the first thing a returning user noticed.
    #[tokio::test]
    async fn the_drive_owner_is_restored_with_the_drive() {
        let source = Db::init_temp("vault_agent_source").await.unwrap();
        let (agent, drive) = source.setup("alice").await.unwrap();
        let agent_subject = agent.subject.clone();
        let mut profile = source.get_resource(&agent_subject).await.unwrap();
        profile
            .set_unsafe(
                crate::urls::NAME.into(),
                crate::Value::String("Alice Returning".into()),
            )
            .unwrap();
        source
            .add_resource_opts(&profile, false, true, true)
            .await
            .unwrap();

        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("a populated drive must produce a pack");

        let restored = Db::init_temp("vault_agent_restored").await.unwrap();
        restore(&restored, &key, &vault).await;

        let name = restored
            .get_resource(&agent_subject)
            .await
            .expect("the drive's agent must come back with the drive")
            .get(crate::urls::NAME)
            .expect("with its profile")
            .to_string();
        assert_eq!(name, "Alice Returning");
    }

    /// The bug a backup must not have: a resource deleted after an earlier
    /// segment was written must stay deleted through a wipe-and-restore.
    ///
    /// Before deletions were exported, segment 1 still held the resource's full
    /// oplog and a restore brought it back — the vault silently undoing its
    /// owner's delete.
    #[tokio::test]
    async fn a_deleted_resource_does_not_come_back_after_restore() {
        let source = Db::init_temp("vault_delete_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let keep = source
            .create_resource(FOLDER, &drive, "keep", None)
            .await
            .unwrap();
        let doomed = source
            .create_resource(FOLDER, &drive, "doomed", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        // Segment 1: both resources are backed up.
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("first pack");
        commit_lane_state(&source, PSEUDONYM, DEVICE, 1).unwrap();

        // The user deletes one, then a later backup runs.
        let doomed_subject = Subject::from_raw(&doomed, source.get_base_domain().as_deref());
        source.remove_resource(&doomed_subject).await.unwrap();
        let second = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("second pack carries the deletion");
        assert_eq!(
            second.tombstones, 1,
            "the deletion must reach the vault, not just the local store"
        );

        // Restore everything into a fresh store.
        let restored = Db::init_temp("vault_delete_restored").await.unwrap();
        restore(&restored, &key, &vault).await;

        let subjects = crate::sync::engine::collect_drive_subjects(&restored, &drive_subject).await;
        assert!(
            subjects.contains(&Subject::from_raw(&keep, None).pure_id()),
            "the kept resource must survive: {subjects:?}"
        );
        assert!(
            !subjects.contains(&doomed_subject.pure_id()),
            "the deleted resource must not be resurrected: {subjects:?}"
        );
    }

    /// A restore that re-creates a locally-destroyed subject must lift its
    /// tombstone, or `is_tombstoned` keeps suppressing it from every future
    /// bulk sync and the resource never reaches another replica (F11).
    #[tokio::test]
    async fn restoring_a_locally_destroyed_subject_clears_its_tombstone() {
        let source = Db::init_temp("vault_clear_tombstone_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let note = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        // A second device destroyed the same subject locally.
        let restored = Db::init_temp("vault_clear_tombstone_restored")
            .await
            .unwrap();
        crate::sync::tombstones::record_tombstone(&restored, &note);
        assert!(crate::sync::tombstones::is_tombstoned(&restored, &note));

        restore(&restored, &key, &vault).await;

        assert!(
            !crate::sync::tombstones::is_tombstoned(&restored, &note),
            "a subject the backup re-created must not stay tombstoned"
        );
    }

    /// The same holds when part of the re-created resource's update is still
    /// pending on history this restore could not read. The rest of it is
    /// stored, so it must not stay tombstoned (and so in the next checkpoint's
    /// deletions).
    #[tokio::test]
    async fn a_pending_recreation_still_clears_its_tombstone() {
        let source = Db::init_temp("vault_pending_tombstone_source")
            .await
            .unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        let note = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let created = backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        let note_subject = Subject::from_raw(&note, source.get_base_domain().as_deref());
        let mut resource = source.get_resource(&note_subject).await.unwrap();
        // Written without the creation, by another device: this part applies.
        let elsewhere = AtomicLoroDoc::new();
        let description = crate::Value::String("written apart".into());
        elsewhere
            .set_property(crate::urls::DESCRIPTION, &description)
            .unwrap();
        elsewhere.commit_with_message("describe");
        let doc = resource.build_state_doc().unwrap();
        doc.import_update(&elsewhere.export_all_updates()).unwrap();
        resource.apply_state_doc(doc).unwrap();
        resource
            .set(
                crate::urls::NAME.into(),
                crate::Value::String("edited".into()),
                &source,
            )
            .await
            .unwrap();
        resource.save_locally(&source).await.unwrap();
        backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        // The creating delta is unreadable, so the edit cannot apply.
        vault.put(&created.object_key, b"unreadable").unwrap();

        let restored = Db::init_temp("vault_pending_tombstone_restored")
            .await
            .unwrap();
        crate::sync::tombstones::record_tombstone(&restored, &note);
        let summary = restore(&restored, &key, &vault).await;
        assert!(summary.objects_unreadable >= 1);
        let stored = restored.get_resource(&note_subject).await.unwrap();
        assert!(stored.get(crate::urls::DESCRIPTION).is_ok());
        assert!(stored.get(crate::urls::NAME).is_err());
        assert!(
            !crate::sync::tombstones::is_tombstoned(&restored, &note),
            "a stored resource must not stay tombstoned while its update is pending"
        );
    }

    /// A seal whose upload never happened must not advance the lane. Otherwise
    /// the next pass computes deletions against a segment that is not in the
    /// vault, and the delete is reported against nothing.
    #[tokio::test]
    async fn an_uncommitted_export_does_not_advance_the_lane() {
        let source = Db::init_temp("vault_uncommitted_export").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let doomed = source
            .create_resource(FOLDER, &drive, "doomed", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        // Sealed but never confirmed — the upload failed.
        backup_with(
            &source,
            &drive_subject,
            &key,
            &vault,
            DEVICE,
            CheckpointPolicy::default(),
            false,
        )
        .await
        .unwrap();

        source
            .remove_resource(&Subject::from_raw(
                &doomed,
                source.get_base_domain().as_deref(),
            ))
            .await
            .unwrap();

        let second = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("still exports the surviving resources");
        assert_eq!(
            second.tombstones, 0,
            "nothing was ever backed up, so nothing can be reported deleted"
        );
    }

    /// Each device appends only to its own lane, so a restore that used one
    /// lane's prefix would silently drop every other device's history.
    #[tokio::test]
    async fn restore_spans_every_device_lane() {
        let source = Db::init_temp("vault_multi_lane_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        // The same drive backed up from two different devices.
        let other_device = "ff".repeat(32);
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        source
            .create_resource(FOLDER, &drive, "second-note", None)
            .await
            .unwrap();
        backup(&source, &drive_subject, &key, &vault, &other_device)
            .await
            .unwrap();

        let restored = Db::init_temp("vault_multi_lane_restored").await.unwrap();
        let summary = restore(&restored, &key, &vault).await;
        assert_eq!(
            summary.packs_read, 2,
            "the drive prefix must reach the anchor and the second lane"
        );

        // A lane prefix reaches only one, which is the bug this guards.
        let one_lane = Db::init_temp("vault_multi_lane_one").await.unwrap();
        let partial = import_vault_batch(
            &one_lane,
            &key,
            &vault,
            &lane_prefix(PSEUDONYM, &other_device),
            None,
        )
        .await
        .unwrap();
        assert_eq!(partial.packs_read, 1);
    }

    /// A restore carries the signed envelopes with the history, so the
    /// restored device can say who signed what instead of "Unattributed".
    #[tokio::test]
    async fn restored_history_is_attributed_to_its_signer() {
        let source = Db::init_temp("vault_envelopes_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let note = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let signer = crate::envelopes::latest_envelope(&source, &note)
            .expect("create_resource signs a genesis")
            .json;
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        let restored = Db::init_temp("vault_envelopes_restored").await.unwrap();
        restore(&restored, &key, &vault).await;
        let kept = crate::envelopes::envelopes(&restored, &note);
        assert_eq!(kept.len(), 1, "the pack carried the genesis envelope");
        assert_eq!(kept[0].json, signer);
        let report = crate::envelopes::attribute_history(&restored, &note)
            .await
            .unwrap();
        assert!(
            report.attributions.iter().any(|a| a.verified && a.genesis),
            "{report:?}"
        );
    }

    /// Deltas carry only the envelopes newer than the lane's cursor, and a
    /// restore still ends up with every envelope the node kept. A lane state
    /// written before the envelope cursor existed ships them all, which is
    /// the safe direction.
    #[tokio::test]
    async fn delta_packs_carry_only_new_envelopes_and_restore_keeps_all() {
        use crate::envelopes::EnvelopeRetention;

        let source = Db::init_temp("vault_envelope_cursor_source").await.unwrap();
        source.set_envelope_retention(EnvelopeRetention::All);
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let note = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let note_subject = Subject::from_raw(&note, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        let mut delta_sizes = Vec::new();
        for name in ["one", "two", "three", "four"] {
            let mut resource = source.get_resource(&note_subject).await.unwrap();
            resource
                .set(
                    crate::urls::NAME.into(),
                    crate::Value::String(name.into()),
                    &source,
                )
                .await
                .unwrap();
            resource.save_locally(&source).await.unwrap();
            let summary = backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
                .await
                .unwrap();
            delta_sizes.push(summary.sealed_bytes);
        }
        let stored = crate::envelopes::envelopes(&source, &note);
        assert_eq!(stored.len(), 5, "genesis plus four edits");

        let state = read_lane_state(&source, PSEUDONYM, DEVICE);
        let newest = stored.iter().map(|e| e.created_at).max();
        assert_eq!(
            state
                .envelope_cursors
                .get(&Subject::from_raw(&note, None).pure_id()),
            newest.as_ref(),
        );

        let restored = Db::init_temp("vault_envelope_cursor_restored")
            .await
            .unwrap();
        restored.set_envelope_retention(EnvelopeRetention::All);
        restore(&restored, &key, &vault).await;
        assert_eq!(
            crate::envelopes::envelopes(&restored, &note).len(),
            5,
            "every envelope survives the trimmed deltas"
        );

        // A lane state from before the cursor existed re-ships everything.
        let legacy: LaneState =
            serde_json::from_slice(br#"{"cursors":{},"segments_since_checkpoint":1}"#).unwrap();
        assert!(legacy.envelope_cursors.is_empty());
    }

    /// A subject that disappears without a tombstone is not claimed as deleted.
    /// Inventing a tombstone would delete real data on restore — a far worse
    /// failure than carrying a stale resource for another cycle.
    ///
    /// The pass has to be provoked by a real edit, because since Phase 2 an
    /// untouched drive produces no object at all — see
    /// [`an_unchanged_drive_costs_nothing`].
    #[tokio::test]
    async fn a_vanished_but_untombstoned_subject_is_not_reported_deleted() {
        let source = Db::init_temp("vault_no_false_tombstone").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let note = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        rename(&source, &note, "renamed").await;

        let second = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("an edited drive still exports");
        assert_eq!(second.tombstones, 0);
    }

    /// A subject that vanishes without a tombstone stays *known* to the lane.
    ///
    /// The pass claims no deletion for it — inventing one would delete real
    /// data. But it must not forget the subject either: a lane that forgets can
    /// never claim the deletion when it does arrive, and the resource lives on
    /// in an earlier object for a restore to bring back. Both halves are the
    /// same rule from opposite sides.
    #[tokio::test]
    async fn a_subject_that_vanishes_without_a_tombstone_stays_known() {
        let source = Db::init_temp("vault_vanished_stays_known").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let doomed_str = source
            .create_resource(FOLDER, &drive, "doomed", None)
            .await
            .unwrap();
        let keeper = source
            .create_resource(FOLDER, &drive, "keeper", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        // Out of the walk, but with no tombstone: what a transient read failure
        // or an authorization change looks like from here.
        let doomed = Subject::from_raw(&doomed_str, source.get_base_domain().as_deref());
        source
            .kv
            .remove(crate::db::trees::Tree::LoroSnapshots, doomed_str.as_bytes())
            .unwrap();
        source.remove_resource(&doomed).await.ok();
        crate::sync::tombstones::clear_tombstone(&source, &doomed_str);

        rename(&source, &keeper, "touched").await;
        let second = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("the edit still ships");
        assert_eq!(
            second.tombstones, 0,
            "no tombstone exists, so none may be claimed"
        );

        assert!(
            read_lane_state(&source, PSEUDONYM, DEVICE)
                .cursors
                .contains_key(&doomed_str),
            "the lane must still remember it backed this subject up, or it can \
             never claim the deletion when one finally arrives"
        );
    }

    /// The headline of Phase 2: backing up an untouched drive writes nothing.
    ///
    /// Phase 1 exported every resource's whole oplog on every pass, so five
    /// backups of an unchanged five-folder drive cost five copies of it —
    /// stored bytes tracked how often somebody pressed the button rather than
    /// how much data they had, which made any published per-GB quota a lie.
    #[tokio::test]
    async fn an_unchanged_drive_costs_nothing() {
        let source = Db::init_temp("vault_unchanged_drive").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        for i in 0..5 {
            source
                .create_resource(FOLDER, &drive, &format!("folder-{i}"), None)
                .await
                .unwrap();
        }
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        let first = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("the first pass anchors the vault");
        assert_eq!(first.unchanged, 0, "nothing was cached yet");
        let objects_after_first = vault.list(&drive_prefix(PSEUDONYM)).unwrap().len();

        for _ in 0..4 {
            assert!(
                backup(&source, &drive_subject, &key, &vault, DEVICE)
                    .await
                    .is_none(),
                "an unchanged drive must not produce an object"
            );
        }

        assert_eq!(
            vault.list(&drive_prefix(PSEUDONYM)).unwrap().len(),
            objects_after_first,
            "five passes over an unchanged drive must cost exactly one object"
        );
    }

    /// A one-resource edit costs one resource, not the drive.
    ///
    /// This is the economic claim the whole format rests on: `export_updates_since`
    /// output grows with the size of the edit, not the size of the document, so
    /// a delta pack has to be a small fraction of the anchor it hangs off.
    #[tokio::test]
    async fn one_edit_costs_one_edit() {
        let source = Db::init_temp("vault_small_delta").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let mut subjects = Vec::new();
        for i in 0..40 {
            subjects.push(
                source
                    .create_resource(FOLDER, &drive, &format!("folder-{i}"), None)
                    .await
                    .unwrap(),
            );
        }
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        let anchor = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("the first pass anchors the vault");
        assert!(anchor.resources >= 40);

        rename(&source, &subjects[0], "touched").await;

        let delta = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("one edit must still be backed up");
        assert_eq!(delta.kind, SegmentKind::Pack);
        assert_eq!(
            delta.resources, 1,
            "only the edited resource belongs in the pack"
        );
        assert_eq!(
            delta.unchanged,
            anchor.resources - 1,
            "every other resource must be recognised as unchanged from its version vector alone"
        );
        assert!(
            delta.sealed_bytes * 4 < anchor.sealed_bytes,
            "a one-resource delta ({} B) must be far smaller than a {}-resource anchor ({} B)",
            delta.sealed_bytes,
            anchor.resources,
            anchor.sealed_bytes
        );
    }

    /// A delta is not self-sufficient, and a chain of them still restores.
    #[tokio::test]
    async fn a_delta_chain_restores_the_drive() {
        let source = Db::init_temp("vault_delta_chain").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let note = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let subject = Subject::from_raw(&note, source.get_base_domain().as_deref());
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        for name in ["one", "two", "three"] {
            rename(&source, &note, name).await;
            let pass = backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
                .await
                .expect("each edit ships");
            assert_eq!(pass.kind, SegmentKind::Pack);
        }

        let expected_versions =
            crate::history::versions(&source.get_resource(&subject).await.unwrap())
                .unwrap()
                .len();

        let target = Db::init_temp("vault_delta_chain_target").await.unwrap();
        restore(&target, &key, &vault).await;

        let restored = target.get_resource(&subject).await.unwrap();
        assert_eq!(
            restored.get(crate::urls::NAME).unwrap().to_string(),
            "three",
            "the chain must replay to the latest state"
        );
        assert_eq!(
            crate::history::versions(&restored).unwrap().len(),
            expected_versions,
            "and carry every version the source had — a chain must lose no history \
             a single self-sufficient segment would have kept"
        );
    }

    /// Losing one link of a delta chain must not look like a successful
    /// restore of a drive that is missing most of itself.
    ///
    /// It is not detected — nothing in the format lets a restorer prove a
    /// segment is absent — but the outcome is pinned here so the claim in
    /// `plan_restore` stays honest: this is exactly why the control plane must
    /// prune against checkpoint coverage rather than segment recency.
    #[tokio::test]
    async fn a_broken_delta_chain_loses_the_edits_in_the_missing_link() {
        let source = Db::init_temp("vault_broken_chain").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let note = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let subject = Subject::from_raw(&note, source.get_base_domain().as_deref());
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        rename(&source, &note, "one").await;
        backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        rename(&source, &note, "two").await;
        backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        // Drop the middle segment, as a retention sweep that ignored coverage
        // would.
        let mutilated = MemoryVaultStore::new();
        let dropped = segment_key(PSEUDONYM, DEVICE, 1);
        for object_key in vault.list(&drive_prefix(PSEUDONYM)).unwrap() {
            if object_key != dropped {
                mutilated
                    .put(&object_key, &vault.get(&object_key).unwrap())
                    .unwrap();
            }
        }

        let target = Db::init_temp("vault_broken_chain_target").await.unwrap();
        let outcome = restore(&target, &key, &mutilated).await;
        assert_eq!(outcome.packs_read, 2);
        assert_eq!(outcome.objects_unreadable, 1);

        let restored = target.get_resource(&subject).await.unwrap();
        assert_ne!(
            restored.get(crate::urls::NAME).unwrap().to_string(),
            "two",
            "a delta whose predecessor is gone cannot be applied — if this ever \
             passes, deltas became self-sufficient and the pruning rule can relax"
        );
    }

    /// A lane's imported mark says "this device holds every segment up to
    /// here", and a checkpoint turns it into coverage the control plane prunes
    /// by. So it advances only through segments that were read one after the
    /// other: a segment past a missing one does not move it.
    #[tokio::test]
    async fn a_lane_mark_stops_at_the_first_missing_segment() {
        let source = Db::init_temp("vault_lane_gap").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let note = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        for name in ["one", "two", "three"] {
            rename(&source, &note, name).await;
            backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
                .await
                .unwrap();
        }
        let without = |missing: u32| {
            let partial = MemoryVaultStore::new();
            let dropped = segment_key(PSEUDONYM, DEVICE, missing);
            for object_key in vault.list(&drive_prefix(PSEUDONYM)).unwrap() {
                if object_key != dropped {
                    partial
                        .put(&object_key, &vault.get(&object_key).unwrap())
                        .unwrap();
                }
            }
            partial
        };
        const OTHER: &str = "otherdevice";
        let mark = |store: &Db| {
            read_lane_state(store, PSEUDONYM, OTHER)
                .imported_lanes
                .get(DEVICE)
                .copied()
        };

        // Segment 1 read, 2 missing, 3 read: held through 1, not 3.
        let target = Db::init_temp("vault_lane_gap_target").await.unwrap();
        import_vault_batch(
            &target,
            &key,
            &without(2),
            &drive_prefix(PSEUDONYM),
            Some((PSEUDONYM, OTHER)),
        )
        .await
        .unwrap();
        assert_eq!(mark(&target), Some(1));

        // Once the missing one is read too, the mark reaches the end.
        import_vault_batch(
            &target,
            &key,
            &vault,
            &drive_prefix(PSEUDONYM),
            Some((PSEUDONYM, OTHER)),
        )
        .await
        .unwrap();
        assert_eq!(mark(&target), Some(3));

        // A lane whose first segment is missing is not held at all.
        let fresh = Db::init_temp("vault_lane_gap_fresh").await.unwrap();
        import_vault_batch(
            &fresh,
            &key,
            &without(1),
            &drive_prefix(PSEUDONYM),
            Some((PSEUDONYM, OTHER)),
        )
        .await
        .unwrap();
        assert_eq!(mark(&fresh), None);

        // A checkpoint stands in for the segments it covers, which may be
        // gone: the lane continues from its coverage.
        rename(&source, &note, "four").await;
        let anchor = backup_with(
            &source,
            &drive_subject,
            &key,
            &vault,
            DEVICE,
            CheckpointPolicy {
                max_segments: 1,
                bytes_ratio: 1.0,
                history: HistoryKeep::Full,
            },
            true,
        )
        .await
        .unwrap();
        assert_eq!(anchor.kind, SegmentKind::Checkpoint);
        assert_eq!(anchor.coverage.get(DEVICE), Some(&3));
        rename(&source, &note, "five").await;
        backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        let pruned = MemoryVaultStore::new();
        for object_key in [anchor.object_key, segment_key(PSEUDONYM, DEVICE, 4)] {
            pruned
                .put(&object_key, &vault.get(&object_key).unwrap())
                .unwrap();
        }
        let late = Db::init_temp("vault_lane_gap_late").await.unwrap();
        import_vault_batch(
            &late,
            &key,
            &pruned,
            &drive_prefix(PSEUDONYM),
            Some((PSEUDONYM, OTHER)),
        )
        .await
        .unwrap();
        assert_eq!(mark(&late), Some(4));
    }

    /// A restore of one drive writes and removes only what is in that drive.
    /// Objects do not say which drive they are for, so a caller that names
    /// the drive has every entry and deletion held to it.
    #[tokio::test]
    async fn a_restore_stays_inside_the_drive_it_was_asked_for() {
        // The drive whose vault is being read.
        let source = Db::init_temp("vault_scope_source").await.unwrap();
        let (_agent, drive) = source.setup("bob").await.unwrap();
        let note = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let doomed = source
            .create_resource(FOLDER, &drive, "doomed", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let note_subject = Subject::from_raw(&note, None);
        let doomed_subject = Subject::from_raw(&doomed, None);
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        // A device that holds this drive, and another drive of its own.
        let target = Db::init_temp("vault_scope_target").await.unwrap();
        let (_agent, own_drive) = target.setup("alice").await.unwrap();
        let own_drive = Subject::from_raw(&own_drive, target.get_base_domain().as_deref());
        restore(&target, &key, &vault).await;
        assert!(target.get_resource(&doomed_subject).await.is_ok());

        // The vault moves on: a rename and a deletion.
        rename(&source, &note, "renamed").await;
        source.remove_resource(&doomed_subject).await.unwrap();
        backup_delta(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        let name = |store: &Db| {
            let subject = note_subject.clone();
            let store = store.clone();
            async move {
                store
                    .get_resource(&subject)
                    .await
                    .unwrap()
                    .get(crate::urls::NAME)
                    .unwrap()
                    .to_string()
            }
        };

        // Read as the vault of the device's own drive, none of it applies:
        // these subjects are kept in another drive here.
        let summary = import_vault_batch_into(
            &target,
            &key,
            &vault,
            &drive_prefix(PSEUDONYM),
            None,
            Some(&own_drive),
        )
        .await
        .unwrap();
        assert!(summary.out_of_scope >= 2, "{}", summary.out_of_scope);
        // Only the agent named in the drive's rights, which belongs to no drive.
        assert!(
            summary.resources_restored <= 1,
            "{}",
            summary.resources_restored
        );
        assert_eq!(summary.tombstones_applied, 0);
        assert_eq!(name(&target).await, "note");
        assert!(target.get_resource(&doomed_subject).await.is_ok());

        // Read as the vault of the drive it is, all of it applies.
        let summary = import_vault_batch_into(
            &target,
            &key,
            &vault,
            &drive_prefix(PSEUDONYM),
            None,
            Some(&drive_subject),
        )
        .await
        .unwrap();
        assert_eq!(summary.out_of_scope, 0);
        assert_eq!(name(&target).await, "renamed");
        assert!(target.get_resource(&doomed_subject).await.is_err());
    }

    /// A DID resource without a `drive` stamp (older data) is placed by its
    /// `parent` chain, also when the parent comes later in the restore. One
    /// whose chain reaches no resource that says where it is, or leads into
    /// another drive, is left out and counted.
    #[tokio::test]
    async fn an_unstamped_resource_is_placed_by_its_parents() {
        use crate::Value;
        let target = Db::init_temp("vault_unstamped_target").await.unwrap();
        let (_agent, other) = target.setup("alice").await.unwrap();
        let drive = "did:ad:restoreddrive";

        let entry = |subject: &str, parent: Option<&str>, is_drive: bool| {
            let mut resource = Resource::new(subject.to_string());
            resource
                .set_unsafe(crate::urls::NAME.into(), Value::String(subject.into()))
                .unwrap();
            if let Some(parent) = parent {
                resource
                    .set_unsafe(crate::urls::PARENT.into(), Value::AtomicUrl(parent.into()))
                    .unwrap();
            }
            if is_drive {
                resource
                    .set_unsafe(
                        crate::urls::IS_A.into(),
                        Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
                    )
                    .unwrap();
            }
            PackEntry {
                subject: subject.into(),
                update: resource.build_state_doc().unwrap().export_snapshot(),
                envelopes: Vec::new(),
            }
        };
        let vault = MemoryVaultStore::new();
        let put = |segment: u32, pack: Pack| {
            let sealed = envelope::seal(&key(), ObjectKind::Pack, &pack.encode().unwrap()).unwrap();
            vault
                .put(&segment_key(PSEUDONYM, DEVICE, segment), &sealed)
                .unwrap();
        };
        // The child is written before the folder it is in.
        put(
            1,
            Pack::new(
                vec![
                    entry("did:ad:child", Some("did:ad:folder"), false),
                    entry("did:ad:orphan", Some("did:ad:missing"), false),
                    entry("did:ad:stray", Some(other.as_str()), false),
                    entry("did:ad:deleted", Some("did:ad:missing"), false),
                ],
                vec![],
            ),
        );
        put(
            2,
            Pack::new(
                vec![
                    entry(drive, None, true),
                    entry("did:ad:folder", Some(drive), false),
                    entry("did:ad:another-drive", None, true),
                ],
                vec!["did:ad:deleted".into()],
            ),
        );

        let summary = import_vault_batch_into(
            &target,
            &key(),
            &vault,
            &drive_prefix(PSEUDONYM),
            None,
            Some(&Subject::from_raw(drive, None)),
        )
        .await
        .unwrap();

        let held = |subject: &'static str| {
            let target = target.clone();
            async move { target.get_resource(&subject.into()).await.is_ok() }
        };
        assert!(held(drive).await);
        assert!(held("did:ad:folder").await);
        assert!(held("did:ad:child").await, "{summary:?}");
        assert!(!held("did:ad:orphan").await);
        assert!(!held("did:ad:stray").await);
        assert!(!held("did:ad:deleted").await);
        assert!(!held("did:ad:another-drive").await);
        assert_eq!(summary.resources_restored, 3, "{summary:?}");
        // The stray, the other drive and the orphan; only the orphan's drive
        // is unknown. A deletion that came later is not counted.
        assert_eq!(summary.out_of_scope, 3, "{summary:?}");
        assert_eq!(summary.drive_unknown, 1, "{summary:?}");
    }

    /// Older clients stamped the classes and tags of a table with the ontology
    /// they were made in instead of the drive (see
    /// `sync::engine::parents_in_drive`). They come back, whichever pack is
    /// read first, and are kept up to date and deleted like anything else.
    #[tokio::test]
    async fn items_stamped_with_an_item_in_the_drive_are_restored() {
        let source = Db::init_temp("vault_item_stamp_source").await.unwrap();
        let (_agent, drive) = source.setup("bob").await.unwrap();
        let made = crate::sync::engine::stamped_with_ontology(&source, &drive).await;
        let drive_subject = Subject::from_raw(&drive, None);
        let holds = |store: &Db, subject: &str| store.get_resource_shallow(&subject.into()).is_ok();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key(), &vault, DEVICE)
            .await
            .unwrap();
        let target = Db::init_temp("vault_item_stamp_backup").await.unwrap();
        let summary = restore_drive(&target, &vault, &drive).await;
        assert_eq!(summary.out_of_scope, 0, "{summary:?}");
        for subject in &made {
            assert!(holds(&target, subject), "{summary:?}");
        }

        let [ontology, class, tag, moved, moved_tag] = made.each_ref().map(|s| s.as_str());
        rename(&source, moved, "renamed").await;
        source.remove_resource(&tag.into()).await.unwrap();
        backup_delta(&source, &drive_subject, &key(), &vault, DEVICE)
            .await
            .unwrap();
        let summary = restore_drive(&target, &vault, &drive).await;
        assert_eq!(summary.out_of_scope, 0, "{summary:?}");
        assert_eq!(name_of(&target, &moved.into()).await, "renamed");
        assert!(!holds(&target, tag));

        let above: &[&str] = &[&drive, ontology];
        let below: &[&str] = &[moved_tag, moved, class];
        for (i, order) in [[above, below], [below, above]].into_iter().enumerate() {
            let target = Db::init_temp(&format!("vault_item_stamp_{i}"))
                .await
                .unwrap();
            let vault = packs_of(&source, &order);
            let summary = restore_drive(&target, &vault, &drive).await;
            assert_eq!(summary.out_of_scope, 0, "{summary:?}");
            for subject in order.concat() {
                assert!(holds(&target, subject), "{summary:?}");
            }
        }
    }

    /// A stamp that names another drive, or an item in one, does not keep a
    /// resource out when its parents are in the drive: a folder above it moved
    /// there. When its parents lead elsewhere, or it is stamped as a drive of
    /// its own, it stays out.
    #[tokio::test]
    async fn items_stamped_with_another_drive_go_by_their_parents() {
        let source = Db::init_temp("vault_other_stamp_source").await.unwrap();
        let (_agent, drive) = source.setup("bob").await.unwrap();
        let [_, _, _, moved, moved_tag] =
            crate::sync::engine::stamped_with_ontology(&source, &drive).await;
        let (_agent, other) = source.setup("alice").await.unwrap();
        let foreign = source
            .create_resource(FOLDER, &other, "Elsewhere", None)
            .await
            .unwrap();
        let mut round = 0;
        for parent in [&drive, &foreign] {
            let mut class = source.get_resource(&moved.as_str().into()).await.unwrap();
            let value = crate::Value::AtomicUrl(parent.as_str().into());
            class.set_unsafe(crate::urls::PARENT.into(), value).unwrap();
            source
                .add_resource_opts(&class, false, true, true)
                .await
                .unwrap();
            for (stamp, with_other) in [
                (&other, false),
                (&other, true),
                (&foreign, false),
                (&foreign, true),
                (&moved, false),
            ] {
                for subject in [&moved, &moved_tag] {
                    crate::sync::engine::restamp(&source, subject, stamp).await;
                }
                let vault = packs_of(&source, &[&[&moved_tag], &[&moved], &[&drive]]);
                round += 1;
                let target = Db::init_temp(&format!("vault_other_stamp_{round}"))
                    .await
                    .unwrap();
                if with_other {
                    restore(&target, &key(), &packs_of(&source, &[&[&other, &foreign]])).await;
                    assert!(target.get_resource(&foreign.as_str().into()).await.is_ok());
                }
                let summary = restore_drive(&target, &vault, &drive).await;
                // Below one that is left out, nothing says where it is.
                let (out, unknown) = if stamp == &moved {
                    (2, 1)
                } else if parent == &drive {
                    (0, 0)
                } else {
                    (2, 2 - usize::from(with_other))
                };
                assert_eq!(summary.out_of_scope, out, "{summary:?}");
                assert_eq!(summary.drive_unknown, unknown, "{summary:?}");
                for subject in [&moved, &moved_tag] {
                    let row = target.get_resource_shallow(&subject.as_str().into());
                    assert_eq!(row.is_ok(), out == 0);
                    if let Ok(row) = row {
                        assert_eq!(row.get_drive().unwrap().to_string(), drive);
                    }
                }
            }
        }
    }

    async fn restore_drive(store: &Db, vault: &MemoryVaultStore, drive: &str) -> RestoreSummary {
        let drive = Subject::from_raw(drive, None);
        let prefix = drive_prefix(PSEUDONYM);
        import_vault_batch_into(store, &key(), vault, &prefix, None, Some(&drive))
            .await
            .unwrap()
    }

    /// A vault with one segment for each list of subjects, as `source` has them.
    fn packs_of(source: &Db, packs: &[&[&str]]) -> MemoryVaultStore {
        let vault = MemoryVaultStore::new();
        for (segment, subjects) in (1..).zip(packs) {
            let entries = subjects.iter().map(|subject| PackEntry {
                subject: subject.to_string(),
                update: source.get_loro_snapshot(&(*subject).into()).unwrap(),
                envelopes: Vec::new(),
            });
            let pack = Pack::new(entries.collect(), vec![]).encode().unwrap();
            let sealed = envelope::seal(&key(), ObjectKind::Pack, &pack).unwrap();
            vault
                .put(&segment_key(PSEUDONYM, DEVICE, segment), &sealed)
                .unwrap();
        }
        vault
    }

    /// A scoped restore of three lanes, for the tests of a deletion that
    /// meets an entry still waiting for its parent. Lane `lane-b` deletes the
    /// note in its segment 1, lane `lane-c` holds the drive, the folder the
    /// note is in and the note itself (made before the deletion), and
    /// `writer` holds `note_entry`, an entry for the note without the folder.
    /// When `writer` sorts first, that entry is held until `lane-c` is read,
    /// so it meets the deletion while it waits. Returns whether the note is
    /// stored, whether it is tombstoned, its name, and the summary.
    async fn restore_with_a_held_note(
        name: &str,
        writer: &str,
        note_name: &str,
        recreated: bool,
    ) -> (bool, bool, Option<String>, RestoreSummary) {
        use crate::Value;
        let target = Db::init_temp(name).await.unwrap();
        let drive = "atomic:helddrive";
        let folder = "atomic:heldfolder";
        let note = "atomic:heldnote";

        let entry = |subject: &str, name: &str, parent: Option<&str>, is_drive: bool| {
            let mut resource = Resource::new(subject.to_string());
            resource
                .set_unsafe(crate::urls::NAME.into(), Value::String(name.into()))
                .unwrap();
            if let Some(parent) = parent {
                resource
                    .set_unsafe(crate::urls::PARENT.into(), Value::AtomicUrl(parent.into()))
                    .unwrap();
            }
            if is_drive {
                resource
                    .set_unsafe(
                        crate::urls::IS_A.into(),
                        Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
                    )
                    .unwrap();
            }
            PackEntry {
                subject: subject.into(),
                update: resource.build_state_doc().unwrap().export_snapshot(),
                envelopes: Vec::new(),
            }
        };
        let vault = MemoryVaultStore::new();
        let put = |lane: &str, segment: u32, pack: Pack| {
            let sealed = envelope::seal(&key(), ObjectKind::Pack, &pack.encode().unwrap()).unwrap();
            vault
                .put(&segment_key(PSEUDONYM, lane, segment), &sealed)
                .unwrap();
        };

        let mut written = Pack::new(vec![entry(note, note_name, Some(folder), false)], vec![]);
        if recreated {
            written.recreated_after = BTreeMap::from([(
                note.to_string(),
                Deletions::from([("lane-b".to_string(), 1)]),
            )]);
        }
        put(writer, 1, written);
        put("lane-b", 1, Pack::new(vec![], vec![note.into()]));
        put(
            "lane-c",
            1,
            Pack::new(
                vec![
                    entry(drive, "drive", None, true),
                    entry(folder, "folder", Some(drive), false),
                    entry(note, "made before the deletion", Some(folder), false),
                ],
                vec![],
            ),
        );

        let summary = import_vault_batch_into(
            &target,
            &key(),
            &vault,
            &drive_prefix(PSEUDONYM),
            None,
            Some(&Subject::from_raw(drive, None)),
        )
        .await
        .unwrap();
        let stored = target.get_resource(&note.into()).await.ok();
        (
            stored.is_some(),
            crate::sync::tombstones::is_tombstoned(&target, note),
            stored.map(|resource| resource.get(crate::urls::NAME).unwrap().to_string()),
            summary,
        )
    }

    /// A re-creation that saw the deletion and waits for its parent is not
    /// dropped by that deletion: it is a re-creation, whichever lane sorts
    /// first. Before, a held re-creation read before the deletion was thrown
    /// away with the deletion, and the note stayed deleted in one lane order
    /// and came back in the other.
    #[tokio::test]
    async fn a_held_recreation_survives_the_deletion_it_saw_whatever_the_lane_order() {
        let mut outcomes = Vec::new();
        for (run, writer) in ["lane-a", "lane-z"].into_iter().enumerate() {
            let (stored, tombstoned, name, summary) = restore_with_a_held_note(
                &format!("vault_held_recreation_{run}"),
                writer,
                "back again",
                true,
            )
            .await;
            assert!(stored, "{writer}: {summary:?}");
            assert!(!tombstoned, "{writer}: {summary:?}");
            assert_eq!(name.as_deref(), Some("back again"), "{writer}");
            assert!(
                summary.replaced.contains("atomic:heldnote"),
                "{writer}: {summary:?}"
            );
            assert!(
                summary.changed.contains("atomic:heldnote"),
                "{writer}: {summary:?}"
            );
            assert!(
                !summary.removed.contains("atomic:heldnote"),
                "{writer}: {summary:?}"
            );
            assert_eq!(summary.drive_unknown, 0, "{writer}: {summary:?}");
            outcomes.push((stored, tombstoned, name));
        }
        assert_eq!(outcomes[0], outcomes[1]);
    }

    /// An edit made without knowing of the deletion, waiting for its parent
    /// when the deletion is read, stays deleted once the parent arrives,
    /// whichever lane sorts first.
    #[tokio::test]
    async fn a_held_edit_from_before_the_deletion_stays_deleted_whatever_the_lane_order() {
        for (run, writer) in ["lane-a", "lane-z"].into_iter().enumerate() {
            let (stored, tombstoned, name, summary) = restore_with_a_held_note(
                &format!("vault_held_stale_edit_{run}"),
                writer,
                "edited before the deletion",
                false,
            )
            .await;
            assert!(!stored, "{writer}: {name:?} {summary:?}");
            assert!(tombstoned, "{writer}: {summary:?}");
            assert!(
                summary.removed.contains("atomic:heldnote"),
                "{writer}: {summary:?}"
            );
            assert!(
                !summary.replaced.contains("atomic:heldnote"),
                "{writer}: {summary:?}"
            );
            assert!(
                !summary.changed.contains("atomic:heldnote"),
                "{writer}: {summary:?}"
            );
            assert_eq!(summary.drive_unknown, 0, "{writer}: {summary:?}");
        }
    }

    /// A pack from an older build spells a subject `did:ad:`; the deletion
    /// ledger and the tombstones use the canonical spelling. A deletion still
    /// wins over such an entry read after it.
    #[tokio::test]
    async fn a_deletion_wins_over_an_entry_in_the_old_spelling() {
        use crate::Value;
        let target = Db::init_temp("vault_old_spelling_deletion").await.unwrap();
        let mut resource = Resource::new("did:ad:oldspellingnote".to_string());
        resource
            .set_unsafe(crate::urls::NAME.into(), Value::String("old".into()))
            .unwrap();
        let entry = PackEntry {
            subject: "did:ad:oldspellingnote".into(),
            update: resource.build_state_doc().unwrap().export_snapshot(),
            envelopes: Vec::new(),
        };
        let vault = MemoryVaultStore::new();
        for (lane, pack) in [
            (
                "lane-b",
                Pack::new(vec![], vec!["did:ad:oldspellingnote".into()]),
            ),
            ("lane-z", Pack::new(vec![entry], vec![])),
        ] {
            let sealed = envelope::seal(&key(), ObjectKind::Pack, &pack.encode().unwrap()).unwrap();
            vault
                .put(&segment_key(PSEUDONYM, lane, 1), &sealed)
                .unwrap();
        }
        let summary = import_vault_batch_into(
            &target,
            &key(),
            &vault,
            &drive_prefix(PSEUDONYM),
            None,
            None,
        )
        .await
        .unwrap();
        assert!(
            target
                .get_resource(&"did:ad:oldspellingnote".into())
                .await
                .is_err(),
            "{summary:?}"
        );
        assert!(
            crate::sync::tombstones::is_tombstoned(&target, "atomic:oldspellingnote"),
            "{summary:?}"
        );
    }

    /// A pull imports only what [`plan_pull`] chose, through the same import
    /// as a restore, so it is held to the drive just the same. What it leaves
    /// out does not hold the lane back: the next pull does not fetch the
    /// segment again.
    #[tokio::test]
    async fn a_pull_stays_inside_the_drive_it_was_asked_for() {
        use crate::Value;
        let target = Db::init_temp("vault_pull_scope_target").await.unwrap();
        let (_agent, other) = target.setup("alice").await.unwrap();
        let drive = "did:ad:pulleddrive";
        const OTHER: &str = "otherdevice";

        let entry = |subject: &str, parent: &str| {
            let mut resource = Resource::new(subject.to_string());
            resource
                .set_unsafe(crate::urls::NAME.into(), Value::String(subject.into()))
                .unwrap();
            resource
                .set_unsafe(crate::urls::PARENT.into(), Value::AtomicUrl(parent.into()))
                .unwrap();
            PackEntry {
                subject: subject.into(),
                update: resource.build_state_doc().unwrap().export_snapshot(),
                envelopes: Vec::new(),
            }
        };
        let mut drive_resource = Resource::new(drive.to_string());
        drive_resource
            .set_unsafe(
                crate::urls::IS_A.into(),
                Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
            )
            .unwrap();
        let drive_entry = PackEntry {
            subject: drive.into(),
            update: drive_resource.build_state_doc().unwrap().export_snapshot(),
            envelopes: Vec::new(),
        };
        let vault = MemoryVaultStore::new();
        let put = |segment: u32, pack: Pack| {
            let sealed = envelope::seal(&key(), ObjectKind::Pack, &pack.encode().unwrap()).unwrap();
            vault
                .put(&segment_key(PSEUDONYM, DEVICE, segment), &sealed)
                .unwrap();
        };
        put(
            1,
            Pack::new(vec![drive_entry, entry("did:ad:folder", drive)], vec![]),
        );
        put(
            2,
            Pack::new(
                vec![
                    entry("did:ad:note", "did:ad:folder"),
                    entry("did:ad:stray", other.as_str()),
                ],
                vec![],
            ),
        );
        let drive_subject = Subject::from_raw(drive, None);
        let pull = |keys: Vec<String>| {
            let target = target.clone();
            let vault = &vault;
            let drive_subject = drive_subject.clone();
            async move {
                import_vault_objects_into(
                    &target,
                    &key(),
                    vault,
                    &keys,
                    Some((PSEUDONYM, OTHER)),
                    Some(&drive_subject),
                )
                .await
                .unwrap()
            }
        };

        // The device holds segment 1; the pull plans segment 2 only.
        pull(vec![segment_key(PSEUDONYM, DEVICE, 1)]).await;
        let keys = vault.list(&drive_prefix(PSEUDONYM)).unwrap();
        let heads = BTreeMap::from([(DEVICE.to_string(), 2)]);
        let state = read_lane_state(&target, PSEUDONYM, OTHER);
        let plan = plan_pull(&state, OTHER, &heads, &keys, 0, &[]);
        assert_eq!(plan.objects, vec![segment_key(PSEUDONYM, DEVICE, 2)]);

        let summary = pull(plan.objects).await;
        assert!(target.get_resource(&"did:ad:note".into()).await.is_ok());
        assert!(target.get_resource(&"did:ad:stray".into()).await.is_err());
        assert_eq!(summary.out_of_scope, 1, "{summary:?}");
        assert!(!summary.changed.contains("did:ad:stray"), "{summary:?}");

        let state = read_lane_state(&target, PSEUDONYM, OTHER);
        assert_eq!(state.imported_lanes.get(DEVICE), Some(&2));
        assert!(!plan_pull(&state, OTHER, &heads, &keys, 0, &[]).behind);

        // A resource whose parent is not known yet is left out, and its
        // segment is not counted as held: the next pull fetches it again.
        put(
            3,
            Pack::new(vec![entry("did:ad:late", "did:ad:later-folder")], vec![]),
        );
        let summary = pull(vec![segment_key(PSEUDONYM, DEVICE, 3)]).await;
        assert_eq!(summary.drive_unknown, 1, "{summary:?}");
        assert!(target.get_resource(&"did:ad:late".into()).await.is_err());
        let state = read_lane_state(&target, PSEUDONYM, OTHER);
        assert_eq!(state.imported_lanes.get(DEVICE), Some(&2));

        // Once its parent arrives, both segments are written and counted.
        put(
            4,
            Pack::new(vec![entry("did:ad:later-folder", drive)], vec![]),
        );
        let keys = vault.list(&drive_prefix(PSEUDONYM)).unwrap();
        let heads = BTreeMap::from([(DEVICE.to_string(), 4)]);
        let plan = plan_pull(&state, OTHER, &heads, &keys, 0, &[]);
        assert_eq!(
            plan.objects,
            vec![
                segment_key(PSEUDONYM, DEVICE, 3),
                segment_key(PSEUDONYM, DEVICE, 4)
            ]
        );
        let summary = pull(plan.objects).await;
        assert_eq!(summary.drive_unknown, 0, "{summary:?}");
        assert!(target.get_resource(&"did:ad:late".into()).await.is_ok());
        let state = read_lane_state(&target, PSEUDONYM, OTHER);
        assert_eq!(state.imported_lanes.get(DEVICE), Some(&4));
    }

    /// Restores get retried, and lanes from several devices overlap by design.
    /// Importing the same pack twice must converge rather than duplicate —
    /// Loro dedups by `(peerId, counter)`, and this pins that we rely on it.
    #[tokio::test]
    async fn importing_the_same_pack_twice_is_idempotent() {
        let source = Db::init_temp("vault_idempotent_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let before = drive_contents(&source, &drive_subject).await;

        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        let restored = Db::init_temp("vault_idempotent_restored").await.unwrap();
        restore(&restored, &key, &vault).await;
        let once = drive_contents(&restored, &drive_subject).await;
        restore(&restored, &key, &vault).await;
        let twice = drive_contents(&restored, &drive_subject).await;

        assert_eq!(once, before);
        assert_eq!(twice, once, "a second import must not change the result");
    }

    /// The blind-vault claim in one assertion: whoever holds the objects
    /// without the drive key gets nothing back.
    #[tokio::test]
    async fn a_restore_without_the_right_key_fails() {
        let source = Db::init_temp("vault_wrong_key_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());

        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key(), &vault, DEVICE)
            .await
            .unwrap();

        let restored = Db::init_temp("vault_wrong_key_restored").await.unwrap();
        let attacker = DriveVaultKey::from_bytes([0xFF; 32], 1);
        let err = import_vault_batch(&restored, &attacker, &vault, &drive_prefix(PSEUDONYM), None)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("decrypt"), "{err}");
    }

    /// An untouched drive should not produce an object every backup tick.
    #[tokio::test]
    async fn an_empty_drive_produces_no_object() {
        let store = Db::init_temp("vault_empty_drive").await.unwrap();
        let unknown = Subject::from_raw("did:ad:nonexistentdrive", None);
        let vault = MemoryVaultStore::new();
        let out = backup(&store, &unknown, &key(), &vault, DEVICE).await;
        assert!(out.is_none(), "nothing to back up should mean no object");
        assert!(vault.is_empty());
    }

    #[test]
    fn a_pack_round_trips_through_a_store() {
        let vault = MemoryVaultStore::new();
        let pack = Pack::new(
            vec![PackEntry {
                subject: "s".into(),
                update: vec![9, 9, 9],
                envelopes: Vec::new(),
            }],
            vec!["gone".into()],
        );
        let sealed = envelope::seal(&key(), ObjectKind::Pack, &pack.encode().unwrap()).unwrap();
        let object_key = segment_key(PSEUDONYM, DEVICE, 1);
        vault.put(&object_key, &sealed).unwrap();

        let fetched = vault.get(&object_key).unwrap();
        let (_, plaintext) = envelope::open(&key(), &fetched).unwrap();
        assert_eq!(Pack::decode(&plaintext).unwrap(), pack);
    }
    /// A restored resource keeps its edit history, not just its current state.
    ///
    /// This is a property of exporting *updates* rather than snapshots of the
    /// materialized state: the pack carries the oplog, so the version list a
    /// user sees after a restore is the one they had. Worth pinning down —
    /// "your backup silently flattened three months of history into one
    /// version" is the kind of loss nobody notices until they need it, and the
    /// other restore tests all compare the materialized projection, which
    /// would be identical either way.
    #[tokio::test]
    async fn a_restore_keeps_edit_history() {
        let source = Db::init_temp("vault_history_roundtrip").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let subject_str = source
            .create_resource(FOLDER, &drive, "history", None)
            .await
            .unwrap();
        let subject = Subject::from_raw(&subject_str, source.get_base_domain().as_deref());

        // Distinct messages, because `history::versions` groups by commit
        // boundary — without them Loro merges same-peer edits inside a second
        // into one change and there is no history to lose.
        for name in ["one", "two", "three"] {
            let mut resource = source.get_resource(&subject).await.unwrap();
            let doc = resource.build_state_doc().unwrap();
            doc.set_property(crate::urls::NAME, &crate::Value::String(name.into()))
                .unwrap();
            doc.commit_with_message(&format!("rename to {name}"));
            resource.apply_state_doc(doc).unwrap();
            source
                .add_resource_opts(&resource, false, true, true)
                .await
                .unwrap();
        }

        let before = crate::history::versions(&source.get_resource(&subject).await.unwrap())
            .unwrap()
            .len();
        assert!(
            before > 1,
            "the fixture must produce a history worth preserving, got {before}"
        );

        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        let target = Db::init_temp("vault_history_roundtrip_target")
            .await
            .unwrap();
        restore(&target, &key, &vault).await;

        let restored = target.get_resource(&subject).await.unwrap();
        let after = crate::history::versions(&restored).unwrap().len();

        assert_eq!(
            after, before,
            "a restore must bring back every version, not just the latest state"
        );
    }

    /// Reading the same objects twice announces nothing the second time:
    /// connected devices are sent a whole document for every change.
    #[tokio::test]
    async fn an_object_read_again_changes_nothing() {
        let source = Db::init_temp("vault_read_again").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        let target = Db::init_temp("vault_read_again_target").await.unwrap();
        let mut events = target.subscribe_events();
        let mut changes = move || {
            let mut n = 0;
            while let Ok(event) = events.try_recv() {
                n += usize::from(matches!(event, crate::DbEvent::Changed { .. }));
            }
            n
        };
        restore(&target, &key, &vault).await;
        assert!(changes() > 0);
        restore(&target, &key, &vault).await;
        assert_eq!(changes(), 0);
    }

    /// The newest **checkpoint** alone restores the drive, with its history.
    ///
    /// This is the Phase 2 successor to `the_newest_segment_alone_restores_the_drive`,
    /// and the succession is the point. Phase 1 exported every resource's whole
    /// oplog on every pass, so *any* segment restored the drive by itself, and
    /// retention could keep the newest one and drop the rest. Phase 2 trades
    /// that away: a delta pack needs its chain, so what is self-sufficient is
    /// now the checkpoint, and pruning must keep the newest checkpoint plus
    /// everything it does not cover.
    ///
    /// Two consequences still hold and still drive product decisions:
    ///
    ///  - Retention cannot be sold as "restore points". Every restore already
    ///    brings the full history back; older objects add nothing on that
    ///    front. What they uniquely hold is resources *deleted* since — an
    ///    undelete window, not a history window.
    ///  - Pruning is safe as long as it prunes against checkpoint coverage
    ///    rather than against segment recency. `VaultService::prune_drive` in
    ///    atomic-saas is the other half of this test.
    #[tokio::test]
    async fn the_newest_checkpoint_alone_restores_the_drive() {
        let source = Db::init_temp("vault_latest_checkpoint").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let kept_str = source
            .create_resource(FOLDER, &drive, "kept", None)
            .await
            .unwrap();
        let kept = Subject::from_raw(&kept_str, source.get_base_domain().as_deref());

        for name in ["one", "two", "three"] {
            let mut resource = source.get_resource(&kept).await.unwrap();
            let doc = resource.build_state_doc().unwrap();
            doc.set_property(crate::urls::NAME, &crate::Value::String(name.into()))
                .unwrap();
            doc.commit_with_message(&format!("rename to {name}"));
            resource.apply_state_doc(doc).unwrap();
            source
                .add_resource_opts(&resource, false, true, true)
                .await
                .unwrap();
        }

        // Present before the first checkpoint, deleted before the second — the
        // one thing an older object holds that the newest does not.
        let doomed_str = source
            .create_resource(FOLDER, &drive, "doomed", None)
            .await
            .unwrap();
        let doomed = Subject::from_raw(&doomed_str, source.get_base_domain().as_deref());

        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        // Pass 1 anchors the vault; pass 2 is a delta carrying the deletion;
        // pass 3 is forced to re-anchor, which is what a retention sweep needs
        // before it can drop anything.
        let first = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("a populated drive must produce an object");
        assert_eq!(first.kind, SegmentKind::Checkpoint);

        source.remove_resource(&doomed).await.unwrap();

        let second = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .expect("a deletion must be shipped");
        assert_eq!(second.kind, SegmentKind::Pack);
        assert_eq!(second.tombstones, 1);

        source
            .create_resource(FOLDER, &drive, "after", None)
            .await
            .unwrap();
        let third = backup_with(
            &source,
            &drive_subject,
            &key,
            &vault,
            DEVICE,
            CheckpointPolicy {
                max_segments: 1,
                bytes_ratio: 1.0,
                history: HistoryKeep::Full,
            },
            true,
        )
        .await
        .expect("the policy asked for a fresh anchor");
        assert_eq!(third.kind, SegmentKind::Checkpoint);
        assert_eq!(
            third.coverage.get(DEVICE),
            Some(&1),
            "a checkpoint consumes no segment number, so an anchor taken when \
             this lane's next segment is 2 subsumes everything through 1"
        );

        // A vault holding ONLY the newest checkpoint, as a retention sweep
        // acting on that coverage would leave it.
        let newest = checkpoint_key(PSEUDONYM, 2);
        let latest_only = MemoryVaultStore::new();
        latest_only
            .put(&newest, &vault.get(&newest).unwrap())
            .unwrap();

        let target = Db::init_temp("vault_latest_checkpoint_target")
            .await
            .unwrap();
        restore(&target, &key, &latest_only).await;

        let restored = target.get_resource(&kept).await.unwrap();
        assert_eq!(
            crate::history::versions(&restored).unwrap().len(),
            4,
            "the newest checkpoint must carry the whole version history on its own"
        );
        assert_eq!(
            restored.get(crate::urls::NAME).unwrap().to_string(),
            "three",
            "and the current state"
        );
        assert!(
            target.get_resource(&doomed).await.is_err(),
            "a resource deleted before this checkpoint must stay deleted — recovering it is what an OLDER object would be kept for"
        );
    }

    /// "Compress now" forces a checkpoint by telling the exporter the vault has
    /// no anchor, even though it does. That must be an ordinary checkpoint in
    /// every other respect: it advances the lane like any pass, later passes go
    /// back to deltas, and the vault restores from it alone.
    #[tokio::test]
    async fn a_forced_checkpoint_replaces_the_chain_and_restores_alone() {
        let source = Db::init_temp("vault_forced_checkpoint").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let note_str = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let note = Subject::from_raw(&note_str, source.get_base_domain().as_deref());
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();

        let first = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        assert_eq!(first.kind, SegmentKind::Checkpoint);
        for name in ["one", "two"] {
            rename(&source, &note_str, name).await;
            let pass = backup(&source, &drive_subject, &key, &vault, DEVICE)
                .await
                .unwrap();
            assert_eq!(pass.kind, SegmentKind::Pack, "an anchor exists: deltas");
        }

        // The forced pass: same inputs the host sends, with the anchor denied.
        let keys = vault.list(&drive_prefix(PSEUDONYM)).unwrap();
        let mut observed: BTreeMap<String, u32> = BTreeMap::new();
        for object_key in &keys {
            if let Some((lane, segment)) = parse_segment_key(object_key) {
                let slot = observed.entry(lane).or_insert(0);
                *slot = (*slot).max(segment);
            }
        }
        assert_eq!(observed.get(DEVICE), Some(&2));
        let forced = export_vault_segment(
            &source,
            &drive_subject,
            &key,
            &vault,
            PSEUDONYM,
            DEVICE,
            3,
            2,
            false,
            &observed,
            CheckpointPolicy::default(),
        )
        .await
        .unwrap()
        .expect("a forced pass over a populated drive writes an object");
        assert_eq!(forced.kind, SegmentKind::Checkpoint);
        assert_eq!(
            forced.coverage.get(DEVICE),
            Some(&2),
            "it subsumes every delta this lane has written"
        );
        commit_lane_state(&source, PSEUDONYM, DEVICE, 3).unwrap();

        // Cursors moved with it: the next ordinary pass is a delta carrying
        // only the new edit, not another full export.
        rename(&source, &note_str, "three").await;
        let after = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        assert_eq!(after.kind, SegmentKind::Pack);
        assert_eq!(after.resources, 1, "only the edited resource");

        // A vault holding only the forced checkpoint restores the drive as of
        // that pass, edit history included.
        let only = MemoryVaultStore::new();
        let ckpt = checkpoint_key(PSEUDONYM, 2);
        only.put(&ckpt, &vault.get(&ckpt).unwrap()).unwrap();
        let target = Db::init_temp("vault_forced_checkpoint_target")
            .await
            .unwrap();
        restore(&target, &key, &only).await;
        let restored = target.get_resource(&note).await.unwrap();
        assert_eq!(
            restored.get(crate::urls::NAME).unwrap().to_string(),
            "two",
            "the state when the checkpoint was taken"
        );
        let live = source.get_resource(&note).await.unwrap();
        assert_eq!(
            crate::history::versions(&restored).unwrap().len() + 1,
            crate::history::versions(&live).unwrap().len(),
            "the checkpoint carries every version up to the pass; only the later edit is missing"
        );
    }

    /// "Discard history": a forced checkpoint (the anchor is denied) that keeps
    /// only each resource's current state.
    async fn discard_history(
        store: &Db,
        drive: &Subject,
        key: &DriveVaultKey,
        vault: &dyn VaultObjectStore,
        device: &str,
    ) -> BackupSummary {
        let keys = vault.list(&drive_prefix(PSEUDONYM)).unwrap();
        let mut observed: BTreeMap<String, u32> = BTreeMap::new();
        let mut highest = 0u64;
        for object_key in &keys {
            if let Some((lane, segment)) = parse_segment_key(object_key) {
                let slot = observed.entry(lane).or_insert(0);
                *slot = (*slot).max(segment);
            }
            if let Some(n) = parse_checkpoint_key(object_key) {
                highest = highest.max(n);
            }
        }
        let segment = observed.get(device).copied().unwrap_or(0) + 1;
        let summary = export_vault_segment(
            store,
            drive,
            key,
            vault,
            PSEUDONYM,
            device,
            segment,
            highest + 1,
            false,
            &observed,
            CheckpointPolicy {
                history: HistoryKeep::CurrentStateOnly,
                ..CheckpointPolicy::default()
            },
        )
        .await
        .unwrap()
        .expect("a populated drive writes an object");
        commit_lane_state(store, PSEUDONYM, device, segment).unwrap();
        summary
    }

    async fn edit(store: &Db, subject: &Subject, name: &str) {
        let mut resource = store.get_resource(subject).await.unwrap();
        let doc = resource.build_state_doc().unwrap();
        doc.set_property(crate::urls::NAME, &crate::Value::String(name.into()))
            .unwrap();
        doc.commit_with_message(&format!("rename to {name}"));
        resource.apply_state_doc(doc).unwrap();
        store
            .add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
    }

    async fn name_of(store: &Db, subject: &Subject) -> String {
        store
            .get_resource(subject)
            .await
            .unwrap()
            .get(crate::urls::NAME)
            .unwrap()
            .to_string()
    }

    /// A vault holding only a current-state checkpoint restores the drive's
    /// state (values, children, deletions) but none of its edit history, ships
    /// no envelopes, and is smaller than the full checkpoint.
    #[tokio::test]
    async fn a_current_state_checkpoint_restores_state_without_history() {
        let source = Db::init_temp("vault_shallow_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let note_str = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let note = Subject::from_raw(&note_str, source.get_base_domain().as_deref());
        let child_str = source
            .create_resource(FOLDER, &note_str, "child", None)
            .await
            .unwrap();
        let child = Subject::from_raw(&child_str, source.get_base_domain().as_deref());
        let doomed = source
            .create_resource(FOLDER, &drive, "doomed", None)
            .await
            .unwrap();
        for i in 0..30 {
            edit(&source, &note, &format!("edit-{i}")).await;
        }
        let key = key();
        let vault = MemoryVaultStore::new();
        let full = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        source
            .remove_resource(&Subject::from_raw(&doomed, None))
            .await
            .unwrap();
        let live_versions = crate::history::versions(&source.get_resource(&note).await.unwrap())
            .unwrap()
            .len();
        assert!(live_versions > 20);

        let shallow = discard_history(&source, &drive_subject, &key, &vault, DEVICE).await;
        assert_eq!(shallow.kind, SegmentKind::Checkpoint);
        assert_eq!(shallow.tombstones, 1);
        println!(
            "full checkpoint {} bytes, current-state checkpoint {} bytes",
            full.sealed_bytes, shallow.sealed_bytes
        );
        assert!(shallow.sealed_bytes < full.sealed_bytes);

        // Only the shallow checkpoint.
        let only = MemoryVaultStore::new();
        let ckpt = vault
            .list(&checkpoint_prefix(PSEUDONYM))
            .unwrap()
            .into_iter()
            .max()
            .unwrap();
        only.put(&ckpt, &vault.get(&ckpt).unwrap()).unwrap();
        let target = Db::init_temp("vault_shallow_target").await.unwrap();
        restore(&target, &key, &only).await;

        assert_eq!(name_of(&target, &note).await, "edit-29");
        assert!(
            target.get_resource(&child).await.is_ok(),
            "children survive"
        );
        assert!(
            target
                .get_resource(&Subject::from_raw(&doomed, None))
                .await
                .is_err(),
            "a deleted resource stays deleted"
        );
        // `lastCommit` is derived from the envelopes a node holds; a
        // current-state checkpoint carries none, so it is left out.
        let without_last_commit = |contents: Vec<(String, String)>| {
            contents
                .into_iter()
                .map(|(subject, props)| {
                    let props: Vec<&str> = props
                        .split('|')
                        .filter(|p| !p.contains("/lastCommit="))
                        .collect();
                    (subject, props.join("|"))
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            without_last_commit(drive_contents(&target, &drive_subject).await),
            without_last_commit(drive_contents(&source, &drive_subject).await),
            "the materialized drive is identical"
        );

        // No history, no envelopes; and the History code path copes.
        let restored = target.get_resource(&note).await.unwrap();
        let versions = crate::history::versions(&restored).unwrap();
        assert!(versions.len() < live_versions, "history was discarded");
        assert!(crate::envelopes::envelopes(&target, &note_str).is_empty());
        // Reading a discarded version is an error, not a panic.
        if let Some(v) = versions.first() {
            let _ = crate::history::at_version(&restored, &v.id);
        }
        crate::envelopes::attribute_history(&target, &note_str)
            .await
            .expect("attribution tolerates absent history");
    }

    /// The restored shallow doc is a live replica: it accepts edits, and it
    /// exchanges ops both ways with the device that still holds the full
    /// history, with no conflict or lost-ops error.
    #[tokio::test]
    async fn a_restored_shallow_doc_syncs_with_a_full_history_device() {
        let source = Db::init_temp("vault_shallow_sync_source").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let note_str = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let note = Subject::from_raw(&note_str, source.get_base_domain().as_deref());
        for i in 0..10 {
            edit(&source, &note, &format!("a-{i}")).await;
        }
        let key = key();
        let vault = MemoryVaultStore::new();
        discard_history(&source, &drive_subject, &key, &vault, DEVICE).await;

        let target = Db::init_temp("vault_shallow_sync_target").await.unwrap();
        restore(&target, &key, &vault).await;
        let shallow_doc = target
            .get_resource(&note)
            .await
            .unwrap()
            .build_state_doc()
            .unwrap();
        assert!(shallow_doc.is_shallow(), "the restore really is shallow");
        let before_vv = source
            .get_resource(&note)
            .await
            .unwrap()
            .build_state_doc()
            .unwrap();
        assert!(!before_vv.is_shallow());

        // The restored device keeps editing.
        edit(&target, &note, "from-shallow").await;
        assert_eq!(name_of(&target, &note).await, "from-shallow");

        // Shallow -> full: ship the shallow side's ops since the full side's
        // version vector.
        let full_doc = source
            .get_resource(&note)
            .await
            .unwrap()
            .build_state_doc()
            .unwrap();
        let shallow_doc = target
            .get_resource(&note)
            .await
            .unwrap()
            .build_state_doc()
            .unwrap();
        let to_full = shallow_doc.export_updates_since(&full_doc.oplog_vv());
        let pending = full_doc.import_update_status(&to_full).unwrap();
        assert!(!pending, "no ops parked as pending on the full device");

        // Full -> shallow: the full device edits concurrently and ships a delta.
        edit(&source, &note, "from-full").await;
        let full_doc2 = source
            .get_resource(&note)
            .await
            .unwrap()
            .build_state_doc()
            .unwrap();
        let to_shallow = full_doc2.export_updates_since(&shallow_doc.oplog_vv());
        let pending = shallow_doc.import_update_status(&to_shallow).unwrap();
        assert!(!pending, "no ops parked as pending on the shallow device");

        // The full device sends its entire history to the shallow one: a
        // no-op for ops it already cut, not an error.
        shallow_doc
            .import_update(&full_doc2.export_snapshot())
            .expect("full history imports onto a shallow doc");
        // And a peer behind the shallow cut is answered with the state.
        let stale = crate::loro::AtomicLoroDoc::new();
        let catch_up = shallow_doc.export_updates_since(&stale.oplog_vv());
        stale.import_update(&catch_up).unwrap();

        full_doc
            .import_update(&shallow_doc.export_snapshot())
            .unwrap();
        for doc in [&full_doc, &shallow_doc, &stale] {
            assert_eq!(
                doc.get_string_property(crate::urls::NAME),
                full_doc.get_string_property(crate::urls::NAME),
                "all replicas converge"
            );
        }
    }

    /// A lane whose cursor predates a discard: after the checkpoint the next
    /// pass is an ordinary delta from the cursor the checkpoint left.
    #[tokio::test]
    async fn deltas_continue_after_a_current_state_checkpoint() {
        let source = Db::init_temp("vault_shallow_lane").await.unwrap();
        let (_agent, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let note_str = source
            .create_resource(FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let note = Subject::from_raw(&note_str, source.get_base_domain().as_deref());
        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        edit(&source, &note, "one").await;
        discard_history(&source, &drive_subject, &key, &vault, DEVICE).await;
        edit(&source, &note, "two").await;
        let delta = backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        assert_eq!(delta.kind, SegmentKind::Pack);
        assert_eq!(delta.resources, 1);

        let target = Db::init_temp("vault_shallow_lane_target").await.unwrap();
        let ckpt = vault
            .list(&checkpoint_prefix(PSEUDONYM))
            .unwrap()
            .into_iter()
            .max()
            .unwrap();
        let only = MemoryVaultStore::new();
        only.put(&ckpt, &vault.get(&ckpt).unwrap()).unwrap();
        for k in vault.list(&lane_prefix(PSEUDONYM, DEVICE)).unwrap() {
            if parse_segment_key(&k).is_some() {
                only.put(&k, &vault.get(&k).unwrap()).unwrap();
            }
        }
        restore(&target, &key, &only).await;
        assert_eq!(name_of(&target, &note).await, "two");
    }

    /// A File resource under `drive` whose bytes are in `store`'s blob store.
    async fn add_file(store: &Db, drive: &str, name: &str, contents: &[u8]) -> Subject {
        use crate::{urls, Value};
        let hash_hex = blake3::hash(contents).to_hex().to_string();
        store
            .put_blob(blake3::hash(contents).as_bytes(), contents)
            .await
            .unwrap();
        let file = store
            .create_resource(
                urls::FILE,
                drive,
                name,
                Some(vec![
                    (urls::FILENAME, Value::String(name.into())),
                    (urls::FILESIZE, Value::Integer(contents.len() as i64)),
                    (urls::INTERNAL_ID, Value::String(hash_hex.clone())),
                    (
                        urls::BLOB,
                        Value::AtomicUrl(
                            crate::identifiers::blob_subject(&hash_hex).as_str().into(),
                        ),
                    ),
                ]),
            )
            .await
            .unwrap();
        Subject::from_raw(&file, store.get_base_domain().as_deref())
    }

    /// Make `file` hold these chunks, as the virtual drive stores a large file:
    /// the whole is named by its hash and stored nowhere.
    async fn cut_file(store: &Db, file: &Subject, chunks: &[&[u8]]) {
        use crate::{identifiers::blob_subject, urls, values::SubResource, Value};
        let whole = blake3::hash(&chunks.concat()).to_hex().to_string();
        let mut refs = Vec::new();
        for chunk in chunks {
            let hash = blake3::hash(chunk);
            store.put_blob(hash.as_bytes(), chunk).await.unwrap();
            refs.push(SubResource::from(blob_subject(&hash.to_hex())));
        }
        let mut resource = store.get_resource(file).await.unwrap();
        for (property, value) in [
            (urls::INTERNAL_ID, Value::String(whole.clone())),
            (urls::BLOB, Value::AtomicUrl(blob_subject(&whole).into())),
            (urls::CHUNKS, Value::ResourceArray(refs)),
            (urls::DOWNLOAD_URL, Value::String("/download".into())),
        ] {
            resource.set_unsafe(property.into(), value).unwrap();
        }
        resource.save_locally(store).await.unwrap();
    }

    async fn add_cut_file(store: &Db, drive: &str, name: &str, chunks: &[&[u8]]) -> Subject {
        let file = store
            .create_resource(crate::urls::FILE, drive, name, None)
            .await
            .unwrap();
        let file = Subject::from_raw(&file, store.get_base_domain().as_deref());
        cut_file(store, &file, chunks).await;
        file
    }

    async fn has(store: &Db, bytes: &[u8]) -> bool {
        store
            .has_blob(blake3::hash(bytes).as_bytes())
            .await
            .unwrap()
    }

    fn blob_keys(vault: &MemoryVaultStore) -> Vec<String> {
        vault.list(&blob_prefix(PSEUDONYM)).unwrap()
    }

    async fn export_blobs(
        store: &Db,
        drive: &Subject,
        key: &DriveVaultKey,
        vault: &MemoryVaultStore,
    ) -> BlobBackupSummary {
        export_vault_blobs(store, drive, key, PSEUDONYM, vault)
            .await
            .unwrap()
    }

    async fn import_blobs(
        store: &Db,
        drive: &Subject,
        key: &DriveVaultKey,
        vault: &MemoryVaultStore,
    ) -> BlobRestoreSummary {
        import_vault_blobs(store, drive, key, PSEUDONYM, vault)
            .await
            .unwrap()
    }

    #[test]
    fn blob_chunks_are_a_pure_function_of_length() {
        assert!(blob_chunks(0).is_none());
        let one = blob_chunks(5).unwrap();
        assert_eq!(
            one,
            vec![BlobChunk {
                index: 0,
                offset: 0,
                length: 5
            }]
        );
        let mib = 1024 * 1024u64;
        let two = blob_chunks(8 * mib + 1).unwrap();
        assert_eq!(two.len(), 2);
        assert_eq!((two[1].offset, two[1].length), (8 * mib, 1));

        // Past 64 chunks the chunk size grows instead of the count.
        let big = 8 * mib * 64 + 1;
        let chunks = blob_chunks(big).unwrap();
        assert!(chunks.len() <= BLOB_MAX_CHUNKS);
        assert_eq!(chunks.iter().map(|c| c.length).sum::<u64>(), big);

        assert!(blob_chunks(BLOB_MAX_CHUNKS as u64 * BLOB_MAX_CHUNK_BYTES as u64 + 1).is_none());
    }

    #[test]
    fn the_seal_overhead_constant_matches_the_envelope() {
        let sealed = seal_blob_chunk(&key(), b"twelve bytes").unwrap();
        assert_eq!(sealed.len(), 12 + BLOB_SEAL_OVERHEAD);
    }

    #[test]
    fn blob_keys_round_trip_and_stay_in_the_drive_prefix() {
        let id = blob_id_hex(&key(), b"x");
        let object_key = blob_object_key(PSEUDONYM, &id, 3);
        assert!(object_key.starts_with(&drive_prefix(PSEUDONYM)));
        assert_eq!(object_key, format!("vault/{PSEUDONYM}/blobs/{id}/000003"));
        assert_eq!(parse_blob_key(&object_key), Some((id, 3)));
        assert_eq!(parse_blob_key(&segment_key(PSEUDONYM, DEVICE, 1)), None);
    }

    #[test]
    fn open_blob_rejects_swapped_reordered_or_short_chunks() {
        let key = key();
        let a = vec![1u8; 100];
        let b = vec![2u8; 100];
        let id_a = blob_id_hex(&key, &[a.clone(), b.clone()].concat());
        let (sa, sb) = (
            seal_blob_chunk(&key, &a).unwrap(),
            seal_blob_chunk(&key, &b).unwrap(),
        );
        let (bytes, plain) = open_blob(&key, &id_a, &[&sa, &sb]).unwrap();
        assert_eq!(bytes.len(), 200);
        assert_eq!(plain, blake3::hash(&bytes).to_hex().to_string());
        assert!(open_blob(&key, &id_a, &[&sb, &sa]).is_err());
        assert!(open_blob(&key, &id_a, &[&sa]).is_err());
        let other = DriveVaultKey::from_bytes([9u8; 32], 1);
        assert!(open_blob(&other, &id_a, &[&sa, &sb]).is_err());
        // A pack-kind object is not a file chunk.
        let pack_like = envelope::seal(&key, ObjectKind::Pack, &a).unwrap();
        assert!(open_blob(&key, &blob_id_hex(&key, &a), &[&pack_like]).is_err());
    }

    #[tokio::test]
    async fn vault_restores_uploaded_file_bytes() {
        let source = Db::init_temp("vault_blob_source").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        // Larger than one chunk, so reassembly is exercised.
        let contents: Vec<u8> = (0..BLOB_CHUNK_BYTES + 1234)
            .map(|i| (i % 251) as u8)
            .collect();
        let file = add_file(&source, &drive, "big.bin", &contents).await;

        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        let up = export_blobs(&source, &drive_subject, &key, &vault).await;
        assert_eq!((up.blobs_uploaded, up.blobs_missing), (1, 0));
        assert_eq!(blob_keys(&vault).len(), 2, "two chunks");

        // Sealed: no stored object contains plaintext.
        for object_key in blob_keys(&vault) {
            let stored = vault.get(&object_key).unwrap();
            assert!(!stored.windows(64).any(|w| w == &contents[1000..1064]));
        }

        let target = Db::init_temp("vault_blob_restored").await.unwrap();
        let result = restore(&target, &key, &vault).await;
        assert_eq!(result.objects_unreadable, 0);
        assert_eq!(result.objects_skipped, 0);
        let hash = blake3::hash(&contents);
        assert!(target.get_blob(hash.as_bytes()).await.unwrap().is_none());
        let done = import_blobs(&target, &drive_subject, &key, &vault).await;
        assert_eq!(done.blobs_restored, 1);
        assert_eq!(
            target.get_blob(hash.as_bytes()).await.unwrap().unwrap(),
            contents
        );
        assert!(target.get_resource(&file).await.is_ok());
    }

    /// The same bytes under two File resources are one blob in the vault, and a
    /// second pass uploads nothing.
    #[tokio::test]
    async fn the_same_file_twice_in_one_vault_uploads_one_blob() {
        let source = Db::init_temp("vault_blob_dedupe").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        add_file(&source, &drive, "a.txt", b"same bytes").await;
        add_file(&source, &drive, "b.txt", b"same bytes").await;
        add_file(&source, &drive, "c.txt", b"other bytes").await;

        let key = key();
        let vault = MemoryVaultStore::new();
        let first = export_blobs(&source, &drive_subject, &key, &vault).await;
        assert_eq!(first.blobs_uploaded, 2);
        assert_eq!(blob_keys(&vault).len(), 2);
        let second = export_blobs(&source, &drive_subject, &key, &vault).await;
        assert_eq!((second.blobs_uploaded, second.blobs_already_stored), (0, 2));
        assert_eq!(second.bytes_uploaded, 0);
        assert_eq!(blob_keys(&vault).len(), 2);
    }

    /// A device that has not synced another device's photo backs up and
    /// exports its files. That pass must never remove the photo's blob from
    /// the vault (nothing here deletes blobs), so a clean db restoring a
    /// checkpoint that references the photo still gets the bytes.
    #[tokio::test]
    async fn a_device_missing_a_photo_cannot_make_the_vault_lose_it() {
        let device_b = Db::init_temp("vault_blob_photo_b").await.unwrap();
        let (_, drive) = device_b.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, device_b.get_base_domain().as_deref());
        let photo = b"photo added on device B";
        add_file(&device_b, &drive, "photo.jpg", photo).await;

        let key = key();
        let vault = MemoryVaultStore::new();
        backup(&device_b, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        export_blobs(&device_b, &drive_subject, &key, &vault).await;
        let before = blob_keys(&vault);
        assert_eq!(before.len(), 1);

        // Device A has the drive but not the photo's resource or bytes.
        let device_a = Db::init_temp("vault_blob_photo_a").await.unwrap();
        let (_, a_drive) = device_a.setup("alice").await.unwrap();
        let a_subject = Subject::from_raw(&a_drive, device_a.get_base_domain().as_deref());
        let pass = export_blobs(&device_a, &a_subject, &key, &vault).await;
        assert_eq!(pass.blobs_uploaded, 0);
        assert_eq!(blob_keys(&vault), before, "the photo's blob is untouched");

        let clean = Db::init_temp("vault_blob_photo_clean").await.unwrap();
        restore(&clean, &key, &vault).await;
        let done = import_blobs(&clean, &drive_subject, &key, &vault).await;
        assert_eq!((done.blobs_restored, done.blobs_missing), (1, 0));
        assert_eq!(
            clean
                .get_blob(blake3::hash(photo).as_bytes())
                .await
                .unwrap()
                .unwrap(),
            photo
        );
    }

    #[tokio::test]
    async fn missing_or_corrupt_blob_is_reported_on_restore() {
        let source = Db::init_temp("vault_blob_missing_src").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        add_file(&source, &drive, "a.txt", b"will go missing").await;
        add_file(&source, &drive, "b.txt", b"will be corrupted").await;
        add_file(&source, &drive, "c.txt", b"stays fine").await;
        let vault = MemoryVaultStore::new();
        let key = key();
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        export_blobs(&source, &drive_subject, &key, &vault).await;

        let missing = blob_id_hex(&key, b"will go missing");
        let corrupt = blob_id_hex(&key, b"will be corrupted");
        let copy = MemoryVaultStore::new();
        for k in vault.list("").unwrap() {
            if k.contains(&format!("/blobs/{missing}/")) {
                continue;
            }
            let mut bytes = vault.get(&k).unwrap();
            if k.contains(&format!("/blobs/{corrupt}/")) {
                let last = bytes.len() - 1;
                bytes[last] ^= 1;
            }
            copy.put(&k, &bytes).unwrap();
        }

        let target = Db::init_temp("vault_blob_missing_dst").await.unwrap();
        restore(&target, &key, &copy).await;
        let done = import_blobs(&target, &drive_subject, &key, &copy).await;
        assert_eq!(
            (
                done.blobs_restored,
                done.blobs_missing,
                done.blobs_unreadable
            ),
            (1, 1, 1)
        );
        assert!(!target
            .has_blob(blake3::hash(b"will be corrupted").as_bytes())
            .await
            .unwrap());
        assert!(target
            .has_blob(blake3::hash(b"stays fine").as_bytes())
            .await
            .unwrap());
    }

    /// Two vaults with identical bytes share nothing: the ids are unrelated,
    /// each restores from its own objects, and one vault's objects are
    /// unreadable with the other's key.
    #[tokio::test]
    async fn two_vaults_with_identical_bytes_are_unrelated() {
        let a = Db::init_temp("vault_blob_a").await.unwrap();
        let (_, a_drive) = a.setup("alice").await.unwrap();
        let a_subject = Subject::from_raw(&a_drive, a.get_base_domain().as_deref());
        let b = Db::init_temp("vault_blob_b").await.unwrap();
        let (_, b_drive) = b.setup("bob").await.unwrap();
        let b_subject = Subject::from_raw(&b_drive, b.get_base_domain().as_deref());
        add_file(&a, &a_drive, "z.bin", b"identical bytes").await;
        add_file(&b, &b_drive, "z.bin", b"identical bytes").await;

        let (key_a, key_b) = (
            DriveVaultKey::from_bytes([1u8; 32], 1),
            DriveVaultKey::from_bytes([2u8; 32], 1),
        );
        let (vault_a, vault_b) = (MemoryVaultStore::new(), MemoryVaultStore::new());
        backup(&a, &a_subject, &key_a, &vault_a, DEVICE)
            .await
            .unwrap();
        backup(&b, &b_subject, &key_b, &vault_b, DEVICE)
            .await
            .unwrap();
        assert_eq!(
            export_blobs(&a, &a_subject, &key_a, &vault_a)
                .await
                .blobs_uploaded,
            1
        );
        // B uploads its own copy: nothing of A's vault is consulted or reused.
        assert_eq!(
            export_blobs(&b, &b_subject, &key_b, &vault_b)
                .await
                .blobs_uploaded,
            1
        );
        assert_ne!(blob_keys(&vault_a), blob_keys(&vault_b), "unrelated ids");
        assert_ne!(
            vault_a.get(&blob_keys(&vault_a)[0]).unwrap(),
            vault_b.get(&blob_keys(&vault_b)[0]).unwrap()
        );

        // A's objects do not open with B's key.
        let wrong = Db::init_temp("vault_blob_wrong_key").await.unwrap();
        restore(&wrong, &key_a, &vault_a).await;
        let denied = import_blobs(&wrong, &a_subject, &key_b, &vault_a).await;
        assert_eq!((denied.blobs_restored, denied.blobs_unreadable), (0, 1));

        // Wiping A's vault does not affect B's restore.
        drop(vault_a);
        let fresh = Db::init_temp("vault_blob_b_fresh").await.unwrap();
        restore(&fresh, &key_b, &vault_b).await;
        let done = import_blobs(&fresh, &b_subject, &key_b, &vault_b).await;
        assert_eq!(done.blobs_restored, 1);
        assert_eq!(
            fresh
                .get_blob(blake3::hash(b"identical bytes").as_bytes())
                .await
                .unwrap()
                .unwrap(),
            b"identical bytes"
        );
    }

    /// A file the virtual drive stored in chunks: each chunk is a file of its
    /// own in the vault, and an edit sends only the chunks it changed.
    #[tokio::test]
    async fn a_file_in_chunks_is_backed_up_by_chunk_and_restored() {
        let source = Db::init_temp("vault_blob_cut").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let file = add_cut_file(&source, &drive, "film.mov", &[b"one", b"two", b"three"]).await;
        add_file(&source, &drive, "small.txt", b"one blob").await;
        let (key, vault) = (key(), MemoryVaultStore::new());

        let up = export_blobs(&source, &drive_subject, &key, &vault).await;
        assert_eq!((up.blobs_uploaded, up.blobs_missing), (4, 0));
        cut_file(&source, &file, &[b"one", b"2", b"three"]).await;
        let up = export_blobs(&source, &drive_subject, &key, &vault).await;
        assert_eq!((up.blobs_uploaded, up.blobs_already_stored), (1, 3));
        assert_eq!(up.bytes_uploaded as usize, 1 + BLOB_SEAL_OVERHEAD);

        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        let target = Db::init_temp("vault_blob_cut_restored").await.unwrap();
        restore(&target, &key, &vault).await;
        let done = import_blobs(&target, &drive_subject, &key, &vault).await;
        assert_eq!(
            done,
            BlobRestoreSummary {
                blobs_restored: 2,
                ..Default::default()
            },
            "two files, however many chunks"
        );
        for chunk in [b"one".as_slice(), b"2", b"three", b"one blob"] {
            assert!(has(&target, chunk).await);
        }
        assert!(!has(&target, b"two").await, "of the version before");
        let again = import_blobs(&target, &drive_subject, &key, &vault).await;
        assert_eq!((again.blobs_present, again.blobs_missing), (2, 0));
    }

    /// One file is reported once, whichever and however many chunks lack. The
    /// chunks that are here still go: another device may have the others.
    #[tokio::test]
    async fn a_file_that_lacks_chunks_is_one_missing_file() {
        let source = Db::init_temp("vault_blob_cut_gap").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        add_cut_file(&source, &drive, "a", &[b"a1", b"shared", b"a3", b"a4"]).await;
        add_cut_file(&source, &drive, "b", &[b"b1", b"shared"]).await;
        for gone in [b"a3", b"a4"] {
            let hash = blake3::hash(gone);
            source
                .kv
                .remove(crate::db::trees::Tree::Blobs, hash.as_bytes())
                .unwrap();
        }
        let (key, vault) = (key(), MemoryVaultStore::new());
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();
        let up = export_blobs(&source, &drive_subject, &key, &vault).await;
        assert_eq!((up.blobs_uploaded, up.blobs_missing), (3, 1));

        let target = Db::init_temp("vault_blob_cut_gap_dst").await.unwrap();
        restore(&target, &key, &vault).await;
        let done = import_blobs(&target, &drive_subject, &key, &vault).await;
        assert_eq!((done.blobs_restored, done.blobs_missing), (1, 1));

        // Three damaged chunks are two files that cannot be read.
        for chunk in [b"a1".as_slice(), b"shared", b"b1"] {
            let object = blob_object_key(PSEUDONYM, &blob_id_hex(&key, chunk), 0);
            vault.put(&object, b"damaged").unwrap();
        }
        let target = Db::init_temp("vault_blob_cut_bad_dst").await.unwrap();
        restore(&target, &key, &vault).await;
        let done = import_blobs(&target, &drive_subject, &key, &vault).await;
        assert_eq!(
            (
                done.blobs_restored,
                done.blobs_missing,
                done.blobs_unreadable
            ),
            (0, 0, 2)
        );
    }

    /// A vault can hold a file in chunks as one blob, from before it was cut
    /// or from a device that has it that way. That is just as good.
    #[tokio::test]
    async fn a_file_in_chunks_also_comes_back_as_a_whole() {
        let source = Db::init_temp("vault_blob_cut_whole").await.unwrap();
        let (_, drive) = source.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, source.get_base_domain().as_deref());
        let file = add_file(&source, &drive, "film.mov", b"onetwo").await;
        let (key, vault) = (key(), MemoryVaultStore::new());
        export_blobs(&source, &drive_subject, &key, &vault).await;
        cut_file(&source, &file, &[b"one", b"two"]).await;
        backup(&source, &drive_subject, &key, &vault, DEVICE)
            .await
            .unwrap();

        let target = Db::init_temp("vault_blob_cut_whole_dst").await.unwrap();
        restore(&target, &key, &vault).await;
        let done = import_blobs(&target, &drive_subject, &key, &vault).await;
        assert_eq!((done.blobs_restored, done.blobs_missing), (1, 0));
        assert!(has(&target, b"onetwo").await);

        // And from there it can be backed up again.
        let empty = MemoryVaultStore::new();
        let up = export_blobs(&target, &drive_subject, &key, &empty).await;
        assert_eq!((up.blobs_uploaded, up.blobs_missing), (1, 0));

        // The same bytes in a resource without chunks: that one needs the
        // whole, also when another resource has it in chunks.
        add_file(&source, &drive, "copy.mov", b"onetwo").await;
        let up = export_blobs(&source, &drive_subject, &key, &empty).await;
        assert_eq!((up.blobs_uploaded, up.blobs_already_stored), (0, 1));
    }
}
