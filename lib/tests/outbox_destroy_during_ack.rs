//! An acknowledgement must preserve later edits and signed deletes.
#![cfg(all(feature = "db-redb", not(target_arch = "wasm32")))]

use atomic_lib::commit::CommitBuilder;
use atomic_lib::db::trees::Tree;
use atomic_lib::loro::AtomicLoroDoc;
use atomic_lib::runtime::AtomicNode;
use atomic_lib::sync::outbox::{CommitRefused, CommitTransport};
use atomic_lib::{urls, Commit, Db, Storelike, Subject};

enum DuringFirstPost {
    Delete,
    Rename,
}

/// Apply the next local change before the peer acknowledges the first edit.
struct ControlledPeer {
    change: DuringFirstPost,
    node: AtomicNode,
    subject: Subject,
    received: Vec<Commit>,
}

impl CommitTransport for ControlledPeer {
    async fn post_commit(&mut self, _: u16, json: &str) -> Result<String, CommitRefused> {
        let commit = Commit::from_json_ad(json).unwrap();
        let signature = commit.signature.as_ref().unwrap();
        let id = atomic_lib::identifiers::commit_subject(signature);
        self.received.push(commit);

        if self.received.len() == 1 {
            let db = self.node.db();
            let mut resource = db.get_resource(&self.subject).await.unwrap();
            if matches!(self.change, DuringFirstPost::Rename) {
                resource.set_name("second edit").unwrap();
                self.node.save_locally(&mut resource).await.unwrap();
                return Ok(id);
            }
            let agent = db.get_default_agent().unwrap();
            let mut builder = CommitBuilder::new(self.subject.clone());
            builder.destroy(true);
            let destroy = builder.sign(&agent, db, &resource).await.unwrap();
            self.node
                .apply_local_commit(destroy, &atomic_lib::host::own_commit_opts())
                .await
                .unwrap();

            let entries = self.node.outbox().entries().unwrap();
            let entry = entries
                .iter()
                .find(|e| e.subject == self.subject.pure_id())
                .unwrap();
            assert!(entry.destroy && entry.envelope_json.is_some());
        }
        Ok(id)
    }
}

async fn setup_peer(change: DuringFirstPost, name: &str) -> (ControlledPeer, AtomicLoroDoc) {
    let db = Db::init_temp(name).await.unwrap();
    let (_, drive) = db.setup("Alice").await.unwrap();
    let id = db
        .create_resource(urls::FOLDER, &drive, "original", None)
        .await
        .unwrap();
    let node = AtomicNode::from_db(db);
    let subject = Subject::from(id.as_str());
    let mut resource = node.db().get_resource(&subject).await.unwrap();
    let base = node
        .db()
        .kv
        .get(Tree::LoroSnapshots, subject.pure_id().as_bytes())
        .unwrap()
        .unwrap();
    resource.set_name("edited").unwrap();
    node.save_locally(&mut resource).await.unwrap();

    let peer = ControlledPeer {
        change,
        node,
        subject,
        received: Vec::new(),
    };
    (peer, AtomicLoroDoc::from_snapshot(&base).unwrap())
}

async fn drain(peer: &mut ControlledPeer) {
    let node = peer.node.clone();
    node.drain_outbox(peer).await.unwrap();
}

#[tokio::test]
async fn acknowledging_an_edit_preserves_a_later_delete() {
    let (mut peer, _) = setup_peer(DuringFirstPost::Delete, "outbox_edit_delete_ack").await;
    let outbox = peer.node.outbox();
    drain(&mut peer).await;
    drain(&mut peer).await;

    let destroy_flags: Vec<_> = peer
        .received
        .iter()
        .map(|c| c.destroy.unwrap_or(false))
        .collect();
    assert_eq!(
        destroy_flags,
        [false, true],
        "the peer must receive both the edit and the delete"
    );
    assert!(outbox.entries().unwrap().is_empty());
}

#[tokio::test]
async fn acknowledging_an_edit_keeps_a_second_edit_deliverable() {
    let (mut peer, replica) = setup_peer(DuringFirstPost::Rename, "outbox_edit_edit_ack").await;
    let outbox = peer.node.outbox();
    for (count, name) in [(1, "edited"), (2, "second edit")] {
        drain(&mut peer).await;
        assert_eq!(peer.received.len(), count);
        let update = peer
            .received
            .last()
            .unwrap()
            .loro_update
            .as_deref()
            .unwrap();
        replica.import_update(update).unwrap();
        if count == 1 {
            let entries = outbox.entries().unwrap();
            assert_eq!(entries.len(), 1);
            let base =
                loro::VersionVector::decode(entries[0].base_version.as_ref().unwrap()).unwrap();
            assert_eq!(
                base,
                replica.oplog_vv(),
                "advance the queued edit to the ACK"
            );
        }
        assert_eq!(
            replica.get_string_property(urls::NAME).as_deref(),
            Some(name)
        );
    }
    assert!(outbox.entries().unwrap().is_empty());
}
