//! Abstract key-value store trait for the Db.
//! Allows swapping redb backends (native file, memory, browser OPFS) or using
//! legacy sled storage without changing query/index logic.

use crate::errors::AtomicResult;

use super::trees::{Operation, Tree};

/// A key-value pair where both key and value are owned byte vectors.
pub type KvPair = (Vec<u8>, Vec<u8>);

/// Iterator over key-value pairs from a store.
pub type KvIter = Box<dyn Iterator<Item = AtomicResult<KvPair>> + Send>;

/// Short-lived point lookups. A backend may hold a table snapshot until
/// the reader is dropped, so create fresh readers for each query.
pub type ValueReader<'a> = Box<dyn Fn(&[u8]) -> AtomicResult<Option<Vec<u8>>> + 'a>;
pub type KeyReader<'a> = Box<dyn Fn(&[u8]) -> AtomicResult<bool> + 'a>;

/// Why a store refuses every write until it is opened again.
#[derive(Clone, Debug)]
pub struct WriteFailure {
    pub reason: String,
    /// The disk (or the quota on it) is full: opening the store again only
    /// helps once there is space.
    pub disk_full: bool,
}

/// A storage backend for the Db.
/// All methods operate on named trees (namespaces).
///
/// Implementations must ensure that [`KvStore::apply_batch`] is atomic:
/// either all operations succeed or none are applied.
pub trait KvStore: Send + Sync {
    /// Get a value by key from a specific tree.
    fn get(&self, tree: Tree, key: &[u8]) -> AtomicResult<Option<Vec<u8>>>;

    /// Insert a key-value pair into a specific tree.
    fn insert(&self, tree: Tree, key: &[u8], val: &[u8]) -> AtomicResult<()>;

    /// Remove a key from a specific tree.
    fn remove(&self, tree: Tree, key: &[u8]) -> AtomicResult<()>;

    /// Check if a key exists in a specific tree.
    fn contains_key(&self, tree: Tree, key: &[u8]) -> AtomicResult<bool>;

    /// Repeated lookups in one tree, with the same decoding as `get`.
    fn value_reader(&self, tree: Tree) -> ValueReader<'_> {
        Box::new(move |key| self.get(tree, key))
    }

    /// Repeated existence checks without fetching or decoding values.
    fn key_reader(&self, tree: Tree) -> KeyReader<'_> {
        Box::new(move |key| self.contains_key(tree, key))
    }

    /// Iterate over all entries whose key starts with `prefix`, ordered lexicographically.
    fn scan_prefix(&self, tree: Tree, prefix: &[u8]) -> KvIter;

    /// Iterate over entries in key range [start, end).
    /// If `reverse` is true, iterate in reverse lexicographic order.
    fn range(&self, tree: Tree, start: Vec<u8>, end: Vec<u8>, reverse: bool) -> KvIter;

    /// [`KvStore::scan_prefix`] that reads entries as they are consumed, so a
    /// caller that stops early pays for what it read, not for the prefix.
    /// Queries use it to stop at a full page. Defaults to `scan_prefix`.
    fn scan_prefix_lazy(&self, tree: Tree, prefix: &[u8]) -> KvIter {
        self.scan_prefix(tree, prefix)
    }

    /// [`KvStore::range`] that reads entries as they are consumed; see
    /// [`KvStore::scan_prefix_lazy`]. Defaults to `range`.
    fn range_lazy(&self, tree: Tree, start: Vec<u8>, end: Vec<u8>, reverse: bool) -> KvIter {
        self.range(tree, start, end, reverse)
    }

    /// Bounded range read. Backends with eager iterators should override this so
    /// the limit is applied before copying values into memory.
    fn range_page(
        &self,
        tree: Tree,
        start: Vec<u8>,
        end: Vec<u8>,
        limit: usize,
    ) -> AtomicResult<Vec<KvPair>> {
        self.range(tree, start, end, false).take(limit).collect()
    }

    /// Keys and value lengths in `[start, end)`, at most `limit`, without
    /// copying the values where the backend can avoid it. Lets the blob sweep
    /// list gigabytes of file bytes page by page. Errors are returned, never
    /// skipped: a listing that silently loses rows is not a listing.
    fn range_value_sizes(
        &self,
        tree: Tree,
        start: Vec<u8>,
        end: Vec<u8>,
        limit: usize,
    ) -> AtomicResult<Vec<(Vec<u8>, u64)>> {
        Ok(self
            .range_page(tree, start, end, limit)?
            .into_iter()
            .map(|(key, value)| (key, value.len() as u64))
            .collect())
    }

    /// Keys in `[start, end)`, at most `limit`, without copying or decoding
    /// the values where the backend can avoid it.
    fn range_keys(
        &self,
        tree: Tree,
        start: Vec<u8>,
        end: Vec<u8>,
        limit: usize,
    ) -> AtomicResult<Vec<Vec<u8>>> {
        let rows = self.range_value_sizes(tree, start, end, limit)?;
        Ok(rows.into_iter().map(|(key, _)| key).collect())
    }

    /// Iterate over all entries in a tree, ordered by key.
    fn iter_tree(&self, tree: Tree) -> KvIter;

    /// Read one entry without materializing the whole tree. Used when moving
    /// large blob tables out of local storage before transports start.
    fn first_entry(&self, tree: Tree) -> AtomicResult<Option<KvPair>> {
        self.iter_tree(tree).next().transpose()
    }

    /// Remove all entries from a specific tree.
    fn clear_tree(&self, tree: Tree) -> AtomicResult<()>;

    /// Atomically apply a batch of operations across potentially multiple trees.
    fn apply_batch(&self, operations: &[Operation]) -> AtomicResult<()>;

    /// Apply one atomic batch and wait for durable storage before acknowledging
    /// it. A buffering backend must reject the batch if it cannot commit now.
    fn apply_durable_batch(&self, operations: &[Operation]) -> AtomicResult<()> {
        self.apply_batch(operations)?;
        self.flush()
    }

    /// Flush all pending writes to durable storage. No-op for in-memory backends.
    fn flush(&self) -> AtomicResult<()>;

    /// Set once the store refuses all further writes, and may fail reads, until
    /// it is opened again. A single failed write or read does not set it.
    fn write_failure(&self) -> Option<WriteFailure> {
        None
    }

    /// Start buffering writes. All `insert`, `remove`, and `apply_batch` calls
    /// will be accumulated until `commit_batch()` is called.
    fn begin_batch(&self) {}

    /// Commit all buffered writes in a single transaction. No-op if not batching.
    fn commit_batch(&self) -> AtomicResult<()> {
        Ok(())
    }

    /// Return the number of entries in a tree.
    fn len(&self, tree: Tree) -> AtomicResult<usize>;
}
