//! One-time backfill of Loro snapshots for resources that have none.
//!
//! A store migrated from a pre-local-first (0.40, sled) server holds every
//! resource as a `Tree::Resources` row only: the sled migration copies
//! snapshots, and that store never had any. Such a resource works for reads,
//! but everything that syncs CRDT state skips or guesses it: a drive
//! reconcile leaves it out (no snapshot, no version vector), so a migrated
//! drive never reaches a peer or a new device, and every reader that needs
//! its doc builds a seed that is never stored.
//!
//! This pass stores, for each such resource, the snapshot of its
//! deterministic seed ([`Resource::seed_state_doc_from_propvals`]): the same
//! bytes `Resource::build_state_doc` gives it, so a client that already
//! fetched the seed is not forked off by the backfill. It is written the way
//! [`Db::add_resource`] writes a snapshot (key `pure_id`, the row key), so
//! the version vector row follows in the same batch (`CompressedKv`).
//!
//! Commits are skipped: they are native, immutable resources that keep their
//! signed `loroUpdate` and never get a snapshot (see `add_resource`), and a
//! 0.40 store kept them as `isA: Commit` rows under `/commits/…`.
//!
//! Values are seeded as stored. Their spelling (`internal:/…` for this
//! server's own resources after the v2→v3 migration) is what the rows, the
//! indexes and every other reader already use, so the seed does not change
//! it.

use crate::errors::AtomicResult;
use crate::resources::SEED_EXCLUDED;
use crate::{Resource, Storelike};

use super::trees::{Method, Operation, Transaction, Tree};
use super::Db;

/// `Tree::PluginMeta` flag: every resource row in this store has a snapshot.
pub const SNAPSHOT_BACKFILL_KEY: &[u8] = b"loro_snapshot_backfill_v1";

/// `Tree::PluginMeta` flag: the full-text index has to be rebuilt once, as the
/// store's rows did not arrive through `add_resource` (which indexes them).
/// Set by the backfill when it found rows to fill: those rows were written by
/// a migration, and a migrated store's search index was never built (see
/// [`crate::search::maybe_rebuild_search_index`]).
pub const SEARCH_REBUILD_PENDING_KEY: &[u8] = b"search_rebuild_pending";

/// Rows per page and per write batch.
const PAGE: usize = 500;

/// What [`Db::backfill_loro_snapshots`] did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct BackfillReport {
    /// Rows looked at.
    pub scanned: u64,
    /// Snapshots written.
    pub filled: u64,
    /// Rows left without one: commits, rows with nothing to seed, and rows
    /// whose seed could not be built.
    pub skipped: u64,
}

impl Db {
    /// Give every resource row without a Loro snapshot the snapshot of its
    /// deterministic seed. Runs once per store; the marker makes later opens
    /// skip the scan. Idempotent: a row that has a snapshot is never touched.
    pub fn backfill_loro_snapshots_if_needed(&self) -> AtomicResult<Option<BackfillReport>> {
        if self
            .kv
            .get(Tree::PluginMeta, SNAPSHOT_BACKFILL_KEY)?
            .is_some()
        {
            return Ok(None);
        }
        let report = self.backfill_loro_snapshots()?;
        if report.filled > 0 {
            self.kv
                .insert(Tree::PluginMeta, SEARCH_REBUILD_PENDING_KEY, b"1")?;
        }
        self.kv
            .insert(Tree::PluginMeta, SNAPSHOT_BACKFILL_KEY, b"1")?;
        if report.filled > 0 {
            self.kv.flush()?;
        }
        Ok(Some(report))
    }

    /// The scan itself, without the marker. See
    /// [`Self::backfill_loro_snapshots_if_needed`].
    pub fn backfill_loro_snapshots(&self) -> AtomicResult<BackfillReport> {
        let started = std::time::Instant::now();
        let base_domain = self.get_base_domain();
        let mut report = BackfillReport::default();
        let mut logged_start = false;
        let mut next_progress = 10_000u64;

        // Keys are UTF-8, so `0xff` is past the last of them.
        let mut start: Vec<u8> = Vec::new();
        loop {
            let page = self
                .kv
                .range_page(Tree::Resources, start.clone(), vec![0xff], PAGE)?;
            let Some((last, _)) = page.last() else {
                break;
            };
            start = last.clone();
            start.push(0);

            let mut transaction = Transaction::new();
            for (key, bytes) in &page {
                report.scanned += 1;
                if self.kv.contains_key(Tree::LoroSnapshots, key)? {
                    continue;
                }
                match seed_snapshot(key, bytes, base_domain.as_deref()) {
                    Some(snapshot) => {
                        transaction.push(Operation {
                            tree: Tree::LoroSnapshots,
                            method: Method::Insert,
                            key: key.clone(),
                            val: Some(snapshot),
                        });
                        report.filled += 1;
                    }
                    None => report.skipped += 1,
                }
            }
            if !transaction.is_empty() {
                if !logged_start {
                    tracing::info!("Backfilling Loro snapshots for resources migrated without one");
                    logged_start = true;
                }
                self.apply_transaction(&mut transaction)?;
            }
            if logged_start && report.scanned >= next_progress {
                next_progress += 10_000;
                tracing::info!(
                    scanned = report.scanned,
                    filled = report.filled,
                    "Loro snapshot backfill in progress"
                );
            }
        }

        if report.filled > 0 || report.skipped > 0 {
            tracing::info!(
                scanned = report.scanned,
                filled = report.filled,
                skipped = report.skipped,
                elapsed_ms = started.elapsed().as_millis() as u64,
                "Loro snapshot backfill finished"
            );
        }
        Ok(report)
    }
}

/// The seed snapshot for one `Tree::Resources` row, or `None` when the row
/// should not get one.
fn seed_snapshot(key: &[u8], bytes: &[u8], base_domain: Option<&str>) -> Option<Vec<u8>> {
    let subject = crate::Subject::from_raw(std::str::from_utf8(key).ok()?, base_domain);
    let propvals = match super::encoding::decode_propvals(bytes) {
        Ok(propvals) => propvals,
        Err(e) => {
            tracing::warn!(subject = %subject, error = %e, "Snapshot backfill: unreadable row");
            return None;
        }
    };
    if propvals
        .keys()
        .all(|prop| SEED_EXCLUDED.contains(&prop.as_str()))
    {
        return None;
    }
    let resource = Resource::from_propvals(propvals, subject);
    if resource.is_native() {
        return None;
    }
    match resource.build_state_doc() {
        Ok(doc) => Some(doc.export_snapshot()),
        Err(e) => {
            tracing::warn!(
                subject = %resource.get_subject(),
                error = %e,
                "Snapshot backfill: could not seed the doc"
            );
            None
        }
    }
}
