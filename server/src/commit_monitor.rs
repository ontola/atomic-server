//! The Commit Monitor checks for new commits and notifies listeners.
//! It is used for WebSockets to notify front-end clients of changes in Resources,
//! and to flush the vector search index.

use crate::{
    actor_messages::{
        CommitMessage, EphemeralSource, EphemeralUpdate, ExternalChange, RebindAgent, SendFrame,
        Subscribe, SubscribeLoroSync, SubscribePresence, Unsubscribe, UnsubscribeAll,
        UnsubscribeLoroSync, UnsubscribePresence,
    },
    handlers::{web_sockets::WebSocketConnection, ws_v2},
    vector_search::VectorSearchState,
};
use actix::{
    prelude::{Actor, AsyncContext, Context, Handler},
    ActorFutureExt, Addr, ResponseActFuture, WrapFuture,
};
use atomic_lib::{agents::ForAgent, Db, DbEvent, Storelike};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// One connection's registration on a subject, drive or filter.
#[derive(Debug, Clone)]
pub struct Subscriber {
    /// Connection id. A non-commit change this connection originated is not
    /// echoed back to it (see [`skip_same_source`]); its own commits are,
    /// because the echo carries the server's stamp on top of them.
    source_id: String,
    /// The identity the subscription was admitted under, as a subject
    /// string. Kept so [`Handler<RebindAgent>`] can re-evaluate the
    /// registration when the connection's `AUTH` changes it.
    agent: String,
    /// Whether this connection listed `canonical-scheme` in HELLO. Fan-out
    /// encodes `atomic:` for those peers and `did:ad:` for everyone else.
    canonical_scheme: bool,
    /// The drive the subscribed resource is in, read when the
    /// subscription was admitted. A rights change in another drive cannot
    /// reach it, so [`CommitMonitor::recheck_after_rights_change`] skips it
    /// without a store read. `None` (an unstamped URL subject) is checked.
    drive: Option<atomic_lib::Subject>,
    /// A drive `SUB` of an agent who cannot read the drive root, only some of
    /// what is under it. Nothing is sent to it on the strength of the
    /// registration: each change is checked first, see [`Readers`].
    partial: bool,
}

type Subscribers = HashMap<Addr<WebSocketConnection>, Subscriber>;

#[derive(Eq, Hash, PartialEq, Clone)]
struct LoroSubscriber {
    addr: Addr<WebSocketConnection>,
    can_write: bool,
    /// See [`Subscriber::drive`].
    drive: Option<atomic_lib::Subject>,
}

type PresenceByDrive =
    HashMap<atomic_lib::Subject, HashMap<Addr<WebSocketConnection>, Option<EphemeralUpdate>>>;

/// The Commit Monitor is an Actor that manages subscriptions for subjects and sends Commits to listeners.
/// It's also responsible for checking whether the rights are present.
///
/// Two subscription maps, both fed by the one `SUB <subject>` frame
/// (`Handler<Subscribe>`):
///
/// - **Resource subscriptions** (`subscriptions`): one subject each. Match
///   commits whose target matches exactly. The `CommitMessage` handler scans
///   this map directly.
/// - **Drive subscriptions** (`drive_subscriptions`): a `SUB` whose subject
///   is a drive. Match every commit on resources that belong to that drive —
///   a resource's owning drive is its genesis-stamped `drive` propval (DID
///   subjects) or its own URL or `parent` chain under the drive (HTTP
///   subjects, see `atomic_lib::sync::engine::drive_owner_chain`), tested via
///   [`atomic_lib::Subject::is_within_drive`]. A commit only ever reaches
///   subscribers of its OWN drive — never others (no cross-drive leak).
///   Subscribers receive a `SendFrame` carrying the pre-encoded `UPDATE` /
///   `DESTROY` wire bytes, encoded once at the fanout site and Arc-shared.
///
/// The same actor also owns the non-persisted realtime channel that used
/// to live on `LoroSyncBroadcaster`: Loro doc/cursor ephemera (keyed by
/// resource) and drive presence (keyed by drive). One mailbox, one
/// `UnsubscribeAll` on socket close.
#[allow(clippy::mutable_key_type)]
pub struct CommitMonitor {
    /// Maintains a list of all the resources that are being subscribed to, and maps these to websocket connections.
    /// Inner map: subscriber `Addr` → [`Subscriber`] (its `source_id` is used
    /// to suppress broadcasts back to the connection that originated the change).
    subscriptions: HashMap<atomic_lib::Subject, Subscribers>,
    /// Drive-wide subscriptions: keyed by drive subject string.
    drive_subscriptions: HashMap<String, Subscribers>,
    /// Real-time Loro doc + cursor subscriptions, keyed by resource subject.
    /// Not persisted; write access is recorded so only a writer can inject
    /// a `DOC` update.
    loro_subscriptions: HashMap<atomic_lib::Subject, HashSet<LoroSubscriber>>,
    /// Drive-scoped presence: each connection's latest payload, replayed
    /// to late joiners at subscribe time.
    presence: PresenceByDrive,
    /// Presence subscribes whose read check is still running, with the
    /// latest update each such connection sent meanwhile. The check awaits a
    /// store read, and the actor keeps handling messages while it does, so a
    /// client's first update (sent right behind its `PRESENCE_SUBSCRIBE`, as
    /// every reconnect does) routinely arrives before the connection is in
    /// `presence`. It is held here and delivered once the check passes, or
    /// dropped if it fails (#1800).
    pending_presence: PresenceByDrive,
    /// The identity each connection's Loro and presence registrations were
    /// admitted under, so they can be checked again when rights change or
    /// the connection authenticates as someone else.
    #[allow(clippy::mutable_key_type)]
    realtime_agents: HashMap<Addr<WebSocketConnection>, String>,
    store: Db,
    vector_search_state: VectorSearchState,
    /// Set by every commit handler that may have queued a vector-index
    /// write. A standalone `tokio::spawn` task drains this flag and
    /// calls `flush_pending()`. The actor itself never owns the flush —
    /// that decoupling matters because the actor mailbox is shared with
    /// `CommitMessage` / `Subscribe` / drive-broadcast notifications.
    pending_commit: Arc<AtomicBool>,
}

const DEFAULT_REBUILD_INDEX_MS: u64 = 5000;

/// Vector-index flush cadence. Defaults to 5s.
/// `ATOMIC_SEARCH_INDEX_INTERVAL_MS` can lower it for tests.
fn rebuild_index_interval() -> std::time::Duration {
    let ms = std::env::var("ATOMIC_SEARCH_INDEX_INTERVAL_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .unwrap_or(DEFAULT_REBUILD_INDEX_MS);

    std::time::Duration::from_millis(ms)
}

// Since his Actor only starts once, there is no need to handle its lifecycle
impl Actor for CommitMonitor {
    type Context = Context<Self>;

    fn started(&mut self, ctx: &mut Context<Self>) {
        tracing::debug!("CommitMonitor started");
        if tokio::runtime::Handle::try_current().is_ok() {
            // Vector-index flush runs OFF the actor on its own tokio task.
            let flag = self.pending_commit.clone();
            let vector_search_state = self.vector_search_state.clone();
            tokio::spawn(async move {
                let mut interval = tokio::time::interval(rebuild_index_interval());
                // `interval.tick()` returns immediately on first call;
                // skip it so we don't flush at boot.
                interval.tick().await;
                loop {
                    interval.tick().await;
                    if !flag.swap(false, Ordering::AcqRel) {
                        continue;
                    }
                    if let Err(e) = vector_search_state.flush_pending().await {
                        tracing::error!("Vector index periodic flush failed: {}", e);
                        flag.store(true, Ordering::Release);
                    }
                }
            });

            // Bridge DbEvents to actor messages. Commits already route
            // through `Handler<CommitMessage>` (set via `set_handle_commit`
            // in `appstate.rs`); what this listener carries is the
            // commit-less change (a peer sync writing straight into the
            // store) that would otherwise never reach a subscriber.
            let events_rx = self.store.subscribe_events();
            let addr = ctx.address();
            tokio::spawn(forward_external_changes(
                self.store.clone(),
                events_rx,
                move |msg| addr.do_send(msg),
            ));
        } else {
            tracing::warn!("No Tokio runtime available; skipping CommitMonitor interval");
        }
    }
}

impl Handler<Subscribe> for CommitMonitor {
    type Result = ResponseActFuture<Self, ()>;

    /// The one registration frame, `SUB <subject>`. Auth gate: the agent must
    /// have read access on the subject, except for a drive, where the engine
    /// already established that it can read something in it
    /// ([`Subscriber::partial`]). What gets registered depends on what
    /// the subject is:
    ///
    /// - a **drive** (`isA` includes `Drive`): the connection joins
    ///   `drive_subscriptions` so [`Handler<CommitMessage>`] fans every
    ///   commit under the drive to it, *and* `subscriptions` for the drive
    ///   resource itself (renames, ACL edits), which a DID drive subject
    ///   would otherwise never prefix-match;
    /// - anything else: `subscriptions` for that one subject.
    ///
    /// Until 2026-09-04 the second case was a separate text frame
    /// (`SUBSCRIBE <subject>`) with its own actor message and handler, and a
    /// `SUB` on a non-drive subject registered a drive fan-out entry that
    /// delivered every commit twice for URL subjects.
    #[tracing::instrument(
        name = "handle_subscribe",
        skip_all,
        fields(subject = %msg.subject, agent = %msg.agent)
    )]
    fn handle(&mut self, msg: Subscribe, _ctx: &mut Context<Self>) -> Self::Result {
        let store = self.store.clone();
        Box::pin(
            async move {
                let subject =
                    atomic_lib::Subject::from_raw(&msg.subject, store.get_base_domain().as_deref());
                if !subject.is_local() {
                    tracing::warn!("can't subscribe to external resource: {subject}");
                    return None;
                }
                let readable = atomic_lib::sync::engine::readable_subject(
                    &store,
                    &msg.subject,
                    &ForAgent::from(msg.agent.clone()),
                )
                .await;
                let partial = readable.is_err();
                let resource = match readable.or_else(|reason| {
                    store
                        .get_resource_shallow(&subject)
                        .ok()
                        .filter(atomic_lib::sync::engine::is_drive)
                        .ok_or(reason)
                }) {
                    Ok(r) => r,
                    Err(reason) => {
                        tracing::debug!("Subscribe: {} cannot read {subject}: {reason}", msg.agent);
                        crate::actor_messages::refuse_subscription(
                            &msg.addr,
                            "SUB",
                            &subject.to_string(),
                            &reason,
                        );
                        return None;
                    }
                };
                let is_drive = atomic_lib::sync::engine::is_drive(&resource);
                let drive = atomic_lib::hierarchy::current_drive(&store, &resource).await;
                Some((msg, subject, is_drive, drive, partial))
            }
            .into_actor(self)
            .map(|admitted, actor, _ctx| {
                #[allow(clippy::mutable_key_type)]
                if let Some((msg, subject, is_drive, drive, partial)) = admitted {
                    let subscriber = Subscriber {
                        source_id: msg.source_id,
                        agent: msg.agent,
                        canonical_scheme: msg.canonical_scheme,
                        drive,
                        partial,
                    };
                    if is_drive {
                        actor
                            .drive_subscriptions
                            .entry(msg.subject)
                            .or_default()
                            .insert(msg.addr.clone(), subscriber.clone());
                    }
                    // The root itself is what a partial reader may not see.
                    if !partial {
                        actor
                            .subscriptions
                            .entry(subject)
                            .or_default()
                            .insert(msg.addr, subscriber);
                    }
                }
            }),
        )
    }
}

impl Handler<Unsubscribe> for CommitMonitor {
    type Result = ();

    /// The inverse of [`Handler<Subscribe>`] (`UNSUB <subject>`): drops both
    /// the drive fan-out entry (keyed by the raw subject string `SUB`
    /// registered under) and the per-resource entry. Until 2026-09 the
    /// `UNSUB` frame only edited a set on the connection actor that nothing
    /// read, so the fan-out kept firing for the life of the socket.
    #[allow(clippy::mutable_key_type)]
    fn handle(&mut self, msg: Unsubscribe, _ctx: &mut Context<Self>) {
        if let Some(subs) = self.drive_subscriptions.get_mut(&msg.subject) {
            subs.remove(&msg.addr);
            if subs.is_empty() {
                self.drive_subscriptions.remove(&msg.subject);
            }
        }
        let subject =
            atomic_lib::Subject::from_raw(&msg.subject, self.store.get_base_domain().as_deref());
        if let Some(subs) = self.subscriptions.get_mut(&subject) {
            subs.remove(&msg.addr);
            if subs.is_empty() {
                self.subscriptions.remove(&subject);
            }
        }
    }
}

/// True iff a non-commit `DbEvent` with `event_source` should NOT be
/// delivered to a subscriber registered with `subscriber_source`. Same
/// connection on both sides means the client originated this change and
/// already has it locally — sending it back is the self-echo we want to
/// suppress. Missing event source (`None`) means a non-WS origin (HTTP
/// commit, internal write) and we deliver to everyone.
///
/// Commit fan-out deliberately does not use this: the frame carries
/// `CommitResponse::fanout_delta`, which includes the `lastCommit` stamp the
/// server wrote under its own peer. The author needs that stamp too — the
/// next edit by anyone who loaded the stored snapshot depends on it — and the
/// client dedups the echo by commit id, so it costs one silent import.
fn skip_same_source(event_source: Option<&str>, subscriber_source: &str) -> bool {
    event_source.is_some_and(|s| s == subscriber_source)
}

impl Handler<UnsubscribeAll> for CommitMonitor {
    type Result = ();

    /// Sent on WebSocket close: remove this connection from every map so
    /// future fanouts don't iterate over a dead `Addr`. Without it, every
    /// reconnect leaks an entry per subscription primitive used.
    #[allow(clippy::mutable_key_type)]
    fn handle(&mut self, msg: UnsubscribeAll, _ctx: &mut Context<Self>) {
        for conns in self.subscriptions.values_mut() {
            conns.remove(&msg.addr);
        }
        self.subscriptions.retain(|_, conns| !conns.is_empty());

        for conns in self.drive_subscriptions.values_mut() {
            conns.remove(&msg.addr);
        }
        self.drive_subscriptions
            .retain(|_, conns| !conns.is_empty());

        for subscribers in self.loro_subscriptions.values_mut() {
            subscribers.retain(|s| s.addr != msg.addr);
        }
        self.loro_subscriptions
            .retain(|_, subscribers| !subscribers.is_empty());

        for subscribers in self.presence.values_mut() {
            subscribers.remove(&msg.addr);
        }
        self.presence
            .retain(|_, subscribers| !subscribers.is_empty());

        for pending in self.pending_presence.values_mut() {
            pending.remove(&msg.addr);
        }
        self.pending_presence
            .retain(|_, pending| !pending.is_empty());

        self.realtime_agents.remove(&msg.addr);
    }
}

/// Gather what a subscriber needs to render a change that arrived without a
/// commit: the resource's full Loro state (there is no delta to send — the
/// writer had none), its `lastCommit`, and the drive it belongs to.
///
/// Returns `None` when there is no state worth sending; the client can still
/// GET the subject explicitly.
async fn external_change(
    store: &Db,
    subject: &atomic_lib::Subject,
    source_id: Option<String>,
) -> Option<ExternalChange> {
    let snapshot = store
        .kv
        .get(
            atomic_lib::db::trees::Tree::LoroSnapshots,
            subject.pure_id().as_bytes(),
        )
        .ok()
        .flatten()
        .filter(|bytes| !bytes.is_empty())?;

    // Present locally by construction — this event fired because it was just
    // written — so this reads the store rather than reaching for the network.
    let resource = store.get_resource(subject).await.ok();
    let commit_id = resource
        .as_ref()
        .and_then(|r| r.get(atomic_lib::urls::LAST_COMMIT).ok())
        .map(|v| v.to_string())
        .filter(|s| !s.is_empty());

    let drive = match &resource {
        Some(resource) => atomic_lib::hierarchy::current_drive(store, resource).await,
        None => None,
    };

    Some(ExternalChange {
        subject: subject.to_string(),
        drive,
        resource: resource.map(Arc::new),
        loro_snapshot: Some(Arc::from(snapshot.into_boxed_slice())),
        commit_id,
        destroyed: false,
        source_id,
    })
}

/// Hand every commit-less change of `store` to `send`, until the store is gone.
///
/// Changes that no commit produced. `handle_commit` (the usual route from
/// "the store moved" to "tell the clients") never runs for these, so without
/// this a device that receives a peer's data holds it on disk and keeps
/// rendering what it had before.
///
/// The channel holds 64 events and one `SYNC_PUSH` chunk sends 100. When it
/// drops some, the write log says which subjects were written meanwhile and
/// each is sent as its current state. A removal dropped that way is not
/// announced: its drive is no longer known. Clients learn of it at their next
/// reconcile.
fn forward_external_changes(
    store: Db,
    mut events: tokio::sync::broadcast::Receiver<DbEvent>,
    send: impl Fn(ExternalChange),
) -> impl std::future::Future<Output = ()> {
    use tokio::sync::broadcast::error::RecvError;

    // Read now, with the subscription, not when the task first runs.
    let mut lag = atomic_lib::db::write_log::LagCursor::new(&store);
    async move {
        loop {
            if events.is_empty() {
                lag.caught_up(&store);
            }
            match events.recv().await {
                Ok(DbEvent::Changed {
                    subject,
                    source_id,
                    from_commit: false,
                    ..
                }) => {
                    if let Some(msg) = external_change(&store, &subject, source_id).await {
                        send(msg);
                    }
                }
                Ok(DbEvent::Destroyed {
                    subject,
                    drive,
                    rights,
                    source_id,
                    from_commit: false,
                    ..
                }) => send(ExternalChange {
                    resource: rights.map(|rights| {
                        Arc::new(atomic_lib::Resource::from_propvals(
                            (*rights).clone(),
                            subject.clone(),
                        ))
                    }),
                    subject: subject.to_string(),
                    // Without this the removal reaches only subscribers of the
                    // subject itself, and the client subscribes per drive: a
                    // cascade-deleted child was announced to nobody and stayed in
                    // every open tab, and in the local database across a reload.
                    drive,
                    loro_snapshot: None,
                    commit_id: None,
                    destroyed: true,
                    source_id,
                }),
                Ok(_) => {}
                Err(RecvError::Lagged(skipped)) => {
                    for subject in lag.missed(&store, skipped, "The commit monitor") {
                        if let Some(msg) = external_change(&store, &subject, None).await {
                            send(msg);
                        }
                        // Reading the store never suspends. Give the other
                        // tasks on this thread a turn between them; it does
                        // not wait for the monitor to have sent this one.
                        tokio::task::yield_now().await;
                    }
                }
                Err(RecvError::Closed) => return,
            }
        }
    }
}

impl Handler<ExternalChange> for CommitMonitor {
    type Result = ();

    /// Fan a commit-less change out to the subject's subscribers and to the
    /// subscribers of its drive — the same two audiences, and the same
    /// drive-boundary check, that `Handler<CommitMessage>` serves.
    fn handle(&mut self, msg: ExternalChange, ctx: &mut Context<Self>) {
        let base_domain = self.store.get_base_domain();
        let subject = atomic_lib::Subject::from_raw(&msg.subject, base_domain.as_deref());

        // `external_change` reads the payload straight out of
        // `Tree::LoroSnapshots`: full state, so a SNAPSHOT.
        let change = if msg.destroyed {
            use atomic_lib::sync::tombstones;
            let id = subject.pure_id();
            // Made again since: its own update tells that.
            if atomic_lib::identifiers::is_slot_id(&id)
                && !tombstones::is_tombstoned(&self.store, &id)
            {
                return;
            }
            let at = tombstones::destroyed_at(&self.store, &id);
            ws_v2::Change::Destroyed { at }
        } else {
            let Some(snapshot) = msg.loro_snapshot.as_ref() else {
                return;
            };
            ws_v2::Change::Snapshot {
                bytes: snapshot,
                commit_id: msg.commit_id.as_deref(),
            }
        };
        let store = &self.store;
        let subject_ref = &subject;
        let frames = SchemeFrames::new(
            ws_v2::encode_change_frame(store, subject_ref, change),
            move || ws_v2::encode_change_frame_for_caps(store, subject_ref, change, &[] as &[&str]),
        );

        let source = msg.source_id.as_deref();
        #[allow(clippy::mutable_key_type)]
        let mut sent = HashSet::new();

        if let Some(subscribers) = self.subscriptions.get(&subject) {
            send_scheme_frames(subscribers, &mut sent, &frames, |s| {
                skip_same_source(source, &s.source_id)
            });
        }

        // A resource belongs to exactly one drive; a change must only reach
        // that drive's subscribers. No drive, no drive-wide fanout — never a
        // blind broadcast (see `Handler<CommitMessage>`).
        // An HTTP-URL subject with no stamp is its own owner, as in
        // `Handler<CommitMessage>`; its `parent` chain then names the drive.
        let owner = match (&msg.drive, subject.is_did()) {
            (Some(drive), _) => drive.clone(),
            (None, false) => subject.clone(),
            (None, true) => return,
        };
        let owners = atomic_lib::sync::engine::drive_owner_chain(&self.store, &owner);

        let mut unchecked = Vec::new();
        for (drive, subscribers) in &self.drive_subscriptions {
            let drive_subject = atomic_lib::Subject::from_raw(drive, base_domain.as_deref());
            if !owners.iter().any(|o| o.is_within_drive(&drive_subject)) {
                continue;
            }
            send_scheme_frames(subscribers, &mut sent, &frames, |s| {
                s.partial || skip_same_source(source, &s.source_id)
            });
            unchecked.extend(
                partial_readers(subscribers)
                    .filter(|(_, s)| !skip_same_source(source, &s.source_id)),
            );
        }
        unchecked.retain(|(connection, _)| sent.insert(connection));
        let to_check = with_frames(unchecked, &frames);
        if let (Some(resource), false) = (msg.resource.clone(), to_check.is_empty()) {
            let store = self.store.clone();
            ctx.wait(
                async move {
                    let mut readers = Readers::new(&store, &resource);
                    for (connection, subscriber, frame) in to_check {
                        if readers.may_read(&subscriber).await {
                            connection.do_send(SendFrame { frame });
                        }
                    }
                }
                .into_actor(self),
            );
        }
    }
}

/// Where a registration lives: which map, under which key.
#[derive(Clone)]
enum Slot {
    Subject(atomic_lib::Subject),
    Drive(String),
    Loro(atomic_lib::Subject),
    Presence(atomic_lib::Subject),
}

impl Slot {
    /// The frame the client registered with, for the refusal it gets when
    /// the registration is dropped.
    fn frame_name(&self) -> &'static str {
        match self {
            Slot::Subject(_) | Slot::Drive(_) => "SUB",
            Slot::Loro(_) => "LORO_SYNC_SUBSCRIBE",
            Slot::Presence(_) => "PRESENCE_SUBSCRIBE",
        }
    }

    /// The resource whose rights decide this registration.
    fn target(&self, base_domain: Option<&str>) -> atomic_lib::Subject {
        match self {
            Slot::Subject(subject) | Slot::Loro(subject) | Slot::Presence(subject) => {
                subject.clone()
            }
            Slot::Drive(drive) => atomic_lib::Subject::from_raw(drive, base_domain),
        }
    }
}

/// One registration to check again, for the agent it should be held under.
struct Recheck {
    slot: Slot,
    addr: Addr<WebSocketConnection>,
    agent: String,
    /// The drive the registration was admitted in, when known (see
    /// [`Subscriber::drive`]).
    drive: Option<atomic_lib::Subject>,
}

/// What an agent may do with a resource right now.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Access {
    None,
    Read,
    Write,
}

/// The part of the store a rights change can reach: the changed resource and
/// what shares its drive. Rights descend along `parent`, and a resource's
/// ancestors are in its own drive, so nothing outside is affected.
#[derive(Clone)]
struct RightsScope {
    target: atomic_lib::Subject,
    drive: atomic_lib::Subject,
}

impl RightsScope {
    fn names(&self, subject: &atomic_lib::Subject) -> bool {
        *subject == self.target || *subject == self.drive
    }

    /// Whether a registration on `subject`, admitted in `drive`, may be
    /// affected. Decided from what the registration carries, without a store
    /// read, so registrations in other drives cost nothing.
    fn may_reach(
        &self,
        subject: &atomic_lib::Subject,
        drive: Option<&atomic_lib::Subject>,
    ) -> bool {
        self.names(subject) || drive.is_none_or(|drive| *drive == self.drive)
    }
}

/// Reads the rights each registration has now, and the drive its resource is in
/// now: a move may have changed both. A resource that is gone gives no access.
async fn current_access(store: &Db, checks: Vec<Recheck>) -> Vec<(Recheck, Access)> {
    let base_domain = store.get_base_domain();
    let mut resources: HashMap<
        atomic_lib::Subject,
        Option<(atomic_lib::Resource, Option<atomic_lib::Subject>)>,
    > = HashMap::new();
    let mut known: HashMap<(atomic_lib::Subject, String, bool), Access> = HashMap::new();
    let mut out = Vec::with_capacity(checks.len());

    for mut check in checks {
        let target = check.slot.target(base_domain.as_deref());
        if !resources.contains_key(&target) {
            let loaded = match store.get_resource(&target).await {
                Ok(resource) => {
                    let drive = atomic_lib::hierarchy::current_drive(store, &resource).await;
                    Some((resource, drive))
                }
                Err(_) => None,
            };
            resources.insert(target.clone(), loaded);
        }
        let loaded = resources.get(&target).and_then(Option::as_ref);
        let resource = loaded.map(|(resource, _)| resource);
        check.drive = loaded.and_then(|(_, drive)| drive.clone());
        // Only a Loro registration is held differently by a writer.
        let wants_write = matches!(check.slot, Slot::Loro(_));
        let key = (target, check.agent.clone(), wants_write);
        let access = match known.get(&key) {
            Some(access) => *access,
            None => {
                let access = match resource {
                    None => Access::None,
                    Some(resource) => {
                        let agent = ForAgent::from(check.agent.clone());
                        if wants_write
                            && atomic_lib::hierarchy::check_write(store, resource, &agent)
                                .await
                                .is_ok()
                        {
                            Access::Write
                        } else if atomic_lib::hierarchy::check_read(store, resource, &agent)
                            .await
                            .is_ok()
                        {
                            Access::Read
                        } else {
                            Access::None
                        }
                    }
                };
                known.insert(key, access);
                access
            }
        };
        out.push((check, access));
    }
    out
}

/// Apply a re-evaluation verdict to one registration: keep it under the
/// agent, or drop it (and the key, if that emptied it). Returns whether
/// something was dropped.
#[allow(clippy::mutable_key_type)]
fn rebind_one<K: std::hash::Hash + Eq>(
    map: &mut HashMap<K, Subscribers>,
    key: &K,
    check: &Recheck,
    readable: bool,
) -> bool {
    let Some(subs) = map.get_mut(key) else {
        return false;
    };
    if let Some(sub) = subs.get_mut(&check.addr) {
        // A partial reader is checked at every change, so it keeps its
        // registration whatever happens to the root's rights.
        if readable || sub.partial {
            sub.agent = check.agent.clone();
            sub.drive = check.drive.clone();
            sub.partial = !readable;
            return false;
        }
    }
    let dropped = subs.remove(&check.addr).is_some();
    if subs.is_empty() {
        map.remove(key);
    }
    dropped
}

impl CommitMonitor {
    /// Every registration `keep` selects, with the agent it is held under.
    #[allow(clippy::mutable_key_type)]
    fn registrations(
        &self,
        keep: impl Fn(&Slot, &Addr<WebSocketConnection>, Option<&atomic_lib::Subject>) -> bool,
    ) -> Vec<Recheck> {
        let mut checks = Vec::new();
        let mut push = |slot: Slot,
                        addr: &Addr<WebSocketConnection>,
                        agent: &str,
                        drive: Option<&atomic_lib::Subject>| {
            if keep(&slot, addr, drive) {
                checks.push(Recheck {
                    slot,
                    addr: addr.clone(),
                    agent: agent.to_string(),
                    drive: drive.cloned(),
                });
            }
        };
        for (subject, subs) in &self.subscriptions {
            for (addr, sub) in subs {
                push(
                    Slot::Subject(subject.clone()),
                    addr,
                    &sub.agent,
                    sub.drive.as_ref(),
                );
            }
        }
        for (drive, subs) in &self.drive_subscriptions {
            for (addr, sub) in subs {
                push(
                    Slot::Drive(drive.clone()),
                    addr,
                    &sub.agent,
                    sub.drive.as_ref(),
                );
            }
        }
        for (subject, subs) in &self.loro_subscriptions {
            for sub in subs {
                if let Some(agent) = self.realtime_agents.get(&sub.addr) {
                    push(
                        Slot::Loro(subject.clone()),
                        &sub.addr,
                        agent,
                        sub.drive.as_ref(),
                    );
                }
            }
        }
        for (drive, subs) in &self.presence {
            for addr in subs.keys() {
                if let Some(agent) = self.realtime_agents.get(addr) {
                    push(Slot::Presence(drive.clone()), addr, agent, Some(drive));
                }
            }
        }
        checks
    }

    /// Holds a registration to the access its agent has now: kept, a Loro
    /// writer turned reader, or dropped. Returns whether it was dropped.
    #[allow(clippy::mutable_key_type)]
    fn apply_access(&mut self, check: &Recheck, access: Access) -> bool {
        let readable = access != Access::None;
        match &check.slot {
            Slot::Subject(subject) => rebind_one(&mut self.subscriptions, subject, check, readable),
            Slot::Drive(drive) => rebind_one(&mut self.drive_subscriptions, drive, check, readable),
            Slot::Loro(subject) => {
                let Some(subscribers) = self.loro_subscriptions.get_mut(subject) else {
                    return false;
                };
                let before = subscribers.len();
                subscribers.retain(|s| s.addr != check.addr);
                // Gone meanwhile (unsubscribed, closed): not added back.
                if subscribers.len() == before {
                    return false;
                }
                if readable {
                    subscribers.insert(LoroSubscriber {
                        addr: check.addr.clone(),
                        can_write: access == Access::Write,
                        drive: check.drive.clone(),
                    });
                } else if subscribers.is_empty() {
                    self.loro_subscriptions.remove(subject);
                }
                !readable
            }
            Slot::Presence(drive) => {
                if readable {
                    return false;
                }
                let Some(subscribers) = self.presence.get_mut(drive) else {
                    return false;
                };
                let dropped = subscribers.remove(&check.addr).is_some();
                if subscribers.is_empty() {
                    self.presence.remove(drive);
                }
                dropped
            }
        }
    }

    /// After a commit that changed who may read or write (`read`, `write`,
    /// `append`, a move): the registrations it can reach are checked again,
    /// and those that no longer hold are dropped, or for a Loro writer who
    /// may still read, turned into a reader's. A dropped registration gets
    /// the same `ERROR` (`UNAUTHORIZED_READ`, request id 0) a refused
    /// subscribe gets, so the client knows it is no longer subscribed.
    ///
    /// Only registrations in the scope's drive are read from the store: the
    /// drive each one is in is kept on it, so the others are
    /// skipped in memory. When none are left, nothing is read. Otherwise this
    /// runs under `ctx.wait`, so no later frame is handled on the earlier
    /// rights.
    #[allow(clippy::mutable_key_type)]
    fn recheck_after_rights_change(&mut self, scope: RightsScope, ctx: &mut Context<Self>) {
        let base_domain = self.store.get_base_domain();
        // A drive's entry in `subscriptions` is the same registration as its
        // entry in `drive_subscriptions`, which is reached by a change to the
        // drive itself only.
        let drive_roots: HashSet<atomic_lib::Subject> = self
            .drive_subscriptions
            .keys()
            .map(|drive| atomic_lib::Subject::from_raw(drive, base_domain.as_deref()))
            .collect();
        let checks = self.registrations(|slot, _, admitted_in| match slot {
            Slot::Drive(drive) => scope.names(&atomic_lib::Subject::from_raw(
                drive,
                base_domain.as_deref(),
            )),
            Slot::Presence(drive) => scope.names(drive),
            Slot::Subject(subject) => {
                scope.may_reach(subject, admitted_in)
                    && (scope.names(subject) || !drive_roots.contains(subject))
            }
            Slot::Loro(subject) => scope.may_reach(subject, admitted_in),
        });
        if checks.is_empty() {
            return;
        }
        let store = self.store.clone();
        ctx.wait(
            async move { current_access(&store, checks).await }
                .into_actor(self)
                .map(|verdicts, actor, _ctx| {
                    let base_domain = actor.store.get_base_domain();
                    // One refusal per frame the client sent: a drive `SUB`
                    // is held in two maps.
                    let mut refused: HashSet<(Addr<WebSocketConnection>, &'static str, String)> =
                        HashSet::new();
                    for (check, access) in verdicts {
                        if actor.apply_access(&check, access) {
                            refused.insert((
                                check.addr.clone(),
                                check.slot.frame_name(),
                                check.slot.target(base_domain.as_deref()).to_string(),
                            ));
                        }
                    }
                    if !refused.is_empty() {
                        tracing::debug!(
                            dropped = refused.len(),
                            "rights changed: dropped registrations"
                        );
                    }
                    for (addr, frame, subject) in &refused {
                        crate::actor_messages::refuse_subscription(
                            addr,
                            frame,
                            subject,
                            "read access was removed",
                        );
                    }
                }),
        );
    }

    /// After a destroy: the registrations on the destroyed subject end. Its
    /// subscribers already received the `DESTROY` frame, so no refusal is
    /// sent, and nothing is read from the store.
    #[allow(clippy::mutable_key_type)]
    fn drop_destroyed(&mut self, subject: &atomic_lib::Subject) {
        let base_domain = self.store.get_base_domain();
        self.subscriptions.remove(subject);
        self.drive_subscriptions.retain(|drive, _| {
            atomic_lib::Subject::from_raw(drive, base_domain.as_deref()) != *subject
        });
        self.loro_subscriptions.remove(subject);
        self.presence.remove(subject);
    }
}

impl Handler<RebindAgent> for CommitMonitor {
    type Result = ResponseActFuture<Self, ()>;

    /// A connection's identity changed (an `AUTH` landed, or a different
    /// agent authenticated on an already-authenticated socket). Until
    /// 2026-09 the agent a subscription was admitted under was checked once
    /// and then forgotten, so a `SUB` accepted as Alice kept delivering
    /// after the socket re-authenticated as Mallory. Every registration this
    /// connection holds, in all four maps, is re-checked against the new
    /// identity: readable ones are re-bound to it (a Loro registration keeps
    /// write only if the new identity may write), the rest are dropped
    /// silently (the client that switched agents re-subscribes on its own,
    /// and gets the refusal then).
    #[allow(clippy::mutable_key_type)]
    fn handle(&mut self, msg: RebindAgent, _ctx: &mut Context<Self>) -> Self::Result {
        if let Some(agent) = self.realtime_agents.get_mut(&msg.addr) {
            *agent = msg.agent.clone();
        }
        let mut checks = self.registrations(|_, addr, _| *addr == msg.addr);
        for check in &mut checks {
            check.agent = msg.agent.clone();
        }
        if checks.is_empty() {
            return Box::pin(async {}.into_actor(self));
        }

        let store = self.store.clone();
        let agent = msg.agent;
        Box::pin(
            async move { (current_access(&store, checks).await, agent) }
                .into_actor(self)
                .map(|(verdicts, agent), actor, _ctx| {
                    let mut dropped = 0usize;
                    for (check, access) in verdicts {
                        if actor.apply_access(&check, access) {
                            dropped += 1;
                        }
                    }
                    if dropped > 0 {
                        tracing::debug!(
                            agent = %agent,
                            dropped,
                            "rebind: dropped subscriptions the new identity cannot read"
                        );
                    }
                }),
        )
    }
}

/// The message the commit hook sends the monitor. It needs the property values
/// and, for the vector index, the text of the document body; that is read from
/// the snapshot bytes. A full clone exports and imports both Loro documents.
pub fn commit_message(response: &atomic_lib::commit::CommitResponse) -> CommitMessage {
    CommitMessage {
        commit_response: response.clone_shallow(),
    }
}

/// Whether a commit left the text that the vector index holds as it was.
fn indexed_text_unchanged(
    old: Option<&atomic_lib::Resource>,
    new: Option<&atomic_lib::Resource>,
) -> bool {
    old.zip(new).is_some_and(|(old, new)| {
        crate::vector_search::get_resource_text_parts(old)
            == crate::vector_search::get_resource_text_parts(new)
    })
}

impl Handler<CommitMessage> for CommitMonitor {
    type Result = ResponseActFuture<Self, ()>;

    #[tracing::instrument(name = "handle_commit_message", skip_all, fields(subscriptions = &self.subscriptions.len(), s = %msg.commit_response.commit_resource.get_subject()))]
    fn handle(&mut self, msg: CommitMessage, ctx: &mut Context<Self>) -> Self::Result {
        // Normalize the subject using the base domain so it matches subscriptions
        let target_subject = atomic_lib::Subject::from_raw(
            msg.commit_response.commit.subject.as_str(),
            self.store.get_base_domain().as_deref(),
        );

        // Encode the wire frame ONCE up front, wrap in `Arc`. Each
        // subscriber `do_send` then clones only the Arc pointer (O(1))
        // instead of cloning the full `CommitMessage` and re-encoding
        // per-connection.
        let frames = encode_commit_frames(&self.store, &msg);

        let mut to_check: Vec<CheckedDelivery> = Vec::new();
        if let Some(frames) = frames.as_ref() {
            #[allow(clippy::mutable_key_type)]
            let mut sent = HashSet::new();
            // Per-resource subscribers
            if let Some(subscribers) = self.subscriptions.get(&target_subject) {
                tracing::debug!(
                    "Sending commit {} to {} subscribers",
                    target_subject,
                    subscribers.len()
                );
                // The author's own connection is included on purpose: see
                // `skip_same_source`.
                send_scheme_frames(subscribers, &mut sent, frames, |_| false);
            } else {
                tracing::debug!("No subscribers for {}", target_subject);
            }

            // Drive-wide subscribers. A resource belongs to exactly ONE drive,
            // and a commit must only ever reach subscribers of THAT drive —
            // never others. Fanning a `did:ad:` commit out to every drive
            // subscriber leaks it to agents with no rights on it (a
            // cross-tenant security hole).
            //
            // We test membership via the resource's OWNING subject: for a DID
            // resource that's its `drive` propval (stamped at genesis); for a
            // URL resource with no such propval it's the subject itself, which
            // lives under its drive's URL or hangs under the drive through its
            // `parent` chain (`drive_owner_chain`). `Subject::is_within_drive`
            // then does the identity / path-boundary check. A DID resource with no drive
            // propval reaches no drive subscriber rather than fanning out
            // blindly.
            let base_domain = self.store.get_base_domain();
            let resource_drive = msg
                .commit_response
                .resource_new
                .as_ref()
                // Gone after a destroy, which its drive must hear of too.
                .or(msg.commit_response.resource_old.as_ref())
                .and_then(|r| r.get_drive());
            let owner = resource_drive.as_ref().unwrap_or(&target_subject);
            // A flat HTTP-URL resource (`http://host/<ulid>`, as a
            // pre-local-first server made them) is not under its drive's
            // path; its `parent` chain is what puts it in the drive.
            let owners = atomic_lib::sync::engine::drive_owner_chain(&self.store, owner);
            let mut unchecked = Vec::new();
            for (drive, subscribers) in &self.drive_subscriptions {
                let drive_subject = atomic_lib::Subject::from_raw(drive, base_domain.as_deref());
                if !owners.iter().any(|o| o.is_within_drive(&drive_subject)) {
                    continue;
                }
                send_scheme_frames(subscribers, &mut sent, frames, |s| s.partial);
                unchecked.extend(partial_readers(subscribers));
            }

            // Subscribers of the parent. Someone given one resource out of a
            // drive they can't read (a shared chatroom) can subscribe to that
            // resource but not to the drive, and a new child is a new subject,
            // so neither map above reaches them: every message after the one
            // they loaded never arrived. A connection already reached above,
            // through the drive or the resource itself, is skipped so it
            // doesn't get the frame twice.
            let parent = msg
                .commit_response
                .resource_new
                .as_ref()
                .or(msg.commit_response.resource_old.as_ref())
                .and_then(|r| r.get(atomic_lib::urls::PARENT).ok())
                .map(|p| atomic_lib::Subject::from_raw(&p.to_string(), base_domain.as_deref()));
            if let Some(subscribers) = parent.and_then(|p| self.subscriptions.get(&p)) {
                unchecked.extend(subscribers);
            }
            unchecked.retain(|(connection, _)| sent.insert(connection));
            to_check = with_frames(unchecked, frames);
        }

        // Rights are checked again at send time, per subscriber, against the
        // resource itself: the subscription was admitted on the parent, or on
        // some other part of the drive, and a child can carry rights of its
        // own. `ctx.wait` keeps this delivery in order with the commits that
        // follow it.
        if !to_check.is_empty() {
            let store = self.store.clone();
            let msg = msg.clone();
            ctx.wait(
                async move {
                    let Some(resource) = msg
                        .commit_response
                        .resource_new
                        .as_ref()
                        .or(msg.commit_response.resource_old.as_ref())
                    else {
                        return;
                    };
                    let mut readers = Readers::new(&store, resource);
                    // The state before a commit that changed who may read it.
                    let impact = msg.commit_response.auth_impact();
                    let mut earlier = msg
                        .commit_response
                        .resource_old
                        .as_ref()
                        .filter(|_| impact.read || impact.write || impact.parent)
                        .map(|old| Readers::new(&store, old));
                    for (connection, subscriber, mut frame) in to_check {
                        if !readers.may_read(&subscriber).await {
                            continue;
                        }
                        if let Some(earlier) = earlier.as_mut().filter(|_| subscriber.partial) {
                            // Newly given: the delta builds on state this agent
                            // was never sent.
                            if !earlier.may_read(&subscriber).await {
                                let Some(full) =
                                    full_state_frame(&store, resource, &subscriber).await
                                else {
                                    continue;
                                };
                                frame = full;
                            }
                        }
                        connection.do_send(SendFrame { frame });
                    }
                }
                .into_actor(self),
            );
        }

        drop(frames);

        // A commit that changed who may read or write: what was admitted on
        // the earlier rights is checked again. Ordinary commits skip this.
        let impact = msg.commit_response.auth_impact();
        let existed = msg.commit_response.resource_old.is_some();
        if existed && (impact.read || impact.write || impact.append || impact.parent) {
            // Both sides of a move, by the same lookup the registrations were
            // admitted with: the old parent still leads to the old drive.
            let sides: Vec<atomic_lib::Resource> = [
                msg.commit_response.resource_new.as_ref(),
                msg.commit_response.resource_old.as_ref(),
            ]
            .into_iter()
            .flatten()
            .map(atomic_lib::Resource::clone_shallow)
            .collect();
            let store = self.store.clone();
            let target = target_subject.clone();
            ctx.wait(
                async move {
                    let mut drives = HashSet::new();
                    for resource in &sides {
                        let drive = atomic_lib::hierarchy::current_drive(&store, resource).await;
                        drives.insert(drive.unwrap_or_else(|| target.clone()));
                    }
                    (target, drives)
                }
                .into_actor(self)
                .map(|(target, drives), actor, ctx| {
                    for drive in drives {
                        let target = target.clone();
                        actor.recheck_after_rights_change(RightsScope { target, drive }, ctx);
                    }
                }),
            );
        } else if impact.destroy {
            self.drop_destroyed(&target_subject);
        }

        let store = self.store.clone();
        let vector_search_state = self.vector_search_state.clone();
        let resource_old = msg.commit_response.resource_old;
        let resource_new = msg.commit_response.resource_new;
        let target_str = target_subject.to_string();

        Box::pin(
            async move {
                // Skip vector re-indexing when only non-text properties changed (e.g. parent adding
                // a child to its subResources array). If the indexable text content is identical,
                // neither a remove nor an add is needed — the existing vector entry is still correct.
                // This is important for performance!
                // Reading the text decodes both documents: only with an index.
                let vector_text_unchanged = vector_search_state.is_enabled()
                    && indexed_text_unchanged(resource_old.as_ref(), resource_new.as_ref());

                if let Some(resource) = resource_new.as_ref() {
                    if let Ok(classes) = resource.get(atomic_lib::urls::IS_A) {
                        if let Ok(subjects) = classes.to_subjects(None) {
                            if subjects.contains(&atomic_lib::urls::DRIVE.to_string()) {
                                crate::metrics::drive_created();
                            }
                        }
                    }
                }

                if vector_search_state.is_enabled() && !vector_text_unchanged {
                    if resource_old.is_some() {
                        vector_search_state
                            .remove_resource(&target_str)
                            .await
                            .map_err(|e| {
                                format!(
                                    "Handling commit in CommitMonitor failed for vector search: {}",
                                    e
                                )
                            })?;
                    }
                    if let Some(resource) = resource_new {
                        vector_search_state
                            .add_resource(&resource, &store)
                            .await
                            .map_err(|e| {
                                format!(
                                    "Handling commit in CommitMonitor failed for vector search: {}",
                                    e
                                )
                            })?;
                    }
                }
                Ok::<_, String>(())
            }
            .into_actor(self)
            .map(|res, actor, _ctx| {
                if let Err(e) = res {
                    tracing::error!("{}", e);
                }
                // Off-actor flush task picks this up on its next tick.
                actor.pending_commit.store(true, Ordering::Release);
            }),
        )
    }
}

/// The UPDATE/DESTROY frame a subscriber should receive, per identifier
/// scheme. The canonical frame is encoded up front, once per change. The
/// `did:ad:` frame for a subscriber that predates the rename is encoded on
/// first use and cached: most fan-outs never need it, and for a snapshot it
/// is a second full copy of the state.
struct SchemeFrames<'a> {
    canonical: Arc<[u8]>,
    legacy: std::cell::OnceCell<Arc<[u8]>>,
    build_legacy: Box<dyn Fn() -> Arc<[u8]> + 'a>,
}

impl<'a> SchemeFrames<'a> {
    fn new(canonical: Arc<[u8]>, build_legacy: impl Fn() -> Arc<[u8]> + 'a) -> Self {
        Self {
            canonical,
            legacy: std::cell::OnceCell::new(),
            build_legacy: Box::new(build_legacy),
        }
    }

    fn for_subscriber(&self, subscriber: &Subscriber) -> Arc<[u8]> {
        if subscriber.canonical_scheme {
            self.canonical.clone()
        } else {
            self.legacy.get_or_init(|| (self.build_legacy)()).clone()
        }
    }
}

/// A frame that may only go out once [`Readers`] says so.
type CheckedDelivery = (Addr<WebSocketConnection>, Subscriber, Arc<[u8]>);

#[allow(clippy::mutable_key_type)]
fn partial_readers(
    subscribers: &Subscribers,
) -> impl Iterator<Item = (&Addr<WebSocketConnection>, &Subscriber)> {
    subscribers.iter().filter(|(_, s)| s.partial)
}

fn with_frames(
    subscribers: Vec<(&Addr<WebSocketConnection>, &Subscriber)>,
    frames: &SchemeFrames<'_>,
) -> Vec<CheckedDelivery> {
    subscribers
        .into_iter()
        .map(|(connection, s)| (connection.clone(), s.clone(), frames.for_subscriber(s)))
        .collect()
}

/// Which subscribers may read one changed resource, each agent judged once.
struct Readers<'a> {
    store: &'a Db,
    resource: &'a atomic_lib::Resource,
    verdicts: HashMap<(String, bool), bool>,
}

impl<'a> Readers<'a> {
    fn new(store: &'a Db, resource: &'a atomic_lib::Resource) -> Self {
        Self {
            store,
            resource,
            verdicts: HashMap::new(),
        }
    }

    async fn may_read(&mut self, subscriber: &Subscriber) -> bool {
        let key = (subscriber.agent.clone(), subscriber.partial);
        if let Some(verdict) = self.verdicts.get(&key) {
            return *verdict;
        }
        let agent = ForAgent::from(subscriber.agent.clone());
        let verdict = if subscriber.partial {
            let rights = Default::default();
            atomic_lib::hierarchy::check_granted_read(self.store, self.resource, &agent, &rights)
                .await
        } else {
            atomic_lib::hierarchy::check_read(self.store, self.resource, &agent)
                .await
                .is_ok()
        };
        self.verdicts.insert(key, verdict);
        verdict
    }
}

/// `resource` as a full snapshot, in the scheme `subscriber` listed.
async fn full_state_frame(
    store: &Db,
    resource: &atomic_lib::Resource,
    subscriber: &Subscriber,
) -> Option<Arc<[u8]>> {
    let state = external_change(store, resource.get_subject(), None).await?;
    let change = ws_v2::Change::Snapshot {
        bytes: state.loro_snapshot.as_ref()?,
        commit_id: state.commit_id.as_deref(),
    };
    let subject = resource.get_subject();
    Some(if subscriber.canonical_scheme {
        ws_v2::encode_change_frame(store, subject, change)
    } else {
        ws_v2::encode_change_frame_for_caps(store, subject, change, &[] as &[&str])
    })
}

/// Send each subscriber the frame in the scheme it listed: `canonical_scheme`
/// peers get `atomic:`, everyone else `did:ad:`.
#[allow(clippy::mutable_key_type)]
fn send_scheme_frames<'a>(
    subscribers: &'a Subscribers,
    sent: &mut HashSet<&'a Addr<WebSocketConnection>>,
    frames: &SchemeFrames<'_>,
    skip: impl Fn(&Subscriber) -> bool,
) {
    for (connection, subscriber) in subscribers {
        if skip(subscriber) || !sent.insert(connection) {
            continue;
        }
        connection.do_send(SendFrame {
            frame: frames.for_subscriber(subscriber),
        });
    }
}

/// Encode the wire frame (`UPDATE` or `DESTROY`) for a `CommitMessage`,
/// wrapped in `Arc<[u8]>` for cheap fanout, with the legacy-scheme frame
/// built lazily. Returns `None` when the commit produces no frame.
fn encode_commit_frames<'a>(store: &'a Db, msg: &'a CommitMessage) -> Option<SchemeFrames<'a>> {
    let commit = &msg.commit_response.commit;

    // First: a signed destroy may carry a `loroUpdate` as well.
    if commit.destroy.unwrap_or(false) {
        let change = ws_v2::Change::Destroyed {
            at: Some(commit.created_at),
        };
        let canonical = ws_v2::encode_change_frame(store, &commit.subject, change);
        Some(SchemeFrames::new(canonical, move || {
            ws_v2::encode_change_frame_for_caps(store, &commit.subject, change, &[] as &[&str])
        }))
    } else if let Some(loro_update) = msg.commit_response.fanout_delta() {
        // The wire `commit_id` becomes the client's `lastCommit`
        // propval and, on its next commit, its `previousCommit`. The
        // latter is parsed as an AtomicURL by the server's JSON-AD
        // parser — a raw base64 signature isn't a URL and gets
        // rejected. Always emit the full identifier DID.
        let commit_id = commit
            .url
            .clone()
            .or_else(|| {
                commit
                    .signature
                    .as_ref()
                    .map(|s| atomic_lib::identifiers::commit_subject(s))
            })
            .unwrap_or_default();
        let change = ws_v2::Change::Delta {
            bytes: loro_update,
            commit_id: &commit_id,
        };
        let canonical = ws_v2::encode_change_frame(store, &commit.subject, change);
        Some(SchemeFrames::new(canonical, move || {
            // Rebuilt from `msg`, which outlives the fan-out: the commit id
            // is recomputed rather than borrowed from this call's local.
            let change = ws_v2::Change::Delta {
                bytes: loro_update,
                commit_id: &commit_id,
            };
            ws_v2::encode_change_frame_for_caps(store, &commit.subject, change, &[] as &[&str])
        }))
    } else {
        None
    }
}

impl Handler<SubscribeLoroSync> for CommitMonitor {
    type Result = ResponseActFuture<Self, ()>;

    #[allow(clippy::mutable_key_type)]
    fn handle(&mut self, msg: SubscribeLoroSync, _ctx: &mut Context<Self>) -> Self::Result {
        let store = self.store.clone();
        Box::pin(
            async move {
                // `msg.subject` was parsed without a base domain, so this
                // server's own http subjects (a migrated pre-DID store serves
                // `internal:/x` as `http://<origin>/x`) arrive as External.
                // Classify against the store's base domain; the subscription
                // stays keyed by the client's spelling, which the matching
                // updates and unsubscribe carry too.
                if !store.normalize_subject(&msg.subject).is_local() {
                    tracing::warn!("can't subscribe to external resource: {}", msg.subject);
                    return None;
                }

                let resource = match store.get_resource(&msg.subject).await {
                    Ok(resource) => resource,
                    Err(e) => {
                        tracing::debug!(
                            "LoroSync subscribe failed for {} by {}: {}",
                            &msg.subject,
                            msg.agent,
                            e
                        );
                        return None;
                    }
                };

                let mut can_write = false;

                match atomic_lib::hierarchy::check_write(
                    &store,
                    &resource,
                    &ForAgent::AgentSubject(msg.agent.clone().into()),
                )
                .await
                {
                    Ok(_) => {
                        can_write = true;
                    }
                    Err(_) => {
                        match atomic_lib::hierarchy::check_read(
                            &store,
                            &resource,
                            &ForAgent::AgentSubject(msg.agent.clone().into()),
                        )
                        .await
                        {
                            Ok(_) => {}
                            Err(unauthorized_err) => {
                                tracing::debug!(
                                    "Not allowed {} to subscribe to LoroSync for {}: {}",
                                    &msg.agent,
                                    &msg.subject,
                                    unauthorized_err
                                );
                                // Silent for a slot, like for one that is
                                // not here: see `slot::not_found`.
                                if !unauthorized_err.is_not_found() {
                                    crate::actor_messages::refuse_subscription(
                                        &msg.addr,
                                        "LORO_SYNC_SUBSCRIBE",
                                        &msg.subject.to_string(),
                                        &unauthorized_err.to_string(),
                                    );
                                }
                                return None;
                            }
                        }
                    }
                }
                let drive = atomic_lib::hierarchy::current_drive(&store, &resource).await;
                Some((msg.subject.clone(), msg.addr, can_write, msg.agent, drive))
            }
            .into_actor(self)
            .map(|res, actor, _ctx| {
                if let Some((subject, addr, can_write, agent, drive)) = res {
                    actor.realtime_agents.insert(addr.clone(), agent);
                    let set = actor
                        .loro_subscriptions
                        .entry(subject.clone())
                        .or_insert_with(HashSet::new);
                    // One registration per connection: the latest check wins.
                    set.retain(|s| s.addr != addr);
                    set.insert(LoroSubscriber {
                        addr,
                        can_write,
                        drive,
                    });
                    tracing::debug!("LoroSync subscribed to {}", subject);
                }
            }),
        )
    }
}

impl Handler<UnsubscribeLoroSync> for CommitMonitor {
    type Result = ();

    fn handle(&mut self, msg: UnsubscribeLoroSync, _ctx: &mut Context<Self>) {
        if let Some(subscribers) = self.loro_subscriptions.get_mut(&msg.subject) {
            subscribers.retain(|s| s.addr != msg.addr);

            if subscribers.is_empty() {
                self.loro_subscriptions.remove(&msg.subject);
            }
        }
    }
}

impl Handler<SubscribePresence> for CommitMonitor {
    type Result = ResponseActFuture<Self, ()>;

    #[allow(clippy::mutable_key_type)]
    fn handle(&mut self, msg: SubscribePresence, _ctx: &mut Context<Self>) -> Self::Result {
        let store = self.store.clone();

        // Note the subscribe before the read check yields, so an update that
        // overtakes the check is held rather than refused.
        self.pending_presence
            .entry(msg.drive.clone())
            .or_default()
            .entry(msg.addr.clone())
            .or_insert(None);
        let pending_drive = msg.drive.clone();
        let pending_addr = msg.addr.clone();

        Box::pin(
            async move {
                // See `SubscribeLoroSync`: classify against the base domain.
                if !store.normalize_subject(&msg.drive).is_local() {
                    tracing::warn!(
                        "can't subscribe to presence of external drive: {}",
                        msg.drive
                    );
                    return None;
                }

                let resource = match store.get_resource(&msg.drive).await {
                    Ok(resource) => resource,
                    Err(e) => {
                        tracing::debug!(
                            "Presence subscribe failed for {} by {}: {}",
                            &msg.drive,
                            msg.agent,
                            e
                        );
                        return None;
                    }
                };

                if let Err(unauthorized_err) = atomic_lib::hierarchy::check_read(
                    &store,
                    &resource,
                    &ForAgent::AgentSubject(msg.agent.clone().into()),
                )
                .await
                {
                    tracing::debug!(
                        "Not allowed {} to subscribe to presence for {}: {}",
                        &msg.agent,
                        &msg.drive,
                        unauthorized_err
                    );
                    if !unauthorized_err.is_not_found() {
                        crate::actor_messages::refuse_subscription(
                            &msg.addr,
                            "PRESENCE_SUBSCRIBE",
                            &msg.drive.to_string(),
                            &unauthorized_err.to_string(),
                        );
                    }
                    return None;
                }

                Some((msg.drive, msg.addr, msg.agent))
            }
            .into_actor(self)
            .map(move |res, actor, _ctx| {
                // `None` when the connection closed or unsubscribed while the
                // check ran: it must not be added back.
                let held = actor.take_pending_presence(&pending_drive, &pending_addr);

                if let (Some((drive, addr, agent)), Some(held)) = (res, held) {
                    actor.realtime_agents.insert(addr.clone(), agent);
                    let subscribers = actor.presence.entry(drive.clone()).or_default();

                    // Bring the newcomer up to date: replay every other
                    // connection's cached state. LWW timestamps inside the
                    // EphemeralStore payloads make duplicate replays
                    // harmless.
                    for cached in subscribers
                        .iter()
                        .filter(|(peer, _)| **peer != addr)
                        .filter_map(|(_, state)| state.as_ref())
                    {
                        // Equal DIDs can carry different routing hints. Replay
                        // with the drive as the newcomer subscribed to it.
                        addr.do_send(cached.frame_for(&drive));
                    }

                    subscribers.entry(addr.clone()).or_insert(None);
                    tracing::debug!("Presence subscribed to {}", drive);

                    if let Some(mut update) = held {
                        update.subject = drive;
                        actor.route_ephemeral(update);
                    }
                }
            }),
        )
    }
}

impl Handler<UnsubscribePresence> for CommitMonitor {
    type Result = ();

    fn handle(&mut self, msg: UnsubscribePresence, _ctx: &mut Context<Self>) {
        self.take_pending_presence(&msg.drive, &msg.addr);

        if let Some(subscribers) = self.presence.get_mut(&msg.drive) {
            subscribers.remove(&msg.addr);

            if subscribers.is_empty() {
                self.presence.remove(&msg.drive);
            }
        }
    }
}

impl Handler<EphemeralUpdate> for CommitMonitor {
    type Result = ();

    fn handle(&mut self, msg: EphemeralUpdate, _ctx: &mut Context<Self>) {
        self.route_ephemeral(msg);
    }
}

impl CommitMonitor {
    /// Remove a connection's in-flight presence subscribe. The outer `Option`
    /// is whether one was in flight; the inner one the update it sent
    /// meanwhile, if any.
    #[allow(clippy::mutable_key_type)]
    fn take_pending_presence(
        &mut self,
        drive: &atomic_lib::Subject,
        addr: &Addr<WebSocketConnection>,
    ) -> Option<Option<EphemeralUpdate>> {
        let pending = self.pending_presence.get_mut(drive)?;
        let held = pending.remove(addr);
        if pending.is_empty() {
            self.pending_presence.remove(drive);
        }
        held
    }

    fn route_ephemeral(&mut self, msg: EphemeralUpdate) {
        use ws_v2::ephemeral_kind::{DOC, LORO, PRESENCE};

        match msg.kind {
            DOC | LORO => {
                let Some(subs) = self.loro_subscriptions.get(&msg.subject) else {
                    return;
                };
                if let EphemeralSource::Socket(sender) = &msg.source {
                    // Cursors require membership. Document edits also require write access.
                    if !subs
                        .iter()
                        .any(|s| s.addr == *sender && (msg.kind == LORO || s.can_write))
                    {
                        if msg.kind == DOC {
                            tracing::warn!(
                                "not allowed to send LoroSync update to {}",
                                msg.subject
                            );
                        } else {
                            tracing::debug!(
                                "dropping LoroEphemeral update from non-subscriber for {}",
                                msg.subject
                            );
                        }
                        return;
                    }
                }
                msg.fan_out(&self.store, subs.iter().map(|s| &s.addr));
            }
            PRESENCE => {
                if let EphemeralSource::Socket(sender) = &msg.source {
                    let subscribed = self
                        .presence
                        .get(&msg.subject)
                        .is_some_and(|subs| subs.contains_key(sender));
                    if !subscribed {
                        // Only an in-flight subscribe can hold an update. Its
                        // read check must pass before we relay or cache it.
                        if let Some(held) = self
                            .pending_presence
                            .get_mut(&msg.subject)
                            .and_then(|pending| pending.get_mut(sender))
                        {
                            *held = Some(msg);
                        } else {
                            tracing::warn!(
                                "presence update from non-subscriber for {}",
                                msg.subject
                            );
                        }
                        return;
                    }
                }
                if let Some(subs) = self.presence.get_mut(&msg.subject) {
                    msg.fan_out(&self.store, subs.keys());
                    // Only local connections have a lifetime to cache against.
                    if let EphemeralSource::Socket(sender) = &msg.source {
                        subs.insert(sender.clone(), Some(msg));
                    }
                }
            }
            other => tracing::debug!("Unknown EPHEMERAL kind {other}"),
        }
    }
}

impl EphemeralUpdate {
    /// Relay local updates to peers and send a single encoded frame to all
    /// other sockets. A peer update has no local sender to exclude.
    fn fan_out<'a>(
        &self,
        store: &Db,
        subscribers: impl Iterator<Item = &'a Addr<WebSocketConnection>>,
    ) {
        let sender = match &self.source {
            EphemeralSource::Socket(addr) => {
                if let Ok(agent) = store.get_default_agent() {
                    atomic_lib::sync::peer::broadcast_ephemeral(
                        store,
                        self.kind,
                        self.subject.as_str(),
                        &agent.subject.to_string(),
                        &self.update,
                        None,
                    );
                }
                Some(addr)
            }
            EphemeralSource::Peer => None,
        };
        let mut frame = None;
        for subscriber in subscribers {
            if Some(subscriber) != sender {
                let frame = frame.get_or_insert_with(|| self.frame_for(&self.subject));
                subscriber.do_send(frame.clone());
            }
        }
    }

    fn frame_for(&self, subject: &atomic_lib::Subject) -> SendFrame {
        SendFrame {
            frame: ws_v2::encode_ephemeral(self.kind, subject.as_str(), &self.agent, &self.update)
                .into(),
        }
    }
}

/// Spawns a commit monitor actor
pub fn create_commit_monitor(
    store: Db,
    vector_search_state: VectorSearchState,
) -> Addr<CommitMonitor> {
    tracing::info!("spawning commit monitor");
    crate::commit_monitor::CommitMonitor::create(|_ctx: &mut Context<CommitMonitor>| {
        CommitMonitor {
            subscriptions: HashMap::new(),
            drive_subscriptions: HashMap::new(),
            loro_subscriptions: HashMap::new(),
            presence: HashMap::new(),
            pending_presence: HashMap::new(),
            realtime_agents: HashMap::new(),
            store,
            vector_search_state,
            pending_commit: Arc::new(AtomicBool::new(false)),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subject(s: &str) -> atomic_lib::Subject {
        atomic_lib::Subject::from_raw(s, None)
    }

    #[test]
    fn a_rights_change_reaches_only_registrations_in_its_drive() {
        let scope = RightsScope {
            target: subject("did:ad:folder"),
            drive: subject("did:ad:drive"),
        };
        let here = subject("did:ad:drive");
        let elsewhere = subject("did:ad:other-drive");

        assert!(scope.may_reach(&subject("did:ad:doc"), Some(&here)));
        assert!(!scope.may_reach(&subject("did:ad:doc"), Some(&elsewhere)));
        // Unknown drive: checked against the store.
        assert!(scope.may_reach(&subject("did:ad:doc"), None));
        // The changed resource and the drive itself always.
        assert!(scope.may_reach(&subject("did:ad:folder"), Some(&elsewhere)));
        assert!(scope.may_reach(&subject("did:ad:drive"), Some(&elsewhere)));
    }

    /// A change a peer made to `subject`, written without a commit.
    async fn peer_renames(store: &Db, subject: &str, name: &str) {
        let key = atomic_lib::Subject::from_raw(subject, store.get_base_domain().as_deref());
        let stored = store
            .kv
            .get(
                atomic_lib::db::trees::Tree::LoroSnapshots,
                key.pure_id().as_bytes(),
            )
            .unwrap()
            .unwrap();
        let doc = atomic_lib::loro::AtomicLoroDoc::from_snapshot(&stored).unwrap();
        doc.use_fresh_peer().unwrap();
        doc.set_property(
            atomic_lib::urls::NAME,
            &atomic_lib::Value::String(name.into()),
        )
        .unwrap();
        atomic_lib::sync::ws_apply::apply_state_update(store, subject, &doc.export_snapshot())
            .await
            .unwrap();
    }

    /// The store's event channel holds 64 events and drops the oldest for a
    /// listener that is behind. The listener used to end at the first drop,
    /// so nothing a peer sync wrote reached a subscriber until a restart.
    #[tokio::test]
    async fn a_listener_that_fell_behind_forwards_what_it_missed_and_what_follows() {
        let store = Db::init_temp("monitor_listener_fell_behind").await.unwrap();
        let (_agent, drive) = store.setup("Alice").await.unwrap();
        let mut subjects = Vec::new();
        for i in 0..101 {
            let subject = store
                .create_resource(
                    atomic_lib::urls::FOLDER,
                    &drive,
                    &format!("Folder {i}"),
                    None,
                )
                .await
                .unwrap();
            subjects.push(subject);
        }
        let later = subjects.pop().unwrap();

        let (tx, mut forwarded) = tokio::sync::mpsc::unbounded_channel();
        let listener =
            forward_external_changes(store.clone(), store.subscribe_events(), move |msg| {
                let _ = tx.send(msg.subject);
            });
        // One chunk of a peer's push: 100 changes before the listener runs.
        for subject in &subjects {
            peer_renames(&store, subject, "Renamed by a peer").await;
        }
        tokio::spawn(listener);

        let pure = |s: &str| atomic_lib::Subject::from_raw(s, None).pure_id();
        let mut waiting: HashSet<String> = subjects.iter().map(|s| pure(s)).collect();
        let mut receive = async |waiting: &mut HashSet<String>| {
            while !waiting.is_empty() {
                let subject =
                    tokio::time::timeout(std::time::Duration::from_secs(10), forwarded.recv())
                        .await
                        .expect("the listener stopped forwarding")
                        .expect("the listener ended");
                waiting.remove(&pure(&subject));
            }
        };
        receive(&mut waiting).await;

        peer_renames(&store, &later, "Renamed later").await;
        waiting.insert(pure(&later));
        receive(&mut waiting).await;
    }

    /// The desktop app pulls Cloud Vault changes straight into the node's
    /// store. Open windows hear about them here.
    #[tokio::test]
    async fn a_vault_import_reaches_open_windows() {
        use atomic_lib::vault::{
            dek::DriveVaultKey,
            store::MemoryVaultStore,
            sync::{
                commit_lane_state, drive_prefix, export_vault_segment, import_vault_batch,
                CheckpointPolicy,
            },
        };
        use std::collections::BTreeMap;

        let other = Db::init_temp("monitor_vault_other").await.unwrap();
        let (_agent, drive) = other.setup("Alice").await.unwrap();
        let mut folders = Vec::new();
        for name in ["kept", "doomed"] {
            let folder = other
                .create_resource(atomic_lib::urls::FOLDER, &drive, name, None)
                .await
                .unwrap();
            folders.push(folder);
        }
        let (kept, doomed) = (&folders[0], &folders[1]);
        let vault = MemoryVaultStore::new();
        let key = DriveVaultKey::from_bytes([7; 32], 1);
        let lane = "a".repeat(64);
        let drive_subject = atomic_lib::Subject::from_raw(&drive, None);
        let back_up = async |segment: u32, checkpoint_exists: bool| {
            export_vault_segment(
                &other,
                &drive_subject,
                &key,
                &vault,
                "drive",
                &lane,
                segment,
                1,
                checkpoint_exists,
                &BTreeMap::new(),
                CheckpointPolicy::default(),
            )
            .await
            .unwrap()
            .unwrap();
            commit_lane_state(&other, "drive", &lane, segment).unwrap();
        };

        let node = Db::init_temp("monitor_vault_node").await.unwrap();
        let import = async || {
            import_vault_batch(
                &node,
                &key,
                &vault,
                &drive_prefix("drive"),
                Some(("drive", "b")),
            )
            .await
            .unwrap();
        };
        back_up(1, false).await;
        import().await;

        let (tx, mut forwarded) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(forward_external_changes(
            node.clone(),
            node.subscribe_events(),
            move |msg| {
                let _ = tx.send((msg.subject, msg.loro_snapshot.is_some(), msg.destroyed));
            },
        ));

        peer_renames(&other, kept, "Renamed elsewhere").await;
        other
            .remove_resource(&doomed.as_str().into())
            .await
            .unwrap();
        back_up(1, true).await;
        import().await;

        let pure = |s: &str| atomic_lib::Subject::from_raw(s, None).pure_id();
        let mut waiting = HashSet::from([(pure(kept), true, false), (pure(doomed), false, true)]);
        while !waiting.is_empty() {
            let (subject, snapshot, destroyed) =
                tokio::time::timeout(std::time::Duration::from_secs(10), forwarded.recv())
                    .await
                    .expect("the import was not announced")
                    .expect("the listener ended");
            waiting.remove(&(pure(&subject), snapshot, destroyed));
        }
    }

    /// An edit of a document's body changes no property. The monitor must
    /// still see it, or the vector index keeps the old text (or none).
    #[tokio::test]
    async fn a_body_edit_reaches_the_vector_index() {
        let mut store = Db::init_temp("monitor_body_edit").await.unwrap();
        let (_agent, drive) = store.setup("Alice").await.unwrap();
        let subject = store
            .create_resource(atomic_lib::urls::FOLDER, &drive, "Notes", None)
            .await
            .unwrap();
        let (tx, mut messages) = tokio::sync::mpsc::unbounded_channel();
        store.set_handle_commit(Box::new(move |response| {
            let _ = tx.send(commit_message(response).commit_response);
        }));
        let mut edit = async |text: &str| {
            let mut resource = store.get_resource(&subject.as_str().into()).await.unwrap();
            let doc = resource.live_doc().unwrap().doc();
            doc.get_text("documentContent").insert(0, text).unwrap();
            resource.save_locally(&store).await.unwrap();
            messages.recv().await.unwrap()
        };
        let body = |resource: &Option<atomic_lib::Resource>| {
            crate::vector_search::get_resource_text_parts(resource.as_ref().unwrap()).2
        };

        let first = edit("world").await;
        assert_eq!(body(&first.resource_new).as_deref(), Some("world"));

        let second = edit("Hello ").await;
        assert_eq!(body(&second.resource_old).as_deref(), Some("world"));
        assert_eq!(body(&second.resource_new).as_deref(), Some("Hello world"));
        assert!(!indexed_text_unchanged(
            second.resource_old.as_ref(),
            second.resource_new.as_ref()
        ));
    }

    #[test]
    fn a_dropped_registration_is_refused_under_the_frame_it_came_from() {
        assert_eq!(Slot::Subject(subject("did:ad:x")).frame_name(), "SUB");
        assert_eq!(Slot::Drive("did:ad:x".into()).frame_name(), "SUB");
        assert_eq!(
            Slot::Loro(subject("did:ad:x")).frame_name(),
            "LORO_SYNC_SUBSCRIBE"
        );
        assert_eq!(
            Slot::Presence(subject("did:ad:x")).frame_name(),
            "PRESENCE_SUBSCRIBE"
        );
    }
}
