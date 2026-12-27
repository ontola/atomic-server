//! The lane an install writes in a Cloud Vault.
//!
//! Continuing a lane claims everything below its head: a checkpoint says it
//! covers its own lane, the control plane then deletes those segments, and a
//! pull never fetches the own lane. That holds only while nobody else writes
//! it. So the lane is not derived from anything that is copied along with the
//! data: this store keeps a random id per vault and the last segment it saw
//! confirmed, and compares that with the vault before every pass
//! ([`begin_lane`]).

use std::collections::BTreeMap;

use rand::RngCore;
use serde::{Deserialize, Serialize};

use super::sync::{
    lane_state_key, lane_state_prefix, lock_lane_state, pending_lane_state_prefix, raise_deletion,
    read_lane_state, LaneState,
};
use crate::db::{
    trees::{Method, Operation, Tree},
    Db,
};
use crate::errors::AtomicResult;

/// The lane this store writes in one vault, and the newest segment of it this
/// store knows to be stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OwnLane {
    pub lane: String,
    pub segment: u32,
}

impl OwnLane {
    pub fn read(store: &Db, pseudonym: &str) -> Option<Self> {
        let bytes = store
            .kv
            .get(Tree::PluginMeta, &own_lane_key(pseudonym))
            .ok()??;
        serde_json::from_slice(&bytes).ok()
    }

    pub(super) fn write(&self, pseudonym: &str) -> AtomicResult<Operation> {
        Ok(insert(own_lane_key(pseudonym), serde_json::to_vec(self)?))
    }

    /// Random, so no two installs share one and it says nothing about the
    /// device, and one per vault, so vaults cannot be linked by it.
    fn fresh() -> Self {
        let mut bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut bytes);
        Self {
            lane: bytes.iter().map(|b| format!("{b:02x}")).collect(),
            segment: 0,
        }
    }
}

fn own_lane_key(pseudonym: &str) -> Vec<u8> {
    format!("vault-own-lane:{pseudonym}").into_bytes()
}

fn insert(key: Vec<u8>, val: Vec<u8>) -> Operation {
    Operation {
        tree: Tree::PluginMeta,
        method: Method::Insert,
        key,
        val: Some(val),
    }
}

/// The lane to write, given the newest segment of each lane as the vault
/// reports them. Call it before a pull and before a backup, with heads read
/// after the last import.
///
/// - **The vault has the segment this store wrote last:** go on.
/// - **It has a newer one.** Somebody else wrote it (a copy of this database on
///   another computer, or this one from before it was put back), or this
///   device stopped between an upload and recording it. A fresh lane, which
///   keeps what this store knows and reads the old one from there on as
///   another device's.
/// - **It lacks something this store knows to be stored** (the vault was
///   emptied), or **this store has no such record** (the app from before it,
///   whose lane every copy of its data shares). Nothing on record can be
///   trusted, so a fresh lane that knows only which deletions were made here:
///   the next pull reads the vault again, and the pass after it ships what the
///   vault turned out to lack. See [`start_over`]. Heads also drop when the
///   newest checkpoint is from a device that did not read the others first.
///   The heads cannot tell that from an emptied vault, and reading once too
///   often is cheaper than a backup that lacks something.
pub fn begin_lane(
    store: &Db,
    pseudonym: &str,
    heads: &BTreeMap<String, u32>,
) -> AtomicResult<OwnLane> {
    let _guard = lock_lane_state()?;
    let head = |lane: &str| heads.get(lane).copied().unwrap_or(0);

    let known = OwnLane::read(store, pseudonym)
        .map(|own| (read_lane_state(store, pseudonym, &own.lane), own))
        .filter(|(state, own)| {
            own.segment <= head(&own.lane)
                && state.imported_lanes.iter().all(|(l, n)| *n <= head(l))
        });
    let mut stale = Vec::new();
    let state = match known {
        Some((_, own)) if own.segment == head(&own.lane) => return Ok(own),
        Some((mut state, own)) => {
            tracing::info!("[vault] somebody else wrote this device's lane; starting a new one");
            stale.push(lane_state_key(pseudonym, &own.lane));
            if own.segment > 0 {
                state.imported_lanes.insert(own.lane, own.segment);
            }
            state
        }
        None => start_over(store, pseudonym, &mut stale)?,
    };
    // A pass of the old lane that is still under way has nothing to record.
    for row in store
        .kv
        .scan_prefix(Tree::PluginMeta, &pending_lane_state_prefix(pseudonym))
    {
        stale.push(row?.0);
    }

    let own = OwnLane::fresh();
    let mut operations = vec![
        own.write(pseudonym)?,
        insert(
            lane_state_key(pseudonym, &own.lane),
            serde_json::to_vec(&state)?,
        ),
    ];
    operations.extend(stale.into_iter().map(|key| Operation {
        tree: Tree::PluginMeta,
        method: Method::Delete,
        key,
        val: None,
    }));
    store.kv.apply_batch(&operations)?;
    // Durable before anything is uploaded under it: a lane id lost in a crash
    // would be a lane nobody continues.
    store.flush()?;
    Ok(own)
}

/// What stays true whatever became of the vault: which subjects this store had
/// backed up (so one deleted since is still reported as deleted), and which
/// deletions it applied. The lanes it wrote before are [`LaneState::unsure_lanes`].
fn start_over(store: &Db, pseudonym: &str, stale: &mut Vec<Vec<u8>>) -> AtomicResult<LaneState> {
    let prefix = lane_state_prefix(pseudonym);
    let mut next = LaneState::default();
    for row in store.kv.scan_prefix(Tree::PluginMeta, &prefix) {
        let (key, bytes) = row?;
        let lane = String::from_utf8_lossy(&key[prefix.len()..]).into_owned();
        let old = LaneState::decode(&bytes);
        for subject in old.cursors.into_keys() {
            next.cursors.entry(subject).or_default();
        }
        for (subject, deletions) in old.deleted_at {
            let known = next.deleted_at.entry(subject).or_default();
            for (at, segment) in deletions {
                raise_deletion(known, &at, segment);
            }
        }
        next.checkpoint_tombstones.extend(old.checkpoint_tombstones);
        next.unsure_lanes.extend(old.unsure_lanes);
        next.unsure_lanes.insert(lane);
        stale.push(key);
    }
    Ok(next)
}

/// Stop trusting what this store has on record about one vault: it is not the
/// vault it wrote (a folder that was put back from an older copy). The next
/// [`begin_lane`] starts over.
///
/// A deletion that was stored in a checkpoint counts as not stored: that
/// checkpoint can be one the older copy lacks, and an import lets the
/// checkpoint that is there bring back what a later one deleted.
#[cfg(feature = "ws")]
pub(crate) fn distrust_vault(store: &Db, pseudonym: &str) -> AtomicResult<()> {
    let _guard = lock_lane_state()?;
    let mut operations = vec![Operation {
        tree: Tree::PluginMeta,
        method: Method::Delete,
        key: own_lane_key(pseudonym),
        val: None,
    }];
    for row in store
        .kv
        .scan_prefix(Tree::PluginMeta, &lane_state_prefix(pseudonym))
    {
        let (key, bytes) = row?;
        let mut state = LaneState::decode(&bytes);
        for subject in std::mem::take(&mut state.checkpoint_tombstones) {
            let in_a_segment = state
                .deleted_at
                .get(&subject)
                .is_some_and(|at| at.keys().any(|lane| !super::sync::is_checkpoint_seat(lane)));
            if in_a_segment {
                state.checkpoint_tombstones.insert(subject);
            } else {
                state.deleted_at.remove(&subject);
                state.cursors.entry(subject).or_default();
            }
        }
        operations.push(insert(key, serde_json::to_vec(&state)?));
    }
    store.kv.apply_batch(&operations)?;
    store.flush()
}

/// Stop trusting what every lane row of this store says about its vaults,
/// because `gone` is leaving this device without being deleted
/// ([`Db::drop_local_drives`]). The next pass reads a vault again before it
/// claims to hold any of it.
///
/// Every vault, not only that of the dropped drive: a row names a pseudonym,
/// and which drive that stands for is not stored. Reading one again costs a
/// download, claiming too much costs the only copy.
///
/// Call it before the data goes, so no pass can claim it meanwhile, and after,
/// for what was read in between.
pub(crate) fn distrust_lanes(store: &Db, gone: &[String]) -> AtomicResult<()> {
    let _guard = lock_lane_state()?;
    let mut operations = Vec::new();
    for prefix in [&b"vault-own-lane:"[..], b"vault-lane-pending:"] {
        for row in store.kv.scan_prefix(Tree::PluginMeta, prefix) {
            operations.push(Operation {
                tree: Tree::PluginMeta,
                method: Method::Delete,
                key: row?.0,
                val: None,
            });
        }
    }
    for row in store.kv.scan_prefix(Tree::PluginMeta, b"vault-lane:") {
        let (key, bytes) = row?;
        let old = LaneState::decode(&bytes);
        let mut next = LaneState {
            // Known, so a deletion made here later is still reported.
            cursors: old
                .cursors
                .into_keys()
                .map(|subject| (subject, Default::default()))
                .collect(),
            deleted_at: old.deleted_at,
            checkpoint_tombstones: old.checkpoint_tombstones,
            unsure_lanes: old.unsure_lanes,
            reread_own: true,
            resets: old.resets.wrapping_add(1),
            ..Default::default()
        };
        // These come back as they are in the vault, as on a new device.
        for subject in gone {
            next.deleted_at.remove(subject);
            next.checkpoint_tombstones.remove(subject);
        }
        operations.push(insert(key, serde_json::to_vec(&next)?));
    }
    if operations.is_empty() {
        return Ok(());
    }
    // Not flushed: what is written after it cannot be kept without it.
    store.kv.apply_batch(&operations)
}
