//! Compresses the biggest values in the store.
//!
//! A chat message cost about 10 KB on disk, and a third of that was three
//! trees whose values are base64 and msgpack: the stored resource, the Loro
//! snapshot and the signed commit envelope. Their property URLs and Loro
//! structure repeat within one value, so deflate takes roughly 40% off them.
//!
//! [`CompressedKv`] wraps any [`KvStore`] and does this per tree, so every
//! reader and writer (sync, vault, WASM) sees the plain bytes.
//!
//! A Loro snapshot is stored as a delta on the resource's genesis commit when
//! it can be: the commit row already keeps the signed `loroUpdate`, and the
//! snapshot of a resource nobody has edited is that same data plus a few
//! server-written changes. Only what comes after the genesis is kept (about
//! 250 bytes for a chat message instead of 1 KB), and a read puts the two
//! back together. It falls back to the whole snapshot whenever the commit row
//! is missing (a resource that arrived by sync) or the rebuild does not match.
//!
//! Layout of a compressed value: `0x00`, a codec byte, then the payload.
//! `0x00` is the marker because no value these trees held before can start
//! with it: msgpack maps open with `0x80..=0x8f`, `0xde` or `0xdf`, Loro
//! snapshots with `loro` and envelopes with `{`. A value without the marker
//! is a row an older store wrote and is returned as it is. Writing never
//! rewrites old rows by itself; a row is recompressed the next time its
//! resource changes.

use crate::errors::AtomicResult;

use super::{
    kv_store::{KeyReader, KvIter, KvPair, KvStore, ValueReader, WriteFailure},
    trees::{Method, Operation, Tree},
    write_log::{logged_subject, WriteLog},
};
use std::sync::{Arc, Mutex};

const MARKER: u8 = 0;
const CODEC_RAW: u8 = 0;
const CODEC_DEFLATE: u8 = 1;
/// A snapshot as the deflated updates after the genesis commit.
const CODEC_SNAPSHOT_DELTA: u8 = 2;
/// Like [`CODEC_SNAPSHOT_DELTA`] for a resource whose id is not its commit's
/// signature: the payload opens with the length and the signature of the
/// genesis commit row the delta is against.
const CODEC_SNAPSHOT_DELTA_OF: u8 = 3;
/// miniz_oxide level 6, the usual speed/size trade.
const LEVEL: u8 = 6;
/// Below this a value is not worth the extra step.
const MIN_LEN: usize = 128;
/// A snapshot this much longer than twice its genesis commit has a history
/// (dozens to a few hundred edits) and is stored whole. A read rebuilds a delta by
/// replaying every edit in it, and a write does so twice, so with each edit
/// the next one took longer (#1874). Twice, because a snapshot holds a value
/// both in its history and in its state.
const MAX_DELTA_HISTORY: usize = 4096;

pub(super) fn is_compressed_tree(tree: Tree) -> bool {
    matches!(
        tree,
        Tree::Resources | Tree::LoroSnapshots | Tree::Envelopes
    )
}

pub(super) fn encode(value: &[u8]) -> Vec<u8> {
    if value.len() >= MIN_LEN {
        let packed = miniz_oxide::deflate::compress_to_vec(value, LEVEL);
        if packed.len() + 2 < value.len() {
            let mut out = Vec::with_capacity(packed.len() + 2);
            out.extend_from_slice(&[MARKER, CODEC_DEFLATE]);
            out.extend_from_slice(&packed);
            return out;
        }
    }
    if value.first() == Some(&MARKER) {
        // Cannot happen for today's values, but a raw value that looks like
        // the marker would be misread, so say it is raw.
        let mut out = Vec::with_capacity(value.len() + 2);
        out.extend_from_slice(&[MARKER, CODEC_RAW]);
        out.extend_from_slice(value);
        return out;
    }
    value.to_vec()
}

fn decode(value: Vec<u8>) -> AtomicResult<Vec<u8>> {
    if value.first() != Some(&MARKER) {
        return Ok(value);
    }
    match value.get(1) {
        Some(&CODEC_RAW) => Ok(value[2..].to_vec()),
        Some(&CODEC_DEFLATE) => miniz_oxide::inflate::decompress_to_vec(&value[2..])
            .map_err(|e| format!("Could not decompress a stored value: {e:?}").into()),
        Some(&CODEC_SNAPSHOT_DELTA | &CODEC_SNAPSHOT_DELTA_OF) => {
            Err("A snapshot delta can only be read with its key"
                .to_string()
                .into())
        }
        other => Err(format!("Unknown storage codec {other:?}").into()),
    }
}

/// The resource-tree key of the genesis commit of the resource a snapshot
/// key names, when its id was derived from that commit's signature.
fn genesis_commit_key(snapshot_key: &[u8]) -> Option<Vec<u8>> {
    let key = std::str::from_utf8(snapshot_key).ok()?;
    let signature = key.strip_prefix(crate::identifiers::ATOMIC_PREFIX)?;
    if signature.is_empty() || signature.contains(':') {
        return None;
    }
    Some(crate::identifiers::commit_subject(signature).into_bytes())
}

/// The signed `loroUpdate` of a genesis commit row, as stored.
fn base_from_row(row: &[u8]) -> Option<Vec<u8>> {
    let row = decode(row.to_vec()).ok()?;
    match super::encoding::decode_propvals(&row)
        .ok()?
        .remove(crate::urls::LORO_UPDATE)?
    {
        crate::Value::LoroDoc(bytes) if !bytes.is_empty() => Some(bytes),
        _ => None,
    }
}

/// The `loroUpdate` of `row` when it is the genesis commit of `subject`.
fn genesis_base_of(row: &[u8], subject: &[u8]) -> Option<Vec<u8>> {
    let mut propvals = super::encoding::decode_propvals(&decode(row.to_vec()).ok()?).ok()?;
    let named = propvals.remove(crate::urls::SUBJECT)?.to_string();
    match (
        propvals.remove(crate::urls::LORO_UPDATE)?,
        propvals.get(crate::urls::IS_GENESIS),
    ) {
        (crate::Value::LoroDoc(bytes), Some(crate::Value::Boolean(true)))
            if named.as_bytes() == subject && !bytes.is_empty() =>
        {
            Some(bytes)
        }
        _ => None,
    }
}

fn base_from_store(inner: &dyn KvStore, snapshot_key: &[u8]) -> Option<Vec<u8>> {
    let commit_key = genesis_commit_key(snapshot_key)?;
    let row = inner.get(Tree::Resources, &commit_key).ok()??;
    base_from_row(&row)
}

fn rebuild_snapshot(base: &[u8], delta: &[u8]) -> AtomicResult<Vec<u8>> {
    let doc = crate::loro::AtomicLoroDoc::new();
    doc.import_update(base)?;
    doc.import_update(delta)?;
    Ok(doc.export_snapshot())
}

// A rebuild depends only on the exact update bytes, never on a subject or
// its version vector alone. Reading both inputs even on a hit also means a
// deleted or damaged genesis row cannot be hidden by a cached snapshot.
type Inputs = (Vec<u8>, Vec<u8>);
type Snapshots = quick_cache::sync::Cache<Inputs, Vec<u8>, SnapshotBytes>;

#[derive(Clone)]
struct SnapshotBytes;

impl quick_cache::Weighter<Inputs, Vec<u8>> for SnapshotBytes {
    fn weight(&self, (base, delta): &Inputs, snapshot: &Vec<u8>) -> u64 {
        (base.capacity()
            + delta.capacity()
            + snapshot.capacity()
            + std::mem::size_of::<(Inputs, Vec<u8>)>()) as u64
    }
}

fn remember(cache: &Snapshots, inputs: Inputs, snapshot: Vec<u8>) {
    // A large document should not evict an entire collection.
    if quick_cache::Weighter::weight(&SnapshotBytes, &inputs, &snapshot) <= 64 * 1024 {
        cache.insert(inputs, snapshot);
    }
}

/// `snapshot` as a delta on `base`, when that is clearly smaller, quick to
/// put back together, and rebuilds the same document.
fn encode_snapshot_delta(cache: &Snapshots, base: Vec<u8>, snapshot: &[u8]) -> Option<Vec<u8>> {
    if snapshot.len() > base.len() * 2 + MAX_DELTA_HISTORY {
        return None;
    }
    let full = crate::loro::AtomicLoroDoc::from_snapshot(snapshot).ok()?;
    let base_doc = crate::loro::AtomicLoroDoc::new();
    base_doc.import_update(&base).ok()?;
    let delta = full.export_updates_since(&base_doc.oplog_vv());
    let packed = miniz_oxide::deflate::compress_to_vec(&delta, LEVEL);
    if packed.len() * 2 >= snapshot.len() {
        return None;
    }
    // Reuse the already imported base. Keep the export/import check before
    // accepting the delta, and retain its verified result for point reads.
    base_doc.import_update(&delta).ok()?;
    let bytes = base_doc.export_snapshot();
    let rebuilt = crate::loro::AtomicLoroDoc::from_snapshot(&bytes).ok()?;
    if rebuilt.oplog_vv() != full.oplog_vv() {
        return None;
    }
    remember(cache, (base, delta), bytes);
    let mut out = Vec::with_capacity(packed.len() + 2);
    out.extend_from_slice(&[MARKER, CODEC_SNAPSHOT_DELTA]);
    out.extend_from_slice(&packed);
    Some(out)
}

fn decode_snapshot(
    cache: Option<&Snapshots>,
    inner: &dyn KvStore,
    key: &[u8],
    value: Vec<u8>,
) -> AtomicResult<Vec<u8>> {
    let of_commit = value.get(..2) == Some(&[MARKER, CODEC_SNAPSHOT_DELTA_OF][..]);
    if !of_commit && value.get(..2) != Some(&[MARKER, CODEC_SNAPSHOT_DELTA][..]) {
        return decode(value);
    }
    let (commit_key, payload) = if of_commit {
        let len = *value.get(2).ok_or("A stored snapshot is cut short")? as usize;
        let signature = value
            .get(3..3 + len)
            .ok_or("A stored snapshot is cut short")?;
        (
            Some(
                crate::identifiers::commit_subject(&String::from_utf8_lossy(signature))
                    .into_bytes(),
            ),
            &value[3 + len..],
        )
    } else {
        (genesis_commit_key(key), &value[2..])
    };
    let delta = miniz_oxide::inflate::decompress_to_vec(payload)
        .map_err(|e| format!("Could not decompress a stored snapshot: {e:?}"))?;
    let base = commit_key.and_then(|commit_key| {
        let row = inner.get(Tree::Resources, &commit_key).ok()??;
        base_from_row(&row)
    });
    let base = base.ok_or_else(|| {
        format!(
            "The genesis commit a snapshot is stored against is missing for {}",
            String::from_utf8_lossy(key)
        )
    })?;
    let Some(cache) = cache else {
        return rebuild_snapshot(&base, &delta);
    };
    let inputs = (base, delta);
    if let Some(bytes) = cache.get(&inputs) {
        return Ok(bytes);
    }
    let bytes = rebuild_snapshot(&inputs.0, &inputs.1)?;
    if bytes.len() <= 64 * 1024 {
        remember(cache, inputs, bytes.clone());
    }
    Ok(bytes)
}

fn decode_value(
    inner: &dyn KvStore,
    tree: Tree,
    key: &[u8],
    value: Vec<u8>,
) -> AtomicResult<Vec<u8>> {
    if tree == Tree::LoroSnapshots {
        // Scans should not displace recently accessed documents.
        decode_snapshot(None, inner, key, value)
    } else {
        decode(value)
    }
}

fn logged_ops(operations: &[Operation]) -> Vec<String> {
    operations
        .iter()
        .filter_map(|op| logged_subject(op.tree, &op.key))
        .collect()
}

/// What a write of `snapshot` (or a delete, `None`) does to the version
/// vector row under the same key. A snapshot with no readable header leaves
/// no row.
fn version_vector_op(key: &[u8], snapshot: Option<&[u8]>) -> Operation {
    let row = snapshot.and_then(super::version_vectors::encode_for_snapshot);
    Operation {
        tree: Tree::VersionVectors,
        method: if row.is_some() {
            Method::Insert
        } else {
            Method::Delete
        },
        key: key.to_vec(),
        val: row,
    }
}

pub struct CompressedKv {
    snapshots: Snapshots,
    inner: Arc<dyn KvStore>,
    log: Arc<WriteLog>,
    /// Subjects written since `begin_batch`; logged once `commit_batch`
    /// succeeds, so the log never counts a write a reader cannot see yet.
    batched: Mutex<Option<Vec<String>>>,
}

impl CompressedKv {
    #[cfg(test)]
    pub fn new(inner: Arc<dyn KvStore>) -> Self {
        Self::with_log(inner, Arc::new(WriteLog::default()))
    }

    pub fn with_log(inner: Arc<dyn KvStore>, log: Arc<WriteLog>) -> Self {
        Self {
            inner,
            log,
            batched: Mutex::new(None),
            snapshots: Snapshots::with_weighter(2048, 8 * 1024 * 1024, SnapshotBytes),
        }
    }

    fn encode_batch<'a>(&self, operations: &'a [Operation]) -> std::borrow::Cow<'a, [Operation]> {
        if !operations.iter().any(|op| {
            op.tree == Tree::LoroSnapshots || (is_compressed_tree(op.tree) && op.val.is_some())
        }) {
            return std::borrow::Cow::Borrowed(operations);
        }
        // The commit rows of this batch, picked out once: every snapshot looks
        // for its genesis commit among them, and a bulk write has hundreds of
        // snapshots between tens of thousands of index entries.
        let commits: Vec<&Operation> = operations
            .iter()
            .filter(|op| {
                op.tree == Tree::Resources
                    && matches!(op.method, Method::Insert)
                    && op
                        .key
                        .starts_with(crate::identifiers::ATOMIC_COMMIT_PREFIX.as_bytes())
            })
            .collect();
        let mut encoded = Vec::with_capacity(operations.len());
        for op in operations {
            let val = match (&op.val, is_compressed_tree(op.tree)) {
                (Some(val), true) => Some(self.encoded(op.tree, &op.key, val, &commits)),
                (val, _) => val.clone(),
            };
            encoded.push(Operation {
                tree: op.tree,
                method: op.method.clone(),
                key: op.key.clone(),
                val,
            });
            if op.tree == Tree::LoroSnapshots {
                encoded.push(version_vector_op(&op.key, op.val.as_deref()));
            }
        }
        std::borrow::Cow::Owned(encoded)
    }

    /// Log a finished write (or buffer it while batching).
    fn wrote(&self, subjects: Vec<String>) {
        if subjects.is_empty() {
            return;
        }
        match self.batched.lock() {
            Ok(mut batch) => match batch.as_mut() {
                Some(buffer) => buffer.extend(subjects),
                None => self.log.record(subjects),
            },
            Err(_) => self.log.invalidate_all(),
        }
    }

    fn decoded(&self, tree: Tree, iter: KvIter) -> KvIter {
        if is_compressed_tree(tree) {
            let inner = self.inner.clone();
            Box::new(iter.map(move |pair| {
                let (key, value) = pair?;
                let value = decode_value(inner.as_ref(), tree, &key, value)?;
                Ok((key, value))
            }))
        } else {
            iter
        }
    }

    /// The value to write for `val`. `pending` are the commit rows inserted in
    /// the same batch, which may hold the genesis commit a snapshot is
    /// stored against.
    pub(super) fn encoded(
        &self,
        tree: Tree,
        key: &[u8],
        val: &[u8],
        pending: &[&Operation],
    ) -> Vec<u8> {
        if tree == Tree::LoroSnapshots {
            let base = genesis_commit_key(key).and_then(|commit_key| {
                pending
                    .iter()
                    .rev()
                    .find(|op| op.key == commit_key)
                    .and_then(|op| op.val.as_deref())
                    .and_then(base_from_row)
                    .or_else(|| base_from_store(self.inner.as_ref(), key))
            });
            if let Some(delta) =
                base.and_then(|base| encode_snapshot_delta(&self.snapshots, base, val))
            {
                return delta;
            }
            // A resource named by a genesis certificate: the genesis commit
            // is the one queued in this batch, and the row says which.
            {
                let found = pending.iter().rev().find_map(|op| {
                    let signature = op
                        .key
                        .strip_prefix(crate::identifiers::ATOMIC_COMMIT_PREFIX.as_bytes())?;
                    let row = op.val.as_deref()?;
                    // The row names the snapshot's subject; skip the decode
                    // for every other commit in the batch.
                    if !row.windows(key.len()).any(|w| w == key) {
                        return None;
                    }
                    let base = genesis_base_of(row, key)?;
                    Some((signature, base))
                });
                if let Some((signature, base)) = found {
                    if let Some(delta) = encode_snapshot_delta(&self.snapshots, base, val) {
                        let mut out = vec![MARKER, CODEC_SNAPSHOT_DELTA_OF, signature.len() as u8];
                        out.extend_from_slice(signature);
                        out.extend_from_slice(&delta[2..]);
                        return out;
                    }
                }
            }
        }
        encode(val)
    }
}

impl KvStore for CompressedKv {
    fn get(&self, tree: Tree, key: &[u8]) -> AtomicResult<Option<Vec<u8>>> {
        let found = self.inner.get(tree, key)?;
        match found {
            Some(value) if tree == Tree::LoroSnapshots => Ok(Some(decode_snapshot(
                Some(&self.snapshots),
                self.inner.as_ref(),
                key,
                value,
            )?)),
            Some(value) if is_compressed_tree(tree) => {
                Ok(Some(decode_value(self.inner.as_ref(), tree, key, value)?))
            }
            other => Ok(other),
        }
    }

    fn insert(&self, tree: Tree, key: &[u8], val: &[u8]) -> AtomicResult<()> {
        if tree == Tree::LoroSnapshots {
            // The snapshot and its version vector row land together.
            self.inner.apply_batch(&[
                Operation {
                    tree,
                    method: Method::Insert,
                    key: key.to_vec(),
                    val: Some(self.encoded(tree, key, val, &[])),
                },
                version_vector_op(key, Some(val)),
            ])?;
        } else if is_compressed_tree(tree) {
            self.inner
                .insert(tree, key, &self.encoded(tree, key, val, &[]))?;
        } else {
            self.inner.insert(tree, key, val)?;
        }
        self.wrote(logged_subject(tree, key).into_iter().collect());
        Ok(())
    }

    fn remove(&self, tree: Tree, key: &[u8]) -> AtomicResult<()> {
        if tree == Tree::LoroSnapshots {
            self.inner.apply_batch(&[
                Operation {
                    tree,
                    method: Method::Delete,
                    key: key.to_vec(),
                    val: None,
                },
                version_vector_op(key, None),
            ])?;
        } else {
            self.inner.remove(tree, key)?;
        }
        self.wrote(logged_subject(tree, key).into_iter().collect());
        Ok(())
    }

    fn contains_key(&self, tree: Tree, key: &[u8]) -> AtomicResult<bool> {
        self.inner.contains_key(tree, key)
    }

    fn value_reader(&self, tree: Tree) -> ValueReader<'_> {
        if is_compressed_tree(tree) {
            Box::new(move |key| self.get(tree, key))
        } else {
            self.inner.value_reader(tree)
        }
    }

    fn key_reader(&self, tree: Tree) -> KeyReader<'_> {
        self.inner.key_reader(tree)
    }

    fn scan_prefix(&self, tree: Tree, prefix: &[u8]) -> KvIter {
        self.decoded(tree, self.inner.scan_prefix(tree, prefix))
    }

    fn range(&self, tree: Tree, start: Vec<u8>, end: Vec<u8>, reverse: bool) -> KvIter {
        self.decoded(tree, self.inner.range(tree, start, end, reverse))
    }

    fn scan_prefix_lazy(&self, tree: Tree, prefix: &[u8]) -> KvIter {
        self.decoded(tree, self.inner.scan_prefix_lazy(tree, prefix))
    }

    fn range_lazy(&self, tree: Tree, start: Vec<u8>, end: Vec<u8>, reverse: bool) -> KvIter {
        self.decoded(tree, self.inner.range_lazy(tree, start, end, reverse))
    }

    fn range_page(
        &self,
        tree: Tree,
        start: Vec<u8>,
        end: Vec<u8>,
        limit: usize,
    ) -> AtomicResult<Vec<KvPair>> {
        let page = self.inner.range_page(tree, start, end, limit)?;
        if is_compressed_tree(tree) {
            page.into_iter()
                .map(|(k, v)| {
                    let v = decode_value(self.inner.as_ref(), tree, &k, v)?;
                    Ok((k, v))
                })
                .collect()
        } else {
            Ok(page)
        }
    }

    fn range_value_sizes(
        &self,
        tree: Tree,
        start: Vec<u8>,
        end: Vec<u8>,
        limit: usize,
    ) -> AtomicResult<Vec<(Vec<u8>, u64)>> {
        if is_compressed_tree(tree) {
            // Stored length is not the logical length: decode.
            return Ok(self
                .range_page(tree, start, end, limit)?
                .into_iter()
                .map(|(key, value)| (key, value.len() as u64))
                .collect());
        }
        self.inner.range_value_sizes(tree, start, end, limit)
    }

    fn range_keys(
        &self,
        tree: Tree,
        start: Vec<u8>,
        end: Vec<u8>,
        limit: usize,
    ) -> AtomicResult<Vec<Vec<u8>>> {
        self.inner.range_keys(tree, start, end, limit)
    }

    fn iter_tree(&self, tree: Tree) -> KvIter {
        self.decoded(tree, self.inner.iter_tree(tree))
    }

    fn first_entry(&self, tree: Tree) -> AtomicResult<Option<KvPair>> {
        match self.inner.first_entry(tree)? {
            Some((key, value)) if is_compressed_tree(tree) => {
                let value = decode_value(self.inner.as_ref(), tree, &key, value)?;
                Ok(Some((key, value)))
            }
            other => Ok(other),
        }
    }

    fn clear_tree(&self, tree: Tree) -> AtomicResult<()> {
        self.inner.clear_tree(tree)?;
        if tree == Tree::LoroSnapshots {
            self.snapshots.clear();
            self.inner.clear_tree(Tree::VersionVectors)?;
        }
        if matches!(tree, Tree::Resources | Tree::LoroSnapshots) {
            self.log.invalidate_all();
        }
        Ok(())
    }

    fn apply_batch(&self, operations: &[Operation]) -> AtomicResult<()> {
        self.inner.apply_batch(&self.encode_batch(operations))?;
        self.wrote(logged_ops(operations));
        Ok(())
    }

    fn apply_durable_batch(&self, operations: &[Operation]) -> AtomicResult<()> {
        // Keep begin_batch from putting a local save in a bulk writer's
        // buffer between this check and the durable commit.
        let batch = self
            .batched
            .lock()
            .map_err(|_| "bulk write lock poisoned")?;
        if batch.is_some() {
            return Err("cannot commit a durable write during a buffered batch".into());
        }
        self.inner
            .apply_durable_batch(&self.encode_batch(operations))?;
        self.log.record(logged_ops(operations));
        Ok(())
    }

    fn flush(&self) -> AtomicResult<()> {
        self.inner.flush()
    }

    fn write_failure(&self) -> Option<WriteFailure> {
        self.inner.write_failure()
    }

    fn begin_batch(&self) {
        if let Ok(mut batch) = self.batched.lock() {
            batch.get_or_insert_with(Vec::new);
        }
        self.inner.begin_batch()
    }

    fn commit_batch(&self) -> AtomicResult<()> {
        let committed = self.inner.commit_batch();
        let buffered = self.batched.lock().ok().and_then(|mut b| b.take());
        if let Err(e) = committed {
            // Unknown how much landed.
            self.log.invalidate_all();
            return Err(e);
        }
        self.wrote(buffered.unwrap_or_default());
        Ok(())
    }

    fn len(&self, tree: Tree) -> AtomicResult<usize> {
        self.inner.len(tree)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redb_point_readers_reuse_their_view_and_respect_buffered_values() {
        let inner = crate::db::redb_store::RedbStore::new_memory().unwrap();
        let store = CompressedKv::new(Arc::new(inner));
        let resource = b"repeated property values".repeat(100);
        store.insert(Tree::Resources, b"r", &resource).unwrap();
        store.insert(Tree::SearchDocs, b"d", b"before").unwrap();

        let doc = store.value_reader(Tree::SearchDocs);
        let exists = store.key_reader(Tree::Resources);
        assert_eq!(
            store.value_reader(Tree::Resources)(b"r").unwrap(),
            Some(resource)
        );
        store.remove(Tree::Resources, b"r").unwrap();
        store.insert(Tree::SearchDocs, b"d", b"after").unwrap();
        // A fresh point lookup per call would see the later commit.
        assert!(exists(b"r").unwrap());
        assert!(!exists(b"other").unwrap());
        assert_eq!(doc(b"d").unwrap(), Some(b"before".to_vec()));
        assert!(!store.key_reader(Tree::Resources)(b"r").unwrap());
        assert_eq!(
            store.value_reader(Tree::SearchDocs)(b"d").unwrap(),
            Some(b"after".to_vec())
        );

        store.begin_batch();
        store.insert(Tree::Resources, b"r", b"pending").unwrap();
        assert!(!store.key_reader(Tree::Resources)(b"r").unwrap());
        store.insert(Tree::SearchDocs, b"d", b"pending").unwrap();
        let buffered = store.value_reader(Tree::SearchDocs);
        assert_eq!(buffered(b"d").unwrap(), Some(b"pending".to_vec()));
        store.remove(Tree::SearchDocs, b"d").unwrap();
        assert_eq!(buffered(b"d").unwrap(), None);
        store.commit_batch().unwrap();
        assert!(store.key_reader(Tree::Resources)(b"r").unwrap());
        assert_eq!(store.value_reader(Tree::SearchDocs)(b"d").unwrap(), None);
    }

    #[test]
    fn snapshot_cache_tracks_both_inputs_and_requires_the_genesis() {
        use crate::{loro::AtomicLoroDoc, urls, Value};

        let inner = crate::db::redb_store::RedbStore::new_memory().unwrap();
        let store = CompressedKv::new(Arc::new(inner));
        let key = b"atomic:profile";
        let genesis = genesis_commit_key(key).unwrap();
        let doc = AtomicLoroDoc::new();
        doc.set_property(urls::NAME, &Value::String("original".repeat(100)))
            .unwrap();
        let base = doc.export_all_updates();
        let row = super::super::encoding::encode_propvals(
            &[(urls::LORO_UPDATE.to_string(), Value::LoroDoc(base))].into(),
        )
        .unwrap();
        store.insert(Tree::Resources, &genesis, &row).unwrap();
        for name in ["first", "second"] {
            doc.set_property(urls::NAME, &Value::String(name.into()))
                .unwrap();
            store
                .insert(Tree::LoroSnapshots, key, &doc.export_snapshot())
                .unwrap();
            assert!(!store.snapshots.is_empty());
            let read = || {
                let bytes = store.get(Tree::LoroSnapshots, key).unwrap().unwrap();
                let result = AtomicLoroDoc::from_snapshot(&bytes).unwrap();
                assert_eq!(result.oplog_vv(), doc.oplog_vv());
                assert_eq!(
                    result.get_string_property(urls::NAME).as_deref(),
                    Some(name)
                );
            };
            read();
            store.snapshots.clear();
            read();
            assert!(!store.snapshots.is_empty());
        }
        store.remove(Tree::Resources, &genesis).unwrap();
        assert!(store.get(Tree::LoroSnapshots, key).is_err());
    }

    #[test]
    fn oversized_snapshots_bypass_the_cache() {
        let store = CompressedKv::new(Arc::new(
            crate::db::redb_store::RedbStore::new_memory().unwrap(),
        ));
        remember(&store.snapshots, (vec![1], vec![2]), vec![0; 65536]);
        assert!(store.snapshots.is_empty());
    }

    #[test]
    fn values_round_trip_and_old_rows_pass_through() {
        let json = br#"{"@id":"atomic:commit:abc","https://atomicdata.dev/properties/isA":["https://atomicdata.dev/classes/Commit"]}"#
            .repeat(8);
        let packed = encode(&json);
        assert_eq!(&packed[..2], &[MARKER, CODEC_DEFLATE]);
        assert!(packed.len() < json.len());
        assert_eq!(decode(packed).unwrap(), json);

        // A row an older store wrote has no marker and is returned as it is.
        assert_eq!(decode(json.clone()).unwrap(), json);
        let snapshot = b"loro\x00\x00\x00".to_vec();
        assert_eq!(decode(snapshot.clone()).unwrap(), snapshot);

        // Short values stay raw, and a raw value that opens with the marker
        // byte is wrapped so it is not misread.
        assert_eq!(encode(b"{}"), b"{}".to_vec());
        let odd = vec![0u8, 1, 2];
        assert_eq!(decode(encode(&odd)).unwrap(), odd);
    }

    /// A delta is rebuilt by replaying every edit in it, on each read and
    /// write. So a snapshot stops being one once it has a history (#1874).
    #[test]
    fn a_snapshot_with_a_long_history_is_stored_whole() {
        use crate::{identifiers, loro::AtomicLoroDoc, urls, Value};
        let inner = Arc::new(crate::db::redb_store::RedbStore::new_memory().unwrap());
        let store = CompressedKv::new(inner.clone());
        let edit = |doc: &AtomicLoroDoc, n: i64| {
            doc.use_fresh_peer().unwrap();
            doc.set_property(urls::NAME, &Value::String(format!("name {n}")))
                .unwrap();
            doc.commit_with_message(&format!("c-{n}"));
        };
        let doc = AtomicLoroDoc::new();
        doc.set_property(urls::DESCRIPTION, &Value::String("words ".repeat(200)))
            .unwrap();
        edit(&doc, 0);
        let commit = crate::resources::PropVals::from([(
            urls::LORO_UPDATE.to_string(),
            Value::LoroDoc(doc.export_all_updates()),
        )]);
        store
            .insert(
                Tree::Resources,
                identifiers::commit_subject("signature").as_bytes(),
                &crate::db::encoding::encode_propvals(&commit).unwrap(),
            )
            .unwrap();
        let key = identifiers::resource_subject("signature");
        let codec_after = |edits: std::ops::Range<i64>| {
            edits.for_each(|n| edit(&doc, n));
            store
                .insert(Tree::LoroSnapshots, key.as_bytes(), &doc.export_snapshot())
                .unwrap();
            let read = store.get(Tree::LoroSnapshots, key.as_bytes()).unwrap();
            let read = AtomicLoroDoc::from_snapshot(&read.unwrap()).unwrap();
            assert_eq!(read.oplog_vv(), doc.oplog_vv());
            inner
                .get(Tree::LoroSnapshots, key.as_bytes())
                .unwrap()
                .unwrap()[1]
        };

        assert_eq!(codec_after(1..3), CODEC_SNAPSHOT_DELTA);
        assert_eq!(codec_after(3..200), CODEC_DEFLATE);
    }
}
