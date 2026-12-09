//! Replay the edit/delete ordering documented in INVARIANTS.md.
#![cfg(all(feature = "db-redb", not(target_arch = "wasm32")))]

use atomic_lib::commit::CommitBuilder;
use atomic_lib::runtime::AtomicNode;
use atomic_lib::sync::outbox::{CommitRefused, CommitTransport};
use atomic_lib::{urls, Commit, Db, Storelike, Subject};

/// The peer acknowledges the edit after a local delete is already queued.
/// Delivering the delete at this boundary makes the ordering reproducible
/// without sleeps, sockets or a scheduler race.
struct DeleteBeforeAck {
    node: AtomicNode,
    subject: Subject,
    received: Vec<Commit>,
}

impl CommitTransport for DeleteBeforeAck {
    async fn post_commit(&mut self, _: u16, json: &str) -> Result<String, CommitRefused> {
        let commit = Commit::from_json_ad(json).unwrap();
        let signature = commit.signature.as_ref().unwrap();
        let id = atomic_lib::identifiers::commit_subject(signature);
        self.received.push(commit);

        if self.received.len() == 1 {
            let db = self.node.db();
            let resource = db.get_resource(&self.subject).await.unwrap();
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

#[tokio::test]
#[ignore = "known failure: an edit acknowledgement clears a later signed destroy"]
async fn acknowledging_an_edit_preserves_a_later_delete() {
    let db = Db::init_temp("outbox_edit_delete_ack").await.unwrap();
    let (_, drive) = db.setup("Alice").await.unwrap();
    let id = db
        .create_resource(urls::FOLDER, &drive, "original", None)
        .await
        .unwrap();
    let node = AtomicNode::from_db(db);
    let subject = Subject::from(id.as_str());
    let mut resource = node.db().get_resource(&subject).await.unwrap();
    resource.set_name("edited").unwrap();
    node.save_locally(&mut resource).await.unwrap();

    let mut peer = DeleteBeforeAck {
        node: node.clone(),
        subject,
        received: Vec::new(),
    };
    let outbox = node.outbox();
    outbox.drain(&mut peer).await.unwrap();
    outbox.drain(&mut peer).await.unwrap();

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
