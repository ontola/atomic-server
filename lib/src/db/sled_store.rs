//! SledStore: KvStore implementation backed by sled.

use std::path::Path;

use sled::{transaction::TransactionError, Transactional};

use crate::errors::AtomicResult;

use super::{
    kv_store::{KvIter, KvStore},
    trees::{Method, Operation, Tree},
};

/// A KvStore backed by sled, an embedded database.
pub struct SledStore {
    db: sled::Db,
    resources: sled::Tree,
    reference_index: sled::Tree,
    prop_val_sub_index: sled::Tree,
    query_index: sled::Tree,
    watched_queries: sled::Tree,
    plugin_meta: sled::Tree,
    plugin_secret: sled::Tree,
    plugin_schedule: sled::Tree,
    plugin_trigger: sled::Tree,
    app_agent: sled::Tree,
    drive_mapping: sled::Tree,
    did_mapping: sled::Tree,
    loro_snapshots: sled::Tree,
    blobs: sled::Tree,
    search_postings: sled::Tree,
    search_docs: sled::Tree,
    search_trigrams: sled::Tree,
    envelopes: sled::Tree,
    outbox: sled::Tree,
    version_vectors: sled::Tree,
    app_errors: sled::Tree,
    app_agent_names: sled::Tree,
    agent_logs: sled::Tree,
}

impl SledStore {
    /// Opens or creates a sled database at the given path.
    pub fn open(path: &Path) -> AtomicResult<Self> {
        let db = sled::open(path).map_err(|e| {
            format!(
                "Failed opening DB at {:?}. Is another instance running? {}",
                path, e
            )
        })?;
        let resources = db
            .open_tree(Tree::Resources)
            .map_err(|e| format!("Failed building resources. Your DB might be corrupt. {}", e))?;
        let reference_index = db.open_tree(Tree::ValPropSub)?;
        let query_index = db.open_tree(Tree::QueryMembers)?;
        let prop_val_sub_index = db.open_tree(Tree::PropValSub)?;
        let watched_queries = db.open_tree(Tree::WatchedQueries)?;
        let plugin_meta = db.open_tree(Tree::PluginMeta)?;
        let plugin_secret = db.open_tree(Tree::PluginSecret)?;
        let plugin_schedule = db.open_tree(Tree::PluginSchedule)?;
        let plugin_trigger = db.open_tree(Tree::PluginTrigger)?;
        let app_agent = db.open_tree(Tree::AppAgent)?;
        let drive_mapping = db.open_tree(Tree::DriveMapping)?;
        let did_mapping = db.open_tree(Tree::DidMapping)?;
        let loro_snapshots = db.open_tree(Tree::LoroSnapshots)?;
        let blobs = db.open_tree(Tree::Blobs)?;
        let search_postings = db.open_tree(Tree::SearchPostings)?;
        let search_docs = db.open_tree(Tree::SearchDocs)?;
        let search_trigrams = db.open_tree(Tree::SearchTrigrams)?;
        let envelopes = db.open_tree(Tree::Envelopes)?;
        let outbox = db.open_tree(Tree::Outbox)?;
        let version_vectors = db.open_tree(Tree::VersionVectors)?;
        let app_errors = db.open_tree(Tree::AppErrors)?;
        let app_agent_names = db.open_tree(Tree::AppAgentNames)?;
        let agent_logs = db.open_tree(Tree::AgentLogs)?;

        Ok(SledStore {
            db,
            resources,
            reference_index,
            prop_val_sub_index,
            query_index,
            watched_queries,
            plugin_meta,
            plugin_secret,
            plugin_schedule,
            plugin_trigger,
            app_agent,
            drive_mapping,
            did_mapping,
            loro_snapshots,
            blobs,
            search_postings,
            search_docs,
            search_trigrams,
            envelopes,
            outbox,
            version_vectors,
            app_errors,
            app_agent_names,
            agent_logs,
        })
    }

    /// Direct access to the raw sled::Db. Needed for migrations.
    pub fn raw_db(&self) -> &sled::Db {
        &self.db
    }

    fn tree(&self, id: Tree) -> &sled::Tree {
        match id {
            Tree::Resources => &self.resources,
            Tree::ValPropSub => &self.reference_index,
            Tree::PropValSub => &self.prop_val_sub_index,
            Tree::QueryMembers => &self.query_index,
            Tree::WatchedQueries => &self.watched_queries,
            Tree::PluginMeta => &self.plugin_meta,
            Tree::PluginSecret => &self.plugin_secret,
            Tree::PluginSchedule => &self.plugin_schedule,
            Tree::PluginTrigger => &self.plugin_trigger,
            Tree::AppAgent => &self.app_agent,
            Tree::DriveMapping => &self.drive_mapping,
            Tree::DidMapping => &self.did_mapping,
            Tree::LoroSnapshots => &self.loro_snapshots,
            Tree::Blobs => &self.blobs,
            Tree::SearchPostings => &self.search_postings,
            Tree::SearchDocs => &self.search_docs,
            Tree::SearchTrigrams => &self.search_trigrams,
            Tree::Envelopes => &self.envelopes,
            Tree::Outbox => &self.outbox,
            Tree::VersionVectors => &self.version_vectors,
            Tree::AppErrors => &self.app_errors,
            Tree::AppAgentNames => &self.app_agent_names,
            Tree::AgentLogs => &self.agent_logs,
        }
    }
}

impl KvStore for SledStore {
    fn get(&self, tree: Tree, key: &[u8]) -> AtomicResult<Option<Vec<u8>>> {
        Ok(self
            .tree(tree)
            .get(key)
            .map_err(|e| format!("sled get error: {}", e))?
            .map(|v| v.to_vec()))
    }

    fn insert(&self, tree: Tree, key: &[u8], val: &[u8]) -> AtomicResult<()> {
        self.tree(tree)
            .insert(key, val)
            .map_err(|e| format!("sled insert error: {}", e))?;
        Ok(())
    }

    fn remove(&self, tree: Tree, key: &[u8]) -> AtomicResult<()> {
        self.tree(tree)
            .remove(key)
            .map_err(|e| format!("sled remove error: {}", e))?;
        Ok(())
    }

    fn contains_key(&self, tree: Tree, key: &[u8]) -> AtomicResult<bool> {
        Ok(self
            .tree(tree)
            .contains_key(key)
            .map_err(|e| format!("sled contains_key error: {}", e))?)
    }

    fn scan_prefix(&self, tree: Tree, prefix: &[u8]) -> KvIter {
        Box::new(self.tree(tree).scan_prefix(prefix).map(|result| {
            let (k, v) = result.map_err(|e| format!("sled scan_prefix error: {}", e))?;
            Ok((k.to_vec(), v.to_vec()))
        }))
    }

    fn range_value_sizes(
        &self,
        tree: Tree,
        start: Vec<u8>,
        end: Vec<u8>,
        limit: usize,
    ) -> AtomicResult<Vec<(Vec<u8>, u64)>> {
        self.tree(tree)
            .range(start..end)
            .take(limit)
            .map(|row| {
                let (key, value) = row.map_err(|e| format!("sled range error: {e}"))?;
                Ok((key.to_vec(), value.len() as u64))
            })
            .collect()
    }

    fn range(&self, tree: Tree, start: Vec<u8>, end: Vec<u8>, reverse: bool) -> KvIter {
        if reverse {
            Box::new(self.tree(tree).range(start..end).rev().map(|result| {
                let (k, v) = result.map_err(|e| format!("sled range error: {}", e))?;
                Ok((k.to_vec(), v.to_vec()))
            }))
        } else {
            Box::new(self.tree(tree).range(start..end).map(|result| {
                let (k, v) = result.map_err(|e| format!("sled range error: {}", e))?;
                Ok((k.to_vec(), v.to_vec()))
            }))
        }
    }

    fn iter_tree(&self, tree: Tree) -> KvIter {
        Box::new(self.tree(tree).into_iter().map(|result| {
            let (k, v) = result.map_err(|e| format!("sled iter error: {}", e))?;
            Ok((k.to_vec(), v.to_vec()))
        }))
    }

    fn clear_tree(&self, tree: Tree) -> AtomicResult<()> {
        self.tree(tree)
            .clear()
            .map_err(|e| format!("sled clear error: {}", e).into())
    }

    fn apply_batch(&self, operations: &[Operation]) -> AtomicResult<()> {
        // A slice transaction has no tuple-size limit. Including every affected
        // tree keeps the resource, its Loro snapshot and its queued delivery
        // together even if the process stops in the middle of the write.
        let mut batches = std::collections::BTreeMap::new();
        for op in operations {
            let (_, batch) = batches
                .entry(op.tree.name())
                .or_insert_with(|| (self.tree(op.tree), sled::Batch::default()));
            match op.method {
                Method::Insert => {
                    batch.insert(op.key.as_slice(), op.val.as_deref().unwrap_or_default())
                }
                Method::Delete => batch.remove(op.key.as_slice()),
            }
        }
        let (trees, batches): (Vec<_>, Vec<_>) = batches.into_values().unzip();
        if !trees.is_empty() {
            trees
                .as_slice()
                .transaction(|tx| {
                    for (tree, batch) in tx.iter().zip(&batches) {
                        tree.apply_batch(batch)?;
                    }
                    Ok::<(), sled::transaction::ConflictableTransactionError<sled::Error>>(())
                })
                .map_err(|e: TransactionError<_>| format!("Failed to apply transaction: {e}"))?;
        }
        Ok(())
    }

    fn flush(&self) -> AtomicResult<()> {
        self.db
            .flush()
            .map_err(|e| format!("sled flush error: {}", e).into())
            .map(|_| ())
    }

    fn len(&self, tree: Tree) -> AtomicResult<usize> {
        Ok(self.tree(tree).len())
    }
}

impl Drop for SledStore {
    fn drop(&mut self) {
        if let Err(e) = self.db.flush() {
            eprintln!("Failed to flush sled on drop: {}", e);
        }
    }
}
