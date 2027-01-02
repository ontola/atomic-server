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
    /// Edits of resources that a running catch-up still has to bring.
    early: Mutex<Vec<(String, Vec<u8>)>>,
    /// Resources whose move to a drive of this server arrived without the
    /// commit that made it. Asked once per connection.
    moved: Mutex<HashSet<String>>,
    /// The drives to catch up with for that: its answer carries the commit.
    behind: Mutex<HashSet<String>>,
}

/// How many edits to keep for a running catch-up. One that is left out comes
/// with the next catch-up.
const MAX_EARLY: usize = 1000;

impl WsClient {
    /// Ask for missed changes. The replica's message loop applies the answer.
    pub async fn catch_up_drive(&self, store: &Db, drive: &str) -> AtomicResult<()> {
        let subject = Subject::from(drive);
        let subjects = engine::collect_drive_subjects(store, &subject).await;
        let vvs = engine::build_drive_vvs(store, &subjects);
        let drive = subject.pure_id();
        self.send_logs_of_drive(store, &drive).await?;
        let frame = engine::encode_catch_up(&drive, &vvs);
        // Reserve before registering. Even an immediate reply matches and
        // cancelling a blocked send leaves no outstanding request.
        let permit = self.tx.reserve().await.map_err(|_| "WebSocket closed")?;
        self.replica.expect(store, &drive);
        self.replica.started(store, &drive, self.origin());
        permit.send(Message::Binary(frame.into()));
        Ok(())
    }

    /// Apply an inbound message to the local replica of this server, as the
    /// agent of `store`: pass a [`Db::with_own_agent`] of the account that this
    /// connection signed in with. Which drives the server hosts is recorded
    /// per account ([`ws_apply::apply_server_updates`]).
    pub async fn apply_replica_message(&self, store: &Db, msg: WsMessage) -> AtomicResult<()> {
        if let WsMessage::AgentLog { payload } = &msg {
            self.take_agent_log(store, payload).await;
            return Ok(());
        }
        self.replica.apply(store, self.origin(), msg).await?;
        let behind = std::mem::take(
            &mut *self
                .replica
                .behind
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
        );
        for drive in behind {
            self.catch_up_drive(store, &drive).await?;
        }
        Ok(())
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

    /// The server sent all it has of `drive`. That completes the drive when it
    /// is the one that hosts it.
    fn arrived(store: &Db, origin: &str, drive: &str) {
        if !ws_apply::is_hosted_by(store, drive, origin) {
            return;
        }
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

    async fn apply(&self, store: &Db, origin: &str, msg: WsMessage) -> AtomicResult<()> {
        self.apply_one(store, origin, msg).await?;
        if !self.runs().is_empty() {
            return Ok(());
        }
        let early = std::mem::take(&mut *self.early.lock().unwrap_or_else(|e| e.into_inner()));
        if !early.is_empty() {
            ws_apply::apply_server_updates(store, &early, origin).await?;
        }
        Ok(())
    }

    async fn apply_one(&self, store: &Db, origin: &str, msg: WsMessage) -> AtomicResult<()> {
        match msg {
            WsMessage::DriveSchema { schema } => {
                store.cache_property_schema(&schema.properties)?;
            }
            // With a request id it answers a GET, and is for whoever asked.
            WsMessage::Update {
                request_id: 0,
                subject,
                loro_bytes,
                is_snapshot,
                ..
            } => {
                let update = [(subject, loro_bytes)];
                let skipped = ws_apply::apply_server_updates(store, &update, origin).await?;
                let [(subject, bytes)] = &update;
                if skipped.is_empty() {
                    return Ok(());
                }
                if let Some(drive) = ws_apply::moved_to(store, subject, bytes, origin).await {
                    let mut moved = self.moved.lock().unwrap_or_else(|e| e.into_inner());
                    if moved.insert(subject.clone()) {
                        let mut behind = self.behind.lock().unwrap_or_else(|e| e.into_inner());
                        behind.insert(drive);
                    }
                } else if !is_snapshot
                    && !store.has_stored_resource(&subject.as_str().into())
                    && !self.runs().is_empty()
                {
                    let mut early = self.early.lock().unwrap_or_else(|e| e.into_inner());
                    if early.len() < MAX_EARLY {
                        early.extend(update);
                    }
                }
            }
            WsMessage::SyncPush {
                drive,
                entries,
                envelopes,
                last,
            } => {
                let skipped =
                    ws_apply::apply_server_push(store, &entries, &envelopes, origin).await?;
                // The server has a private drive of its own, not just what this
                // device put there.
                if let Ok(home) = store.private_drive_subject() {
                    if entries.iter().enumerate().any(|(i, (s, _))| {
                        Subject::from(s.as_str()).pure_id() == home && !skipped.contains(&i)
                    }) {
                        store.mark_private_drive_synced(&home)?;
                    }
                }
                // Counts what was sent, as `expecting` does.
                self.progress(store, &drive, entries.len(), last);
                if last {
                    Self::arrived(store, origin, &drive);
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
                    Self::arrived(store, origin, &drive);
                }
            }
            WsMessage::SyncOk { drive } => {
                self.take(store, &drive);
                self.progress(store, &drive, 0, true);
                Self::arrived(store, origin, &drive);
            }
            WsMessage::Destroy { subject, at } => {
                ws_apply::apply_server_destroy(store, &subject, at, origin).await?;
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
        sync::{
            outbox::{self, Outbox},
            tombstones,
        },
        urls, Value,
    };
    use std::collections::HashMap;

    const HERE: &str = "https://here.example";
    const ELSEWHERE: &str = "https://elsewhere.example";

    async fn record(db: &Db, drive: &str, origin: &str) {
        assert!(Outbox::confirm_server(db, drive, origin, true)
            .await
            .unwrap());
    }

    /// What another copy of `subject` sends after setting `values`.
    fn changed(db: &Db, subject: &str, values: &[(&str, Value)]) -> (String, Vec<u8>) {
        let doc = match db.get_loro_snapshot_bytes(&Subject::from(subject).pure_id()) {
            Some(bytes) => crate::loro::AtomicLoroDoc::from_snapshot(&bytes).unwrap(),
            None => Default::default(),
        };
        for (property, value) in values {
            doc.set_property(property, value).unwrap();
        }
        doc.commit();
        (subject.to_owned(), doc.export_snapshot())
    }

    fn named(name: &str) -> (&'static str, Value) {
        (urls::NAME, Value::String(name.into()))
    }

    fn link(property: &'static str, to: &str) -> (&'static str, Value) {
        (property, Value::AtomicUrl(to.into()))
    }

    fn drive_class() -> (&'static str, Value) {
        (
            urls::IS_A,
            Value::ResourceArray(vec![urls::DRIVE.to_string().into()]),
        )
    }

    fn live((subject, loro_bytes): (String, Vec<u8>)) -> WsMessage {
        WsMessage::Update {
            request_id: 0,
            subject,
            loro_bytes,
            commit_id: None,
            is_snapshot: true,
            is_push: true,
        }
    }

    fn push(drive: &str, entries: Vec<(String, Vec<u8>)>) -> WsMessage {
        WsMessage::SyncPush {
            drive: drive.into(),
            entries,
            envelopes: Vec::new(),
            last: true,
        }
    }

    async fn name_of(db: &Db, subject: &str) -> String {
        match db.get_resource(&subject.into()).await {
            Ok(resource) => resource.get(urls::NAME).unwrap().to_string(),
            Err(_) => "not here".into(),
        }
    }

    /// A store with the private drive on this server, one drive on another
    /// server and one without a server, each with a page.
    struct Drives {
        db: Db,
        here: String,
        elsewhere: String,
        local: String,
        pages: [String; 3],
    }

    async fn drives(name: &str) -> Drives {
        let db = Db::init_temp(name).await.unwrap();
        let (_, here) = db.setup("Alice").await.unwrap();
        let elsewhere = db.create_drive("Elsewhere").await.unwrap();
        let local = db.create_drive("Local").await.unwrap();
        record(&db, &here, HERE).await;
        record(&db, &elsewhere, ELSEWHERE).await;
        let mut pages = Vec::new();
        for drive in [&here, &elsewhere, &local] {
            let page = db.create_resource(urls::FOLDER, drive, "before", None);
            pages.push(page.await.unwrap());
        }
        Drives {
            db,
            here,
            elsewhere,
            local,
            pages: pages.try_into().unwrap(),
        }
    }

    /// Word of a deletion can come in after the slot was made again here.
    #[tokio::test]
    async fn a_late_destroy_leaves_a_slot_that_was_made_again() {
        let Drives { db, here, .. } = drives("replica_late_destroy").await;
        let me = db.get_default_agent().unwrap().subject.to_string();
        let seed = crate::slot::SlotSeed::new(&here, "tasks", "Tasks", &[urls::FOLDER], vec![]);
        let seed = seed.unwrap();
        let id = seed.id().unwrap();
        let made = crate::utils::now() - 5000;
        let copy = seed.build_marked_doc(&here, &me, made).unwrap();
        db.persist_replicated_loro_snapshot(&id, copy.export_snapshot(), None)
            .await
            .unwrap();
        let replica = ServerReplica::default();
        for (at, stays) in [(made - 1000, true), (made + 1000, false)] {
            let subject = id.clone();
            let msg = WsMessage::Destroy {
                subject,
                at: Some(at),
            };
            replica.apply(&db, HERE, msg).await.unwrap();
            assert_eq!(db.has_resource_locally(&id), stays);
            assert_eq!(
                crate::sync::tombstones::destroyed_at(&db, &id),
                (!stays).then_some(at)
            );
        }
    }

    #[tokio::test]
    async fn updates_are_applied_only_to_the_drives_the_server_hosts() {
        let Drives {
            db,
            here,
            elsewhere,
            local,
            pages,
        } = drives("ws_hosted_drives").await;
        let replica = ServerReplica::default();
        let [mine, theirs, kept] = &pages;

        for subject in [&here, &elsewhere, &local, mine, theirs, kept] {
            let update = live(changed(&db, subject, &[named("live")]));
            replica.apply(&db, HERE, update).await.unwrap();
        }
        assert_eq!(name_of(&db, &here).await, "live");
        assert_eq!(name_of(&db, mine).await, "live");
        for subject in [&elsewhere, &local, theirs, kept] {
            assert_ne!(name_of(&db, subject).await, "live", "{subject}");
        }

        // One batch: what does not belong here is left out, the rest lands.
        let new = "atomic:new-page";
        let entries = vec![
            changed(&db, kept, &[named("batch")]),
            changed(&db, new, &[named("batch"), link(urls::PARENT, &here)]),
            changed(&db, theirs, &[named("batch")]),
            changed(&db, mine, &[named("batch")]),
        ];
        let msg = push(&here, entries);
        replica.apply(&db, HERE, msg).await.unwrap();
        assert_eq!(name_of(&db, new).await, "batch");
        assert_eq!(name_of(&db, mine).await, "batch");
        assert_eq!(name_of(&db, theirs).await, "before");
        assert_eq!(name_of(&db, kept).await, "before");

        for subject in [mine, theirs, kept] {
            let subject = subject.clone();
            let msg = WsMessage::Destroy { subject, at: None };
            replica.apply(&db, HERE, msg).await.unwrap();
        }
        assert!(!db.has_resource_locally(mine));
        assert!(db.has_resource_locally(theirs));
        assert!(db.has_resource_locally(kept));

        // The drive goes to this server, and away from it.
        record(&db, &elsewhere, HERE).await;
        record(&db, &here, ELSEWHERE).await;
        for subject in [theirs.as_str(), new] {
            let update = live(changed(&db, subject, &[named("switched")]));
            replica.apply(&db, HERE, update).await.unwrap();
        }
        assert_eq!(name_of(&db, theirs).await, "switched");
        assert_eq!(name_of(&db, new).await, "batch");
    }

    #[tokio::test]
    async fn a_new_resource_goes_by_the_drive_it_ends_up_in() {
        let Drives {
            db,
            here,
            elsewhere,
            local,
            pages,
        } = drives("ws_new_resources").await;
        let new =
            |id: &str, values: &[(&str, Value)]| changed(&db, &format!("atomic:{id}"), values);
        let entries = vec![
            // A drive that is not known here, its page before its root.
            new("far-page", &[named("x"), link(urls::PARENT, "atomic:far")]),
            new("far", &[named("x"), drive_class()]),
            // A shared page of a drive that this account cannot read.
            new(
                "shared",
                &[named("x"), link(urls::DRIVE_PROP, "atomic:unseen")],
            ),
            new("under-page", &[named("x"), link(urls::PARENT, &pages[0])]),
            // In a drive without a server, by a parent later in the batch.
            new(
                "local-leaf",
                &[named("x"), link(urls::PARENT, "atomic:local-mid")],
            ),
            new("local-mid", &[named("x"), link(urls::PARENT, &pages[2])]),
            new("local-stamp", &[named("x"), link(urls::DRIVE_PROP, &local)]),
            new(
                "elsewhere-child",
                &[named("x"), link(urls::PARENT, &elsewhere)],
            ),
        ];
        let replica = ServerReplica::default();
        replica
            .apply(&db, HERE, push(&here, entries))
            .await
            .unwrap();
        for id in ["far-page", "far", "shared", "under-page"] {
            assert_eq!(name_of(&db, &format!("atomic:{id}")).await, "x", "{id}");
        }
        for id in ["local-leaf", "local-mid", "local-stamp", "elsewhere-child"] {
            assert!(!db.has_resource_locally(&format!("atomic:{id}")), "{id}");
        }
    }

    #[tokio::test]
    async fn a_page_moves_only_between_drives_of_the_server() {
        let Drives {
            db, local, pages, ..
        } = drives("ws_move").await;
        let page = &pages[0];
        let replica = ServerReplica::default();
        let moved = live(changed(&db, page, &[link(urls::PARENT, &local)]));
        replica.apply(&db, HERE, moved.clone()).await.unwrap();
        let parent = |db: Db, page: String| async move {
            let page = db.get_resource(&page.into()).await.unwrap();
            page.get(urls::PARENT).unwrap().to_string()
        };
        assert_ne!(parent(db.clone(), page.clone()).await, local);
        record(&db, &local, HERE).await;
        replica.apply(&db, HERE, moved).await.unwrap();
        assert_eq!(parent(db.clone(), page.clone()).await, local);
    }

    /// Someone moved a page from a drive on one server (`x`) to a drive on
    /// another (`y`). A reader holds both drives, and the page as it was.
    struct MovedPage {
        x: Db,
        y: Db,
        reader: Db,
        author: crate::agents::Agent,
        from: String,
        to: String,
        page: String,
    }

    async fn copy(from: &Db, to: &Db, subject: &str) {
        let resource = from.get_resource(&subject.into()).await.unwrap();
        to.add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
    }

    async fn moved_page(name: &str) -> MovedPage {
        use crate::host::{move_resource::move_resource, test_support::Device, NoPush};
        use crate::sync::{session::SyncSession, transport::ChannelTransport};

        let db = |of: &str| {
            let name = format!("{name}_{of}");
            async move { Db::init_temp(&name).await.unwrap() }
        };
        let (reader, x, y) = (db("reader").await, db("x").await, db("y").await);
        for (db, name) in [(&reader, "Reader"), (&x, "X"), (&y, "Y")] {
            db.setup(name).await.unwrap();
        }
        let author = Device::new().await;
        let from = author.drive.clone();
        let to = author.store.create_drive("To").await.unwrap();
        let page = author
            .store
            .create_resource(urls::FOLDER, &from, "Page", None)
            .await
            .unwrap();
        let readers = vec![reader.get_default_agent().unwrap().subject.into()];
        for drive in [&from, &to] {
            let mut root = author
                .store
                .get_resource(&drive.as_str().into())
                .await
                .unwrap();
            let readers = Value::ResourceArray(readers.clone());
            root.set_unsafe(urls::READ.into(), readers).unwrap();
            author
                .store
                .add_resource_opts(&root, false, true, true)
                .await
                .unwrap();
        }
        for (db, subjects) in [
            (&x, vec![&from, &page]),
            (&y, vec![&to]),
            (&reader, vec![&from, &to, &page]),
        ] {
            for subject in subjects {
                copy(&author.store, db, subject).await;
            }
        }
        record(&reader, &from, HERE).await;
        record(&reader, &to, ELSEWHERE).await;

        // The author's queue brings the move to the server of the new drive.
        move_resource(&author.node, &NoPush, &page, &to, 0)
            .await
            .unwrap();
        let (mut transport, mut end) = ChannelTransport::pair();
        let hub = y.clone();
        tokio::spawn(async move { SyncSession::new(hub).serve(&mut end).await });
        for _ in 0..100 {
            Outbox::drain_drives(&author.store, &mut transport, [&to])
                .await
                .unwrap();
            if y.has_resource_locally(&page) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert!(y.has_resource_locally(&page));
        MovedPage {
            x,
            y,
            reader,
            author: author.store.get_default_agent().unwrap(),
            from,
            to,
            page,
        }
    }

    /// `update` of the page on `y`, signed by `agent`.
    async fn signed(moved: &MovedPage, agent: &crate::agents::Agent, update: Vec<u8>) -> String {
        let page = moved.page.as_str();
        let mut builder = crate::commit::CommitBuilder::new(page.into());
        builder.set_loro_update(update);
        let resource = moved.y.get_resource(&page.into()).await.unwrap();
        let commit = builder.sign(agent, &moved.y, &resource).await.unwrap();
        crate::client::commit_to_wire_json(&commit, &moved.y)
            .await
            .unwrap()
    }

    /// What `server` answers to a catch-up of `drive`.
    async fn catch_up(server: &Db, reader: &Db, drive: &str, caps: &[&str]) -> Vec<WsMessage> {
        let subjects = engine::collect_drive_subjects(reader, &drive.into()).await;
        let vvs = engine::build_drive_vvs(reader, &subjects);
        let frame = engine::encode_catch_up(drive, &vvs);
        let mut agent = crate::agents::ForAgent::from(&reader.get_default_agent().unwrap());
        let wire = engine::WireScheme::from_caps(caps);
        let answer = engine::handle_frame_full_for_caps(&frame, server, &mut agent, wire).await;
        let frames = answer.frames.iter();
        frames
            .filter_map(|frame| crate::client::ws::parse_binary_message(frame))
            .collect()
    }

    async fn parent_of(db: &Db, subject: &str) -> String {
        let resource = db.get_resource(&subject.into()).await.unwrap();
        resource.get(urls::PARENT).unwrap().to_string()
    }

    async fn apply_all(replica: &ServerReplica, db: &Db, origin: &str, messages: Vec<WsMessage>) {
        for msg in messages {
            replica.apply(db, origin, msg).await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_move_to_a_drive_on_another_server_arrives_in_either_order() {
        let whole = &[crate::identifiers::CAP_CANONICAL_SCHEME][..];
        for (x_first, caps) in [(true, whole), (false, protocol::CLIENT_CAPABILITIES)] {
            let MovedPage {
                x,
                y,
                reader,
                from,
                to,
                page,
                ..
            } = moved_page(&format!("ws_moved_{x_first}")).await;
            let (at_x, at_y) = (ServerReplica::default(), ServerReplica::default());
            if x_first {
                let answer = catch_up(&x, &reader, &from, caps).await;
                apply_all(&at_x, &reader, HERE, answer).await;
                assert_eq!(parent_of(&reader, &page).await, from);
            }
            // Live, the commit itself does not travel along: ask for it, once.
            let state = y.get_loro_snapshot_bytes(&page).unwrap();
            for expected in [HashSet::from([to.clone()]), HashSet::new()] {
                let update = live((page.clone(), state.clone()));
                at_y.apply(&reader, ELSEWHERE, update).await.unwrap();
                assert_eq!(parent_of(&reader, &page).await, from);
                assert_eq!(std::mem::take(&mut *at_y.behind.lock().unwrap()), expected);
            }
            let answer = catch_up(&y, &reader, &to, caps).await;
            let commits: Vec<_> = answer
                .iter()
                .filter_map(|msg| match msg {
                    WsMessage::SyncPush { envelopes, .. } => Some(envelopes),
                    _ => None,
                })
                .flatten()
                .collect();
            assert_eq!(commits.len(), 1);
            assert_eq!(commits[0].1.contains("loroUpdateSpan"), caps != whole);
            apply_all(&at_y, &reader, ELSEWHERE, answer).await;
            assert_eq!(parent_of(&reader, &page).await, to);

            // The first server still has it where it was.
            let answer = catch_up(&x, &reader, &from, caps).await;
            apply_all(&at_x, &reader, HERE, answer).await;
            assert_eq!(parent_of(&reader, &page).await, to);
            // From now on its new server updates it.
            let update = live(changed(&reader, &page, &[named("Edited")]));
            at_y.apply(&reader, ELSEWHERE, update).await.unwrap();
            assert_eq!(name_of(&reader, &page).await, "Edited");
        }
    }

    #[tokio::test]
    async fn neither_server_alone_moves_a_page_between_them() {
        let moved = moved_page("ws_unsigned_move").await;
        let MovedPage {
            y,
            reader,
            from,
            to,
            page,
            ..
        } = &moved;
        let replica = ServerReplica::default();
        let answer = catch_up(y, reader, to, protocol::CLIENT_CAPABILITIES).await;
        let (entries, envelopes) = answer
            .into_iter()
            .find_map(|msg| match msg {
                WsMessage::SyncPush {
                    entries, envelopes, ..
                } => Some((entries, envelopes)),
                _ => None,
            })
            .unwrap();
        let push = |drive: &str, envelopes: Vec<(String, String)>| WsMessage::SyncPush {
            drive: drive.into(),
            entries: entries.clone(),
            envelopes,
            last: true,
        };

        // Without the commit, or with the same move signed by someone who may
        // not write the page.
        let (stranger, _) = Db::init_temp("ws_stranger")
            .await
            .unwrap()
            .setup("Stranger")
            .await
            .unwrap();
        let state = y.get_loro_snapshot_bytes(page).unwrap();
        let doc = crate::loro::AtomicLoroDoc::from_snapshot(&state).unwrap();
        let commit = signed(&moved, &stranger, doc.export_all_updates()).await;
        for envelopes in [vec![], vec![(page.clone(), commit)]] {
            let msg = push(to, envelopes);
            replica.apply(reader, ELSEWHERE, msg).await.unwrap();
            assert_eq!(parent_of(reader, page).await, *from);
        }
        // The server it leaves does not put it in the other one's drive.
        let msg = push(from, envelopes.clone());
        replica.apply(reader, HERE, msg).await.unwrap();
        assert_eq!(parent_of(reader, page).await, *from);
        // The author's commit does.
        let msg = push(to, envelopes);
        replica.apply(reader, ELSEWHERE, msg).await.unwrap();
        assert_eq!(parent_of(reader, page).await, *to);
    }

    /// Beside the newest commit of a page, a server keeps the one that it
    /// arrived with. One that has only the newest cannot show the move.
    #[tokio::test]
    async fn a_page_edited_after_its_move_arrives() {
        for newest_only in [false, true] {
            let moved = moved_page(&format!("ws_edited_{newest_only}")).await;
            let MovedPage {
                y, reader, page, ..
            } = &moved;
            for name in ["Again", "Edited"] {
                let state = y.get_loro_snapshot_bytes(page).unwrap();
                let doc = crate::loro::AtomicLoroDoc::from_snapshot(&state).unwrap();
                let before = doc.oplog_vv();
                doc.set_property(urls::NAME, &named(name).1).unwrap();
                doc.commit();
                let edit = signed(&moved, &moved.author, doc.export_updates_since(&before)).await;
                let opts = engine::CommitIngestOpts::hub(None, None);
                engine::ingest_commit(y, &edit, &opts).await.unwrap();
            }
            let kept = crate::envelopes::envelopes(y, page);
            assert_eq!(kept.len(), 2);
            if newest_only {
                // As an older server has it.
                crate::envelopes::clear_envelopes(y, page);
                let newest = &kept[1].json;
                crate::envelopes::import_envelope(y, page, newest)
                    .await
                    .unwrap();
            }

            let answer = catch_up(y, reader, &moved.to, protocol::CLIENT_CAPABILITIES).await;
            apply_all(&ServerReplica::default(), reader, ELSEWHERE, answer).await;
            let (parent, name) = if newest_only {
                (&moved.from, "Page")
            } else {
                (&moved.to, "Edited")
            };
            assert_eq!(parent_of(reader, page).await, *parent);
            assert_eq!(name_of(reader, page).await, name);

            // Both rows go with the page; what is left is its deletion.
            let gone = y.get_resource(&page.as_str().into()).await.unwrap();
            let mut builder = crate::commit::CommitBuilder::new(page.as_str().into());
            builder.destroy(true);
            let commit = builder.sign(&moved.author, y, &gone).await.unwrap();
            let json = commit.into_resource(y).await.unwrap();
            let json = json.to_json_ad(None).unwrap();
            let opts = engine::CommitIngestOpts::hub(None, None);
            engine::ingest_commit(y, &json, &opts).await.unwrap();
            let kept = crate::envelopes::envelopes(y, page);
            assert_eq!(kept.len(), 1);
            assert!(kept[0].is_destroy());
        }
    }

    /// What was found in a drive that is not kept here can be refreshed, until
    /// the drive gets a server or arrives in another way.
    #[tokio::test]
    async fn a_found_page_is_refreshed_until_its_drive_arrives() {
        let db = Db::init_temp("ws_found").await.unwrap();
        db.setup("Alice").await.unwrap();
        let replica = ServerReplica::default();
        let import = |drive: String| protocol::DecodedSyncPush {
            drive,
            entries: Vec::new(),
            envelopes: Vec::new(),
            last: true,
        };
        for end in ["root", "import", "server"] {
            let (drive, page) = (format!("atomic:drive-{end}"), format!("atomic:page-{end}"));
            let root = changed(&db, &drive, &[named("Drive"), drive_class()]);
            let first = [named("first"), link(urls::DRIVE_PROP, &drive)];
            let states = [changed(&db, &page, &first)];
            ws_apply::apply_state_updates(&db, &states, false)
                .await
                .unwrap();
            ws_apply::note_found(&db, &drive, HERE).unwrap();
            if end != "root" {
                // With the page came the root of its drive, and no more.
                ws_apply::apply_state_updates(&db, std::slice::from_ref(&root), false)
                    .await
                    .unwrap();
                first_transfer::root_only(&db, &drive).unwrap();
            }
            for (origin, name) in [(ELSEWHERE, "first"), (HERE, "second")] {
                let update = live(changed(&db, &page, &[named("second")]));
                replica.apply(&db, origin, update).await.unwrap();
                assert_eq!(name_of(&db, &page).await, name, "{end}");
            }
            assert_eq!(Outbox::drive_server(&db, &drive).unwrap(), None);
            assert!(!ws_apply::is_hosted_by(&db, &drive, HERE));
            match end {
                "root" => {
                    ws_apply::apply_state_updates(&db, &[root], false)
                        .await
                        .unwrap();
                }
                "import" => {
                    let sudo = crate::agents::ForAgent::Sudo;
                    let push = import(drive.clone());
                    engine::import_sync_push(&push, &db, &sudo, false)
                        .await
                        .unwrap();
                }
                _ => {
                    record(&db, &drive, ELSEWHERE).await;
                    Outbox::forget_server(&db, ELSEWHERE).unwrap();
                }
            }
            let update = live(changed(&db, &page, &[named("third")]));
            replica.apply(&db, HERE, update).await.unwrap();
            assert_eq!(name_of(&db, &page).await, "second", "{end}");
        }
    }

    #[tokio::test]
    async fn a_running_catch_up_keeps_a_limited_number_of_edits() {
        let Drives { db, here, .. } = drives("ws_early_limit").await;
        let replica = ServerReplica::default();
        replica.started(&db, &here, HERE);
        let waiting = vec![(String::new(), Vec::new()); MAX_EARLY - 1];
        replica.early.lock().unwrap().extend(waiting);
        let doc = crate::loro::AtomicLoroDoc::default();
        doc.set_property(urls::NAME, &named("first").1).unwrap();
        doc.commit();
        let before = doc.oplog_vv();
        doc.set_property(urls::NAME, &named("second").1).unwrap();
        doc.commit();
        for id in ["one", "two"] {
            let edit = WsMessage::Update {
                request_id: 0,
                subject: format!("atomic:{id}"),
                loro_bytes: doc.export_updates_since(&before),
                commit_id: None,
                is_snapshot: false,
                is_push: true,
            };
            replica.apply(&db, HERE, edit).await.unwrap();
        }
        let early = replica.early.lock().unwrap();
        assert_eq!(early.len(), MAX_EARLY);
        assert_eq!(early.last().unwrap().0, "atomic:one");
    }

    /// A delta that waits for its base is kept for hosted drives only.
    #[tokio::test]
    async fn a_waiting_delta_follows_the_same_rule() {
        let Drives { db, pages, .. } = drives("ws_waiting").await;
        let replica = ServerReplica::default();
        for (page, expected) in [(&pages[0], "second"), (&pages[2], "before")] {
            let bytes = db.get_loro_snapshot_bytes(page).unwrap();
            let doc = crate::loro::AtomicLoroDoc::from_snapshot(&bytes).unwrap();
            let edit = |property: &str, text: &str| {
                let before = doc.oplog_vv();
                doc.set_property(property, &Value::String(text.into()))
                    .unwrap();
                doc.commit();
                doc.export_updates_since(&before)
            };
            let base = edit(urls::DESCRIPTION, "first");
            let delta = edit(urls::NAME, "second");
            let msg = live((page.clone(), delta));
            replica.apply(&db, HERE, msg).await.unwrap();
            ws_apply::apply_state_update(&db, page, &base)
                .await
                .unwrap();
            assert_eq!(name_of(&db, page).await, expected);
        }
    }

    /// An edit can overtake the first copy of its resource, which a catch-up
    /// is still bringing.
    #[tokio::test]
    async fn an_edit_that_overtakes_the_catch_up_is_kept() {
        let Drives {
            db, here, local, ..
        } = drives("ws_early_edit").await;
        for (drive, expected) in [(&here, "second"), (&local, "not here")] {
            let replica = ServerReplica::default();
            let page = format!("atomic:page-{expected}").replace(' ', "-");
            let (_, base) = changed(&db, &page, &[named("first"), link(urls::PARENT, drive)]);
            let doc = crate::loro::AtomicLoroDoc::from_snapshot(&base).unwrap();
            let before = doc.oplog_vv();
            doc.set_property(urls::NAME, &named("second").1).unwrap();
            doc.commit();
            let edit = WsMessage::Update {
                request_id: 0,
                subject: page.clone(),
                loro_bytes: doc.export_updates_since(&before),
                commit_id: None,
                is_snapshot: false,
                is_push: true,
            };

            replica.started(&db, &here, HERE);
            replica.apply(&db, HERE, edit).await.unwrap();
            let first = push(&here, vec![(page.clone(), base)]);
            replica.apply(&db, HERE, first).await.unwrap();
            assert_eq!(name_of(&db, &page).await, expected);
        }
    }

    /// The document names a drive that is not here; the server is recorded for
    /// that one, while a folder above the document is filed under another.
    #[tokio::test]
    async fn a_shared_document_goes_by_the_drive_it_names() {
        let db = Db::init_temp("ws_shared_doc").await.unwrap();
        db.setup("Guest").await.unwrap();
        let folder = [named("Folder"), link(urls::DRIVE_PROP, "atomic:other")];
        let folder = changed(&db, "atomic:folder", &folder);
        let doc = [
            named("Doc"),
            link(urls::PARENT, "atomic:folder"),
            link(urls::DRIVE_PROP, "atomic:unseen"),
        ];
        let doc = changed(&db, "atomic:doc", &doc);
        ws_apply::apply_state_updates(&db, &[folder, doc], false)
            .await
            .unwrap();
        let replica = ServerReplica::default();
        let update = live(changed(&db, "atomic:doc", &[named("Edited")]));
        replica.apply(&db, HERE, update.clone()).await.unwrap();
        assert_eq!(name_of(&db, "atomic:doc").await, "Doc");
        // Nor does the document follow a parent from another server.
        record(&db, "atomic:unseen", ELSEWHERE).await;
        let child = [
            named("Doc"),
            link(urls::PARENT, "atomic:missing"),
            link(urls::DRIVE_PROP, "atomic:unseen"),
        ];
        let child = changed(&db, "atomic:child", &child);
        ws_apply::apply_state_updates(&db, &[child], false)
            .await
            .unwrap();
        let missing = live(changed(&db, "atomic:missing", &[named("x"), drive_class()]));
        replica.apply(&db, HERE, missing.clone()).await.unwrap();
        assert!(!db.has_resource_locally("atomic:missing"));
        replica.apply(&db, ELSEWHERE, missing).await.unwrap();
        assert!(db.has_resource_locally("atomic:missing"));

        record(&db, "atomic:unseen", HERE).await;
        replica.apply(&db, HERE, update).await.unwrap();
        assert_eq!(name_of(&db, "atomic:doc").await, "Edited");
    }

    /// Every account records its own servers. A connection goes by the account
    /// that it signed in with, also when another one is in use by now.
    #[tokio::test]
    async fn the_account_of_the_connection_decides() {
        let Drives { db, pages, .. } = drives("ws_accounts").await;
        let connection = db.with_own_agent(Some(db.get_default_agent().unwrap()));
        let bob = db.create_agent(Some("Bob")).await.unwrap();
        db.set_default_agent(bob);
        let replica = ServerReplica::default();
        let update = live(changed(&db, &pages[0], &[named("after")]));
        replica.apply(&db, HERE, update.clone()).await.unwrap();
        assert_eq!(name_of(&db, &pages[0]).await, "before");
        replica.apply(&connection, HERE, update).await.unwrap();
        assert_eq!(name_of(&db, &pages[0]).await, "after");
    }

    /// The home and a first transfer are complete when the server that hosts
    /// the drive sent it, not when another one says so.
    #[tokio::test]
    async fn only_the_host_completes_a_drive() {
        let maker = Db::init_temp("ws_home_maker").await.unwrap();
        let (agent, home) = maker.setup("Alice").await.unwrap();
        let db = Db::init_temp("ws_home").await.unwrap();
        db.set_default_agent(agent);
        assert_eq!(db.ensure_private_drive().await.unwrap(), home);
        assert!(!db.holds_private_drive(&home));
        first_transfer::started(&db, &home).unwrap();
        let replica = ServerReplica::default();
        let root = changed(&db, &home, &[named("Home")]);
        for (server, complete) in [(ELSEWHERE, false), (HERE, true)] {
            record(&db, &home, server).await;
            let msg = push(&home, vec![root.clone()]);
            replica.apply(&db, HERE, msg).await.unwrap();
            assert_eq!(db.holds_private_drive(&home), complete);
            assert_eq!(!first_transfer::is_unfinished(&db, &home), complete);
        }
    }

    /// Without a record, a web address names its own server.
    #[tokio::test]
    async fn a_web_address_is_hosted_at_its_own_server() {
        let db = Db::init_temp("ws_web_address").await.unwrap();
        db.setup("Alice").await.unwrap();
        let replica = ServerReplica::default();
        for (origin, expected) in [(HERE, "after"), (ELSEWHERE, "before")] {
            // No parent: what is under the drive's address belongs to it.
            let page = format!("{origin}/drive/page");
            let before = changed(&db, &page, &[named("before")]);
            ws_apply::apply_state_updates(&db, &[before], false)
                .await
                .unwrap();
            let update = live(changed(&db, &page, &[named("after")]));
            replica.apply(&db, HERE, update).await.unwrap();
            assert_eq!(name_of(&db, &page).await, expected);
        }
    }

    /// The answer to a GET is stored by whoever asked.
    #[tokio::test]
    async fn an_answer_to_a_request_is_not_applied_as_an_update() {
        let Drives { db, pages, .. } = drives("ws_answer").await;
        let (subject, loro_bytes) = changed(&db, &pages[0], &[named("answer")]);
        let answer = WsMessage::Update {
            request_id: 7,
            subject,
            loro_bytes,
            commit_id: None,
            is_snapshot: true,
            is_push: false,
        };
        let replica = ServerReplica::default();
        replica.apply(&db, HERE, answer).await.unwrap();
        assert_eq!(name_of(&db, &pages[0]).await, "before");
    }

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
        replica.apply(&db, HERE, msg.clone()).await.unwrap();
        assert!(db.has_resource_locally(&child), "unsolicited diff");
        replica.expect(&db, &drive);
        replica.apply(&db, HERE, msg).await.unwrap();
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
        record(&db, &drive, HERE).await;
        let replica = ServerReplica::default();
        let answer = |pull_from: HashMap<String, HashMap<String, i32>>| WsMessage::SyncDiff {
            drive: drive.clone(),
            pull: vec![drive.clone()],
            push: vec![],
            remove: vec![],
            remove_commits: HashMap::new(),
            pull_from,
        };
        replica
            .apply(&db, HERE, answer(HashMap::new()))
            .await
            .unwrap();
        assert!(first_transfer::is_unfinished(&db, &drive));
        let has_some = HashMap::from([(drive.clone(), HashMap::from([("1".to_string(), 3)]))]);
        replica.apply(&db, HERE, answer(has_some)).await.unwrap();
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
            replica.apply(&db, HERE, msg).await.unwrap();
            assert!(db.has_resource_locally(&parent));
            assert!(db.has_resource_locally(&child));
        }
        let other = "atomic:other-agent";
        outbox::raw::write(&db, other, &[(child.clone(), b"queued".to_vec())], &[]).unwrap();
        let msg = diff(&drive, &parent, Some(&envelope));
        replica.expect(&db, &drive);
        replica.apply(&db, HERE, msg.clone()).await.unwrap();
        assert!(db.has_resource_locally(&parent));
        assert!(db.has_resource_locally(&child));
        assert!(!tombstones::is_tombstoned(&db, &parent));
        outbox::raw::write(&db, other, &[], std::slice::from_ref(&child)).unwrap();
        replica.expect(&db, &drive);
        replica.apply(&db, HERE, msg).await.unwrap();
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
                HERE,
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
