//! RedbStore: KvStore backed by redb — works natively and in WASM.
//! Uses InMemoryBackend by default. Can be swapped to OPFS backend for persistence.

use std::collections::{BTreeMap, HashMap};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use redb::{
    backends::InMemoryBackend, Database, ReadableDatabase, ReadableTable, ReadableTableMetadata,
    TableDefinition,
};

use crate::errors::{AtomicError, AtomicResult};

use super::{
    kv_store::{KeyReader, KvIter, KvPair, KvStore, ValueReader, WriteFailure},
    trees::{Method, Operation, Tree},
};

/// redb table definition: all our trees are `&[u8] -> &[u8]`, named after
/// [`Tree::name`] so redb and sled can never disagree on a tree's version.
fn table_def(tree: Tree) -> TableDefinition<'static, &'static [u8], &'static [u8]> {
    TableDefinition::new(tree.name())
}

/// Tables redb used to open under names that had drifted from `Tree::name`.
/// The query-members and watched-query layouts moved to v6 and v5 while
/// redb kept writing both into their v3 tables, so a store from before
/// this fix can hold rows in an older key layout. Both are caches that
/// rebuild on the next query, so dropping them is safe.
///
/// The search layout moved to v2 (document ids in the postings, no separate
/// token list); the v1 tables are rebuilt into it and only take up room.
const STALE_TABLES: [&str; 6] = [
    "members_index_v3",
    "watched_queries_v3",
    "search_postings_v1",
    "search_docs_v1",
    "search_doc_tokens_v1",
    "search_trigrams_v1",
];

fn create_all_tables(tx: &redb::WriteTransaction) {
    for tree in Tree::ALL {
        let _ = tx.open_table(table_def(tree));
    }
    for name in STALE_TABLES {
        let _ = tx.delete_table(TableDefinition::<&[u8], &[u8]>::new(name));
    }
}

/// Closes the database when dropped, without the panic redb's own `drop`
/// raises when an earlier panic poisoned its state. Whoever drops a broken
/// store is on the way to reporting why.
struct OpenDatabase(Option<Database>);

impl std::ops::Deref for OpenDatabase {
    type Target = Database;
    fn deref(&self) -> &Database {
        self.0.as_ref().expect("only `drop` takes the database")
    }
}

impl Drop for OpenDatabase {
    fn drop(&mut self) {
        let db = self.0.take();
        let _ = catch_unwind(AssertUnwindSafe(|| drop(db)));
    }
}

/// A KvStore backed by redb.
/// Supports InMemoryBackend (default) or OPFS backend (WASM persistent).
/// Thread-safe via redb's internal locking (MVCC).
pub struct RedbStore {
    db: OpenDatabase,
    /// When Some, operations are buffered instead of committed immediately.
    /// Reads consult the buffer first (read-your-writes within a batch).
    /// Call `commit_batch()` to flush all buffered ops in a single transaction.
    batch_buffer: std::sync::Mutex<Option<BatchBuffer>>,
    /// Set by every `Durability::None` commit, cleared by `flush`. Lets the
    /// durable-flush tick skip the fsync (and the sentinel write) when nothing
    /// changed, which is most ticks on an idle node or a phone in a pocket.
    dirty: Arc<AtomicBool>,
    /// Serializes `flush`, so a second caller waits for the first one's
    /// durable commit instead of seeing a cleared `dirty` and returning early.
    flush_lock: std::sync::Mutex<()>,
    /// Held for each write transaction until its outcome is recorded, so the
    /// writer behind a failed one never sees redb refuse without the cause.
    /// redb runs one write transaction at a time anyway.
    write_lock: std::sync::Mutex<()>,
    write_failure: OnceLock<WriteFailure>,
    /// Keeps this process from opening the file a second time while `db`
    /// has it (see `recovery::OpenFileGuard`). Declared last so it is
    /// released after the database closes.
    #[cfg(not(target_arch = "wasm32"))]
    _open_guard: Option<super::recovery::OpenFileGuard>,
}

/// Keep the final value of each key for both read-your-writes and commit.
type PendingTree = BTreeMap<Vec<u8>, Option<Vec<u8>>>;

#[derive(Default)]
struct BatchBuffer {
    trees: HashMap<Tree, PendingTree>,
}

impl BatchBuffer {
    fn push(&mut self, op: &Operation) {
        let value = match op.method {
            Method::Insert => Some(op.val.clone().unwrap_or_default()),
            Method::Delete => None,
        };
        self.trees
            .entry(op.tree)
            .or_default()
            .insert(op.key.clone(), value);
    }

    fn get(&self, tree: &Tree, key: &[u8]) -> Option<Option<Vec<u8>>> {
        self.trees.get(tree)?.get(key).cloned()
    }
}

/// Open a redb file, run `Database::compact()`, close. Returns
/// `(size_before, size_after, did_compact)`. Designed for the
/// admin-triggered `atomic-server compact` CLI subcommand — the
/// caller MUST guarantee no atomic-server process is running against
/// the same file (redb takes an exclusive lock).
///
/// Compaction itself is `O(file size)` and intentionally slow; for a
/// multi-GB store expect several minutes. The win is that subsequent
/// boots `fsync` a much smaller file, which on macOS is the dominant
/// cost of `Database::create` (see redb's `begin_writable()`).
#[cfg(all(feature = "db", not(target_arch = "wasm32")))]
pub fn compact_file(path: &std::path::Path) -> AtomicResult<(u64, u64, bool)> {
    let size_before = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let mut db = redb::Database::create(path)
        .map_err(|e| format!("Failed to open redb at {}: {e}", path.display()))?;
    let did_compact = super::compaction::compact_database(&mut db)?;
    drop(db);
    let size_after = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    Ok((size_before, size_after, did_compact))
}

impl RedbStore {
    /// Create a RedbStore backed by a file on disk. No startup compaction;
    /// see `new_file_with_policy` for the path `Db::init_redb_file` takes.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn new_file(path: &std::path::Path) -> AtomicResult<Self> {
        Self::new_file_with_policy(path, &super::compaction::CompactionPolicy::disabled())
            .map(|(store, _)| store)
    }

    /// Open (or create) the file, log its size and open duration, and run
    /// the startup compaction `policy` on it before any table is touched.
    /// The second value says whether a compaction ran; a failure there is a
    /// `Skip::Failed`, never an error, so a store that cannot be compacted
    /// still opens.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn new_file_with_policy(
        path: &std::path::Path,
        policy: &super::compaction::CompactionPolicy,
    ) -> AtomicResult<(
        Self,
        Result<super::compaction::CompactionRecord, super::compaction::Skip>,
    )> {
        Self::new_file_with_options(path, policy, None)
    }

    /// [`Self::new_file`] with redb's read cache at `cache_bytes` instead of
    /// its 1 GiB default (for a phone). No startup compaction.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn new_file_with_cache(path: &std::path::Path, cache_bytes: usize) -> AtomicResult<Self> {
        Self::new_file_with_options(
            path,
            &super::compaction::CompactionPolicy::disabled(),
            Some(cache_bytes),
        )
        .map(|(store, _)| store)
    }

    /// [`Self::new_file_with_policy`], with the read cache at `cache_bytes`
    /// (redb's default when `None`).
    #[cfg(not(target_arch = "wasm32"))]
    pub fn new_file_with_options(
        path: &std::path::Path,
        policy: &super::compaction::CompactionPolicy,
        cache_bytes: Option<usize>,
    ) -> AtomicResult<(
        Self,
        Result<super::compaction::CompactionRecord, super::compaction::Skip>,
    )> {
        Self::new_file_with_key(path, policy, cache_bytes, None)
    }

    /// [`Self::new_file_with_options`], encrypted at rest when `key` is set
    /// (see [`super::encrypted_backend::EncryptedBackend`]). A missing or
    /// empty file is created encrypted; an existing one must be encrypted
    /// and match `key`, so a plaintext file is never silently overwritten or
    /// read as ciphertext. Startup compaction is skipped for an encrypted
    /// file: its physical layout is not redb's, so the measurements and the
    /// size thresholds do not apply.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn new_file_with_key(
        path: &std::path::Path,
        policy: &super::compaction::CompactionPolicy,
        cache_bytes: Option<usize>,
        key: Option<&[u8; 32]>,
    ) -> AtomicResult<(
        Self,
        Result<super::compaction::CompactionRecord, super::compaction::Skip>,
    )> {
        // `Database::create` with defaults uses a 1 GiB cache and the
        // slow full-scan repair path on any unclean shutdown. On a
        // multi-GB store that's 40+ seconds added to every boot
        // (see redb issue #1055). The Builder lets us drop the cache
        // to fit-for-purpose; per-transaction `set_quick_repair(true)`
        // below persists the allocator state on every commit so the
        // next open is "almost instant" (redb's `set_quick_repair` docs
        // describe the mechanism).
        let open_guard = super::recovery::OpenFileGuard::acquire(path)?;
        let t = std::time::Instant::now();
        // A damaged file makes redb panic; this says so in an error instead.
        let mut db = match key {
            None => super::recovery::create_database_with_cache(path, cache_bytes)?,
            Some(key) => super::recovery::create_encrypted_database(path, cache_bytes, key)?,
        };
        let open_duration = t.elapsed();
        tracing::info!(
            "RedbStore::new_file: Database::create in {:?}",
            open_duration
        );

        // On the handle we already hold: the file lock is taken once, and
        // a bloated store is not opened a second time just to measure it.
        let compaction = if key.is_some() {
            Err(super::compaction::Skip::Disabled)
        } else {
            super::compaction::run_startup_policy(&mut db, path, open_duration, policy)
        };

        // Create all tables upfront
        let t = std::time::Instant::now();
        {
            let mut tx = db
                .begin_write()
                .map_err(|e| format!("Failed to begin write tx: {e}"))?;
            // 2-phase commit persists redb's allocator state alongside
            // each transaction. Without it, an unclean shutdown (SIGKILL,
            // crash, power loss) forces a full file scan + repair on next
            // open — measured at 44s on a 3.6 GiB store, all of it spent
            // in `Database::create` before the actor system even starts.
            // With 2PC the next open loads the allocator state and skips
            // the repair entirely. Trade-off: each write pays one extra
            // fsync; on a server doing a handful of commits/sec that's
            // imperceptible, and the boot-time win is dramatic.
            tx.set_quick_repair(true);
            create_all_tables(&tx);
            tx.commit()
                .map_err(|e| format!("Failed to commit initial tables: {e}"))?;
        }
        tracing::info!("RedbStore::new_file: table-create tx in {:?}", t.elapsed());

        Ok((
            RedbStore {
                _open_guard: Some(open_guard),
                ..Self::from_database(db)
            },
            compaction,
        ))
    }

    /// Create a new in-memory RedbStore.
    pub fn new_memory() -> AtomicResult<Self> {
        let backend = InMemoryBackend::new();
        let db = Database::builder()
            .create_with_backend(backend)
            .map_err(|e| format!("Failed to create redb: {e}"))?;

        // Create all tables upfront so reads don't fail on missing tables
        {
            let mut tx = db
                .begin_write()
                .map_err(|e| format!("Failed to begin write tx: {e}"))?;
            tx.set_quick_repair(true);
            create_all_tables(&tx);
            tx.commit()
                .map_err(|e| format!("Failed to commit initial tables: {e}"))?;
        }

        Ok(Self::from_database(db))
    }

    fn from_database(db: Database) -> Self {
        RedbStore {
            db: OpenDatabase(Some(db)),
            batch_buffer: std::sync::Mutex::new(None),
            dirty: Arc::new(AtomicBool::new(false)),
            flush_lock: std::sync::Mutex::new(()),
            write_lock: std::sync::Mutex::new(()),
            write_failure: OnceLock::new(),
            #[cfg(not(target_arch = "wasm32"))]
            _open_guard: None,
        }
    }

    /// Create a RedbStore held in memory, seeded from `bytes` (a previous
    /// [`super::snapshot_backend::SnapshotBackend`] export), for hosts that
    /// cannot use OPFS sync access handles (the main thread). Persist through
    /// the returned handle. With `encryption_key` the exported bytes are
    /// ciphertext, as in [`Self::new_opfs`].
    pub fn new_snapshot(
        bytes: Option<Vec<u8>>,
        encryption_key: Option<&[u8; 32]>,
    ) -> AtomicResult<(Self, super::snapshot_backend::SnapshotBackend)> {
        let handle = super::snapshot_backend::SnapshotBackend::new(bytes.as_deref())
            .map_err(|e| format!("Failed to load snapshot: {e}"))?;
        let builder = Database::builder();
        let db = match encryption_key {
            Some(key) => {
                let enc = super::encrypted_backend::EncryptedBackend::new(handle.clone(), key)
                    .map_err(|e| format!("Failed to open encrypted snapshot: {e}"))?;
                builder.create_with_backend(enc)
            }
            None => builder.create_with_backend(handle.clone()),
        }
        .map_err(|e| format!("Failed to create redb from snapshot: {e}"))?;

        {
            let mut tx = db
                .begin_write()
                .map_err(|e| format!("Failed to begin write tx: {e}"))?;
            tx.set_quick_repair(true);
            create_all_tables(&tx);
            tx.commit()
                .map_err(|e| format!("Failed to commit initial tables: {e}"))?;
        }

        Ok((Self::from_database(db), handle))
    }

    /// Create a RedbStore backed by OPFS for persistent storage in WASM Workers.
    /// The file is created/opened in the Origin Private File System.
    ///
    /// With `encryption_key` set, all data is encrypted at rest via
    /// [`super::encrypted_backend::EncryptedBackend`]. Opening an encrypted
    /// file without the key (or with the wrong one) fails instead of exposing
    /// or corrupting data, as does opening a plaintext file with a key.
    #[cfg(target_arch = "wasm32")]
    pub async fn new_opfs(filename: &str, encryption_key: Option<&[u8; 32]>) -> AtomicResult<Self> {
        let backend = super::opfs_backend::OpfsBackend::open(filename)
            .await
            .map_err(|e| format!("Failed to open OPFS backend: {:?}", e))?;

        let db = match encryption_key {
            Some(key) => {
                let encrypted = super::encrypted_backend::EncryptedBackend::new(backend, key)
                    .map_err(|e| format!("Failed to open encrypted OPFS backend: {e}"))?;
                Database::builder()
                    .create_with_backend(encrypted)
                    .map_err(|e| format!("Failed to create encrypted redb with OPFS: {e}"))?
            }
            None => Database::builder()
                .create_with_backend(backend)
                .map_err(|e| format!("Failed to create redb with OPFS: {e}"))?,
        };

        // Create all tables upfront
        {
            let mut tx = db
                .begin_write()
                .map_err(|e| format!("Failed to begin write tx: {e}"))?;
            tx.set_quick_repair(true);
            create_all_tables(&tx);
            tx.commit()
                .map_err(|e| format!("Failed to commit initial tables: {e}"))?;
        }

        Ok(Self::from_database(db))
    }

    fn write_batch(&self, operations: &[Operation], durable: bool) -> AtomicResult<()> {
        if operations.is_empty() {
            return Ok(());
        }

        // If in batch mode, buffer the operations instead of committing
        {
            let mut buf = self.batch_buffer.lock().unwrap();
            if let Some(buffer) = buf.as_mut() {
                if durable {
                    return Err("cannot commit a durable write during a buffered batch".into());
                }
                for op in operations {
                    buffer.push(op);
                }
                return Ok(());
            }
        }

        self.write("batch", durable, |tx| {
            // Index updates interleave writes to the same few trees. Keep
            // their handles until commit without reordering any operations.
            use std::collections::hash_map::Entry;
            let mut tables = HashMap::new();
            for op in operations {
                let table = match tables.entry(op.tree) {
                    Entry::Occupied(entry) => entry.into_mut(),
                    Entry::Vacant(entry) => entry.insert(tx.open_table(table_def(op.tree))?),
                };
                match op.method {
                    Method::Insert => {
                        table.insert(op.key.as_slice(), op.val.as_deref().unwrap_or(b""))?;
                    }
                    Method::Delete => {
                        table.remove(op.key.as_slice())?;
                    }
                }
            }
            Ok(())
        })
    }

    /// Run `body` in a write transaction and commit it. `durable` waits for
    /// the disk; otherwise the next `flush` makes the commit durable.
    ///
    /// Every write goes through here so that the store notices when redb is
    /// done for. After an I/O error (`PreviousIo`), or an error or panic part
    /// way through a commit (`Corrupted`, "Allocator state was discarded"),
    /// `begin_write` fails until the file is opened again; after some panics
    /// it panics itself, on a poisoned lock. Any other error, and a panic
    /// outside a commit, leaves the store usable. So after a failure this asks
    /// redb with an empty transaction, and records the failure when it
    /// refuses. A panic in redb becomes an error.
    fn write(
        &self,
        what: &str,
        durable: bool,
        body: impl FnOnce(&redb::WriteTransaction) -> Result<(), redb::Error>,
    ) -> AtomicResult<()> {
        let _guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(failure) = self.write_failure.get() {
            return Err(format!("redb {what}: {}", failure.reason).into());
        }
        let run = || -> Result<(), redb::Error> {
            let mut tx = self.db.begin_write()?;
            if durable {
                // Immediate durability is the default. Also persist allocator
                // state for quick recovery after the app is killed.
                tx.set_quick_repair(true);
            } else {
                tx.set_durability(redb::Durability::None)?;
            }
            body(&tx)?;
            Ok(tx.commit()?)
        };
        let failure = match catch_unwind(AssertUnwindSafe(run)) {
            Ok(Ok(())) => {
                if !durable {
                    self.dirty.store(true, Ordering::SeqCst);
                }
                return Ok(());
            }
            Ok(Err(e)) => WriteFailure {
                reason: e.to_string(),
                disk_full: matches!(&e, redb::Error::Io(io) if matches!(
                    io.kind(),
                    std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
                )),
            },
            Err(panic) => WriteFailure {
                reason: format!("panic: {}", panic_message(&panic)),
                disk_full: false,
            },
        };
        let error = format!("redb {what}: {}", failure.reason);
        let usable = catch_unwind(AssertUnwindSafe(|| self.db.begin_write().is_ok()));
        if !usable.unwrap_or(false) {
            let _ = self.write_failure.set(failure);
        }
        Err(error.into())
    }

    /// A failed read can be the I/O error after which redb refuses everything.
    /// Marking the store dirty makes the next flush find out.
    fn read_error(&self, what: &str, e: impl std::fmt::Display) -> AtomicError {
        self.dirty.store(true, Ordering::SeqCst);
        format!("redb {what}: {e}").into()
    }
}

pub fn panic_message(panic: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = panic.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = panic.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_string()
    }
}

type BytesTable = redb::ReadOnlyTable<&'static [u8], &'static [u8]>;
type BytesRange = redb::Range<'static, &'static [u8], &'static [u8]>;

/// Compute the exclusive upper bound for a prefix scan.
fn prefix_upper_bound(prefix: &[u8]) -> Option<Vec<u8>> {
    let mut end = prefix.to_vec();

    while let Some(last) = end.last_mut() {
        if *last < 0xff {
            *last += 1;

            return Some(end);
        }

        end.pop();
    }

    None
}

impl RedbStore {
    /// The table owns a guard keeping its read transaction alive.
    fn read_table(&self, tree: Tree) -> AtomicResult<BytesTable> {
        let tx = self
            .db
            .begin_read()
            .map_err(|e| self.read_error("read tx", e))?;
        tx.open_table(table_def(tree))
            .map_err(|e| self.read_error("open table", e))
    }

    /// The rows a scan covers, collected so they outlive the read transaction.
    /// Stops at the first row that cannot be read: redb repeats that error
    /// forever, and a list without the row would look complete.
    fn rows(
        &self,
        tree: Tree,
        scan: impl FnOnce(&BytesTable) -> Result<BytesRange, redb::StorageError>,
    ) -> AtomicResult<Vec<KvPair>> {
        let table = self.read_table(tree)?;
        let collect = || -> Result<Vec<KvPair>, redb::StorageError> {
            scan(&table)?
                .map(|row| row.map(|(k, v)| (k.value().to_vec(), v.value().to_vec())))
                .collect()
        };
        collect().map_err(|e| {
            // Logged here because some callers cannot report an error.
            tracing::error!("Could not read {tree} from the database: {e}");
            self.read_error("scan", e)
        })
    }

    /// Rows in `bounds`, read from one read transaction as the iterator is
    /// consumed. Like [Self::rows], this sees committed data only (not a
    /// pending batch) and ends with an error at the first row that cannot be
    /// read.
    fn lazy_rows(
        &self,
        tree: Tree,
        bounds: impl std::ops::RangeBounds<Vec<u8>>,
        reverse: bool,
    ) -> KvIter {
        let start = bounds.start_bound().map(Vec::as_slice);
        let end = bounds.end_bound().map(Vec::as_slice);
        // The range owns its transaction, so it outlives the table.
        let range = self.read_table(tree).and_then(|table| {
            table
                .range::<&[u8]>((start, end))
                .map_err(|e| self.read_error("range", e))
        });
        let mut range = match range {
            Ok(range) => range,
            Err(e) => return Box::new(std::iter::once(Err(e))),
        };
        let dirty = self.dirty.clone();
        let mut failed = false;
        Box::new(std::iter::from_fn(move || {
            if failed {
                return None;
            }
            let row = if reverse {
                range.next_back()
            } else {
                range.next()
            }?;
            Some(match row {
                Ok((k, v)) => Ok((k.value().to_vec(), v.value().to_vec())),
                Err(e) => {
                    failed = true;
                    // Logged here because some callers cannot report an error.
                    tracing::error!("Could not read {tree} from the database: {e}");
                    // The same as `read_error`: the next flush finds out.
                    dirty.store(true, Ordering::SeqCst);
                    Err(format!("redb scan: {e}").into())
                }
            })
        }))
    }
}

fn into_kv_iter(rows: AtomicResult<Vec<KvPair>>) -> KvIter {
    match rows {
        Ok(rows) => Box::new(rows.into_iter().map(Ok)),
        Err(e) => Box::new(std::iter::once(Err(e))),
    }
}

impl KvStore for RedbStore {
    fn get(&self, tree: Tree, key: &[u8]) -> AtomicResult<Option<Vec<u8>>> {
        // Read-your-writes: check the batch buffer first
        {
            let buf = self.batch_buffer.lock().unwrap();
            if let Some(buffer) = buf.as_ref() {
                if let Some(val) = buffer.get(&tree, key) {
                    return Ok(val);
                }
            }
        }
        let table = self.read_table(tree)?;
        let result = table.get(key).map_err(|e| self.read_error("get", e))?;
        Ok(result.map(|guard| guard.value().to_vec()))
    }

    fn value_reader(&self, tree: Tree) -> ValueReader<'_> {
        // A batch can change before it commits. Keep get's read-your-writes
        // behavior there, including buffered deletes.
        if self.batch_buffer.lock().unwrap().is_none() {
            if let Ok(table) = self.read_table(tree) {
                return Box::new(move |key| {
                    let row = table.get(key).map_err(|e| self.read_error("get", e))?;
                    Ok(row.map(|guard| guard.value().to_vec()))
                });
            }
        }
        Box::new(move |key| self.get(tree, key))
    }

    fn key_reader(&self, tree: Tree) -> KeyReader<'_> {
        // Like contains_key, this checks committed keys only.
        let Ok(table) = self.read_table(tree) else {
            return Box::new(move |key| self.contains_key(tree, key));
        };
        Box::new(move |key| {
            Ok(table
                .get(key)
                .map_err(|e| self.read_error("contains_key", e))?
                .is_some())
        })
    }

    fn insert(&self, tree: Tree, key: &[u8], val: &[u8]) -> AtomicResult<()> {
        self.apply_batch(&[Operation {
            tree,
            method: Method::Insert,
            key: key.to_vec(),
            val: Some(val.to_vec()),
        }])
    }

    fn remove(&self, tree: Tree, key: &[u8]) -> AtomicResult<()> {
        self.apply_batch(&[Operation {
            tree,
            method: Method::Delete,
            key: key.to_vec(),
            val: None,
        }])
    }

    fn contains_key(&self, tree: Tree, key: &[u8]) -> AtomicResult<bool> {
        let table = self.read_table(tree)?;
        let result = table
            .get(key)
            .map_err(|e| self.read_error("contains_key", e))?;

        Ok(result.is_some())
    }

    fn scan_prefix(&self, tree: Tree, prefix: &[u8]) -> KvIter {
        let rows = self.rows(tree, |table| match prefix_upper_bound(prefix) {
            Some(end) => table.range(prefix..end.as_slice()),
            None => table.range(prefix..),
        });
        into_kv_iter(rows)
    }

    fn range(&self, tree: Tree, start: Vec<u8>, end: Vec<u8>, reverse: bool) -> KvIter {
        let mut rows = self.rows(tree, |table| table.range(start.as_slice()..end.as_slice()));
        if let (true, Ok(rows)) = (reverse, &mut rows) {
            rows.reverse();
        }
        into_kv_iter(rows)
    }

    fn scan_prefix_lazy(&self, tree: Tree, prefix: &[u8]) -> KvIter {
        match prefix_upper_bound(prefix) {
            Some(end) => self.range_lazy(tree, prefix.to_vec(), end, false),
            None => self.lazy_rows(tree, prefix.to_vec().., false),
        }
    }

    fn range_lazy(&self, tree: Tree, start: Vec<u8>, end: Vec<u8>, reverse: bool) -> KvIter {
        self.lazy_rows(tree, start..end, reverse)
    }

    fn range_page(
        &self,
        tree: Tree,
        start: Vec<u8>,
        end: Vec<u8>,
        limit: usize,
    ) -> crate::errors::AtomicResult<Vec<KvPair>> {
        let table = self.read_table(tree)?;
        let rows = table
            .range(start.as_slice()..end.as_slice())
            .map_err(|e| self.read_error("range", e))?;
        rows.take(limit)
            .map(|row| {
                let (k, v) = row.map_err(|e| self.read_error("range entry", e))?;
                Ok((k.value().to_vec(), v.value().to_vec()))
            })
            .collect()
    }

    fn range_value_sizes(
        &self,
        tree: Tree,
        start: Vec<u8>,
        end: Vec<u8>,
        limit: usize,
    ) -> AtomicResult<Vec<(Vec<u8>, u64)>> {
        let table = self.read_table(tree)?;
        let rows = table
            .range(start.as_slice()..end.as_slice())
            .map_err(|e| self.read_error("range", e))?;
        rows.take(limit)
            .map(|row| {
                let (k, v) = row.map_err(|e| self.read_error("range entry", e))?;
                Ok((k.value().to_vec(), v.value().len() as u64))
            })
            .collect()
    }

    fn first_entry(&self, tree: Tree) -> AtomicResult<Option<KvPair>> {
        let table = self.read_table(tree)?;
        let first = table
            .first()
            .map_err(|e| self.read_error("first entry", e))?;
        Ok(first.map(|(key, value)| (key.value().to_vec(), value.value().to_vec())))
    }

    fn iter_tree(&self, tree: Tree) -> KvIter {
        into_kv_iter(self.rows(tree, |table| table.range::<&[u8]>(..)))
    }

    fn clear_tree(&self, tree: Tree) -> AtomicResult<()> {
        self.write("clear", true, |tx| {
            // redb doesn't have a clear() — we drain the table
            let mut table = tx.open_table(table_def(tree))?;
            let keys = table
                .iter()?
                .map(|row| Ok(row?.0.value().to_vec()))
                .collect::<Result<Vec<_>, redb::StorageError>>()?;

            for key in keys {
                table.remove(key.as_slice())?;
            }
            Ok(())
        })
    }

    fn apply_batch(&self, operations: &[Operation]) -> AtomicResult<()> {
        self.write_batch(operations, false)
    }

    fn apply_durable_batch(&self, operations: &[Operation]) -> AtomicResult<()> {
        self.write_batch(operations, true)
    }

    fn flush(&self) -> AtomicResult<()> {
        // Hold the lock for the whole flush, including the commit. A second
        // caller then waits for the first one's durable commit instead of
        // seeing `dirty == false` and acknowledging durability too early; once
        // it gets the lock it either finds nothing left to do or flushes again.
        let _guard = self.flush_lock.lock().unwrap_or_else(|e| e.into_inner());
        // Nothing committed since the last durable point: skip. A write that
        // lands between this swap and the commit below sets the flag again
        // and is picked up by the next flush.
        if !self.dirty.swap(false, Ordering::SeqCst) {
            return Ok(());
        }
        // The flag is already cleared, so any failure must put it back or the
        // next tick would skip the fsync. Never clear it unconditionally
        // afterwards: concurrent writes set it and must keep it.
        let result = self.flush_commit();
        if result.is_err() {
            self.dirty.store(true, Ordering::SeqCst);
        }
        result
    }

    fn write_failure(&self) -> Option<WriteFailure> {
        self.write_failure.get().cloned()
    }

    fn len(&self, tree: Tree) -> AtomicResult<usize> {
        let tx = self
            .db
            .begin_read()
            .map_err(|e| format!("redb read tx: {e}"))?;
        let table = tx
            .open_table(table_def(tree))
            .map_err(|e| format!("redb open table: {e}"))?;
        Ok(table.len().map_err(|e| format!("redb len: {e}"))? as usize)
    }

    fn begin_batch(&self) {
        let mut buf = self.batch_buffer.lock().unwrap();
        if buf.is_none() {
            *buf = Some(BatchBuffer::default());
        }
    }

    fn commit_batch(&self) -> AtomicResult<()> {
        let trees = {
            let mut buf = self.batch_buffer.lock().unwrap();
            buf.take().map(|b| b.trees).unwrap_or_default()
        };
        if trees.is_empty() {
            return Ok(());
        }
        // Bootstrap writes thousands of index keys. Open each table once and
        // apply its final values in key order in the same atomic transaction.
        self.write("commit batch", false, |tx| {
            for (tree, entries) in trees {
                let mut table = tx.open_table(table_def(tree))?;
                for (key, value) in entries {
                    match value {
                        Some(value) => {
                            table.insert(key.as_slice(), value.as_slice())?;
                        }
                        None => {
                            table.remove(key.as_slice())?;
                        }
                    }
                }
            }
            Ok(())
        })
    }
}

impl RedbStore {
    /// Per-commit writes use Durability::None (no fsync) for throughput.
    /// redb only persists those to disk once a *subsequent* Immediate
    /// commit lands, so this flush — a quick Immediate commit — is what
    /// actually makes recent commits durable. The server calls it on a
    /// periodic tick (see `serve.rs`), amortizing one fsync across many
    /// commits instead of paying one per commit. `set_quick_repair`
    /// persists redb's allocator state so an unclean shutdown still boots
    /// fast.
    fn flush_commit(&self) -> AtomicResult<()> {
        self.write("flush", true, |tx| {
            // Touch a sentinel key so the transaction is non-empty and redb
            // definitely writes (and, at Immediate durability, fsyncs) a new
            // commit point that persists all prior Durability::None commits.
            tx.open_table(table_def(Tree::DriveMapping))?
                .insert(b"__flush_sentinel__".as_slice(), b"".as_slice())?;
            Ok(())
        })
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use redb::TableHandle;

    fn temp_path(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "atomic-redb-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("atomic.redb")
    }

    #[test]
    fn interleaved_writes_keep_operation_order_per_table() {
        let op = |tree, method, value: Option<&[u8]>| Operation {
            tree,
            method,
            key: b"shared".to_vec(),
            val: value.map(Vec::from),
        };
        let operations = [
            op(Tree::Resources, Method::Insert, Some(b"first")),
            op(Tree::PluginMeta, Method::Insert, Some(b"other")),
            op(Tree::Resources, Method::Delete, None),
            op(Tree::PluginMeta, Method::Delete, None),
            op(Tree::Resources, Method::Insert, Some(b"last")),
        ];
        for durable in [false, true] {
            let store = RedbStore::new_memory().unwrap();
            store.write_batch(&operations, durable).unwrap();
            assert_eq!(
                store.get(Tree::Resources, b"shared").unwrap(),
                Some(b"last".to_vec())
            );
            assert_eq!(store.get(Tree::PluginMeta, b"shared").unwrap(), None);
        }
    }

    #[test]
    fn buffered_writes_preserve_final_values_per_tree() {
        let store = RedbStore::new_memory().unwrap();
        store.insert(Tree::Resources, b"gone", b"existing").unwrap();
        store.begin_batch();
        store
            .insert(Tree::Resources, b"shared", b"original")
            .unwrap();
        store
            .insert(Tree::PluginMeta, b"shared", b"other tree")
            .unwrap();
        store.remove(Tree::Resources, b"shared").unwrap();
        store
            .insert(Tree::Resources, b"shared", b"replacement")
            .unwrap();
        store.remove(Tree::Resources, b"gone").unwrap();
        store
            .apply_batch(&[Operation {
                tree: Tree::PluginMeta,
                method: Method::Insert,
                key: b"empty".to_vec(),
                val: None,
            }])
            .unwrap();

        let check = || {
            assert_eq!(
                store.get(Tree::Resources, b"shared").unwrap(),
                Some(b"replacement".to_vec())
            );
            assert_eq!(
                store.get(Tree::PluginMeta, b"shared").unwrap(),
                Some(b"other tree".to_vec())
            );
            assert_eq!(store.get(Tree::Resources, b"gone").unwrap(), None);
            assert_eq!(store.get(Tree::PluginMeta, b"empty").unwrap(), Some(vec![]));
        };
        check();
        store.commit_batch().unwrap();
        check();
    }

    /// A store opened with a small read cache (the phone's) stores and
    /// reads like any other, also after a reopen.
    #[test]
    fn new_file_with_cache_opens_a_working_store() {
        let path = temp_path("small-cache");
        {
            let store = RedbStore::new_file_with_cache(&path, 1 << 20).unwrap();
            for k in 0..40u8 {
                store
                    .insert(Tree::PluginMeta, &[k], &vec![k; 200_000])
                    .unwrap();
            }
        }
        let store = RedbStore::new_file_with_cache(&path, 1 << 20).unwrap();
        for k in 0..40u8 {
            let v = store.get(Tree::PluginMeta, &[k]).unwrap().unwrap();
            assert!(v.len() == 200_000 && v.iter().all(|b| *b == k));
        }
    }

    /// A store written before redb's table names followed `Tree::name`
    /// kept query members and watched queries in `*_v3` tables, possibly in
    /// an older key layout. Opening it must switch to the current tables and
    /// drop the old ones rather than read their rows.
    #[test]
    fn opening_drops_tables_from_drifted_names() {
        let path = temp_path("stale-tables");
        {
            let db = Database::create(&path).unwrap();
            let tx = db.begin_write().unwrap();
            for name in STALE_TABLES {
                let mut table = tx
                    .open_table(TableDefinition::<&[u8], &[u8]>::new(name))
                    .unwrap();
                table
                    .insert(b"old-layout".as_slice(), b"".as_slice())
                    .unwrap();
            }
            tx.commit().unwrap();
        }

        let store = RedbStore::new_file(&path).unwrap();
        assert_eq!(store.get(Tree::QueryMembers, b"old-layout").unwrap(), None);
        assert_eq!(
            store.get(Tree::WatchedQueries, b"old-layout").unwrap(),
            None
        );

        let tx = store.db.begin_read().unwrap();
        let names: Vec<String> = tx
            .list_tables()
            .unwrap()
            .map(|t| t.name().to_string())
            .collect();
        for name in STALE_TABLES {
            assert!(!names.iter().any(|n| n == name), "{name} should be gone");
        }
        for tree in Tree::ALL {
            assert!(names.iter().any(|n| n == tree.name()), "{tree} missing");
        }
    }

    const ABORT_CHILD_ENV: &str = "ATOMIC_REDB_ABORT_CHILD_PATH";
    const ABORT_TEST_NAME: &str =
        "db::redb_store::tests::unflushed_writes_are_lost_on_abort_and_flushed_ones_survive";

    /// Per-commit writes are `Durability::None`; only `flush` makes them
    /// survive an unclean exit. A clean `drop` closes redb durably, so the
    /// loss only shows when the process dies mid-flight: the Android app
    /// kill that motivated the library-owned flush tick. This test re-runs
    /// itself as a child that writes one flushed and one unflushed key, then
    /// aborts (no destructors), and checks what the parent can read back.
    #[test]
    fn unflushed_writes_are_lost_on_abort_and_flushed_ones_survive() {
        if let Ok(path) = std::env::var(ABORT_CHILD_ENV) {
            let store = RedbStore::new_file(std::path::Path::new(&path)).unwrap();
            store.insert(Tree::PluginMeta, b"kept", b"1").unwrap();
            assert!(store.dirty.load(Ordering::SeqCst));
            store.flush().unwrap();
            assert!(!store.dirty.load(Ordering::SeqCst));
            store.insert(Tree::PluginMeta, b"lost", b"1").unwrap();
            std::process::abort();
        }

        let path = temp_path("abort");
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                ABORT_TEST_NAME,
                "--nocapture",
                "--test-threads=1",
            ])
            .env(ABORT_CHILD_ENV, &path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(!status.success(), "the child must abort, not exit cleanly");

        let store = RedbStore::new_file(&path).unwrap();
        assert_eq!(
            store.get(Tree::PluginMeta, b"kept").unwrap(),
            Some(b"1".to_vec()),
            "a flushed write must survive an abort"
        );
        assert_eq!(
            store.get(Tree::PluginMeta, b"lost").unwrap(),
            None,
            "a Durability::None commit must not survive an abort without flush"
        );
        drop(store);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    /// A file backend without redb's `flock`, standing in for a platform
    /// where the lock does not keep a second handle out.
    #[derive(Debug)]
    struct UnlockedFile(std::fs::File);

    impl redb::StorageBackend for UnlockedFile {
        fn len(&self) -> Result<u64, std::io::Error> {
            Ok(self.0.metadata()?.len())
        }
        fn read(&self, offset: u64, out: &mut [u8]) -> Result<(), std::io::Error> {
            std::os::unix::fs::FileExt::read_exact_at(&self.0, out, offset)
        }
        fn set_len(&self, len: u64) -> Result<(), std::io::Error> {
            self.0.set_len(len)
        }
        fn sync_data(&self) -> Result<(), std::io::Error> {
            self.0.sync_data()
        }
        fn write(&self, offset: u64, data: &[u8]) -> Result<(), std::io::Error> {
            std::os::unix::fs::FileExt::write_all_at(&self.0, data, offset)
        }
    }

    fn unlocked(path: &std::path::Path) -> Database {
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)
            .unwrap();
        Database::builder()
            .create_with_backend(UnlockedFile(file))
            .unwrap()
    }

    /// The store lost on Android: a second handle on a file that is still
    /// open. Dropping it trims the file to what that handle thinks is free,
    /// which cuts off what the first handle wrote and still uses. (redb 4.1
    /// then left a header describing more file than there is.)
    #[test]
    fn a_second_handle_on_an_open_file_cuts_off_the_first_ones_data() {
        let path = temp_path("second-handle");
        let first = unlocked(&path);
        let mut tx = first.begin_write().unwrap();
        // Unflushed app writes: the file has grown, its header not yet.
        tx.set_durability(redb::Durability::None).unwrap();
        {
            let mut t = tx
                .open_table(TableDefinition::<u32, &[u8]>::new("t"))
                .unwrap();
            for k in 0..200 {
                t.insert(k, vec![1u8; 20_000].as_slice()).unwrap();
            }
        }
        tx.commit().unwrap();
        let len = || std::fs::metadata(&path).unwrap().len();
        let before = len();
        drop(unlocked(&path));
        assert!(len() < before / 10, "{} of {before} bytes left", len());
        std::mem::forget(first);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    /// What keeps the second handle above from happening: one process opens
    /// a store file once, whether or not the platform has file locks.
    #[test]
    fn a_store_file_is_opened_once_per_process() {
        let path = temp_path("once");
        let store = RedbStore::new_file(&path).unwrap();
        let Err(err) = RedbStore::new_file(&path) else {
            panic!("a second open must be refused");
        };
        assert!(err.to_string().contains("already open"), "{err}");
        assert!(!crate::db::recovery::is_damaged_store_error(
            &err.to_string()
        ));
        drop(store);
        RedbStore::new_file(&path).expect("closed stores open again");
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    const KILL_LOOP_CHILD_ENV: &str = "ATOMIC_REDB_KILL_LOOP_CHILD_PATH";
    const KILL_LOOP_TEST_NAME: &str = "db::redb_store::tests::store_opens_after_repeated_sigkill";

    /// The app's write pattern, killed with SIGKILL at random moments, again
    /// and again on the same file: `Durability::None` commits of values from
    /// a few bytes to a few hundred kB (the file grows), bursts of deletes
    /// (the file shrinks at the next durable commit) and the 100 ms durable
    /// flush tick. After every kill the store must open. `ATOMIC_KILL_LOOP_N`
    /// sets the number of kills (default 30).
    #[test]
    #[ignore = "kill-loop stress test, several seconds; run with --ignored"]
    fn store_opens_after_repeated_sigkill() {
        use rand::Rng;
        if let Ok(path) = std::env::var(KILL_LOOP_CHILD_ENV) {
            let path = std::path::PathBuf::from(path);
            let (store, _) = RedbStore::new_file_with_policy(
                &path,
                &crate::db::compaction::CompactionPolicy::default(),
            )
            .unwrap();
            let store: Arc<dyn KvStore> = Arc::new(store);
            let flusher = Arc::downgrade(&store);
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_millis(100));
                let Some(kv) = flusher.upgrade() else { break };
                kv.flush().unwrap();
            });
            let mut rng = rand::thread_rng();
            loop {
                if rng.gen_ratio(1, 40) {
                    for k in 0..400u32 {
                        store.remove(Tree::PluginMeta, &k.to_be_bytes()).unwrap();
                    }
                } else {
                    let k: u32 = rng.gen_range(0..400);
                    let len = if rng.gen_ratio(1, 10) {
                        rng.gen_range(10_000..300_000)
                    } else {
                        rng.gen_range(10..2_000)
                    };
                    store
                        .insert(Tree::PluginMeta, &k.to_be_bytes(), &vec![k as u8; len])
                        .unwrap();
                }
            }
        }

        let kills: usize = std::env::var("ATOMIC_KILL_LOOP_N")
            .ok()
            .and_then(|n| n.parse().ok())
            .unwrap_or(30);
        let path = temp_path("kill-loop");
        let mut rng = rand::thread_rng();
        let mut failures = Vec::new();
        for i in 0..kills {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    KILL_LOOP_TEST_NAME,
                    "--ignored",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .env(KILL_LOOP_CHILD_ENV, &path)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            std::thread::sleep(std::time::Duration::from_millis(rng.gen_range(50..1_500)));
            child.kill().unwrap();
            child.wait().unwrap();

            let opened = std::panic::catch_unwind(|| RedbStore::new_file(&path).map(drop));
            match opened {
                Ok(Ok(())) => {}
                Ok(Err(e)) => failures.push(format!("kill {i}: {e}")),
                Err(_) => failures.push(format!("kill {i}: panic while opening")),
            }
            if !failures.is_empty() {
                break;
            }
        }
        let len = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        assert!(
            failures.is_empty(),
            "store did not open after a kill ({len} bytes at {}): {failures:?}",
            path.display()
        );
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn flush_is_a_no_op_when_nothing_changed() {
        let path = temp_path("noop");
        let store = RedbStore::new_file(&path).unwrap();
        store.insert(Tree::PluginMeta, b"k", b"v").unwrap();
        store.flush().unwrap();
        let size_after_first_flush = std::fs::metadata(&path).unwrap().len();
        // The sentinel write would grow or rewrite the file; a clean store
        // must not touch it at all.
        for _ in 0..10 {
            store.flush().unwrap();
        }
        assert!(!store.dirty.load(Ordering::SeqCst));
        assert_eq!(
            std::fs::metadata(&path).unwrap().len(),
            size_after_first_flush
        );
        drop(store);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn concurrent_flushes_all_succeed_and_leave_store_clean() {
        let path = temp_path("concurrent_flush");
        let store = Arc::new(RedbStore::new_file(&path).unwrap());
        let n = 8;
        let barrier = Arc::new(std::sync::Barrier::new(n));
        let handles: Vec<_> = (0..n)
            .map(|i| {
                let store = store.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    store
                        .insert(Tree::PluginMeta, format!("k{i}").as_bytes(), b"v")
                        .unwrap();
                    store.flush()
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap().expect("every flush must return Ok");
        }
        store.flush().unwrap();
        assert!(!store.dirty.load(Ordering::SeqCst));
        drop(store);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn flush_waits_while_another_flush_holds_the_lock() {
        let path = temp_path("flush_lock");
        let store = Arc::new(RedbStore::new_file(&path).unwrap());
        store.insert(Tree::PluginMeta, b"k", b"v").unwrap();

        let guard = store.flush_lock.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = {
            let store = store.clone();
            std::thread::spawn(move || {
                tx.send(store.flush()).ok();
            })
        };
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200))
                .is_err(),
            "flush must not return while another flush holds the lock"
        );
        drop(guard);
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .expect("flush must finish once the lock is released")
            .unwrap();
        worker.join().unwrap();
        assert!(!store.dirty.load(Ordering::SeqCst));
        drop(store);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    /// Readers that open a snapshot around a `Durability::None` commit must
    /// keep every page of it. redb before 4.3 freed pages
    /// under them: a debug build panics in redb's `free_helper`, usually well
    /// within a second here, and a release build reads reused pages. Each
    /// flush followed by a few plain writes is one chance to hit the race.
    #[test]
    fn readers_keep_their_snapshot_during_non_durable_commits() {
        let store = Arc::new(RedbStore::new_memory().unwrap());
        const KEYS: u32 = 200;
        fn key(k: u32) -> [u8; 4] {
            k.to_be_bytes()
        }
        fn value(k: u32, round: u8) -> Vec<u8> {
            let mut v = key(k).to_vec();
            v.resize(200, round);
            v
        }
        for k in 0..KEYS {
            store
                .insert(Tree::PluginMeta, &key(k), &value(k, 0))
                .unwrap();
        }

        let stop = Arc::new(AtomicBool::new(false));
        let readers: Vec<_> = (0..4u32)
            .map(|n| {
                let (store, stop) = (store.clone(), stop.clone());
                std::thread::spawn(move || {
                    let intact = |k: u32, v: &[u8]| {
                        v.len() == 200 && v[..4] == key(k) && v == value(k, v[4])
                    };
                    while !stop.load(Ordering::SeqCst) {
                        {
                            // Held across several commits, like a search does.
                            let read = store.value_reader(Tree::PluginMeta);
                            std::thread::sleep(std::time::Duration::from_micros(200));
                            for k in (n..KEYS).step_by(41) {
                                let v = read(&key(k)).unwrap().expect("key is never removed");
                                assert!(intact(k, &v), "garbage for key {k}");
                            }
                        }
                        let page = store
                            .range_page(Tree::PluginMeta, vec![], vec![0xff], 50)
                            .unwrap();
                        assert_eq!(page.len(), 50);
                        assert_eq!(store.scan_prefix(Tree::PluginMeta, &[0]).count(), 200);
                    }
                })
            })
            .collect();

        let writer = {
            let (store, stop) = (store.clone(), stop.clone());
            std::thread::spawn(move || {
                let end = std::time::Instant::now() + std::time::Duration::from_secs(5);
                let mut i = 0u32;
                while std::time::Instant::now() < end && !stop.load(Ordering::SeqCst) {
                    for _ in 0..3 {
                        i += 1;
                        let k = i * 29 % KEYS;
                        store
                            .insert(Tree::PluginMeta, &key(k), &value(k, i as u8))
                            .unwrap();
                    }
                    store.flush().unwrap();
                }
            })
        };
        let written = writer.join();
        stop.store(true, Ordering::SeqCst);
        for reader in readers {
            reader.join().expect("a reader saw a damaged snapshot");
        }
        written.expect("a commit freed a page that a reader still holds");
    }

    #[derive(Clone, Copy, Debug)]
    enum Fault {
        Write(std::io::ErrorKind),
        Read,
        Panic,
    }

    /// A store file that fails on demand.
    #[derive(Debug)]
    struct FaultyFile(UnlockedFile, Arc<std::sync::Mutex<Option<Fault>>>);

    impl FaultyFile {
        fn check_write(&self) -> std::io::Result<()> {
            match *self.1.lock().unwrap() {
                Some(Fault::Write(kind)) => Err(std::io::Error::new(kind, "injected")),
                Some(Fault::Panic) => std::panic::resume_unwind(Box::new("injected")),
                _ => Ok(()),
            }
        }
    }

    impl redb::StorageBackend for FaultyFile {
        fn len(&self) -> std::io::Result<u64> {
            self.0.len()
        }
        fn read(&self, offset: u64, out: &mut [u8]) -> std::io::Result<()> {
            if let Some(Fault::Read) = *self.1.lock().unwrap() {
                return Err(std::io::Error::other("injected"));
            }
            self.0.read(offset, out)
        }
        fn set_len(&self, len: u64) -> std::io::Result<()> {
            self.check_write()?;
            self.0.set_len(len)
        }
        fn sync_data(&self) -> std::io::Result<()> {
            self.check_write()?;
            self.0.sync_data()
        }
        fn write(&self, offset: u64, data: &[u8]) -> std::io::Result<()> {
            self.check_write()?;
            self.0.write(offset, data)
        }
    }

    /// A store with `kept` on disk, reopened on a file that starts failing
    /// when the returned fault is set.
    fn faulty_store(path: &std::path::Path) -> (RedbStore, Arc<std::sync::Mutex<Option<Fault>>>) {
        let store = RedbStore::new_file(path).unwrap();
        store.insert(Tree::PluginMeta, b"kept", b"1").unwrap();
        // More than the cache below holds, so reading it needs the file.
        for k in 0..40u8 {
            store
                .insert(Tree::PluginMeta, &[k, 0], &[k; 100_000])
                .unwrap();
        }
        drop(store);
        let fault = Arc::new(std::sync::Mutex::new(None));
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .unwrap();
        let db = Database::builder()
            .set_cache_size(1 << 20)
            .create_with_backend(FaultyFile(UnlockedFile(file), fault.clone()))
            .unwrap();
        (RedbStore::from_database(db), fault)
    }

    fn assert_reopens_with_kept_data(path: &std::path::Path) {
        let store = RedbStore::new_file(path).unwrap();
        assert_eq!(
            store.get(Tree::PluginMeta, b"kept").unwrap(),
            Some(b"1".to_vec())
        );
        store.insert(Tree::PluginMeta, b"after", b"1").unwrap();
        store.flush().unwrap();
        assert!(store.write_failure().is_none());
        drop(store);
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn a_lazy_scan_ends_with_one_error_when_a_row_cannot_be_read() {
        for reverse in [false, true] {
            let path = temp_path("lazy-read-fault");
            let (store, fault) = faulty_store(&path);
            let mut rows = store.range_lazy(Tree::PluginMeta, vec![], vec![255], reverse);
            rows.next().unwrap().unwrap();
            *fault.lock().unwrap() = Some(Fault::Read);
            // redb repeats a read error forever, so an unbounded scan would hang.
            let rest: Vec<_> = rows.by_ref().take(100).collect();
            assert_eq!(rest.iter().filter(|row| row.is_err()).count(), 1);
            assert!(rest.last().unwrap().is_err());
            assert!(rows.next().is_none());
            assert!(store.dirty.load(Ordering::SeqCst));
            *fault.lock().unwrap() = None;
            drop(rows);
            drop(store);
            std::fs::remove_dir_all(path.parent().unwrap()).ok();
        }
    }

    #[test]
    fn a_failed_disk_write_is_recorded_and_a_reopen_repairs_it() {
        for (kind, disk_full) in [
            (std::io::ErrorKind::Other, false),
            (std::io::ErrorKind::StorageFull, true),
            (std::io::ErrorKind::QuotaExceeded, true),
        ] {
            let path = temp_path("write-fault");
            let (store, fault) = faulty_store(&path);
            store.get(Tree::PluginMeta, b"kept").unwrap();
            *fault.lock().unwrap() = Some(Fault::Write(kind));
            // Several writers: one meets the error, the others only redb's
            // refusal after it. The recorded reason must be the error.
            std::thread::scope(|s| {
                for k in 0..4u8 {
                    let store = &store;
                    s.spawn(move || {
                        let op = Operation {
                            tree: Tree::PluginMeta,
                            method: Method::Insert,
                            key: vec![k],
                            val: None,
                        };
                        store.apply_durable_batch(&[op]).unwrap_err();
                    });
                }
            });
            let failure = store.write_failure().expect("the failure is recorded");
            assert_eq!(failure.reason, "I/O error: injected");
            assert_eq!(failure.disk_full, disk_full);
            // What redb has in memory still reads; writes stay refused.
            assert!(store.get(Tree::PluginMeta, b"kept").unwrap().is_some());
            *fault.lock().unwrap() = None;
            store.insert(Tree::PluginMeta, b"k", b"v").unwrap_err();
            drop(store);
            assert_reopens_with_kept_data(&path);
        }
    }

    #[test]
    fn a_failed_disk_read_is_recorded_by_the_next_flush() {
        let path = temp_path("read-fault");
        let (store, fault) = faulty_store(&path);
        *fault.lock().unwrap() = Some(Fault::Read);
        let failed = |k| store.get(Tree::PluginMeta, &[k, 0]).is_err();
        assert!((0..40).any(failed), "every row was cached");
        store.flush().unwrap_err();
        assert!(store.write_failure().is_some_and(|f| !f.disk_full));
        drop(store);
        assert_reopens_with_kept_data(&path);
    }

    /// A scan used to leave out the rows it could not read, and since redb 4.3
    /// it would never have ended.
    #[test]
    fn a_scan_that_meets_a_failed_disk_read_ends_with_the_error() {
        type Scan = fn(&RedbStore) -> KvIter;
        let scans: [Scan; 4] = [
            |s| s.iter_tree(Tree::PluginMeta),
            |s| s.scan_prefix(Tree::PluginMeta, b""),
            |s| s.range(Tree::PluginMeta, vec![], vec![0xff], false),
            |s| s.range(Tree::PluginMeta, vec![], vec![0xff], true),
        ];
        for scan in scans {
            let path = temp_path("scan-fault");
            let (store, fault) = faulty_store(&path);
            assert_eq!(scan(&store).filter(|row| row.is_ok()).count(), 41);
            *fault.lock().unwrap() = Some(Fault::Read);
            // Only the error: a partial list could pass for a complete one.
            let rows: Vec<_> = scan(&store).collect();
            assert!(matches!(rows.as_slice(), [Err(_)]));
            store.flush().unwrap_err();
            assert!(store.write_failure().is_some());
            drop(store);
            assert_reopens_with_kept_data(&path);
        }
    }

    /// The durable-flush thread used to die on a panic in redb, and the
    /// process went on without anything reaching the disk.
    #[test]
    fn a_panic_in_the_durable_flush_is_recorded() {
        let path = temp_path("panic-fault");
        let (store, fault) = faulty_store(&path);
        let db = crate::Db::from_kv(std::path::PathBuf::new(), Arc::new(store), None);
        *fault.lock().unwrap() = Some(Fault::Panic);
        db.kv.insert(Tree::PluginMeta, b"lost", b"1").unwrap();
        db.spawn_durable_flush(std::time::Duration::from_millis(10));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let failure = loop {
            if let Some(failure) = db.write_failure() {
                break failure;
            }
            assert!(std::time::Instant::now() < deadline, "not recorded");
            std::thread::sleep(std::time::Duration::from_millis(10));
        };
        assert_eq!(failure.reason, "panic: injected");
        assert!(!failure.disk_full);
        drop(db);
        // The flush thread may hold the last handle for one more tick.
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert_reopens_with_kept_data(&path);
    }

    #[test]
    fn a_reader_panic_or_a_refused_operation_leaves_the_store_usable() {
        let path = temp_path("usable");
        let store = RedbStore::new_file(&path).unwrap();
        store.insert(Tree::PluginMeta, b"kept", b"1").unwrap();
        std::thread::scope(|s| {
            let reader = s.spawn(|| {
                let _table = store.read_table(Tree::PluginMeta).unwrap();
                std::panic::resume_unwind(Box::new("reader"));
            });
            reader.join().unwrap_err();
        });
        // An error, and a panic, inside a transaction that never commits.
        store
            .write("test", false, |tx| {
                let wrong = TableDefinition::<u32, u32>::new(Tree::PluginMeta.name());
                tx.open_table(wrong)?;
                Ok(())
            })
            .unwrap_err();
        store
            .write("test", false, |tx| {
                tx.open_table(table_def(Tree::PluginMeta))?
                    .insert(b"half".as_slice(), b"1".as_slice())?;
                std::panic::resume_unwind(Box::new("writer"))
            })
            .unwrap_err();
        assert!(store.write_failure().is_none());
        assert_eq!(store.get(Tree::PluginMeta, b"half").unwrap(), None);
        store.flush().unwrap();
        drop(store);
        assert_reopens_with_kept_data(&path);
    }

    /// redb locks the file through the backend, so the encrypted wrapper has
    /// to pass its lock calls on. The child process is refused, and so is a
    /// second handle in this process that goes around `OpenFileGuard`.
    #[test]
    fn an_encrypted_file_is_locked_against_a_second_handle() {
        const CHILD_ENV: &str = "ATOMIC_REDB_LOCK_CHILD_PATH";
        let open = |path: &std::path::Path| {
            crate::db::recovery::create_encrypted_database(path, None, &[7; 32])
        };
        let assert_refused = |path: &std::path::Path| {
            let Err(err) = open(path) else {
                panic!("a second handle must be refused");
            };
            assert!(err.to_string().contains("already open"), "{err}");
        };
        if let Ok(path) = std::env::var(CHILD_ENV) {
            assert_refused(std::path::Path::new(&path));
            return;
        }
        let path = temp_path("encrypted-lock");
        let first = open(&path).unwrap();
        assert_refused(&path);
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "db::redb_store::tests::an_encrypted_file_is_locked_against_a_second_handle",
            ])
            .env(CHILD_ENV, &path)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "another process must be refused");
        drop(first);
        open(&path).expect("a closed file opens again");
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }
}
