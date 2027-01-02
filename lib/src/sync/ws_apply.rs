//! Apply WebSocket v2 frames (UPDATE, DESTROY, COMMIT) to a local [`Db`].
//! UPDATE payloads carry opaque versioned state bytes (CRDT snapshot/delta).
//!
//! Shared by Iroh live sync (`peer.rs`) and native WS sync sessions.

use std::collections::{HashMap, HashSet};
use std::future::Future;

use super::first_transfer;
use super::outbox::{public_node_origin, Outbox};
use crate::{db::Db, errors::AtomicResult, Storelike};

/// What an import in progress knows about where its data came from.
#[derive(Clone, Debug, Default)]
struct ImportScope {
    /// The peer the data arrived from, when the transport can name one.
    source: Option<String>,
    /// Local drive and subject expected from a server catch-up. Checked
    /// against the actual cascade in the same transaction as the destroy.
    removal: Option<ExpectedRemoval>,
}

/// A signed removal a server catch-up may replay.
#[derive(Clone, Debug)]
pub(crate) struct ExpectedRemoval {
    pub drive: String,
    pub subject: String,
    /// Subjects with a queued edit, read once per catch-up batch.
    pub queued: std::sync::Arc<std::collections::HashSet<Vec<u8>>>,
}

tokio::task_local! {
    /// The import the current task is applying, if any.
    ///
    /// A task-local rather than a process-wide flag (security audit C16):
    /// every peer connection runs its own read loop, and with one global
    /// `AtomicBool` the first connection to finish cleared the flag while a
    /// second was still mid-import, and one connection's peer id was stamped
    /// on writes made for another. The scope now travels with the task that
    /// does the import, so concurrent connections cannot observe each other.
    static IMPORT_SCOPE: ImportScope;
}

tokio::task_local! {
    /// Who passes on the deletions the current task is applying, if anyone.
    static PASSED_ON_BY: crate::agents::ForAgent;
}

/// Run `f`, which applies signed deletions that `by` passes on from what it
/// already holds (`SYNC_DIFF.removeCommits`).
pub(crate) async fn passed_on<F: Future>(by: crate::agents::ForAgent, f: F) -> F::Output {
    PASSED_ON_BY.scope(by, f).await
}

pub(crate) fn passed_on_by() -> Option<crate::agents::ForAgent> {
    PASSED_ON_BY.try_with(Clone::clone).ok()
}

/// Run `f` as an import from `source` (the peer id, when the transport knows
/// one). Inside it, [`is_importing`] is true and [`current_import_source`]
/// returns `source`, for this task only.
///
/// The write that emits `DbEvent::Changed` reads the source synchronously,
/// while the import is still on the stack, so the event carries the peer it
/// came from. That is what makes echo suppression deterministic: a flag the
/// live push loop checks when it eventually processes the event cannot work,
/// because the push loop is a separate task consuming a broadcast channel and
/// may not be scheduled until after the import has finished. Two idle nodes
/// then trade the same snapshot forever (see `peer.rs`'s live read loop).
pub async fn import_scope<F: Future>(source: Option<String>, f: F) -> F::Output {
    IMPORT_SCOPE
        .scope(
            ImportScope {
                source,
                removal: None,
            },
            f,
        )
        .await
}

/// A missed deletion is replayed as a signed commit. A missing envelope
/// can be a cascaded child, which its signed parent deletes with it. Never
/// convert a missing or rejected signature into an unconditional DESTROY.
///
/// Unlike the Iroh (`peer.rs` `apply_peer_remove`) and browser peer paths,
/// this refuses a removal that would discard a queued edit. Those paths do
/// not have the guard yet; giving all three one helper is a follow-up.
#[cfg(feature = "ws")]
pub(crate) async fn apply_server_removals(
    store: &Db,
    drive: String,
    remove: Vec<String>,
    envelopes: &std::collections::HashMap<String, String>,
) {
    use super::engine::{ingest_commit, CommitIngestOpts};
    if !remove.iter().any(|subject| envelopes.contains_key(subject)) {
        return;
    }
    let queued = match super::outbox::queued_subjects(store) {
        Ok(queued) => std::sync::Arc::new(queued),
        Err(e) => {
            tracing::warn!("Skipping server removals, outbox unreadable: {e}");
            return;
        }
    };
    let opts = CommitIngestOpts::peer();
    let origin = store.get_base_domain();
    for subject in remove {
        let Some(json) = envelopes.get(&subject) else {
            continue;
        };
        let key = crate::Subject::from_raw(&subject, origin.as_deref()).pure_id();
        let scope = ImportScope {
            source: None,
            removal: Some(ExpectedRemoval {
                drive: drive.clone(),
                subject: key,
                queued: queued.clone(),
            }),
        };
        if let Err(e) = IMPORT_SCOPE
            .scope(
                scope,
                // The drive's own server.
                passed_on(
                    crate::agents::ForAgent::Sudo,
                    ingest_commit(store, json, &opts),
                ),
            )
            .await
        {
            tracing::warn!(%subject, "Skipping server removal: {e}");
        }
    }
}

pub(crate) fn expected_removal() -> Option<ExpectedRemoval> {
    IMPORT_SCOPE.try_with(|s| s.removal.clone()).ok().flatten()
}

/// True while the current task is applying remote data (see [`import_scope`]).
pub fn is_importing() -> bool {
    IMPORT_SCOPE.try_with(|_| ()).is_ok()
}

/// The peer id to attribute a write made by the current task to, for echo
/// suppression. `None` outside an import, or inside one from a transport
/// that names no peer.
pub fn current_import_source() -> Option<String> {
    IMPORT_SCOPE.try_with(|s| s.source.clone()).ok().flatten()
}

/// `Tree::PluginMeta` prefix for Loro deltas that arrived before their causal
/// base (G4). Key: prefix, snapshot key, `0x00`, blake3 of the bytes.
const PARKED_PREFIX: &str = "loro_parked\0";

fn parked_prefix(key: &str) -> Vec<u8> {
    format!("{PARKED_PREFIX}{key}\0").into_bytes()
}

/// Keep a delta whose ops Loro parked as pending. A stored snapshot drops
/// pending ops, so without this the delta would be gone once its base
/// arrives. Only call after the write was admitted.
pub(crate) fn park_update(store: &Db, key: &str, update: &[u8]) -> AtomicResult<()> {
    let mut parked_key = parked_prefix(key);
    parked_key.extend_from_slice(blake3::hash(update).as_bytes());
    store
        .kv
        .insert(crate::db::trees::Tree::PluginMeta, &parked_key, update)
}

/// How an incoming delta went into a doc.
pub(crate) struct Imported {
    /// The delta added ops to the doc.
    pub changed: bool,
    /// Some of its ops wait for a base the doc lacks.
    pub pending: bool,
}

/// The causality guard for sync imports (the `/commit` path has its own):
/// import `update` into `doc` and report whether it changed anything and
/// whether ops were left pending. When it changed the doc, the deltas parked
/// for `key` are imported too, since their base may have just arrived.
/// Retire deltas only when the stored snapshot already covers their ops.
pub(crate) fn import_with_parked(
    store: &Db,
    key: &str,
    doc: &crate::loro::AtomicLoroDoc,
    update: &[u8],
) -> AtomicResult<Imported> {
    let before = doc.oplog_vv();
    let pending = doc.import_update_status(update)?;
    let changed = doc.oplog_vv() != before;
    if changed {
        let tree = crate::db::trees::Tree::PluginMeta;
        let parked: Vec<_> = store
            .kv
            .scan_prefix(tree, &parked_prefix(key))
            .collect::<AtomicResult<_>>()?;
        // The doc can include earlier entries of a batch that might still
        // fail, or the incoming update itself might supply the parked ops.
        // Only the stored snapshot's version vector proves they are safe
        // to forget. Read its header at most once, only on duplicate replay.
        let stored = std::cell::OnceCell::new();
        for (parked_key, bytes) in parked {
            let before = doc.oplog_vv();
            if !matches!(doc.import_update_status(&bytes), Ok(false)) || doc.oplog_vv() != before {
                continue;
            }
            let persisted = stored.get_or_init(|| {
                let snapshot = store.get_loro_snapshot_bytes(key)?;
                crate::loro::AtomicLoroDoc::update_range(&snapshot)
                    .ok()
                    .map(|(_, end)| end)
            });
            if persisted.as_ref().is_some_and(|vv| {
                crate::loro::AtomicLoroDoc::update_range(&bytes)
                    .is_ok_and(|(_, end)| vv.includes_vv(&end))
            }) {
                let _ = store.kv.remove(tree, &parked_key);
            }
        }
    }
    Ok(Imported { changed, pending })
}

/// Import a remote UPDATE frame into the local store. Trusted callers only —
/// merges and persists unconditionally, with no admission check. Live-sync
/// transports that receive data from a peer whose write rights aren't already
/// established (i.e. Iroh's live loop) must use [`resolve_update`] +
/// [`persist_update`] instead, so a check can run before anything is written.
pub async fn apply_state_update(store: &Db, subject: &str, state_bytes: &[u8]) -> AtomicResult<()> {
    import_scope(None, async {
        match resolve(store, subject, state_bytes).await {
            Resolution::Update(resolved) => persist_update(store, subject, *resolved).await?,
            Resolution::Parked(key) => park_update(store, &key, state_bytes)?,
            Resolution::Known | Resolution::Nothing => {}
        }
        Ok(())
    })
    .await
}

/// [`apply_state_update`] for many subjects in one write: every state is merged
/// and materialized first, then they are persisted together, so pages the
/// batch touches repeatedly are written once. Returns how many were applied;
/// a state that does not decode is skipped and does not fail the rest. With
/// `defer_search` the search entries are left for [`crate::search::index_pending`].
pub async fn apply_state_updates(
    store: &Db,
    items: &[(String, Vec<u8>)],
    defer_search: bool,
) -> AtomicResult<usize> {
    let skipped = apply_state_updates_skipped(store, items, defer_search).await?;
    Ok(items.len() - skipped.len())
}

/// The worker combines several callers into one transaction. Return the
/// positions of unapplied inputs so each caller receives its own count.
pub async fn apply_state_updates_skipped(
    store: &Db,
    items: &[(String, Vec<u8>)],
    defer_search: bool,
) -> AtomicResult<Vec<usize>> {
    apply_batch(store, items, defer_search, None).await
}

/// [`apply_state_updates_skipped`] for what the server at `origin` sent. A
/// server's updates are applied only to the drives it hosts:
///
/// - Something stored here takes updates from the server recorded for its
///   drive ([`Outbox::drive_server`], for the account that is the agent of
///   `store`), and moves only to a drive that is recorded there too, or that
///   this store does not hold.
/// - Something new is stored when its drive is recorded for this server, or is
///   not held here and recorded nowhere.
/// - What was found on this server ([`note_found`]) can be refreshed from it.
///
/// An item left out does not fail the rest.
pub async fn apply_server_updates(
    store: &Db,
    items: &[(String, Vec<u8>)],
    origin: &str,
) -> AtomicResult<Vec<usize>> {
    apply_batch(store, items, false, Some(&HostedBy::new(store, origin))).await
}

/// [`apply_server_updates`] for a `SYNC_PUSH`. When someone moved a resource
/// from a drive on another server to one that this server hosts, neither server
/// alone can say so. The commit that moved it can: it travels with the push,
/// signed by its author, and is applied like any signed commit, with the
/// author's rights in both drives as they are known here. After that the
/// resource is in a drive of this server, which can then update it.
///
/// A server keeps the commit that a resource arrived with, also after later
/// edits. An older server does not; then the resource stays where it is.
#[cfg(feature = "ws")]
pub(crate) async fn apply_server_push(
    store: &Db,
    items: &[(String, Vec<u8>)],
    envelopes: &[(String, String)],
    origin: &str,
) -> AtomicResult<Vec<usize>> {
    let mut skipped = apply_server_updates(store, items, origin).await?;
    let server = HostedBy::new(store, origin);
    // Again after each move: what sits in a moved folder can follow it.
    loop {
        let mut moved = false;
        for &i in &skipped {
            let (subject, state) = &items[i];
            for (_, json) in envelopes.iter().filter(|(about, _)| about == subject) {
                match server.apply_signed_move(subject, state, json).await {
                    Ok(true) => {
                        moved = true;
                        break;
                    }
                    Ok(false) => {}
                    Err(e) => tracing::warn!(%subject, "Skipping a signed move: {e}"),
                }
            }
        }
        if !moved {
            return Ok(skipped);
        }
        let again: Vec<_> = skipped.iter().map(|&i| items[i].clone()).collect();
        let left = apply_server_updates(store, &again, origin).await?;
        // Nothing was let in by it, so another round would not help either.
        if left.len() == skipped.len() {
            return Ok(skipped);
        }
        skipped = left.into_iter().map(|i| skipped[i]).collect();
    }
}

/// The drive on this server that an update it sent moves `subject` to, for a
/// resource that is stored here in another drive.
#[cfg(feature = "ws")]
pub(crate) async fn moved_to(
    store: &Db,
    subject: &str,
    state_bytes: &[u8],
    origin: &str,
) -> Option<String> {
    let update = resolve_update(store, subject, state_bytes).await?;
    let to = stored_drive(store, &update.resource).await;
    let key = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());
    (store.has_stored_resource(&key)
        && to != update.drive_subject
        && HostedBy::new(store, origin).hosts(&to) == Some(true))
    .then_some(to)
}

/// [`apply_destroy`] for a `DESTROY` of the server at `origin`, only for a
/// resource in a drive that it hosts. A frame can arrive after the slot it is
/// about was made again: `at` (Unix ms) tells the two apart.
pub async fn apply_server_destroy(
    store: &Db,
    subject: &str,
    at: Option<i64>,
    origin: &str,
) -> AtomicResult<()> {
    let subj = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());
    let _guard = store.subject_locks.lock(&subj.pure_id()).await;
    if let Some(drive) = resolve_destroy_drive(store, subject).await {
        let server = HostedBy::new(store, origin);
        if !server.may_update(&subj, &drive) {
            server.log_skipped(subject);
            return Ok(());
        }
    }
    if let Some(at) = at.filter(|_| store.has_stored_resource(&subj)) {
        return import_scope(None, store.remove_resource_at(&subj, Some(at))).await;
    }
    apply_destroy(store, subject).await
}

/// Whether the server at `origin` hosts `drive` for the agent of `store`.
pub fn is_hosted_by(store: &Db, drive: &str, origin: &str) -> bool {
    HostedBy::new(store, origin).is_recorded_for(drive) == Some(true)
}

/// Whether the server at `origin` may bring `drive`: not one that is held here
/// and belongs to another server, or to none.
pub(crate) fn may_serve(store: &Db, drive: &str, origin: &str) -> bool {
    HostedBy::new(store, origin).hosts(drive) != Some(false)
}

fn found_prefix(drive: &str) -> String {
    format!("found-on:{}\0", crate::Subject::from(drive).pure_id())
}

fn found_key(store: &Db, drive: &str) -> AtomicResult<String> {
    let agent = store.get_default_agent()?.subject.pure_id();
    Ok(found_prefix(drive) + &agent)
}

/// Something in `drive`, which is not kept here, was found on `origin`. That
/// server may refresh it. Only [`HostedBy`] reads this: it says nothing about
/// where edits go ([`Outbox::drive_server`]), and ends when a server is
/// recorded or the drive itself arrives. The first find stays.
pub fn note_found(store: &Db, drive: &str, origin: &str) -> AtomicResult<()> {
    let key = found_key(store, drive)?;
    let tree = crate::db::trees::Tree::PluginMeta;
    if Outbox::drive_server(store, drive)?.is_some()
        || store.kv.contains_key(tree, key.as_bytes())?
    {
        return Ok(());
    }
    let origin = public_node_origin(origin);
    store.kv.insert(tree, key.as_bytes(), origin.as_bytes())
}

/// `drive` arrived in another way, or got a server: end [`note_found`].
pub(crate) fn forget_found(store: &Db, drive: &str) -> AtomicResult<()> {
    let tree = crate::db::trees::Tree::PluginMeta;
    let notes: Vec<_> = store
        .kv
        .scan_prefix(tree, found_prefix(drive).as_bytes())
        .collect::<AtomicResult<_>>()?;
    for (key, _) in notes {
        store.kv.remove(tree, &key)?;
    }
    Ok(())
}

/// The drives of one server, for [`apply_server_updates`].
struct HostedBy<'a> {
    store: &'a Db,
    origin: &'a str,
}

impl<'a> HostedBy<'a> {
    fn new(store: &'a Db, origin: &'a str) -> Self {
        let origin = public_node_origin(origin);
        Self { store, origin }
    }

    /// `None` for a drive that is not held here and has no recorded server. One
    /// that something was found of counts as this server's as long as no more
    /// than its root is here.
    fn hosts(&self, drive: &str) -> Option<bool> {
        self.is_recorded_for(drive).or_else(|| {
            let held = self.store.has_stored_resource(&drive.into());
            let root_only = first_transfer::is_unfinished(self.store, drive)
                && !first_transfer::is_cut_off(self.store, drive);
            if (!held || root_only) && self.found(drive) {
                return Some(true);
            }
            held.then_some(false)
        })
    }

    fn found(&self, drive: &str) -> bool {
        let tree = crate::db::trees::Tree::PluginMeta;
        found_key(self.store, drive)
            .and_then(|key| self.store.kv.get(tree, key.as_bytes()))
            .is_ok_and(|origin| origin.as_deref() == Some(self.origin.as_bytes()))
    }

    /// `None` without a record, where a web address names its own server.
    fn is_recorded_for(&self, drive: &str) -> Option<bool> {
        match Outbox::drive_server(self.store, drive) {
            Ok(Some(server)) => return Some(server == self.origin),
            Ok(None) => {}
            Err(_) => return Some(false),
        }
        let subject = crate::Subject::from(drive);
        if let crate::Subject::External(url) = &subject {
            if public_node_origin(&url.origin().ascii_serialization()) == self.origin {
                return Some(true);
            }
        }
        None
    }

    /// Apply the signed commit `json` when it brings the stored `subject` to a
    /// drive of this server. `state` is what came with it.
    #[cfg(feature = "ws")]
    async fn apply_signed_move(
        &self,
        subject: &str,
        state: &[u8],
        json: &str,
    ) -> AtomicResult<bool> {
        use super::engine::{ingest_commit, CommitIngestOpts};
        let key = crate::Subject::from_raw(subject, self.store.get_base_domain().as_deref());
        if !self.store.has_stored_resource(&key) {
            return Ok(false);
        }
        let stored = self.store.get_resource(&key).await?;
        let history = stored.build_state_doc()?;
        history.import_update(state)?;
        let json = crate::envelopes::whole(json, &history).ok_or("incomplete commit")?;
        let commit = crate::commit::Commit::from_json_ad(&json)?;
        if commit.subject.pure_id() != key.pure_id() || commit.destroy == Some(true) {
            return Ok(false);
        }
        // Only what the commit itself holds, not the rest of `state`.
        let applied = commit.apply_changes(stored).await?;
        let to = stored_drive(self.store, &applied.resource_new).await;
        if self.hosts(&to) != Some(true) {
            return Ok(false);
        }
        // A commit that builds on changes this store lacks is refused.
        let opts = CommitIngestOpts {
            validate_loro_causality: true,
            ..CommitIngestOpts::peer()
        };
        import_scope(None, ingest_commit(self.store, &json, &opts)).await?;
        Ok(true)
    }

    /// Whether the stored `subject`, which is in `drive`, takes updates.
    fn may_update(&self, subject: &crate::Subject, drive: &str) -> bool {
        let profile = own_profile_drive(self.store, &subject.pure_id());
        self.hosts(profile.as_deref().unwrap_or(drive))
            .unwrap_or_else(|| {
                // One shared document, in a drive this account cannot read: the
                // server is recorded under the drive that the document names.
                self.store
                    .get_resource_shallow(subject)
                    .is_ok_and(|stored| {
                        stored
                            .get_drive()
                            .is_some_and(|named| self.hosts(named.as_str()) == Some(true))
                    })
            })
    }

    /// Whether something here waits for the missing `parent`, and is in a drive
    /// that this server does not host. Its parent would take it along.
    async fn has_other_children(&self, parent: &crate::Subject) -> bool {
        let query = super::engine::reference_query(crate::urls::PARENT, parent.clone());
        let Ok(children) = self.store.query(&query).await else {
            return false;
        };
        children.subjects.iter().any(|child| {
            let named = self.store.get_resource_shallow(child).ok();
            named
                .and_then(|child| child.get_drive())
                .is_some_and(|drive| self.hosts(drive.as_str()) == Some(false))
        })
    }

    fn log_skipped(&self, subject: &str) {
        tracing::warn!(%subject, server = %self.origin, "Skipping an update: this server does not host its drive");
    }

    /// The keys in `batch` that must not be written. A parent is judged before
    /// its children, wherever it is in the batch.
    async fn refused(&self, batch: &HashMap<&str, Merged<'_>>) -> HashSet<String> {
        let parent_of = |resource: &crate::Resource| {
            let parent = resource.get(crate::urls::PARENT).ok()?.to_string();
            let origin = self.store.get_base_domain();
            Some(crate::Subject::from_raw(&parent, origin.as_deref()).pure_id())
        };
        let mut drives: HashMap<String, String> = HashMap::new();
        let mut refused = HashSet::new();
        let mut seen = HashSet::new();
        for key in batch.keys() {
            let mut chain = Vec::new();
            let mut next = Some(key.to_string());
            while let Some(key) = next.take() {
                if let Some(merged) = batch.get(key.as_str()) {
                    if seen.insert(key.clone()) {
                        next = parent_of(merged.resource);
                        chain.push((key, merged));
                    }
                }
            }
            for (key, merged) in chain.into_iter().rev() {
                let subject = crate::Subject::from(key.as_str());
                let stored = self.store.has_stored_resource(&subject);
                let staged = |key: &str| drives.get(key).cloned();
                let to = stored_drive_with(self.store, merged.resource, Some(&staged)).await;
                let orphan = parent_of(merged.resource).is_some_and(|parent| {
                    refused.contains(&parent)
                        && !self.store.has_stored_resource(&parent.as_str().into())
                });
                let admitted = !orphan
                    && if stored {
                        self.may_update(&subject, &merged.drive)
                            && (to == merged.drive || self.hosts(&to) != Some(false))
                    } else {
                        self.hosts(&to) != Some(false) && !self.has_other_children(&subject).await
                    };
                if admitted {
                    drives.insert(key, to);
                } else {
                    refused.insert(key);
                }
            }
        }
        refused
    }
}

/// What a batch makes of one subject, and the drive it was in before that.
struct Merged<'a> {
    resource: &'a crate::Resource,
    drive: String,
}

async fn apply_batch(
    store: &Db,
    items: &[(String, Vec<u8>)],
    defer_search: bool,
    server: Option<&HostedBy<'_>>,
) -> AtomicResult<Vec<usize>> {
    import_scope(None, async {
        // Each entry is a read-merge-write of its stored snapshot, and the
        // write replaces it. Hold every subject's lock from before the first
        // read until the batch is written, as `import_sync_push` does: a local
        // commit landing in between was otherwise overwritten by the snapshot
        // this batch read, and its outbox entry then had nothing left to send
        // (E1, sync audit 9 Dec). Sorted, so two batches cannot deadlock; the
        // import-identity locks the write takes come after these, as there.
        let base_domain = store.get_base_domain();
        let subject_keys: Vec<String> = items
            .iter()
            .map(|(subject, _)| crate::Subject::from_raw(subject, base_domain.as_deref()).pure_id())
            .collect();
        let keys: std::collections::BTreeSet<_> = subject_keys.iter().collect();
        let mut subject_guards = Vec::with_capacity(keys.len());
        for key in keys {
            subject_guards.push(store.subject_locks.lock(key).await);
        }

        // The projection writer takes the last row per key. A second
        // update in this batch must therefore build on the first one,
        // even when the sender switched identifier spelling.
        let mut entries: Vec<(crate::Resource, Option<Vec<u8>>)> = Vec::with_capacity(items.len());
        let mut skipped = Vec::new();
        let mut latest = HashMap::<&str, usize>::new();
        // Of each entry: its position in `items`, and its drive before this.
        let mut sources = Vec::with_capacity(items.len());
        // From a server, kept only once the item is admitted.
        let mut to_park = Vec::new();
        for (i, ((subject, state_bytes), key)) in items.iter().zip(&subject_keys).enumerate() {
            let prior = latest
                .get(key.as_str())
                .and_then(|&i| entries[i].1.as_deref());
            match resolve_on(store, subject, state_bytes, prior).await {
                Resolution::Update(resolved) => {
                    match &resolved.pending {
                        Some((_, update)) if server.is_some() => {
                            to_park.push((key, update.clone()));
                        }
                        Some((key, update)) => park_update(store, key, update)?,
                        None => {}
                    }
                    latest.insert(key, entries.len());
                    sources.push((i, resolved.drive_subject));
                    entries.push((resolved.resource, Some(resolved.snapshot)));
                }
                resolution @ (Resolution::Parked(_) | Resolution::Known) => {
                    let parked = matches!(resolution, Resolution::Parked(_));
                    // A delta without its base says nothing about its drive.
                    // When nothing is stored either, a catch-up brings both.
                    let admitted = match server {
                        Some(server) => resolve_destroy_drive(store, key)
                            .await
                            .is_some_and(|drive| server.may_update(&key.as_str().into(), &drive)),
                        None => true,
                    };
                    if let (Some(server), false) = (server, admitted) {
                        server.log_skipped(subject);
                    } else if parked {
                        park_update(store, key, state_bytes)?;
                    }
                    if parked || !admitted {
                        skipped.push(i);
                    }
                }
                Resolution::Nothing => skipped.push(i),
            }
        }

        if let Some(server) = server {
            let batch = latest
                .iter()
                .map(|(&key, &at)| {
                    let resource = &entries[at].0;
                    let drive = sources[at].1.clone();
                    (key, Merged { resource, drive })
                })
                .collect();
            let refused = server.refused(&batch).await;
            for (key, update) in to_park {
                if !refused.contains(key) {
                    park_update(store, key, &update)?;
                }
            }
            if !refused.is_empty() {
                let mut source = sources.iter();
                entries.retain(|_| {
                    let i = source.next().map(|(i, _)| *i).unwrap_or_default();
                    let keep = !refused.contains(&subject_keys[i]);
                    if !keep {
                        server.log_skipped(&items[i].0);
                        skipped.push(i);
                    }
                    keep
                });
                skipped.sort_unstable();
            }
        }

        let has_import_identity = entries
            .iter()
            .any(|(resource, _)| crate::import_identity::identity(resource).is_some());
        let written = store
            .persist_replicated_resources_prepared(entries, defer_search, None)
            .await?;
        // Change notifications may lead to writes of these same subjects.
        drop(subject_guards);
        store.finish_replicated_resources(written).await;
        // As `persist_replicated_resources_opts`: localId receipts must
        // survive a process kill before acknowledgement.
        if has_import_identity {
            store.flush()?;
        }

        Ok(skipped)
    })
    .await
}

/// A merged-in-memory UPDATE, not yet persisted. Lets the caller resolve the
/// target drive and run an admission check before any bytes are written.
pub struct ResolvedUpdate {
    snapshot: Vec<u8>,
    resource: crate::Resource,
    pub drive_subject: String,
    /// The snapshot key and the incoming delta, when some of its ops wait
    /// for a base this store lacks. [`persist_update`] parks it.
    pending: Option<(String, Vec<u8>)>,
}

impl ResolvedUpdate {
    /// What the resource would become.
    pub fn resource(&self) -> &crate::Resource {
        &self.resource
    }

    /// [`super::engine::check_pushed_identity`] for an update of `subject`,
    /// and what `agent` may send of an app.
    #[cfg(feature = "iroh")]
    pub(crate) async fn check_identity(
        &self,
        store: &Db,
        subject: &str,
        agent: &crate::agents::ForAgent,
    ) -> AtomicResult<()> {
        let subject = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());
        let existing = store.get_resource(&subject).await.ok();
        // What waits for its base is not in the resource yet.
        if self.pending.is_some() {
            store
                .refuse_app_state(agent, existing.as_ref(), None, None)
                .await?;
        }
        store
            .refuse_app_state(agent, existing.as_ref(), Some(&self.resource), None)
            .await?;
        let id = subject.pure_id();
        super::engine::check_pushed_identity(&id, &self.resource, existing.as_ref())?;
        if crate::identifiers::is_slot_id(&id) {
            let limit = crate::utils::now() + crate::commit::ACCEPTABLE_TIME_DIFFERENCE;
            crate::slot::check_new_marks(&self.resource, existing.as_ref(), limit)?;
        }
        Ok(())
    }
}

enum Resolution {
    Update(Box<ResolvedUpdate>),
    /// Every op of the delta waits for a missing base; nothing to apply yet.
    /// Holds the snapshot key to park it under.
    Parked(String),
    /// This store already holds every op of the delta.
    Known,
    Nothing,
}

/// Merge `state_bytes` into the subject's existing (or a fresh) Loro doc and
/// materialize the resulting resource — entirely in memory, no persistence.
/// Returns `None` when there's nothing meaningful to apply: an empty payload,
/// bytes that don't decode against either an existing or a fresh doc, or a
/// merged doc that fails to materialize into resource propvals. The last case
/// is a deliberate tightening vs. the old unconditional-persist behavior: if
/// we can't derive a resource (and therefore can't resolve its drive), we
/// can't run an admission check, so we don't persist — fail closed, not open.
/// A delta whose ops all wait for a base this store lacks (Loro parks them as
/// pending) changes nothing, so it does not resolve either.
pub async fn resolve_update(
    store: &Db,
    subject: &str,
    state_bytes: &[u8],
) -> Option<ResolvedUpdate> {
    match resolve(store, subject, state_bytes).await {
        Resolution::Update(resolved) => Some(*resolved),
        Resolution::Parked(_) | Resolution::Known | Resolution::Nothing => None,
    }
}

/// A delta every op of which waits for a base this store lacks, with the drive
/// to run the admission check on before [`park_resolved`] keeps it.
pub struct ParkedUpdate {
    pub(super) key: String,
    update: Vec<u8>,
    /// The drive of the already stored resource, never read from the delta.
    pub drive_subject: String,
}

/// What a live-sync UPDATE resolves to; see [`resolve_live_update`].
pub enum LiveUpdate {
    Update(Box<ResolvedUpdate>),
    Park(ParkedUpdate),
    Nothing,
}

/// [`resolve_update`] for a transport that must admit every write (Iroh's live
/// loop), which also hands back a delta that only parks. That delta changes
/// nothing yet, but dropping it loses the edit until the next reconcile, so
/// the caller admits it against the stored resource's drive and then calls
/// [`park_resolved`]. A delta for a subject this store has no resource for
/// resolves to [`LiveUpdate::Nothing`]: with no drive there is no check to run.
pub async fn resolve_live_update(store: &Db, subject: &str, state_bytes: &[u8]) -> LiveUpdate {
    match resolve(store, subject, state_bytes).await {
        Resolution::Update(resolved) => LiveUpdate::Update(resolved),
        Resolution::Parked(key) => {
            let subj = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());
            match store.get_resource(&subj).await {
                Ok(existing) => LiveUpdate::Park(ParkedUpdate {
                    key,
                    update: state_bytes.to_vec(),
                    drive_subject: stored_drive(store, &existing).await,
                }),
                Err(_) => LiveUpdate::Nothing,
            }
        }
        Resolution::Known | Resolution::Nothing => LiveUpdate::Nothing,
    }
}

/// Keep a [`ParkedUpdate`]. Call only after an admission check on its
/// `drive_subject` has passed.
pub fn park_resolved(store: &Db, parked: ParkedUpdate) -> AtomicResult<()> {
    park_update(store, &parked.key, &parked.update)
}

/// Which drive owns `resource`, for sending an edit to the right place. An
/// agent has no parent: only the local identity's personal drive carries its
/// own profile, even when another workspace is active.
pub(super) async fn owning_drive(store: &Db, resource: &crate::Resource) -> String {
    match own_profile_drive(store, &resource.get_subject().pure_id()) {
        Some(drive) => drive,
        None => stored_drive(store, resource).await,
    }
}

pub(super) fn own_profile_drive(store: &Db, subject: &str) -> Option<String> {
    let agent = store.get_default_agent().ok()?;
    if agent.subject.pure_id() != subject {
        return None;
    }
    crate::genesis::GenesisCert::private_drive_subject(agent.private_key.as_deref()?).ok()
}

/// The drive a stored resource is judged by: the one it is in now, else the
/// furthest ancestor known here.
async fn stored_drive(store: &Db, resource: &crate::Resource) -> String {
    stored_drive_with(store, resource, None).await
}

/// [`stored_drive`] when some of the parents are about to be written.
async fn stored_drive_with(
    store: &Db,
    resource: &crate::Resource,
    staged: Option<&crate::hierarchy::StagedDrives<'_>>,
) -> String {
    match crate::hierarchy::current_drive_with(store, resource, staged).await {
        Some(drive) => drive.to_string(),
        None => parent_drive(store, resource).await,
    }
}

/// The drive of `resource` going by its parent alone. When the chain ends at a
/// missing ancestor, the furthest known one stands in: naming a drive that is
/// not held here would let the open policy admit anyone. Only a resource
/// without a parent on this node is its own root.
async fn parent_drive(store: &Db, resource: &crate::Resource) -> String {
    let own = resource.get_subject().to_string();
    let Ok(parent) = resource.get(crate::urls::PARENT) else {
        return own;
    };
    let parent = crate::Subject::from(parent.to_string());
    let walked = crate::hierarchy::drive_of_parent(store, &parent, None).await;
    match walked.or_last() {
        Some(drive) => drive,
        // An agent resolves without a stored row.
        None if store.get_resource(&parent).await.is_ok() => parent.to_string(),
        None => own,
    }
}

async fn resolve(store: &Db, subject: &str, state_bytes: &[u8]) -> Resolution {
    resolve_on(store, subject, state_bytes, None).await
}

async fn resolve_on(
    store: &Db,
    subject: &str,
    state_bytes: &[u8],
    staged: Option<&[u8]>,
) -> Resolution {
    if state_bytes.is_empty() {
        return Resolution::Nothing;
    }

    let snapshot_key =
        crate::Subject::from_raw(subject, store.get_base_domain().as_deref()).pure_id();
    let mut pending = None;
    // The delta added no ops. Writing it anyway fires a change event, which the
    // live push relays to every peer but the sender, so three live nodes pass
    // one snapshot round forever, each round a durable write.
    let mut known = false;
    let stored = if staged.is_none() {
        store.get_loro_snapshot_bytes(&snapshot_key)
    } else {
        None
    };
    let base = staged.or(stored.as_deref());
    // An update can arrive even before the first full snapshot. Run the
    // same dependency check on a fresh document and on a stored one.
    let doc = base
        .and_then(|bytes| crate::loro::AtomicLoroDoc::from_snapshot(bytes).ok())
        .unwrap_or_default();
    match import_with_parked(store, &snapshot_key, &doc, state_bytes) {
        Ok(Imported {
            pending: true,
            changed: false,
        }) => return Resolution::Parked(snapshot_key),
        Ok(imported) if imported.pending => {
            pending = Some((snapshot_key.clone(), state_bytes.to_vec()));
        }
        Ok(imported) => known = !imported.changed,
        Err(e) => {
            tracing::warn!(%subject, error = %e, "Could not import resource update");
            return Resolution::Nothing;
        }
    }

    let snapshot = doc.export_snapshot();

    let subj = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());
    let existing = store.get_resource(&subj).await.ok();
    // Only when the resource itself is stored too: a snapshot without its
    // resource still needs this write to restore it.
    if known && existing.is_some() {
        return Resolution::Known;
    }

    // The authoritative drive_subject MUST NOT be read from the resource
    // after merging the incoming delta — `DRIVE_PROP` is an ordinary,
    // last-write-wins property like any other, so a malicious peer could
    // assert it in their payload to make an existing, protected resource get
    // checked against a drive of their choosing (their own, or one that
    // doesn't exist locally to hit the bootstrap carve-out), bypassing the
    // real drive's admission/ACL entirely. Same class of bug as the
    // IS_A: [Agent] spoof fixed in commit.rs (`7ae8bcc1`).
    // For a new subject, leave the drive unset here: resolve via PARENT below,
    // rather than trusting a directly asserted DRIVE_PROP on the payload.
    // Admission/ACL checks still apply to the resolved drive; without a locally
    // resolving parent, the subject itself is treated as the drive root.
    let drive_subject = match &existing {
        // Existing subject: its already-stored drive is authoritative,
        // captured BEFORE the incoming delta is merged. Never re-derived
        // from post-merge state.
        Some(existing) => Some(stored_drive(store, existing).await),
        None => None,
    };

    let mut resource = existing.unwrap_or_else(|| crate::Resource::new(subject.to_string()));
    if resource
        .apply_state_doc_with_snapshot(doc, snapshot.clone())
        .is_err()
    {
        return Resolution::Nothing;
    }

    let drive_subject = match drive_subject {
        Some(d) => d,
        None => {
            // Genuinely new subjects must not trust a directly-asserted
            // DRIVE_PROP in the payload. Resolve through PARENT instead
            // (mirrors commit.rs's safety net). A lied-about PARENT cannot
            // escalate: admission and ACLs then check the claimed drive, and
            // an attacker gains nothing by pointing at a drive they do not
            // control. No parent (or no local parent) makes this a drive root,
            // so it falls back to its own subject.
            parent_drive(store, &resource).await
        }
    };

    Resolution::Update(Box::new(ResolvedUpdate {
        snapshot,
        resource,
        drive_subject,
        pending,
    }))
}

/// Persist a previously [`resolve_update`]d write. Call only after an
/// admission check on `resolved.drive_subject` has passed.
pub async fn persist_update(
    store: &Db,
    subject: &str,
    resolved: ResolvedUpdate,
) -> AtomicResult<()> {
    let snapshot_key =
        crate::Subject::from_raw(subject, store.get_base_domain().as_deref()).pure_id();

    // Exclusive for the same reason `apply_commit` is: persistence replaces
    // the stored snapshot, so a concurrent commit must not be clobbered.
    let _subject_guard = store.subject_locks.lock(&snapshot_key).await;
    if let Some((key, update)) = &resolved.pending {
        park_update(store, key, update)?;
    }

    // `resolved` was built from a read taken before the lock, so re-merge it
    // into whatever is stored *now*. Safe to do here — unlike a commit, a sync
    // apply only ever adds a peer's operations, so union is the correct
    // outcome. Re-importing already-known operations is a Loro no-op.
    let doc = match store.kv.get(
        crate::db::trees::Tree::LoroSnapshots,
        snapshot_key.as_bytes(),
    )? {
        Some(current) => {
            let doc = crate::loro::AtomicLoroDoc::from_snapshot(&current)?;
            doc.import_update(&resolved.snapshot)?;
            doc
        }
        None => crate::loro::AtomicLoroDoc::from_snapshot(&resolved.snapshot)?,
    };
    let mut resource = resolved.resource;
    resource.apply_state_doc(doc)?;
    // Projection, indexes and snapshot must commit together. Do not acknowledge
    // a snapshot whose searchable resource failed to persist.
    store.persist_replicated_resource(&resource).await
}

/// Remove a resource from the local store (a `DESTROY` frame or a
/// `SYNC_DIFF.remove[]` entry). No admission check runs here: the caller
/// either trusts the source (a mobile replica applying what its hub relayed)
/// or has already run one — the peer transport resolves the drive with
/// [`resolve_destroy_drive`] and checks admission before calling this. Until
/// 2026-09 those two callers went through two identically-bodied functions
/// (`apply_destroy` and `apply_destroy_checked`) that differed in name only.
pub async fn apply_destroy(store: &Db, subject: &str) -> AtomicResult<()> {
    if subject.is_empty() {
        return Ok(());
    }

    import_scope(None, apply_destroy_unchecked(store, subject)).await
}

async fn apply_destroy_unchecked(store: &Db, subject: &str) -> AtomicResult<()> {
    let subj = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());

    // F10 (planning/unified-sync.md): checked BEFORE calling `remove_resource`,
    // and independently of its result. The previous `existed =
    // remove_resource(..).is_ok()` conflated "never existed" with "existed,
    // but the delete transaction failed" (e.g. a transient KV error) — both
    // read as `existed == false`, so a real, still-present resource whose
    // deletion merely failed would be misclassified as unknown and skip its
    // tombstone, leaving it able to resurrect on the next bulk sync.
    let existed = store.get_resource(&subj).await.is_ok();

    // A bulk-sync `SYNC_DIFF.remove[]` entry is peer-supplied; the admission
    // check upstream is per drive, so nothing verified the sender had any
    // relationship to this particular subject. Recording a tombstone for a subject this node has NEVER
    // heard of (never stored, never already tombstoned) isn't a "harmless
    // no-op": it permanently poisons that subject name against future
    // legitimate creation/import (`import_sync_push` and friends skip
    // anything `is_tombstoned`) for a deletion that never happened here. Only
    // record one for a subject we actually have prior history with — either
    // we just deleted it (`existed`) or we already knew about it (a previous,
    // presumably legitimate, tombstone). `record_tombstone` is idempotent, so
    // re-recording an existing tombstone is harmless.
    if !existed && !crate::sync::tombstones::is_tombstoned(store, subject) {
        tracing::warn!(
            "[ws_apply] ignoring DESTROY for locally-unknown subject {} (F10: not recording a phantom tombstone)",
            &subject[..subject.len().min(20)]
        );

        return Ok(());
    }

    // `remove_resource` deletes the resource, its Loro snapshot (keyed by
    // `pure_id()`) and records a tombstone for it and any cascade-deleted
    // children. Best-effort here: even if it errors (e.g. a racing delete
    // already removed it), we still (re-)record the tombstone below so a
    // known-and-tombstoned subject can't lose that protection just because
    // the removal call itself failed.
    let _ = store.remove_resource(&subj).await;

    crate::sync::tombstones::record_tombstone(store, subject);
    tracing::info!("[ws_apply] deleted {}", &subject[..subject.len().min(20)]);
    Ok(())
}

/// The drive an existing resource belongs to, resolved for an admission check
/// before a DESTROY is applied. `None` when the resource doesn't exist
/// locally — there's nothing to check rights against, and (since F10)
/// applying the tombstone for a subject we never stored is now a real no-op
/// (see [`apply_destroy`]), so callers should apply it unconditionally in
/// that case.
pub async fn resolve_destroy_drive(store: &Db, subject: &str) -> Option<String> {
    let subj = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());
    let resource = store.get_resource(&subj).await.ok()?;
    Some(stored_drive(store, &resource).await)
}

#[cfg(test)]
mod resolve_update_drive_spoof_tests {
    use super::*;
    use crate::loro::AtomicLoroDoc;
    use crate::values::Value;

    /// Regression coverage for F2 (planning/unified-sync.md): `resolve_update`
    /// used to read `drive_subject` from the resource AFTER merging the
    /// incoming delta, so a malicious peer could assert `DRIVE_PROP` in their
    /// payload and get an EXISTING, protected resource checked against a
    /// drive of their choosing instead of its real one.
    #[tokio::test]
    async fn existing_resource_ignores_spoofed_drive_in_payload() {
        let db = Db::init_temp("resolve_update_spoof_existing")
            .await
            .unwrap();
        let (_alice, real_drive) = db.setup("Alice").await.unwrap();

        let doc_subject = db
            .create_resource(
                "https://atomicdata.dev/classes/Folder",
                &real_drive,
                "Alice's doc",
                None,
            )
            .await
            .unwrap();

        // Sanity: the resource really did get stamped with the real drive.
        let stored = db.get_resource(&doc_subject.as_str().into()).await.unwrap();
        assert_eq!(
            stored.get(crate::urls::DRIVE_PROP).unwrap().to_string(),
            real_drive
        );

        // Attacker's payload: NOT a fresh, unrelated doc (Loro won't merge
        // properties from an unrelated op history into the resource's real
        // container) — a continuing delta built from the resource's ACTUAL
        // current snapshot, exactly what a peer already synced to this
        // resource (a real attack precondition) would legitimately have.
        let snapshot_key =
            crate::Subject::from_raw(&doc_subject, db.get_base_domain().as_deref()).pure_id();
        let real_snapshot = db
            .kv
            .get(
                crate::db::trees::Tree::LoroSnapshots,
                snapshot_key.as_bytes(),
            )
            .unwrap()
            .expect("resource should have a stored Loro snapshot");
        let spoofed_drive = "https://attacker.example/not-your-drive";
        let malicious = AtomicLoroDoc::from_snapshot(&real_snapshot).unwrap();
        malicious
            .set_property(
                crate::urls::DRIVE_PROP,
                &Value::AtomicUrl(spoofed_drive.to_string().into()),
            )
            .unwrap();
        let malicious_bytes = malicious.export_snapshot();

        let resolved = resolve_update(&db, &doc_subject, &malicious_bytes)
            .await
            .expect("a well-formed snapshot should still resolve");

        assert_eq!(
            resolved.drive_subject, real_drive,
            "the existing resource's real drive must win over a spoofed payload assertion"
        );
        assert_ne!(resolved.drive_subject, spoofed_drive);
    }

    /// Companion: a genuinely new subject with no local parent resolves to
    /// its own subject (drive-root fallback) rather than trusting a directly
    /// asserted DRIVE_PROP with no supporting PARENT.
    #[tokio::test]
    async fn new_subject_with_no_resolvable_parent_falls_back_to_own_subject() {
        let db = Db::init_temp("resolve_update_new_subject_no_parent")
            .await
            .unwrap();
        let _ = db.setup("Alice").await.unwrap();

        let new_subject = "https://example.test/brand-new-resource";
        let spoofed_drive = "https://attacker.example/not-your-drive";
        let malicious = AtomicLoroDoc::new();
        malicious
            .set_property(
                crate::urls::DRIVE_PROP,
                &Value::AtomicUrl(spoofed_drive.to_string().into()),
            )
            .unwrap();
        let malicious_bytes = malicious.export_snapshot();

        let resolved = resolve_update(&db, new_subject, &malicious_bytes)
            .await
            .expect("a well-formed snapshot should still resolve");

        assert_eq!(
            resolved.drive_subject, new_subject,
            "no parent to borrow a drive from — must fall back to its own subject, not the payload's claimed drive"
        );
        assert_ne!(resolved.drive_subject, spoofed_drive);
    }
}

#[cfg(test)]
mod destroy_phantom_tombstone_tests {
    use super::*;
    use crate::sync::tombstones;

    /// F10 (planning/unified-sync.md): a DESTROY for a subject this node has
    /// never heard of must NOT record a tombstone — otherwise a single
    /// unauthenticated bulk-sync `SYNC_DIFF.remove[]` entry for an arbitrary,
    /// never-locally-known subject permanently poisons that subject name
    /// against future legitimate creation/import.
    #[tokio::test]
    async fn destroy_of_unknown_subject_does_not_record_tombstone() {
        let db = Db::init_temp("ws_apply_f10_unknown_subject").await.unwrap();
        let _ = db.setup("Alice").await.unwrap();

        let unknown_subject = "https://example.test/never-existed-here";
        assert!(!tombstones::is_tombstoned(&db, unknown_subject));

        apply_destroy(&db, unknown_subject).await.unwrap();

        assert!(
            !tombstones::is_tombstoned(&db, unknown_subject),
            "F10: DESTROY for a locally-unknown subject must not record a phantom tombstone"
        );
    }

    /// Companion: a DESTROY for a subject we actually had (and just deleted)
    /// still correctly records a tombstone — F10 only tightens the
    /// never-seen-it-before case, it must not break legitimate deletions.
    #[tokio::test]
    async fn destroy_of_known_subject_still_records_tombstone() {
        let db = Db::init_temp("ws_apply_f10_known_subject").await.unwrap();
        let (_alice, drive) = db.setup("Alice").await.unwrap();

        let subject = db
            .create_resource(
                "https://atomicdata.dev/classes/Folder",
                &drive,
                "Alice's doc",
                None,
            )
            .await
            .unwrap();

        apply_destroy(&db, &subject).await.unwrap();

        assert!(
            tombstones::is_tombstoned(&db, &subject),
            "a DESTROY for a subject we actually knew about must still record a tombstone"
        );
    }

    /// Companion: a DESTROY for a subject that's ALREADY tombstoned (e.g. a
    /// duplicate/retried remove entry) is idempotent — the tombstone stays.
    #[tokio::test]
    async fn destroy_of_already_tombstoned_subject_stays_tombstoned() {
        let db = Db::init_temp("ws_apply_f10_already_tombstoned")
            .await
            .unwrap();
        let _ = db.setup("Alice").await.unwrap();

        let subject = "https://example.test/already-gone";
        tombstones::record_tombstone(&db, subject);
        assert!(tombstones::is_tombstoned(&db, subject));

        apply_destroy(&db, subject).await.unwrap();

        assert!(tombstones::is_tombstoned(&db, subject));
    }
}

#[cfg(test)]
mod import_scope_tests {
    use super::*;
    use crate::loro::AtomicLoroDoc;
    use crate::values::Value;

    /// Security audit C16: the import flag and the import source were
    /// process-global, so two peer connections importing at the same time
    /// observed each other: the first to finish cleared the flag for the
    /// second, and a write made for peer A could be stamped with peer B's id.
    /// The scope is per task now; two imports that interleave at every await
    /// each see only their own source, and the task outside sees none.
    #[tokio::test]
    async fn concurrent_imports_do_not_observe_each_other() {
        async fn import_from(peer: &str) -> Vec<Option<String>> {
            import_scope(Some(peer.to_string()), async move {
                let mut seen = Vec::new();
                for _ in 0..8 {
                    // Hand control to the other import between reads, so the
                    // reads below are taken while the other task is mid-import.
                    tokio::task::yield_now().await;
                    assert!(is_importing(), "inside the scope of {peer}");
                    seen.push(current_import_source());
                }
                seen
            })
            .await
        }

        assert!(!is_importing(), "no import is running in this task");
        assert_eq!(current_import_source(), None);

        let a = tokio::spawn(import_from("peer-a"));
        let b = tokio::spawn(import_from("peer-b"));
        let (a, b) = (a.await.unwrap(), b.await.unwrap());

        assert!(a.iter().all(|s| s.as_deref() == Some("peer-a")), "{a:?}");
        assert!(b.iter().all(|s| s.as_deref() == Some("peer-b")), "{b:?}");
        assert!(
            !is_importing(),
            "finishing an import leaves this task alone"
        );
        assert_eq!(current_import_source(), None);
    }

    /// The scope reaches the write: two interleaved imports of two subjects
    /// each emit a `DbEvent::Changed` attributed to their own peer, which is
    /// what the live push loop uses to skip exactly the peer an update came
    /// from.
    #[tokio::test]
    async fn concurrent_imports_stamp_their_own_source_on_the_event() {
        let db = Db::init_temp("import_scope_two_peers").await.unwrap();
        let (_alice, drive) = db.setup("Alice").await.unwrap();
        let mut events = db.subscribe_events();

        let mut imports = Vec::new();
        for (peer, subject) in [
            ("peer-a", "did:ad:import-scope-a"),
            ("peer-b", "did:ad:import-scope-b"),
        ] {
            let doc = AtomicLoroDoc::new();
            doc.set_property(crate::urls::PARENT, &Value::AtomicUrl(drive.clone().into()))
                .unwrap();
            doc.set_property(crate::urls::NAME, &Value::String(format!("from {peer}")))
                .unwrap();
            let bytes = doc.export_snapshot();
            let db = db.clone();
            imports.push(tokio::spawn(import_scope(
                Some(peer.to_string()),
                async move {
                    tokio::task::yield_now().await;
                    let resolved = resolve_update(&db, subject, &bytes).await.unwrap();
                    tokio::task::yield_now().await;
                    persist_update(&db, subject, resolved).await.unwrap();
                },
            )));
        }
        for import in imports {
            import.await.unwrap();
        }

        let mut attributed = std::collections::HashMap::new();
        while let Ok(event) = events.try_recv() {
            if let crate::DbEvent::Changed {
                subject, source_id, ..
            } = event
            {
                attributed.insert(subject.pure_id(), source_id);
            }
        }
        assert_eq!(
            attributed.get("atomic:import-scope-a"),
            Some(&Some("peer-a".to_string()))
        );
        assert_eq!(
            attributed.get("atomic:import-scope-b"),
            Some(&Some("peer-b".to_string()))
        );
    }
}

/// The causality guard on a WebSocket / Iroh `UPDATE` (G4 in the 2026-12 test
/// audit): a delta whose base the receiver lacks must not resolve as an
/// update, and must not be lost once the base arrives.
#[cfg(test)]
mod pending_deps_tests {
    use super::*;
    use crate::loro::AtomicLoroDoc;
    use crate::values::Value;

    /// A folder on a fresh store, plus two deltas made elsewhere: `base` and
    /// `orphan`, which depends on `base`.
    async fn fixture(name: &str) -> (Db, String, Vec<u8>, Vec<u8>) {
        let db = Db::init_temp(name).await.unwrap();
        let (_agent, drive) = db.setup("Alice").await.unwrap();
        let subject = db
            .create_resource(crate::urls::FOLDER, &drive, "Original", None)
            .await
            .unwrap();
        let key = crate::Subject::from_raw(&subject, db.get_base_domain().as_deref()).pure_id();
        let stored = db
            .kv
            .get(crate::db::trees::Tree::LoroSnapshots, key.as_bytes())
            .unwrap()
            .unwrap();
        let device = AtomicLoroDoc::from_snapshot(&stored).unwrap();
        device.use_fresh_peer().unwrap();
        let synced = device.oplog_vv();
        device
            .set_property(
                crate::urls::DESCRIPTION,
                &Value::String("the edit that never arrived".into()),
            )
            .unwrap();
        device.commit_with_message("base");
        let base = device.export_updates_since(&synced);
        let after_base = device.oplog_vv();
        device
            .set_property(crate::urls::NAME, &Value::String("Renamed".into()))
            .unwrap();
        device.commit_with_message("orphan");
        let orphan = device.export_updates_since(&after_base);
        (db, subject, base, orphan)
    }

    async fn stored(db: &Db, subject: &str, prop: &str) -> Option<String> {
        db.get_resource(&subject.into())
            .await
            .unwrap()
            .get(prop)
            .ok()
            .map(|v| v.to_string())
    }

    /// An update this store already holds every op of is not an update: it
    /// must not be written again or announced, or the live push loop relays
    /// it on and three nodes pass the same snapshot round forever.
    #[tokio::test]
    async fn an_update_we_already_hold_does_not_resolve() {
        let (db, subject, base, _orphan) = fixture("ws_apply_known_update").await;
        apply_state_update(&db, &subject, &base).await.unwrap();
        let key = crate::Subject::from_raw(&subject, db.get_base_domain().as_deref()).pure_id();
        let stored_snapshot = db.get_loro_snapshot_bytes(&key).unwrap();
        let mut events = db.subscribe_events();
        for bytes in [&base, &stored_snapshot] {
            assert!(
                resolve_update(&db, &subject, bytes).await.is_none(),
                "a delta that adds no ops must not resolve as an update"
            );
            apply_state_update(&db, &subject, bytes).await.unwrap();
        }
        assert!(
            events.try_recv().is_err(),
            "re-applying what we hold must not fire a change event"
        );
        assert_eq!(
            stored(&db, &subject, crate::urls::DESCRIPTION)
                .await
                .as_deref(),
            Some("the edit that never arrived")
        );
    }

    /// A delta whose ops all park as pending does not resolve as an update.
    #[tokio::test]
    async fn an_update_with_missing_deps_does_not_resolve() {
        let (db, subject, _base, orphan) = fixture("ws_apply_pending_resolve").await;
        assert!(
            resolve_update(&db, &subject, &orphan).await.is_none(),
            "an update none of whose ops can apply must not resolve as one"
        );
    }

    /// The parked ops must survive: once the base arrives, both edits land.
    #[tokio::test]
    async fn an_update_with_missing_deps_lands_once_its_base_arrives() {
        let (db, subject, base, orphan) = fixture("ws_apply_pending_then_base").await;
        apply_state_update(&db, &subject, &orphan).await.unwrap();
        assert_eq!(
            stored(&db, &subject, crate::urls::NAME).await.as_deref(),
            Some("Original"),
            "a parked delta changes nothing yet"
        );
        apply_state_update(&db, &subject, &base).await.unwrap();
        assert_eq!(
            stored(&db, &subject, crate::urls::DESCRIPTION)
                .await
                .as_deref(),
            Some("the edit that never arrived")
        );
        assert_eq!(
            stored(&db, &subject, crate::urls::NAME).await.as_deref(),
            Some("Renamed"),
            "the update that arrived first must not have been dropped"
        );
    }

    #[tokio::test]
    async fn staged_replay_keeps_parked_ops_until_the_snapshot_is_stored() {
        let (db, subject, base, orphan) = fixture("ws_apply_staged_replay").await;
        apply_state_update(&db, &subject, &orphan).await.unwrap();

        // Resolve two entries of a batch, then abandon it before persistence.
        // The second entry sees the orphan in the first entry's snapshot.
        let Resolution::Update(first) = resolve(&db, &subject, &base).await else {
            panic!("the base must resolve");
        };
        let next = AtomicLoroDoc::from_snapshot(&first.snapshot).unwrap();
        let version = next.oplog_vv();
        next.set_property(crate::urls::DESCRIPTION, &Value::String("later".into()))
            .unwrap();
        next.commit();
        let edit = next.export_updates_since(&version);
        assert!(matches!(
            resolve_on(&db, &subject, &edit, Some(&first.snapshot)).await,
            Resolution::Update(_)
        ));

        // Retrying only the base must still recover the previously parked edit.
        apply_state_update(&db, &subject, &base).await.unwrap();
        assert_eq!(
            stored(&db, &subject, crate::urls::NAME).await.as_deref(),
            Some("Renamed")
        );
        // After persistence a later replay can safely retire the parked row.
        apply_state_update(&db, &subject, &edit).await.unwrap();
        let key = crate::Subject::from_raw(&subject, db.get_base_domain().as_deref()).pure_id();
        assert!(db
            .kv
            .scan_prefix(crate::db::trees::Tree::PluginMeta, &parked_prefix(&key))
            .next()
            .is_none());
    }

    /// The live-sync path (Iroh): a delta that only parks resolves to a
    /// `Park` checked against the stored resource's drive, and once parked it
    /// lands when its base arrives.
    #[tokio::test]
    async fn a_live_update_with_missing_deps_parks_under_the_stored_drive() {
        let (db, subject, base, orphan) = fixture("ws_apply_pending_live").await;
        let drive = db
            .get_resource(&subject.as_str().into())
            .await
            .unwrap()
            .get(crate::urls::DRIVE_PROP)
            .unwrap()
            .to_string();
        let parked = match resolve_live_update(&db, &subject, &orphan).await {
            LiveUpdate::Park(parked) => parked,
            _ => panic!("an update none of whose ops can apply must resolve as Park"),
        };
        assert_eq!(parked.drive_subject, drive);
        park_resolved(&db, parked).unwrap();
        apply_state_update(&db, &subject, &base).await.unwrap();
        assert_eq!(
            stored(&db, &subject, crate::urls::NAME).await.as_deref(),
            Some("Renamed"),
            "the parked live update must land once its base arrives"
        );
    }

    /// With no stored resource there is no drive to check, so nothing parks.
    #[tokio::test]
    async fn a_live_update_with_missing_deps_and_no_resource_is_dropped() {
        let (db, subject, _base, orphan) = fixture("ws_apply_pending_live_no_res").await;
        let key = crate::Subject::from_raw(&subject, db.get_base_domain().as_deref()).pure_id();
        // Keep the snapshot (so Loro parks the delta) but lose the resource.
        let snapshot = db
            .kv
            .get(crate::db::trees::Tree::LoroSnapshots, key.as_bytes())
            .unwrap()
            .unwrap();
        db.remove_resource(&subject.as_str().into()).await.unwrap();
        db.kv
            .insert(
                crate::db::trees::Tree::LoroSnapshots,
                key.as_bytes(),
                &snapshot,
            )
            .unwrap();
        assert!(matches!(
            resolve_live_update(&db, &subject, &orphan).await,
            LiveUpdate::Nothing
        ));
    }
}

/// Which drive a resource without a `drive` stamp is judged by.
#[cfg(test)]
mod unstamped_drive_tests {
    use super::*;
    use crate::loro::AtomicLoroDoc;
    use crate::{urls, Resource, Value};

    const MISSING: &str = "https://elsewhere.example/not-on-this-node";

    /// Stores a folder without a `drive` stamp.
    async fn folder(db: &Db, subject: &str, parent: &str) {
        let mut folder = Resource::new(subject.into());
        folder.set_class(urls::FOLDER).unwrap();
        folder
            .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(parent.into()))
            .unwrap();
        db.add_resource_opts(&folder, false, true, true)
            .await
            .unwrap();
    }

    /// The bytes of a new child that claims a drive of its own choosing.
    fn new_child(parent: &str) -> Vec<u8> {
        let doc = AtomicLoroDoc::new();
        for (property, value) in [
            (urls::PARENT, parent),
            (urls::DRIVE_PROP, "https://attacker.example/drive"),
        ] {
            doc.set_property(property, &Value::AtomicUrl(value.into()))
                .unwrap();
        }
        doc.export_snapshot()
    }

    fn assert_same(db: &Db, a: &str, b: &str) {
        let id = |s: &str| db.normalize_subject(&s.into()).pure_id();
        assert_eq!(id(a), id(b));
    }

    /// The owner is admitted for `drive`, any other agent is not.
    #[cfg(feature = "iroh")]
    async fn assert_only_owner(db: &Db, drive: &str) {
        let owner = db.get_default_agent().unwrap();
        let stranger = crate::agents::Agent::new(Some("Stranger")).unwrap();
        for (agent, expected) in [(owner, true), (stranger, false)] {
            let admitted = crate::sync::peer::admitted_for_drive_for_test(
                db,
                &crate::agents::ForAgent::from(agent),
                drive,
                false,
                &mut Default::default(),
            )
            .await;
            assert_eq!(admitted, expected, "admission for {drive}");
        }
    }

    #[tokio::test]
    async fn a_new_child_is_judged_by_the_parent_chain() {
        let db = Db::init_temp("unstamped_new_child").await.unwrap();
        let (_alice, drive) = db.setup("Alice").await.unwrap();
        let (outer, inner) = ("https://localhost/outer", "https://localhost/inner");
        folder(&db, outer, &drive).await;
        folder(&db, inner, outer).await;
        let child = "https://localhost/new-child";
        let resolved = resolve_update(&db, child, &new_child(inner)).await.unwrap();
        assert_same(&db, &resolved.drive_subject, &drive);
        #[cfg(feature = "iroh")]
        assert_only_owner(&db, &resolved.drive_subject).await;
    }

    /// Judged by its own subject it would be an unknown drive, which the open
    /// policy admits for any signed-in agent.
    #[tokio::test]
    async fn a_new_child_below_a_missing_ancestor_is_judged_by_the_last_known_one() {
        let db = Db::init_temp("unstamped_new_child_missing").await.unwrap();
        let (alice, _drive) = db.setup("Alice").await.unwrap();
        let (outer, inner) = ("https://localhost/outer", "https://localhost/inner");
        folder(&db, outer, MISSING).await;
        folder(&db, inner, outer).await;
        let mut granted = db.get_resource(&outer.into()).await.unwrap();
        granted
            .set_unsafe(
                urls::WRITE.into(),
                Value::ResourceArray(vec![alice.subject.to_string().into()]),
            )
            .unwrap();
        db.add_resource_opts(&granted, false, true, true)
            .await
            .unwrap();
        let child = "https://localhost/new-child";
        let resolved = resolve_update(&db, child, &new_child(inner)).await.unwrap();
        assert_same(&db, &resolved.drive_subject, outer);
        #[cfg(feature = "iroh")]
        assert_only_owner(&db, &resolved.drive_subject).await;
    }

    /// An update, a parked update and a destroy of a stored resource without a
    /// stamp are all judged by its parent chain, also when the update carries
    /// another parent and drive.
    #[tokio::test]
    async fn a_stored_unstamped_resource_is_judged_by_its_parent_chain() {
        let db = Db::init_temp("unstamped_stored").await.unwrap();
        let (_alice, drive) = db.setup("Alice").await.unwrap();
        let (outer, note) = ("https://localhost/outer", "https://localhost/note");
        folder(&db, outer, &drive).await;
        folder(&db, note, outer).await;

        let stored = db.get_resource(&note.into()).await.unwrap();
        let doc =
            AtomicLoroDoc::from_snapshot(&stored.build_state_doc().unwrap().export_snapshot())
                .unwrap();
        for property in [urls::PARENT, urls::DRIVE_PROP] {
            doc.set_property(
                property,
                &Value::AtomicUrl("https://attacker.example/drive".into()),
            )
            .unwrap();
        }
        doc.commit_with_message("base");
        let after_base = doc.oplog_vv();
        doc.set_property(urls::NAME, &Value::String("Later".into()))
            .unwrap();
        doc.commit_with_message("orphan");

        let resolved = resolve_update(&db, note, &doc.export_snapshot()).await;
        let destroy = resolve_destroy_drive(&db, note).await.unwrap();
        let orphan = doc.export_updates_since(&after_base);
        let LiveUpdate::Park(parked) = resolve_live_update(&db, note, &orphan).await else {
            panic!("the orphan delta only parks");
        };
        for judged in [
            resolved.unwrap().drive_subject,
            destroy,
            parked.drive_subject,
        ] {
            assert_same(&db, &judged, &drive);
            #[cfg(feature = "iroh")]
            assert_only_owner(&db, &judged).await;
        }
    }
}
