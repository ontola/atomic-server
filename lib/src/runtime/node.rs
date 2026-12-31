//! [`AtomicNode`]: a thin, named surface over [`Db`].
//!
//! The initial facade delegated to existing store operations. It now also
//! groups local writes with outbox bookkeeping, so an adapter can save and
//! queue an edit through one method. Ingestion policies centralize the
//! commit-validation options used by bindings. These are convenience methods
//! inside the library; `atomic_lib` remains the component boundary.
//!
//! Slice 1 (2026-09-01) shipped this with a wider aspirational API — `open`
//! with a storage config, `get`, `mutate`, `subscribe`, `sync_with_peer`.
//! Three days later nothing but the WASM binding had bound to it, and the
//! WASM binding used four methods. The surface was cut down to those on
//! 2026-09-04; the seam stays, and grows again when a second adapter binds
//! to it (`planning/atomic-lib-runtime.md`).
//!
//! Since that cutback, local saves, local commit application, outbox access
//! and delivery, and KV full-text search have been added. The WASM binding
//! holds an `AtomicNode`; Flutter also constructs one around its shared `Db`
//! for selected calls.

use std::sync::Arc;

use crate::{
    agents::{Agent, ForAgent},
    commit::{Commit, CommitOpts, CommitResponse},
    db::{kv_store::KvStore, Db},
    errors::{AtomicError, AtomicErrorType, AtomicResult},
    hierarchy::{check_rights, Right, MAX_PARENT_DEPTH},
    loro::AtomicLoroDoc,
    storelike::{Query, QueryResult},
    sync::engine::{ingest_commit, CommitIngestOpts},
    sync::outbox::{CommitTransport, DrainReport, Outbox},
    sync::protocol::error_code,
    urls, Resource, Storelike, Subject,
};

/// The trust role under which a signed commit is ingested. `Hub` and `Peer`
/// are [`CommitIngestOpts::hub`] and [`CommitIngestOpts::peer`];
/// `LocalCache` is the browser's WASM cache applying a commit the server
/// already accepted.
///
/// | policy | signature | rights | timestamp | ownership | loro causality | live echo |
/// | --- | --- | --- | --- | --- | --- | --- |
/// | `Hub` | yes | yes | yes | yes | yes | fan out |
/// | `Peer` | yes | yes | yes | no | no | suppressed |
/// | `LocalCache` | no | no | no | no | no | fan out |
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum IngestPolicy {
    /// This node owns the subject and is the authority: HTTP `/commit` and
    /// hub WS `COMMIT`. `source_id` is the connection the commit came from,
    /// so the commit monitor does not echo it back; `response_origin`
    /// resolves `internal:/` subjects in the response.
    Hub {
        source_id: Option<String>,
        response_origin: Option<String>,
    },
    /// A signed commit from another full node (Iroh / peer `COMMIT` frame).
    /// Fully validated, but this node may host subjects it does not own and
    /// concurrent writes are expected.
    #[default]
    Peer,
    /// A trusted local cache (browser WASM/OPFS) mirroring what its hub
    /// already accepted. Nothing is validated; only the index is updated.
    LocalCache,
}

/// A running Atomic node: durable store plus the local agent that signs for
/// it. Cheap to clone (`Db` is a bundle of `Arc`s); clones share the store,
/// its event channel and its default agent.
#[derive(Clone)]
pub struct AtomicNode {
    db: Db,
    for_person: bool,
}

/// What a person sees when they try to change what they may only read.
/// `READ_ONLY_REFUSAL` in `browser/lib/src/error.ts` recognises these words:
/// change both.
pub const READ_ONLY: &str = "You can only read this, so nothing was changed.";

impl AtomicNode {
    /// Open a node over an application-supplied storage backend.
    ///
    /// Runs the same migrations, embedded-model bootstrap, compression wrapper,
    /// and index initialization as the built-in database constructors. The
    /// backend must satisfy [`KvStore`]'s ordering and atomic-batch contract and
    /// provide the required durability policy. Install a signing agent with
    /// [`Self::set_agent`] before making local writes.
    ///
    /// Clones of the returned node share their runtime state. Independently
    /// opening the same backend does not coordinate concurrent node writers.
    pub async fn open_with_store(
        store: Arc<dyn KvStore>,
        base_domain: Option<String>,
    ) -> AtomicResult<Self> {
        Ok(Self::from_db(
            Db::init_with_store(store, base_domain).await?,
        ))
    }

    /// Wrap an already-opened store. Adapters construct `Db` themselves
    /// (the WASM `ClientDb`, the server's `AppState`) and bind here.
    pub fn from_db(db: Db) -> Self {
        Self {
            db,
            for_person: false,
        }
    }

    /// The agent of this node is a person using an app. The rights of the drive
    /// then count for local writes too: everyone else refuses what they do not
    /// allow, so it would stay on this device. Without this the agent is the
    /// node itself, which may write anything.
    pub fn for_person(mut self) -> Self {
        self.for_person = true;
        self
    }

    /// **Internal:** the underlying store, for operations this surface does not name
    /// (blobs, version vectors, import/export, drive setup, events).
    pub fn db(&self) -> &Db {
        &self.db
    }

    /// The agent that signs local edits (`Storelike::get_default_agent`).
    pub fn agent(&self) -> Option<Agent> {
        self.db.get_default_agent().ok()
    }

    /// Install (or replace) the agent that signs local edits
    /// (`Storelike::set_default_agent`).
    pub fn set_agent(&self, agent: Agent) {
        self.db.set_default_agent(agent);
    }

    /// Run an indexed query (`Storelike::query`). Rights are checked per hit
    /// via `Query::for_agent`.
    pub async fn query(&self, q: &Query) -> AtomicResult<QueryResult> {
        self.db.query(q).await
    }

    /// Local KV full-text search (`crate::search::query`).
    pub fn search(
        &self,
        query: &str,
        opts: &crate::client::search::SearchOpts,
    ) -> AtomicResult<Vec<crate::search::SearchHit>> {
        self.db.search_hits(query, opts)
    }

    /// The durable outbox of the node's signing agent
    /// (`crate::sync::outbox`): what this node wrote and no hub has
    /// acknowledged yet.
    pub fn outbox(&self) -> Outbox {
        Outbox::new(self.db.clone())
    }

    /// The store as this node writes to it: with its outbox.
    pub(crate) fn local_db(&self) -> AtomicResult<Db> {
        Ok(self.db.for_local_write(self.db.get_default_agent()?))
    }

    /// Sign a local edit and persist it together with its outbox entry.
    pub async fn save_locally(&self, resource: &mut Resource) -> AtomicResult<CommitResponse> {
        let parent = resource.get(urls::PARENT).ok().map(|p| p.to_string());
        self.check_person(resource.get_subject(), parent).await?;
        resource.save_locally(&self.local_db()?).await
    }

    /// Refuses a write of the person's that only this device would accept.
    /// `append` is enough here, so whether it covers all of the change is left
    /// to the others, and so are rights that this device does not know.
    async fn check_person(&self, subject: &Subject, parent: Option<String>) -> AtomicResult<()> {
        let (true, Ok(agent)) = (self.for_person, self.db.get_default_agent()) else {
            return Ok(());
        };
        let agent = ForAgent::from(agent);
        let stored = self.db.get_resource_shallow(subject).ok();
        let stays = |parent: &String| {
            let old = stored.as_ref().and_then(|r| r.get(urls::PARENT).ok());
            old.is_some_and(|old| old.to_string() == *parent)
        };
        // Where it is made or moved to counts like the resource itself.
        let to = parent.filter(|parent| !stays(parent));
        let to = to.and_then(|p| self.db.get_resource_shallow(&p.as_str().into()).ok());
        // The person has root access in their own store.
        let plain = self.db.with_own_agent(None);
        for target in stored.iter().chain(&to) {
            if self.knows_rights_of(target)
                && check_rights(&plain, target, &agent, Right::Append)
                    .await
                    .is_err()
            {
                return Err(AtomicError {
                    error_type: AtomicErrorType::UnauthorizedError,
                    ..AtomicError::from(READ_ONLY).with_code(error_code::UNAUTHORIZED_WRITE)
                });
            }
        }
        Ok(())
    }

    /// Whether everything above `resource` is here, up to a drive that says who
    /// may write it.
    fn knows_rights_of(&self, resource: &Resource) -> bool {
        let mut top = resource.clone();
        for _ in 0..MAX_PARENT_DEPTH {
            let Ok(parent) = top.get(urls::PARENT).map(|p| p.to_string()) else {
                return top.get(urls::WRITE).is_ok();
            };
            match self.db.get_resource_shallow(&parent.as_str().into()) {
                Ok(parent) => top = parent,
                Err(_) => return false,
            }
        }
        false
    }

    /// [`Self::check_person`] for a commit. A change that needs what is stored
    /// already does not say its parent, so it does not move anything.
    async fn check_person_commit(&self, commit: &Commit) -> AtomicResult<()> {
        let doc = AtomicLoroDoc::new();
        if let Some(update) = commit.loro_update.as_ref().filter(|_| self.for_person) {
            doc.import_update(update)?;
        }
        let parent = doc.get_string_property(urls::PARENT);
        self.check_person(&commit.subject, parent).await
    }

    /// Apply a commit this node signed itself (a destroy, an undo built
    /// from history) and queue it like `save_locally` does.
    pub async fn apply_local_commit(
        &self,
        commit: Commit,
        opts: &CommitOpts,
    ) -> AtomicResult<CommitResponse> {
        // The caller may have signed before an account change. Never apply
        // a local edit that the selected account cannot queue.
        let agent = self.db.get_default_agent()?;
        if commit.signature.is_none() || commit.signer.pure_id() != agent.subject.pure_id() {
            return Err("Local commit must be signed by the active agent".into());
        }
        self.check_person_commit(&commit).await?;
        self.db
            .for_local_write(agent)
            .apply_commit(commit, opts)
            .await
    }

    /// Deliver the active drive's queued writes for all signers. A connection
    /// serving a specific set of drives should use [Outbox::drain_drives].
    pub async fn drain_outbox<T: CommitTransport>(
        &self,
        transport: &mut T,
    ) -> AtomicResult<DrainReport> {
        Outbox::drain_drives(&self.db, transport, self.db.get_active_drive()).await
    }

    /// Ingest a signed JSON-AD commit under `policy`.
    ///
    /// - `Hub` / `Peer`: `sync::engine::ingest_commit` with the matching
    ///   `CommitIngestOpts` — the path `server/src/handlers/commit.rs` and
    ///   the peer `COMMIT` frame handler already use.
    /// - `LocalCache`: `Db::apply_commit` with every `validate_*` off — the
    ///   options the WASM `ClientDb.applyCommit` used to carry inline.
    pub async fn apply_commit(
        &self,
        commit_json: &str,
        policy: IngestPolicy,
    ) -> AtomicResult<CommitResponse> {
        match policy {
            IngestPolicy::Hub {
                source_id,
                response_origin,
            } => {
                ingest_commit(
                    &self.db,
                    commit_json,
                    &CommitIngestOpts::hub(source_id, response_origin),
                )
                .await
            }
            IngestPolicy::Peer => {
                ingest_commit(&self.db, commit_json, &CommitIngestOpts::peer()).await
            }
            IngestPolicy::LocalCache => {
                let commit = Self::parse_commit(&self.db, commit_json).await?;
                Self::apply_trusted(&self.db, commit).await
            }
        }
    }

    /// The embedded renderer submits its own signed edits. Only these need
    /// delivery, while a LocalCache mirror already got the commit from a hub.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) async fn apply_local_json(&self, json: &str) -> AtomicResult<CommitResponse> {
        let db = self.local_db()?;
        let commit = Self::parse_commit(&db, json).await?;
        self.check_person_commit(&commit).await?;
        Self::apply_trusted(&db, commit).await
    }

    async fn parse_commit(db: &Db, commit_json: &str) -> AtomicResult<Commit> {
        // `DontSave`: the default would persist the parsed Commit
        // resource (validating required props) before `apply_commit`
        // runs; `apply_commit` is the persistence step here.
        let commit_resource = crate::parse::parse_json_ad_resource(
            commit_json,
            db,
            &crate::parse::ParseOpts {
                save: crate::parse::SaveOpts::DontSave,
                ..Default::default()
            },
        )
        .await?;
        Commit::from_resource(commit_resource)
    }

    async fn apply_trusted(db: &Db, commit: Commit) -> AtomicResult<CommitResponse> {
        let opts = crate::commit::CommitOpts {
            update_index: true,
            ..crate::commit::CommitOpts::no_validations_no_index()
        };
        db.apply_commit(commit, &opts).await
    }
}

#[cfg(all(test, feature = "db"))]
mod tests {
    use super::*;
    use crate::db::{
        kv_store::KvIter,
        redb_store::RedbStore,
        trees::{Operation, Tree},
    };
    use crate::{
        agents::ForAgent, client::commit_to_wire_json, commit::CommitBuilder, db::DbEvent, urls,
        Resource, Subject, Value,
    };
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct SuppliedStore {
        inner: RedbStore,
        batches: AtomicUsize,
        fail_next_outbox_batch: AtomicBool,
    }

    impl KvStore for SuppliedStore {
        fn get(&self, tree: Tree, key: &[u8]) -> AtomicResult<Option<Vec<u8>>> {
            self.inner.get(tree, key)
        }
        fn insert(&self, tree: Tree, key: &[u8], value: &[u8]) -> AtomicResult<()> {
            self.inner.insert(tree, key, value)
        }
        fn remove(&self, tree: Tree, key: &[u8]) -> AtomicResult<()> {
            self.inner.remove(tree, key)
        }
        fn contains_key(&self, tree: Tree, key: &[u8]) -> AtomicResult<bool> {
            self.inner.contains_key(tree, key)
        }
        fn scan_prefix(&self, tree: Tree, prefix: &[u8]) -> KvIter {
            self.inner.scan_prefix(tree, prefix)
        }
        fn range(&self, tree: Tree, start: Vec<u8>, end: Vec<u8>, reverse: bool) -> KvIter {
            self.inner.range(tree, start, end, reverse)
        }
        fn iter_tree(&self, tree: Tree) -> KvIter {
            self.inner.iter_tree(tree)
        }
        fn clear_tree(&self, tree: Tree) -> AtomicResult<()> {
            self.inner.clear_tree(tree)
        }
        fn apply_batch(&self, operations: &[Operation]) -> AtomicResult<()> {
            self.batches.fetch_add(1, Ordering::SeqCst);
            if operations.iter().any(|op| op.tree == Tree::Outbox)
                && self.fail_next_outbox_batch.swap(false, Ordering::SeqCst)
            {
                return Err("outbox batch rejected".into());
            }
            self.inner.apply_batch(operations)
        }
        fn flush(&self) -> AtomicResult<()> {
            self.inner.flush()
        }
        fn begin_batch(&self) {
            self.inner.begin_batch();
        }
        fn commit_batch(&self) -> AtomicResult<()> {
            self.inner.commit_batch()
        }
        fn len(&self, tree: Tree) -> AtomicResult<usize> {
            self.inner.len(tree)
        }
    }

    #[tokio::test]
    async fn open_with_store_bootstraps_and_reopens_persisted_resources() {
        let store = Arc::new(SuppliedStore {
            inner: RedbStore::new_memory().unwrap(),
            batches: AtomicUsize::new(0),
            fail_next_outbox_batch: AtomicBool::new(false),
        });
        let node = AtomicNode::open_with_store(store.clone(), Some("https://localhost".into()))
            .await
            .unwrap();
        assert!(node.db().get_resource(&urls::NAME.into()).await.is_ok());
        assert!(store.len(Tree::Resources).unwrap() > 0);
        assert!(store.batches.load(Ordering::SeqCst) > 0);

        let (agent, drive) = node.db().setup("Custom backend").await.unwrap();
        let subject = node
            .db()
            .create_resource(urls::FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let name = "A persisted orchid ".repeat(200);
        let mut resource = node
            .db()
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        resource
            .set(urls::NAME.into(), Value::String(name.clone()), node.db())
            .await
            .unwrap();
        // An outbox error previously left the resource and its snapshot
        // persisted without a delivery record. Reject the real backend batch.
        let key = resource.get_subject().pure_id();
        let before = store.get(Tree::LoroSnapshots, key.as_bytes()).unwrap();
        assert!(before.is_some());
        store.fail_next_outbox_batch.store(true, Ordering::SeqCst);
        let err = node.save_locally(&mut resource).await.unwrap_err();
        assert!(err.to_string().contains("outbox batch rejected"));
        assert_eq!(
            store.get(Tree::LoroSnapshots, key.as_bytes()).unwrap(),
            before
        );
        assert!(!node.outbox().has_pending(&subject));
        let unchanged = node
            .db()
            .get_resource(resource.get_subject())
            .await
            .unwrap();
        assert_eq!(unchanged.get(urls::NAME).unwrap().to_string(), "note");

        node.save_locally(&mut resource).await.unwrap();
        assert!(node.outbox().has_pending(&subject));
        drop(node);

        let reopened = AtomicNode::open_with_store(store, Some("https://localhost".into()))
            .await
            .unwrap();
        reopened.set_agent(agent);
        let result = reopened
            .query(&Query {
                property: Some(urls::NAME.into()),
                value: Some(Value::String(name)),
                for_agent: ForAgent::Sudo,
                ..Query::new()
            })
            .await
            .unwrap();
        assert!(result
            .resources
            .iter()
            .any(|resource| resource.get_subject().pure_id() == subject));
        assert!(reopened.outbox().has_pending(&subject));
    }

    async fn open_test_node(label: &str) -> AtomicNode {
        let db = Db::init_redb(Some("https://localhost".into()))
            .await
            .unwrap_or_else(|e| panic!("{label}: open failed: {e}"));
        db.populate().await.unwrap();
        AtomicNode::from_db(db)
    }

    /// A local save through the node is queued for the hub; the same save
    /// straight on the store is not, which is why bindings go through here.
    #[tokio::test]
    async fn save_locally_queues_the_subject_for_the_hub() {
        let node = open_test_node("outbox").await;
        let (_alice, drive) = node.db().setup("Alice").await.unwrap();
        let subject = node
            .db()
            .create_resource(urls::FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let mut resource = node
            .db()
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        resource
            .set(
                urls::NAME.into(),
                Value::String("renamed".into()),
                node.db(),
            )
            .await
            .unwrap();
        node.save_locally(&mut resource).await.unwrap();
        assert!(node.outbox().has_pending(&subject));

        let mut destroy = crate::commit::CommitBuilder::new(subject.as_str().into());
        destroy.destroy(true);
        let agent = node.agent().unwrap();
        let resource = node
            .db()
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        let commit = destroy.sign(&agent, node.db(), &resource).await.unwrap();
        let opts = CommitOpts {
            validate_signature: true,
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };
        node.set_agent(Agent::new(Some("Bob")).unwrap());
        assert!(node
            .apply_local_commit(commit.clone(), &opts)
            .await
            .is_err());
        assert!(node.db().get_resource(&commit.subject).await.is_ok());
        assert!(node.outbox().entries().unwrap().is_empty());
        node.set_agent(agent);
        node.apply_local_commit(commit, &opts).await.unwrap();
        let entry = node
            .outbox()
            .entries()
            .unwrap()
            .into_iter()
            .find(|e| e.subject == crate::Subject::from_raw(&subject, None).pure_id())
            .expect("entry");
        assert!(entry.destroy && entry.envelope_json.is_some());
    }

    #[tokio::test]
    async fn a_follow_up_write_by_an_extender_is_not_queued() {
        let node = open_test_node("extender").await;
        let (_, drive) = node.db().setup("Alice").await.unwrap();
        let subject = node
            .db()
            .create_resource(urls::FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let extender = crate::class_extender::ClassExtender::builder()
            .class(urls::FOLDER)
            .after_commit_fn(|ctx| {
                Box::pin(async move {
                    if ctx.resource.get(urls::NAME)?.to_string() == "edited" {
                        let mut r = ctx.store.get_resource(ctx.resource.get_subject()).await?;
                        r.set_unsafe(urls::NAME.into(), Value::String("nested".into()))?;
                        r.save_locally(ctx.store).await?;
                    }
                    Ok(())
                })
            })
            .build();
        node.db().add_class_extender(extender).unwrap();
        let mut r = node
            .db()
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        r.set_unsafe(urls::NAME.into(), Value::String("edited".into()))
            .unwrap();
        node.save_locally(&mut r).await.unwrap();
        let stored = node.db().get_resource(r.get_subject()).await.unwrap();
        assert_eq!(stored.get(urls::NAME).unwrap().to_string(), "nested");
        assert_eq!(node.outbox().entries().unwrap()[0].generation, 1);
    }

    /// Two nodes in one process, no Actix: a genesis commit minted on one is
    /// ingested on the other via `apply_commit(Peer)`, after which `query`
    /// on the second node reflects it and the store's event channel saw the
    /// change.
    #[tokio::test]
    async fn two_nodes_genesis_then_peer_ingest() {
        let alice_node = open_test_node("alice").await;
        let (alice, drive) = alice_node.db().setup("Alice").await.unwrap();
        let drive = Subject::from(drive);
        assert_eq!(
            alice_node.agent().map(|a| a.subject),
            Some(alice.subject.clone())
        );

        let bob_node = open_test_node("bob").await;
        bob_node.db().setup("Bob").await.unwrap();
        let mut bob_events = bob_node.db().subscribe_events();

        // Alice mints a classless DID document under her drive.
        let mut draft = Resource::new("did:ad:placeholder".into());
        draft
            .set_unsafe(urls::NAME.into(), Value::String("Peer Doc".into()))
            .unwrap();
        draft
            .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive.clone()))
            .unwrap();
        let response = draft.save_as_genesis(alice_node.db()).await.unwrap();
        assert!(!alice_node
            .outbox()
            .has_pending(response.commit.subject.as_str()));
        let subject = response.commit.subject.clone();
        assert!(
            crate::identifiers::is_atomic_identifier(subject.as_str()),
            "got {subject}"
        );
        assert!(
            bob_node.db().get_resource(&subject).await.is_err(),
            "bob must not see alice's write before ingesting it"
        );

        // Bob already holds Alice's drive, as a replica does after its first
        // sync. A child arriving for a drive this node does not hold is
        // refused: nothing here would say Alice may append to it.
        let alice_drive = alice_node.db().get_resource(&drive).await.unwrap();
        bob_node
            .db()
            .add_resource_opts(&alice_drive, false, true, true)
            .await
            .unwrap();

        // The commit crosses the (in-process) wire as JSON-AD.
        let wire = commit_to_wire_json(&response.commit, alice_node.db())
            .await
            .unwrap();
        let ingested = bob_node
            .apply_commit(&wire, IngestPolicy::Peer)
            .await
            .expect("bob must accept alice's signed genesis commit under Peer policy");
        assert_eq!(ingested.commit.signer, alice.subject);
        assert!(Outbox::for_signer(bob_node.db().clone(), alice)
            .entries()
            .unwrap()
            .is_empty());

        // The store sees it (as sudo: bob has no rights on alice's doc).
        let got = bob_node
            .db()
            .get_resource_extended(&subject, false, &ForAgent::Sudo)
            .await
            .unwrap()
            .to_single();
        assert_eq!(got.get(urls::NAME).unwrap().to_string(), "Peer Doc");

        // `query` sees it.
        let result = bob_node
            .query(&Query {
                property: Some(urls::PARENT.into()),
                value: Some(Value::AtomicUrl(drive.clone())),
                for_agent: ForAgent::Sudo,
                ..Query::new()
            })
            .await
            .unwrap();
        assert_eq!(result.subjects, vec![subject.clone()]);

        // The event channel saw the ingest: the ingest stores the commit
        // resource and the document, each emitting a `Changed` event.
        let mut changed = Vec::new();
        while let Ok(event) = bob_events.try_recv() {
            if let DbEvent::Changed { subject, .. } = event {
                changed.push(subject.pure_id());
            }
        }
        assert!(
            changed.contains(&subject.pure_id()),
            "expected a Changed event for {subject}, got {changed:?}"
        );
    }

    /// `LocalCache` is today's WASM `applyCommit`: it applies an unsigned,
    /// unauthorized commit without complaint, because the cache trusts its
    /// hub. `Peer` must reject the very same bytes.
    #[tokio::test]
    async fn local_cache_skips_validation_peer_does_not() {
        let hub = open_test_node("hub").await;
        let (_alice, drive) = hub.db().setup("Alice").await.unwrap();
        let drive = Subject::from(drive);
        let mut draft = Resource::new("did:ad:placeholder".into());
        draft
            .set_unsafe(urls::NAME.into(), Value::String("Cached".into()))
            .unwrap();
        draft
            .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive))
            .unwrap();
        let response = draft.save_as_genesis(hub.db()).await.unwrap();
        // What the hub pushes to its caches over WS: the stored commit
        // resource, `@id` included (`ingest_commit_json`'s return value).
        let mut wire: serde_json::Value =
            serde_json::from_str(&response.commit_resource.to_json_ad(None).unwrap()).unwrap();
        // Corrupt the signature: a peer must notice, a local cache does not check.
        wire[urls::SIGNATURE] = serde_json::Value::String("AAAA".into());
        let tampered = wire.to_string();

        let cache = open_test_node("cache").await;
        cache.set_agent(hub.agent().unwrap());
        cache
            .apply_commit(&tampered, IngestPolicy::LocalCache)
            .await
            .expect("LocalCache applies without validating the signature");
        assert!(cache.outbox().entries().unwrap().is_empty());
        cache
            .db()
            .get_resource_extended(&response.commit.subject, false, &ForAgent::Sudo)
            .await
            .expect("cached resource is readable");

        let peer = open_test_node("peer").await;
        peer.apply_commit(&tampered, IngestPolicy::Peer)
            .await
            .expect_err("Peer validates the signature and must reject the tampered commit");
    }

    /// An app refuses what everyone else would, before it is stored, and only
    /// that. The node of a server or a desktop may write anything.
    #[tokio::test]
    async fn a_person_cannot_change_what_they_may_only_read() {
        let node = open_test_node("person").await;
        let db = node.db().clone();
        let (alice, home) = db.setup("Alice").await.unwrap();
        let drive = db.create_drive("Household").await.unwrap();
        let add = |parent: String| {
            let db = db.clone();
            async move {
                db.create_resource(urls::FOLDER, &parent, "By Alice", None)
                    .await
            }
        };
        let (closed, open) = (
            add(drive.clone()).await.unwrap(),
            add(drive.clone()).await.unwrap(),
        );
        let (public, deep) = (
            add(drive.clone()).await.unwrap(),
            add(open.clone()).await.unwrap(),
        );
        let bob = Agent::new(Some("Bob")).unwrap();
        for (subject, right, who) in [
            (&drive, urls::READ, bob.subject.to_string()),
            (&open, urls::APPEND, bob.subject.to_string()),
            (&public, urls::WRITE, urls::PUBLIC_AGENT.to_string()),
        ] {
            let mut r = db.get_resource(&subject.as_str().into()).await.unwrap();
            r.set_unsafe(right.into(), vec![who].into()).unwrap();
            r.save_locally(&db).await.unwrap();
        }

        db.set_default_agent(bob.clone());
        let person = AtomicNode::from_db(db.clone()).for_person();
        let create = |node: AtomicNode, parent: String| async move {
            let mut builder = CommitBuilder::new("placeholder".into());
            builder.set(urls::PARENT.into(), Value::AtomicUrl(parent.into()));
            builder.set(urls::NAME.into(), Value::String("By Bob".into()));
            let commit = Commit::create_did(builder, &node.agent().unwrap(), node.db()).await?;
            let id = commit.subject.to_string();
            let opts = crate::host::own_commit_opts();
            node.apply_local_commit(commit, &opts).await.map(|_| id)
        };
        for parent in [&drive, &closed, &home] {
            let refused = create(person.clone(), parent.clone()).await.unwrap_err();
            assert_eq!(refused.message, READ_ONLY);
            assert_eq!(refused.code, error_code::UNAUTHORIZED_WRITE);
        }
        assert!(person.outbox().entries().unwrap().is_empty());
        // Granted there or above it, or not known here.
        for parent in [&open, &deep, &public, &"did:ad:elsewhere".to_string()] {
            create(person.clone(), parent.clone()).await.unwrap();
        }

        let rename = |node: AtomicNode, subject: String, to: Option<String>| async move {
            let mut r = node.db().get_resource(&subject.as_str().into()).await?;
            r.set_unsafe(urls::NAME.into(), Value::String("Renamed".into()))?;
            if let Some(parent) = to {
                r.set_unsafe(urls::PARENT.into(), Value::AtomicUrl(parent.into()))?;
            }
            node.save_locally(&mut r).await
        };
        assert!(rename(person.clone(), closed.clone(), None).await.is_err());
        rename(person.clone(), public.clone(), None).await.unwrap();
        // Moving asks for a right on both ends.
        assert!(rename(person.clone(), public.clone(), Some(closed.clone()))
            .await
            .is_err());

        // Bob's own drives, and the same change on a node that is not a person.
        db.ensure_private_drive().await.unwrap();
        let own = db.create_drive("Bob's").await.unwrap();
        create(person.clone(), own).await.unwrap();
        create(person.clone(), db.private_drive_subject().unwrap())
            .await
            .unwrap();
        create(node.clone(), drive.clone()).await.unwrap();
        // Another account of the same device.
        db.set_default_agent(alice);
        create(person, drive).await.unwrap();
    }
}
