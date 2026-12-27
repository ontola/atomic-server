//! What an import has merged and not written yet.
//!
//! Every write of a resource also writes its index entries, and packs keep
//! coming back to the same resources: a checkpoint has them all, and each pack
//! after it has the ones that were edited. So an import reads a document once,
//! merges in memory, and writes a few hundred resources in one transaction.
//!
//! Until [`Staged::flush`] the store does not have these documents. Code that
//! reads the store in the middle of an import looks here first, or flushes.

use super::pack::PackEntry;
use crate::db::{trees::Tree, version_vectors, Db};
use crate::errors::AtomicResult;
use crate::loro::AtomicLoroDoc;
use crate::resources::Resource;
use crate::storelike::Storelike;
use crate::Subject;
use std::collections::{BTreeMap, BTreeSet, HashSet};

/// Bounds on what is held in memory, by number of documents and by the bytes
/// of history merged into them. A browser has little of it.
const MAX_DOCS: usize = 256;
const MAX_BYTES: usize = 8 * 1024 * 1024;

/// What became of an entry that was merged into a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Merged {
    /// All of it is in the document, also when it was there already.
    All,
    /// Something new of it is; the rest waits on history that is not here.
    Part,
    /// It waits, or does not merge at all, and brought nothing. The document
    /// is as it was, so nothing may be written or noted for this entry.
    Nothing,
}

/// One document: as the store had it, plus the entries merged since.
pub(super) struct StagedDoc {
    /// The subject as the store or the entry spells it.
    subject: Subject,
    doc: AtomicLoroDoc,
    /// Whether there is anything to write. An object read again brings nothing
    /// new. Writing it anyway would announce a change, and every connected
    /// device would be sent the whole document.
    pub changed: bool,
    /// Each with the number of the object it came from.
    merged: Vec<(usize, PackEntry)>,
    bytes: usize,
}

impl StagedDoc {
    /// Start from `stored`, or from nothing for a subject this store lacks.
    pub fn new(subject: &str, stored: Option<Resource>) -> AtomicResult<Self> {
        let resource = stored.unwrap_or_else(|| Resource::new(subject.to_string()));
        let bytes = match resource.get(crate::urls::LORO_UPDATE) {
            Ok(crate::Value::LoroDoc(snapshot)) => snapshot.len(),
            _ => 0,
        };
        Ok(Self {
            subject: resource.get_subject().clone(),
            doc: resource.into_state_doc()?,
            changed: false,
            merged: Vec::new(),
            bytes,
        })
    }

    /// Merge one entry. Part of it can wait on history that is not here, and
    /// it may not merge at all: an edit based on history that a "Discard
    /// history" checkpoint left out, or a damaged update. That is a problem of
    /// this one entry, and the rest of the drive still restores.
    pub fn merge(&mut self, entry: &PackEntry) -> Merged {
        let before = self.doc.oplog_vv();
        let waits = self
            .doc
            .import_update_status(&entry.update)
            .unwrap_or_else(|e| {
                tracing::warn!("Cloud Vault restore: an update does not merge: {e}");
                true
            });
        let advanced = self.doc.oplog_vv() != before;
        self.changed |= advanced;
        if !waits {
            return Merged::All;
        }
        // Loro parks what waits inside the document, and reports it again
        // with later entries. The importer keeps the entry and retries it,
        // so drop what is parked, as storing the document does.
        if let Ok(doc) = AtomicLoroDoc::from_snapshot(&self.doc.export_snapshot()) {
            self.doc = doc;
        }
        match advanced {
            true => Merged::Part,
            false => Merged::Nothing,
        }
    }

    /// Its properties as they are now, without the document itself.
    pub fn resource(&self) -> Resource {
        Resource::from_propvals(
            Resource::materialize_propvals_from_loro_doc(&self.doc),
            self.subject.clone(),
        )
    }

    pub fn take_merged(&mut self) -> Vec<(usize, PackEntry)> {
        std::mem::take(&mut self.merged)
    }

    /// The resource with its document.
    pub fn into_resource(self) -> AtomicResult<Resource> {
        let mut resource = Resource::from_propvals(Default::default(), self.subject);
        resource.apply_state_doc(self.doc)?;
        Ok(resource)
    }

    /// The row to write, with its snapshot.
    pub fn into_row(self) -> AtomicResult<(Resource, Option<Vec<u8>>)> {
        let snapshot = self.doc.export_snapshot();
        let mut resource = Resource::from_propvals(Default::default(), self.subject);
        resource.apply_state_doc_with_snapshot(self.doc, snapshot.clone())?;
        Ok((resource, Some(snapshot)))
    }
}

pub(super) struct Staged {
    /// By the key every writer locks a subject by.
    docs: BTreeMap<String, StagedDoc>,
    bytes: usize,
    base_domain: Option<String>,
    /// The drive being restored, when the import is held to one: what is
    /// staged is in it, also when its parent is staged too and the store
    /// cannot tell yet.
    pub drive: Option<String>,
    /// Subjects deleted on this device between the merge and the write. They
    /// stay deleted.
    pub deleted_here: BTreeSet<String>,
    /// By key, the entries that were not written because the stored document
    /// they belong in cannot be read. It was left as it is.
    pub unwritten: BTreeMap<String, Vec<(usize, PackEntry)>>,
}

impl Staged {
    pub fn new(store: &Db, drive: Option<String>) -> Self {
        Self {
            drive,
            docs: BTreeMap::new(),
            bytes: 0,
            base_domain: store.get_base_domain(),
            deleted_here: BTreeSet::new(),
            unwritten: BTreeMap::new(),
        }
    }

    pub fn key(&self, subject: &str) -> String {
        Subject::from_raw(subject, self.base_domain.as_deref()).pure_id()
    }

    pub fn contains(&self, key: &str) -> bool {
        self.docs.contains_key(key)
    }

    /// The properties of a document that is not in the store yet.
    pub fn resource(&self, key: &str) -> Option<Resource> {
        self.docs.get(key).map(StagedDoc::resource)
    }

    pub fn take(&mut self, key: &str) -> Option<StagedDoc> {
        let doc = self.docs.remove(key)?;
        self.bytes -= doc.bytes;
        Some(doc)
    }

    /// Keep `doc`, into which `entry` from object number `object` has just been
    /// merged, for the next write. Gives the entry back when it has to wait. If
    /// nothing of it was merged, the document stays as it was: staged for its
    /// earlier entries, or not at all.
    pub async fn put(
        &mut self,
        store: &Db,
        key: String,
        mut doc: StagedDoc,
        (object, entry): (usize, PackEntry),
        merged: Merged,
    ) -> AtomicResult<Option<PackEntry>> {
        if merged == Merged::Nothing {
            if !doc.merged.is_empty() {
                self.insert(key, doc);
            }
            return Ok(Some(entry));
        }
        let waiting = (merged == Merged::Part).then(|| entry.clone());
        doc.bytes += entry.update.len();
        doc.merged.push((object, entry));
        self.insert(key, doc);
        if self.docs.len() >= MAX_DOCS || self.bytes >= MAX_BYTES {
            self.flush(store).await?;
        }
        Ok(waiting)
    }

    fn insert(&mut self, key: String, doc: StagedDoc) {
        self.bytes += doc.bytes;
        self.docs.insert(key, doc);
    }

    /// Stage `merged` again: the entries of a document that was taken out and
    /// has had an entry merged into it that must not be written. Loro cannot
    /// take an update back out, so this builds the document anew.
    pub async fn put_back(
        &mut self,
        store: &Db,
        key: String,
        subject: &str,
        merged: Vec<(usize, PackEntry)>,
    ) -> AtomicResult<()> {
        let stored = store.get_resource(&Subject::from_raw(subject, None)).await;
        let mut doc = StagedDoc::new(subject, stored.ok())?;
        for (_, entry) in &merged {
            doc.merge(entry);
            doc.bytes += entry.update.len();
        }
        doc.merged = merged;
        self.insert(key, doc);
        Ok(())
    }

    /// Merge `entry`, from object number `object`, into the document of its
    /// subject, staged or stored. Gives it back when it has to wait.
    pub async fn merge(
        &mut self,
        store: &Db,
        object: usize,
        entry: PackEntry,
    ) -> AtomicResult<(Merged, Option<PackEntry>)> {
        let key = self.key(&entry.subject);
        let mut doc = match self.take(&key) {
            Some(doc) => doc,
            None => {
                let subject = Subject::from_raw(&entry.subject, None);
                StagedDoc::new(&entry.subject, store.get_resource(&subject).await.ok())?
            }
        };
        let merged = doc.merge(&entry);
        let waiting = self.put(store, key, doc, (object, entry), merged).await?;
        Ok((merged, waiting))
    }

    /// Write everything, in one transaction.
    ///
    /// The documents were read without a lock, so an edit, or another import,
    /// can have written the same subject since. A write replaces what is
    /// stored. So take every subject's lock, merge in what the store has by
    /// now, and hold the locks until the write is done, as
    /// `ws_apply::apply_state_updates` does. The locks are taken in key order,
    /// so two batches cannot deadlock.
    pub async fn flush(&mut self, store: &Db) -> AtomicResult<()> {
        let docs = std::mem::take(&mut self.docs);
        self.bytes = 0;
        let mut guards = Vec::with_capacity(docs.len());
        for key in docs.keys() {
            guards.push(store.subject_locks.lock(key).await);
        }

        let mut rows = Vec::with_capacity(docs.len());
        let mut merged = Vec::with_capacity(docs.len());
        for (key, mut doc) in docs {
            // Never staged while it is deleted, so it was deleted just now.
            if crate::sync::tombstones::is_tombstoned(store, &key) {
                self.deleted_here.extend(
                    doc.merged
                        .into_iter()
                        .map(|(_, entry)| entry.subject)
                        .chain([key]),
                );
                continue;
            }
            if !doc.changed {
                merged.push(doc.take_merged());
                continue;
            }
            // Writing drops what this store has and `doc` lacks, so merge that
            // in first, unless `doc` is known to have it all.
            let has_all = version_vectors::read(&*store.kv, key.as_bytes()).is_some_and(|vv| {
                doc.doc
                    .oplog_vv()
                    .includes_vv(&AtomicLoroDoc::vv_from_map(&vv))
            });
            let read = has_all
                || match store.kv.get(Tree::LoroSnapshots, key.as_bytes()) {
                    Ok(Some(snapshot)) => doc.doc.import_update(&snapshot).is_ok(),
                    Ok(None) => true,
                    Err(_) => false,
                };
            if !read {
                tracing::warn!(
                    "Cloud Vault restore: what is stored for {key} cannot be read; \
                         left as it is"
                );
                let entries = doc.take_merged();
                self.unwritten.entry(key).or_default().extend(entries);
                continue;
            }
            merged.push(doc.take_merged());
            rows.push(doc.into_row()?);
        }
        write_rows(store, rows, guards, self.drive.as_deref(), None).await?;

        for entries in &merged {
            keep_envelopes(store, entries.iter().map(|(_, entry)| entry)).await;
        }
        Ok(())
    }
}

/// Write `rows` while `guards` hold their subjects.
///
/// Replay already admitted history under the same rules as live sync. Two
/// devices may have imported the same localId independently. Keep both
/// subjects available for review, even if today's authoring rules would reject
/// a new copy or require additional properties.
///
/// `revived` is a subject whose tombstone goes with the write, under the same
/// lock, so a deletion right after it stays.
pub(super) async fn write_rows(
    store: &Db,
    rows: Vec<(Resource, Option<Vec<u8>>)>,
    guards: Vec<tokio::sync::OwnedMutexGuard<()>>,
    drive: Option<&str>,
    revived: Option<&str>,
) -> AtomicResult<()> {
    let has_import_identity = rows
        .iter()
        .any(|(resource, _)| crate::import_identity::identity(resource).is_some());
    let written = store
        .persist_replicated_resources_prepared(rows, false, drive)
        .await?;
    if let Some(drive) = drive {
        crate::sync::ws_apply::forget_found(store, drive)?;
    }
    // Storing a slot lifts its own tombstone, or finds that it stays deleted.
    if let Some(subject) = revived.filter(|s| !crate::identifiers::is_slot_id(s)) {
        crate::sync::tombstones::clear_tombstone(store, subject);
    }
    // Change notifications may lead to writes of these same subjects.
    drop(guards);
    store.finish_replicated_resources(written).await;
    if has_import_identity {
        store.flush()?;
    }
    Ok(())
}

/// Keep the envelopes that signed the history in `entries`, all of one
/// subject, so the restored device attributes its own past. Each is verified
/// before it is kept. Newest first: where only the newest is kept, the others
/// then cost no signature check. Packs repeat envelopes, so each goes once.
pub(super) async fn keep_envelopes(
    store: &Db,
    entries: impl DoubleEndedIterator<Item = &PackEntry>,
) {
    let mut seen = HashSet::new();
    for entry in entries.rev() {
        for json in entry.envelopes.iter().rev() {
            if !seen.insert(json) {
                continue;
            }
            if let Err(e) = crate::envelopes::import_envelope(store, &entry.subject, json).await {
                tracing::warn!(
                    "Cloud Vault restore: envelope for {} rejected: {e}",
                    entry.subject
                );
            }
        }
    }
}
