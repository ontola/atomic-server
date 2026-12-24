//! Once per store: takes rights and hierarchy properties out of rows whose
//! document does not have them.
//!
//! Lenses could derive those properties before [`NOT_DERIVABLE`], and a stored
//! row keeps a derived value after its lens stops applying. Only a store that
//! holds such a lens, or that removed a lens (its tombstone does not say which
//! properties it had), goes through its rows; any other store pays two prefix
//! scans, once.
//!
//! The pass works in slices that resume where they stopped, and no opening
//! waits for it: natively a thread of its own runs them
//! ([`Db::spawn_row_rights_refresh`]), in the browser the worker runs them
//! between requests, as a browser store also decides what its WebRTC peers may
//! read. State lives in `Tree::PluginMeta`.

use futures::FutureExt;
use serde::{Deserialize, Serialize};

use crate::{errors::AtomicResult, lens::NOT_DERIVABLE, urls, Resource, Storelike, Subject};

use super::{
    encoding::{decode_propvals, encode_propvals},
    trees::{Method, Operation, Transaction, Tree},
    Db,
};

/// A [`State`] as JSON. Absent on a store that was not looked at yet.
pub(super) const STATE_KEY: &[u8] = b"lens-rights-rows-v1";

/// Failed rows that are remembered, to try again at the next open. Any more
/// are only logged.
const MAX_RETRY: usize = 100;
const PROGRESS_EVERY: u64 = 10_000;

/// Rows per slice of the native pass. It stops between slices when it holds
/// the last handle of the store.
#[cfg(not(target_arch = "wasm32"))]
const SLICE: usize = 50;
/// The native pass rests as long as each slice took, up to this.
#[cfg(not(target_arch = "wasm32"))]
const MAX_PAUSE: std::time::Duration = std::time::Duration::from_millis(100);

#[derive(Debug, Default, Serialize, Deserialize)]
pub(super) struct State {
    /// Every row was looked at once.
    pub(super) done: bool,
    /// Key of the last row looked at.
    pub(super) cursor: Vec<u8>,
    /// When the pass began, in ms since the epoch.
    started_at: i64,
    pub(super) scanned: u64,
    pub(super) refreshed: u64,
    pub(super) failed: u64,
    /// Keys of rows that failed.
    pub(super) retry: Vec<String>,
}

/// How far the pass is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct RowRightsRefresh {
    pub scanned: u64,
    pub refreshed: u64,
    pub failed: u64,
    /// Nothing left to do until the store is opened again.
    pub finished: bool,
}

impl Db {
    /// Whether rows are left to look at. Call once per open. The first call on
    /// a store decides whether it needs the pass at all.
    pub fn row_rights_refresh_pending(&self) -> AtomicResult<bool> {
        let state = match self.row_rights_state()? {
            Some(state) => state,
            None => {
                let state = State {
                    done: !self.may_hold_derived_rights(),
                    started_at: crate::utils::now(),
                    ..Default::default()
                };
                self.save_row_rights_state(&state)?;
                state
            }
        };
        if !state.done {
            tracing::info!(
                scanned = state.scanned,
                "Checking the rights properties of stored rows"
            );
        } else if !state.retry.is_empty() {
            tracing::info!(
                rows = state.retry.len(),
                "Checking the rights properties of rows that failed before"
            );
        }
        Ok(!state.done || !state.retry.is_empty())
    }

    /// Looks at up to `limit` more rows, or at the rows that failed when all
    /// were looked at before. Call until `finished`.
    pub async fn refresh_row_rights_step(&self, limit: usize) -> AtomicResult<RowRightsRefresh> {
        let mut state = self.row_rights_state()?.unwrap_or_default();
        if state.done {
            for key in std::mem::take(&mut state.retry) {
                self.refresh_and_count(key, &mut state).await;
            }
        } else {
            // Keys are UTF-8, so `0xff` is past the last of them.
            let mut start = state.cursor.clone();
            start.push(0);
            let keys = self
                .kv
                .range_keys(Tree::Resources, start, vec![0xff], limit.max(1))?;
            state.done = keys.is_empty();
            for key in keys {
                self.refresh_and_count(String::from_utf8_lossy(&key).into_owned(), &mut state)
                    .await;
                state.cursor = key;
                state.scanned += 1;
                if state.scanned.is_multiple_of(PROGRESS_EVERY) {
                    tracing::info!(
                        scanned = state.scanned,
                        refreshed = state.refreshed,
                        failed = state.failed,
                        "Checking the rights properties of stored rows"
                    );
                }
            }
            if state.done {
                tracing::info!(
                    scanned = state.scanned,
                    refreshed = state.refreshed,
                    failed = state.failed,
                    elapsed_ms = crate::utils::now() - state.started_at,
                    "Checked the rights properties of stored rows"
                );
            }
        }
        self.save_row_rights_state(&state)?;
        Ok(RowRightsRefresh {
            scanned: state.scanned,
            refreshed: state.refreshed,
            failed: state.failed,
            finished: state.done,
        })
    }

    /// Runs the pass on a thread of its own: decoding documents is CPU work
    /// that does not belong on an async worker, and the thread needs no
    /// runtime, so it does not matter which one opened the store or how long
    /// that lives. It ends when the pass is done or when it holds the last
    /// handle of the store; the next open carries on.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn spawn_row_rights_refresh(&self) {
        let db = self.clone();
        let run = move || loop {
            let slice = std::time::Instant::now();
            match futures::executor::block_on(db.refresh_row_rights_step(SLICE)) {
                Ok(step) if step.finished => return,
                Ok(_) => std::thread::sleep(slice.elapsed().min(MAX_PAUSE)),
                Err(e) => {
                    tracing::error!("Checking the rights properties of stored rows stopped: {e}");
                    return;
                }
            }
            if std::sync::Arc::strong_count(&db.kv) == 1 {
                return;
            }
        };
        if let Err(e) = std::thread::Builder::new()
            .name("row-rights".into())
            .spawn(run)
        {
            tracing::error!("Could not start checking the rights properties of rows: {e}");
        }
    }

    pub(super) fn row_rights_state(&self) -> AtomicResult<Option<State>> {
        let bytes = self.kv.get(Tree::PluginMeta, STATE_KEY)?;
        Ok(bytes.and_then(|bytes| serde_json::from_slice(&bytes).ok()))
    }

    fn save_row_rights_state(&self, state: &State) -> AtomicResult<()> {
        let bytes = serde_json::to_vec(state).map_err(|e| e.to_string())?;
        self.kv.insert(Tree::PluginMeta, STATE_KEY, &bytes)
    }

    fn may_hold_derived_rights(&self) -> bool {
        let prefix = crate::identifiers::ATOMIC_LENS_PREFIX;
        crate::sync::tombstones::any_with_prefix(self, prefix)
            || self
                .kv
                .scan_prefix(Tree::Resources, prefix.as_bytes())
                .any(|row| {
                    // Could not look, so it may.
                    let Ok((_, row)) = row else { return true };
                    let Ok(lens) = decode_propvals(&row) else {
                        return false;
                    };
                    [urls::LENS_FROM, urls::LENS_TO].iter().any(|end| {
                        lens.get(*end).is_some_and(|prop| {
                            let prop = crate::identifiers::canonicalize_scheme(&prop.to_string());
                            NOT_DERIVABLE.contains(&prop.as_str())
                        })
                    })
                })
    }

    async fn refresh_and_count(&self, key: String, state: &mut State) {
        // A document that makes the decoder panic is one failed row, not the
        // end of the pass.
        let result = std::panic::AssertUnwindSafe(self.refresh_row_rights(&key))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| Err("decoding it panicked".into()));
        match result {
            Ok(true) => state.refreshed += 1,
            Ok(false) => {}
            Err(e) => {
                tracing::warn!(subject = %key, error = %e, "Could not check the rights properties of a row");
                // A row that is tried again was counted before.
                if !state.done {
                    state.failed += 1;
                }
                if state.retry.len() < MAX_RETRY {
                    state.retry.push(key);
                }
            }
        }
    }

    /// Take the [`NOT_DERIVABLE`] properties that the document lacks out of
    /// the row stored under `key`. Returns whether there were any.
    async fn refresh_row_rights(&self, key: &str) -> AtomicResult<bool> {
        // The subject is what the indexes and the locks name the row by. An
        // old key can read as another spelling, so the row itself is read and
        // written by `key`.
        let subject = Subject::from_raw(key, self.get_base_domain().as_deref());
        let id = subject.pure_id();
        let _guard = self.subject_locks.lock(&id).await;

        let Some(row) = self.kv.get(Tree::Resources, key.as_bytes())? else {
            return Ok(false);
        };
        let mut row = decode_propvals(&row)?;
        if !NOT_DERIVABLE.iter().any(|prop| row.contains_key(*prop)) {
            return Ok(false);
        }
        // Without a document the row is all there is.
        let Some(snapshot) = self.kv.get(Tree::LoroSnapshots, key.as_bytes())? else {
            return Ok(false);
        };
        let mut document = Resource::from_loro_snapshot(&id, snapshot, None, None, None)?;
        let stale: Vec<&str> = NOT_DERIVABLE
            .into_iter()
            .filter(|prop| row.contains_key(*prop) && document.get(prop).is_err())
            .collect();
        if stale.is_empty() {
            return Ok(false);
        }

        let old = Resource::from_propvals(row.clone(), subject.clone());
        row.retain(|prop, _| !stale.contains(&prop.as_str()));
        let mut transaction = Transaction::new();
        transaction.push(Operation {
            tree: Tree::Resources,
            method: Method::Insert,
            key: key.as_bytes().to_vec(),
            val: Some(encode_propvals(&row)?),
        });
        // When the subject has a row of its own, the index entries are of that
        // one.
        if key == id || !self.kv.contains_key(Tree::Resources, id.as_bytes())? {
            let new = Resource::from_propvals(row, subject);
            for atom in old.to_atoms() {
                self.remove_atom_from_index(&atom, &old, &mut transaction)?;
            }
            for atom in new.to_atoms() {
                self.add_atom_to_index(&atom, &new, &mut transaction)?;
            }
            document.apply_lenses(&self.lenses());
            crate::search::index_resource(self, &document, &mut transaction)?;
        }
        self.apply_transaction(&mut transaction)?;
        for property in stale {
            tracing::info!(subject = %key, property, "Removed a property the document does not have from a row");
        }
        Ok(true)
    }
}
