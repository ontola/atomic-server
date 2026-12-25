//! A client following a server. An export-only connection (replicate.rs)
//! never calls this handler and a peer runs its own admission checks.
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use super::{protocol, Message, WsClient, WsMessage};
use crate::host::drive_sync;
use crate::sync::{engine, first_transfer, ws_apply};
use crate::{errors::AtomicResult, Db, Storelike, Subject};

#[derive(Default)]
pub(super) struct ServerReplica {
    pending: Mutex<HashSet<String>>,
    /// The catch-ups the server has not finished answering. Dropped with the
    /// connection, which is then what ended them.
    runs: Mutex<HashMap<String, drive_sync::Run>>,
}

impl WsClient {
    /// Ask for missed changes. The replica's message loop applies the answer.
    pub async fn catch_up_drive(&self, store: &Db, drive: &str) -> AtomicResult<()> {
        let subject = Subject::from(drive);
        let subjects = engine::collect_drive_subjects(store, &subject).await;
        let vvs = engine::build_drive_vvs(store, &subjects);
        let drive = subject.pure_id();
        let frame = engine::encode_catch_up(&drive, &vvs);
        // Reserve before registering. Even an immediate reply matches and
        // cancelling a blocked send leaves no outstanding request.
        let permit = self.tx.reserve().await.map_err(|_| "WebSocket closed")?;
        self.replica.expect(store, &drive);
        self.replica.started(store, &drive, self.origin());
        permit.send(Message::Binary(frame.into()));
        Ok(())
    }

    /// Apply an inbound message to the local replica of this server.
    pub async fn apply_replica_message(&self, store: &Db, msg: WsMessage) -> AtomicResult<()> {
        self.replica.apply(store, msg).await
    }
}

impl ServerReplica {
    fn expect(&self, store: &Db, drive: &str) {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id());
    }

    fn runs(&self) -> std::sync::MutexGuard<'_, HashMap<String, drive_sync::Run>> {
        self.runs.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn started(&self, store: &Db, drive: &str, origin: &str) {
        let key = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
        let run = drive_sync::begin(drive, drive_sync::Party::server(origin));
        run.connected();
        // One that was still running goes on in the new one.
        if let Some(old) = self.runs().insert(key, run) {
            old.cancel();
        }
    }

    /// `items` of `drive` arrived; `last` completes its catch-up.
    fn progress(&self, store: &Db, drive: &str, items: usize, last: bool) {
        let key = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
        let mut runs = self.runs();
        if let Some(run) = runs.get(&key) {
            run.received(items);
        }
        if last {
            if let Some(run) = runs.remove(&key) {
                run.done();
            }
        }
    }

    /// The server, which holds `drive`, sent all it has of it.
    fn arrived(store: &Db, drive: &str) {
        if let Err(e) = first_transfer::completed(store, drive, "", true) {
            tracing::warn!("[ws_sync] {drive}: {e}");
        }
    }

    fn expecting(&self, store: &Db, drive: &str, items: usize) {
        let key = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
        if let Some(run) = self.runs().get(&key) {
            run.expect(items);
        }
        self.progress(store, drive, 0, items == 0);
    }

    fn take(&self, store: &Db, drive: &str) -> Option<String> {
        let key = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take(&key)
    }

    async fn apply(&self, store: &Db, msg: WsMessage) -> AtomicResult<()> {
        match msg {
            WsMessage::DriveSchema { schema } => {
                store.cache_property_schema(&schema.properties)?;
            }
            WsMessage::Update {
                subject,
                loro_bytes,
                ..
            } => {
                ws_apply::apply_state_update(store, &subject, &loro_bytes).await?;
            }
            WsMessage::SyncPush {
                drive,
                entries,
                last,
            } => {
                ws_apply::apply_state_updates(store, &entries, false).await?;
                // The server has a private drive of its own, not just what this
                // device put there.
                if let Ok(home) = store.private_drive_subject() {
                    if entries
                        .iter()
                        .any(|(s, _)| Subject::from(s.as_str()).pure_id() == home)
                    {
                        store.mark_private_drive_synced(&home)?;
                    }
                }
                self.progress(store, &drive, entries.len(), last);
                if last {
                    Self::arrived(store, &drive);
                }
            }
            WsMessage::SyncDiff {
                drive,
                pull,
                push,
                remove,
                remove_commits,
                pull_from,
            } => {
                // A catch-up is download only. Local edits leave via the
                // signed outbox, even if the server asks for a raw push.
                if let Some(drive) = self.take(store, &drive) {
                    ws_apply::apply_server_removals(store, drive, remove, &remove_commits).await;
                }
                self.expecting(store, &drive, push.len());
                // Nothing to send can also mean that the server lacks the drive.
                let key = Subject::from_raw(&drive, store.get_base_domain().as_deref()).pure_id();
                let is_drive = |s: &str| Subject::from(s).pure_id() == key;
                if push.is_empty()
                    && !first_transfer::sender_lacks_drive(is_drive, &pull, &push, &pull_from)
                {
                    Self::arrived(store, &drive);
                }
            }
            WsMessage::SyncOk { drive } => {
                self.take(store, &drive);
                self.progress(store, &drive, 0, true);
                Self::arrived(store, &drive);
            }
            WsMessage::Destroy { subject } => {
                ws_apply::apply_destroy(store, &subject).await?;
            }
            WsMessage::PresenceUpdate { subject, update } => {
                let agent = store
                    .get_default_agent()
                    .map(|a| a.subject.to_string())
                    .unwrap_or_default();
                store.publish_ephemeral(crate::db::EphemeralEvent {
                    kind: protocol::ephemeral_kind::PRESENCE,
                    drive: subject,
                    agent,
                    payload: update,
                    from_peer: "ws".into(),
                });
            }
            WsMessage::Error { code, message, .. } => {
                tracing::warn!("[ws_sync] server error (code {code}): {message}")
            }
            _ => {}
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        sync::{outbox, tombstones},
        urls,
    };
    use std::collections::HashMap;

    async fn destroy(db: &Db, subject: &str) -> String {
        db.get_resource(&subject.into())
            .await
            .unwrap()
            .sign_destroy_pending(&db.get_default_agent().unwrap(), db)
            .await
            .unwrap()
            .into_resource(db)
            .await
            .unwrap()
            .to_json_ad(None)
            .unwrap()
    }

    fn diff(drive: &str, subject: &str, envelope: Option<&str>) -> WsMessage {
        let envelopes = envelope
            .into_iter()
            .map(|e| (subject.to_owned(), e.to_owned()))
            .collect();
        let frame = protocol::encode_sync_diff(
            drive,
            &[],
            &[],
            &[subject.to_owned()],
            &HashMap::new(),
            &envelopes,
        );
        super::super::parse_binary_message(&frame).unwrap()
    }

    #[tokio::test]
    async fn reconnect_applies_a_signed_removal_even_without_a_push() {
        let db = Db::init_temp("ws_only_remove").await.unwrap();
        let (_, drive) = db.setup("Alice").await.unwrap();
        let child = db
            .create_resource(urls::FOLDER, &drive, "gone", None)
            .await
            .unwrap();
        let envelope = destroy(&db, &child).await;
        let replica = ServerReplica::default();
        let msg = diff(
            &crate::identifiers::to_legacy_scheme(&drive),
            &child,
            Some(&envelope),
        );
        replica.apply(&db, msg.clone()).await.unwrap();
        assert!(db.has_resource_locally(&child), "unsolicited diff");
        replica.expect(&db, &drive);
        replica.apply(&db, msg).await.unwrap();
        assert!(!db.has_resource_locally(&child));
        assert!(tombstones::destroy_envelope(&db, &child).is_some());
        assert_eq!(replica.take(&db, &drive), None);
    }

    /// A drive that arrived halfway is only finished by a server that has it.
    #[tokio::test]
    async fn a_server_without_the_drive_does_not_finish_its_first_transfer() {
        let db = Db::init_temp("ws_half_drive").await.unwrap();
        let (_, drive) = db.setup("Alice").await.unwrap();
        first_transfer::started(&db, &drive).unwrap();
        let replica = ServerReplica::default();
        let answer = |pull_from: HashMap<String, HashMap<String, i32>>| WsMessage::SyncDiff {
            drive: drive.clone(),
            pull: vec![drive.clone()],
            push: vec![],
            remove: vec![],
            remove_commits: HashMap::new(),
            pull_from,
        };
        replica.apply(&db, answer(HashMap::new())).await.unwrap();
        assert!(first_transfer::is_unfinished(&db, &drive));
        let has_some = HashMap::from([(drive.clone(), HashMap::from([("1".to_string(), 3)]))]);
        replica.apply(&db, answer(has_some)).await.unwrap();
        assert!(!first_transfer::is_unfinished(&db, &drive));
    }

    #[tokio::test]
    async fn a_diff_cannot_remove_another_drive_subject_or_a_pending_child() {
        let db = Db::init_temp("ws_scoped_remove").await.unwrap();
        let (_, drive) = db.setup("Alice").await.unwrap();
        let parent = db
            .create_resource(urls::FOLDER, &drive, "parent", None)
            .await
            .unwrap();
        let child = db
            .create_resource(urls::FOLDER, &parent, "child", None)
            .await
            .unwrap();
        let envelope = destroy(&db, &parent).await;
        let replica = ServerReplica::default();
        for (requested, msg) in [
            (
                "atomic:other",
                diff("atomic:other", &parent, Some(&envelope)),
            ),
            (drive.as_str(), diff(&drive, &child, Some(&envelope))),
            (drive.as_str(), diff(&drive, &parent, None)),
            (drive.as_str(), diff(&drive, &parent, Some("bad"))),
        ] {
            replica.expect(&db, requested);
            replica.apply(&db, msg).await.unwrap();
            assert!(db.has_resource_locally(&parent));
            assert!(db.has_resource_locally(&child));
        }
        let other = "atomic:other-agent";
        outbox::raw::write(&db, other, &[(child.clone(), b"queued".to_vec())], &[]).unwrap();
        let msg = diff(&drive, &parent, Some(&envelope));
        replica.expect(&db, &drive);
        replica.apply(&db, msg.clone()).await.unwrap();
        assert!(db.has_resource_locally(&parent));
        assert!(db.has_resource_locally(&child));
        assert!(!tombstones::is_tombstoned(&db, &parent));
        outbox::raw::write(&db, other, &[], std::slice::from_ref(&child)).unwrap();
        replica.expect(&db, &drive);
        replica.apply(&db, msg).await.unwrap();
        assert!(tombstones::is_tombstoned(&db, &parent));
        assert!(tombstones::is_tombstoned(&db, &child));
    }

    #[tokio::test]
    async fn server_presence_is_published_as_ws_ephemeral() {
        let store = Db::init_temp("ws_replica_presence").await.unwrap();
        let mut events = store.subscribe_ephemeral();
        ServerReplica::default()
            .apply(
                &store,
                WsMessage::PresenceUpdate {
                    subject: "did:ad:drive".into(),
                    update: vec![1, 2, 3],
                },
            )
            .await
            .unwrap();
        let event = events.recv().await.unwrap();
        assert_eq!(event.kind, protocol::ephemeral_kind::PRESENCE);
        assert_eq!(event.drive, "did:ad:drive");
        assert_eq!(event.payload, vec![1, 2, 3]);
        assert_eq!(event.from_peer, "ws");
    }
}
