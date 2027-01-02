//! WebSocket sync session for Flutter — mirrors browser `WSClient` + drive SUB.

use std::future::Future;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

use atomic_lib::{
    client::ws::{WsClient, WsMessage},
    host::{drive_sync, Lookup},
    sync::{
        first_transfer,
        outbox::{public_node_origin, CommitTransport, Outbox},
        protocol, ws_apply,
    },
    AtomicError, AtomicErrorType, Storelike,
};

use super::state::{default_store, err};

/// How long the server gets to answer a search, and then again for handing over
/// the hits. Also the time to look for one missing resource.
const SEARCH_TIMEOUT: Duration = Duration::from_secs(15);

/// Only an authenticated socket can take requests. One worker serializes
/// outbox sends on the socket.
struct Live {
    client: Arc<WsClient>,
    push: mpsc::Sender<oneshot::Sender<bool>>,
}

/// Each open gets a separate link. The subscriptions survive a reconnect,
/// but never a replacement of the account or server.
#[derive(Default)]
#[flutter_rust_bridge::frb(ignore)]
struct Link {
    live: Option<Live>,
    /// What this session follows. What it may send is `Outbox::drives_on`.
    drives: BTreeSet<String>,
    /// Drives that came from another server and still have to be compared.
    moved: BTreeSet<String>,
    /// Wakes [`SyncSession::compare_moved`].
    has_moved: Arc<tokio::sync::Notify>,
}

#[derive(Default)]
#[flutter_rust_bridge::frb(ignore)]
struct Connection {
    link: Arc<Mutex<Link>>,
    worker: tokio::task::JoinSet<()>,
    /// The background run that signed in last. The app signing in, connecting
    /// or signing out makes another connection, without one.
    run: Option<Run>,
    #[cfg(test)]
    recorder: Option<super::session_tests::Recorder>,
}

/// One background run of the app ([`SyncSession::begin_run`]).
#[derive(Clone, Copy)]
#[flutter_rust_bridge::frb(ignore)]
struct Run {
    id: u32,
    /// The session stays open after it: the app had one, or came to the
    /// foreground.
    keep: bool,
}

/// One WebSocket sync session to a server: the connection, the task applying
/// what it sends, and the server it is on. Every [`AtomicStore`] has its own
/// (so two handles can be signed in to two servers, or as two agents on one);
/// the free functions of this module are the default store's.
///
/// [`AtomicStore`]: crate::api::resources::AtomicStore
#[derive(Default)]
#[flutter_rust_bridge::frb(ignore)]
pub(crate) struct SyncSession {
    connection: Mutex<Connection>,
    origin: Mutex<Option<String>>,
    /// Drives a server refused (401/403) for an agent: not asked again.
    denied: Arc<Mutex<DeniedDrives>>,
}

/// `http://host:9883` → `ws://host:9883/ws`
pub fn server_origin_to_ws_url(origin: &str) -> Result<String, String> {
    let origin = origin.trim().trim_end_matches('/');
    let ws_base = if origin.starts_with("wss://") || origin.starts_with("ws://") {
        origin.to_string()
    } else if let Some(rest) = origin.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = origin.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        format!("ws://{origin}")
    };
    if ws_base.ends_with("/ws") {
        Ok(ws_base)
    } else {
        Ok(format!("{ws_base}/ws"))
    }
}

/// The origin as `WsClient::origin` spells it, by its current name
/// ([`public_node_origin`]), for comparing with a drive's
/// recorded server.
pub(crate) fn canonical_origin(origin: &str) -> String {
    let origin = server_origin_to_ws_url(origin)
        .map(|url| atomic_lib::client::ws::http_origin_of_ws_url(&url))
        .unwrap_or_else(|_| origin.to_string());
    public_node_origin(&origin).to_string()
}

/// Tell the person why queued edits do not go out while `origin` is the server
/// in use, on the same line as other background problems.
pub(crate) async fn note_undelivered(store: &atomic_lib::Db, origin: Option<&str>) {
    if !super::peers::serves_peers(store) {
        return;
    }
    let why = match store.get_default_agent() {
        Ok(_) => Outbox::undelivered(store, origin)
            .await
            .unwrap_or_else(|e| Some(format!("The changes waiting to be sent can't be read: {e}"))),
        Err(_) => None,
    };
    atomic_lib::host::activity_status::set_undelivered(why);
}

impl SyncSession {
    /// [`note_undelivered`] for the server this session is, or was last, on.
    pub(crate) async fn note_undelivered(&self, store: &atomic_lib::Db) {
        let origin = self.origin().map(|origin| canonical_origin(&origin));
        note_undelivered(store, origin.as_deref()).await;
    }

    pub(crate) fn origin(&self) -> Option<String> {
        self.origin
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub(crate) fn set_origin(&self, origin: &str) {
        *self.origin.lock().unwrap_or_else(|e| e.into_inner()) =
            Some(origin.trim_end_matches('/').to_string());
    }

    fn connection(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.connection.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn is_open(&self) -> bool {
        #[cfg(test)]
        if self.connection().recorder.is_some() {
            return true;
        }
        self.client().is_ok()
    }

    pub(crate) fn follows(&self, drive: &str) -> bool {
        let connection = self.connection();
        let link = connection.link.lock().unwrap();
        link.live.as_ref().is_some_and(|live| !live.client.is_closed())
            && link.drives.iter().any(|id| super::sync::same_drive(id, drive))
    }

    fn client(&self) -> Result<Arc<WsClient>, String> {
        self.connection().link.lock().unwrap().live.as_ref()
            .map(|live| live.client.clone())
            .filter(|client| !client.is_closed())
            .ok_or_else(|| "WS session not open".to_string())
    }

    /// The server this session is on, when it asks for client timings: it
    /// lists `client-telemetry` in its `AUTH_OK` (it exports telemetry itself).
    pub(crate) fn client_telemetry_server(&self) -> Option<String> {
        let client = self.client().ok()?;
        wants_client_telemetry(&client.server_capabilities()).then(|| client.origin().to_string())
    }

    pub(crate) fn close(&self) {
        drive_sync::forget(drive_sync::Kind::Server, None);
        *self.connection() = Connection::default();
    }

    /// Whether there is a session, also one that is connecting again.
    fn has_session(connection: &mut Connection) -> bool {
        while connection.worker.try_join_next().is_some() {}
        !connection.worker.is_empty()
    }

    /// Makes room for the session of the background run `id`, the way
    /// [`Self::before_sign_in`] does for the app. False, and nothing changed,
    /// when the app is in the foreground.
    ///
    /// Decided under the lock of the connection. An app that comes to the
    /// foreground later signs in after this and so replaces it, and from then
    /// on [`Self::open`] and [`Self::close_run`] do nothing for this run.
    pub(crate) fn begin_run(&self, id: u32, in_foreground: impl Fn() -> bool) -> bool {
        let mut connection = self.connection();
        if in_foreground() {
            return false;
        }
        // What a run that was stopped halfway left open is not the app's.
        let keep = Self::has_session(&mut connection) && connection.run.is_none_or(|r| r.keep);
        drive_sync::forget(drive_sync::Kind::Server, None);
        *connection = Connection {
            run: Some(Run { id, keep }),
            ..Connection::default()
        };
        self.forget_account();
        true
    }

    /// Ends the background run `id`: closes the session it opened, unless
    /// that is the app's by now.
    pub(crate) fn close_run(&self, id: u32) {
        let mut connection = self.connection();
        if connection.run.is_some_and(|run| run.id == id && !run.keep) {
            drive_sync::forget(drive_sync::Kind::Server, None);
            *connection = Connection::default();
        }
    }

    /// The app is in the foreground: the session is the app's from now on.
    pub(crate) fn keep_open(&self) {
        if let Some(run) = &mut self.connection().run {
            run.keep = true;
        }
    }

    /// Don't discard a live session on a typo. The database validates the
    /// secret again when it installs the agent.
    pub(crate) fn before_sign_in(&self, secret: &str) -> Result<(), AtomicError> {
        let active = !self.connection().worker.is_empty();
        if active || self.is_open() {
            atomic_lib::agents::Agent::from_secret(secret)?;
        }
        self.leave_account();
        Ok(())
    }

    pub(crate) fn leave_account(&self) {
        self.close();
        self.forget_account();
    }

    fn forget_account(&self) {
        self.clear_denied();
        drive_sync::clear();
        *self.origin.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    #[cfg(test)]
    pub(super) fn set_test_sink(&self, recorder: super::session_tests::Recorder) {
        *self.connection() = Connection { recorder: Some(recorder), ..Connection::default() };
    }

    /// Connect to `server_origin` as `store`'s agent, subscribe to `drive`
    /// and fetch it when missing, apply what the server sends to `store`, and
    /// send what waits in the outbox. Replaces a session that is open. `Err`
    /// when there is no session; the inner `Err` says why a session that is
    /// open does not serve `drive`. For `chosen` see [`Outbox::may_serve`].
    /// `run`: for this background run ([`Self::begin_run`]), which gets none
    /// once something else signed in, connected or closed the session.
    pub(crate) async fn open(
        &self,
        store: &Arc<atomic_lib::Db>,
        drive: Option<String>,
        server_origin: &str,
        chosen: bool,
        run: Option<u32>,
    ) -> Result<Result<(), String>, String> {
        let url = server_origin_to_ws_url(server_origin)?;
        let (ready, opened) = oneshot::channel();
        let link = {
            let mut connection = self.connection();
            let run = match run {
                Some(id) => Some(
                    connection.run.filter(|r| r.id == id).ok_or("The session is the app's")?,
                ),
                None => None,
            };
            drive_sync::forget(drive_sync::Kind::Server, None);
            *connection = Connection { run, ..Connection::default() };
            let agent = store.get_default_agent().map_err(err)?;
            store.set_base_url(server_origin.trim_end_matches('/'));
            self.set_origin(server_origin);
            let link = connection.link.clone();
            connection.worker.spawn(Self::run(
                link.clone(),
                store.clone(),
                agent,
                url,
                drive.map(|d| (d, chosen)),
                self.denied.clone(),
                ready,
            ));
            link
        };
        let result = opened.await.map_err(|_| "Session closed during open")?;
        if !Arc::ptr_eq(&self.connection().link, &link) {
            return Err("Session replaced during open".into());
        }
        result
    }

    /// The initial attempt belongs to the caller. Only a previously live
    /// session retries. Dropping Connection aborts this loop and its children,
    /// including during the upgrade, drive GET or backoff.
    async fn run(
        link: Arc<Mutex<Link>>,
        store: Arc<atomic_lib::Db>,
        agent: atomic_lib::agents::Agent,
        url: String,
        home: Option<(String, bool)>,
        denied: Arc<Mutex<DeniedDrives>>,
        ready: oneshot::Sender<Result<Result<(), String>, String>>,
    ) {
        let mut first = Some(ready);
        let mut delay = Duration::from_secs(1);
        loop {
            let retry = first.is_none();
            if retry {
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(30));
            }
            if !store.get_default_agent().is_ok_and(|a| a.subject == agent.subject) {
                return;
            }
            let drives = link.lock().unwrap().drives.clone();
            let mut reader = tokio::task::JoinSet::new();
            let start = async {
                let connect = Self::connect(&url, &agent, &store, &drives, &mut reader);
                let client = tokio::time::timeout(super::RESUME_WS_TIMEOUT, connect)
                    .await
                    .map_err(|_| AtomicError::from("WebSocket setup timed out"))??;
                let served = match &home {
                    Some((drive, chosen)) if !drives.contains(drive) => {
                        // A reconnect is no new choice.
                        let chosen = *chosen && !retry;
                        Self::follow(&store, &client, &link, &denied, drive, chosen).await
                    }
                    _ => Ok(()),
                };
                Ok::<_, AtomicError>((client, served))
            };
            let result = match &mut first {
                Some(ready) => tokio::select! {
                    _ = ready.closed() => {
                        let origin = atomic_lib::client::ws::http_origin_of_ws_url(&url);
                        drive_sync::server_unreachable(home.iter().map(|(d, _)| d), &origin, false);
                        return;
                    }
                    result = start => result,
                },
                None => start.await,
            };
            if result
                .as_ref()
                .is_err_and(|e| e.error_type != AtomicErrorType::UnauthorizedError)
            {
                let home = home
                    .iter()
                    .map(|(drive, _)| drive)
                    .filter(|d| !drives.contains(*d));
                let origin = atomic_lib::client::ws::http_origin_of_ws_url(&url);
                drive_sync::server_unreachable(drives.iter().chain(home), &origin, retry);
            }
            let (client, served) = match result {
                Ok(pair) => pair,
                Err(error) => {
                    if let Some(ready) = first {
                        let _ = ready.send(Err(err(error)));
                        return;
                    }
                    tracing::warn!("[ws_sync] reconnect failed: {error}");
                    if error.error_type == AtomicErrorType::UnauthorizedError {
                        return;
                    }
                    continue;
                }
            };
            let since = Instant::now();
            let (push, requests) = mpsc::channel(1);
            link.lock().unwrap().live = Some(Live { client: client.clone(), push });
            if let Some(ready) = first.take() {
                if ready.send(Ok(served)).is_err() {
                    link.lock().unwrap().live = None;
                    return;
                }
            }

            // The reader owns this socket's lifetime. Its end also cancels
            // any pending send, presence forwarder and catch-up on that socket.
            let events = store.subscribe_ephemeral();
            atomic_lib::host::presence::heartbeat(&store);
            let replay = async {
                if retry {
                    for drive in drives {
                        if let Err(e) = Self::catch_up(&client, &store, &drive).await {
                            tracing::warn!("[ws_sync] catch-up failed: {e}");
                        }
                    }
                }
            };
            let account = store.with_own_agent(Some(agent.clone()));
            let asked = Mutex::new(BTreeSet::new());
            let deliver = Self::deliver(&account, client.clone(), requests, || {
                Self::sendable(&account, &client, &link, &denied, &asked)
            });
            let outgoing = async {
                tokio::join!(
                    forward_presence(client.clone(), events, &link),
                    deliver,
                    replay,
                    Self::compare_moved(&account, &agent, &url, &link),
                );
            };
            tokio::select! {
                _ = reader.join_next() => {},
                _ = outgoing => {},
            }
            link.lock().unwrap().live = None;
            if since.elapsed() >= Duration::from_secs(30) {
                delay = Duration::from_secs(1);
            }
        }
    }

    async fn connect(
        url: &str,
        agent: &atomic_lib::agents::Agent,
        store: &Arc<atomic_lib::Db>,
        drives: &BTreeSet<String>,
        reader: &mut tokio::task::JoinSet<()>,
    ) -> Result<Arc<WsClient>, AtomicError> {
        let client = Arc::new(WsClient::connect(url).await?);
        client.authenticate_from(store, agent).await?;
        // Consume immediately, including while SUB and the initial GET
        // are in flight. A lagged receiver requires a fresh catch-up.
        let mut rx = client.subscribe();
        let db = store.with_own_agent(Some(agent.clone()));
        // The client holds this socket's pending catch-ups. The reader keeps
        // it only weakly, so dropping the last session handle still closes it.
        let replica = Arc::downgrade(&client);
        reader.spawn(async move {
            while let Ok(msg) = rx.recv().await {
                let Some(client) = replica.upgrade() else {
                    return;
                };
                if let Err(e) = client.apply_replica_message(&db, msg).await {
                    tracing::warn!("[ws_sync] message error: {e}");
                }
            }
        });
        for drive in drives {
            Self::subscribe(&client, drive).await?;
        }
        Ok(client)
    }

    async fn subscribe(client: &WsClient, drive: &str) -> Result<(), AtomicError> {
        client.subscribe_drive(drive).await?;
        if let Err(e) = client.subscribe_presence(drive).await {
            tracing::warn!("[ws_sync] presence subscribe failed: {e}");
        }
        Ok(())
    }

    /// Confirm that this server serves `drive` ([`Self::confirm_drive`]),
    /// subscribe to it, and keep it on the link.
    async fn follow(
        store: &atomic_lib::Db,
        client: &WsClient,
        link: &Mutex<Link>,
        denied: &Mutex<DeniedDrives>,
        drive: &str,
        chosen: bool,
    ) -> Result<(), String> {
        Self::confirm_drive(store, client, link, denied, drive, chosen).await?;
        Self::subscribe(client, drive).await.map_err(err)?;
        link.lock().unwrap().drives.insert(drive.to_owned());
        Ok(())
    }

    /// Offer a drive that moved here to this server once. What its old server
    /// had accepted is in no queue any more, and a catch-up only downloads.
    /// Stays on the link when the connection drops halfway or the comparison
    /// fails, and is tried again on the next connection.
    async fn compare_moved(
        store: &atomic_lib::Db,
        agent: &atomic_lib::agents::Agent,
        url: &str,
        link: &Mutex<Link>,
    ) {
        use atomic_lib::sync::replicate::{replicate_drive_to_remote, ReplicateAuth};

        let has_moved = link.lock().unwrap().has_moved.clone();
        let mut failed = BTreeSet::new();
        loop {
            let next = link.lock().unwrap().moved.difference(&failed).next().cloned();
            let Some(drive) = next else {
                has_moved.notified().await;
                continue;
            };
            let export_as = atomic_lib::agents::ForAgent::AgentSubject(agent.subject.clone());
            let auth = ReplicateAuth::Agent(Box::new(agent.clone()));
            match replicate_drive_to_remote(store, &drive, url, &export_as, auth).await {
                Ok(outcome) => {
                    tracing::info!("[ws_sync] compared {drive}: {outcome:?}");
                    link.lock().unwrap().moved.remove(&drive);
                }
                Err(e) => {
                    tracing::warn!("[ws_sync] comparing {drive} failed: {e}");
                    failed.insert(drive);
                }
            }
        }
    }

    /// The drives whose edits go to this server, looked up for every send. An
    /// edit whose drive has no server yet (it was shared as one document, or
    /// queued by an older version) is looked for here once per connection.
    async fn sendable(
        store: &atomic_lib::Db,
        client: &WsClient,
        link: &Mutex<Link>,
        denied: &Mutex<DeniedDrives>,
        asked: &Mutex<BTreeSet<String>>,
    ) -> BTreeSet<String> {
        for root in Outbox::without_server(store).await.unwrap_or_default() {
            if asked.lock().unwrap().insert(root.clone()) {
                if let Err(e) = Self::follow(store, client, link, denied, &root, false).await {
                    tracing::debug!("[ws_sync] {root} is not on this server: {e}");
                }
            }
        }
        Outbox::drives_on(store, client.origin()).unwrap_or_default()
    }

    /// Make this server the one `root` is sent to. A locally cached drive may
    /// be local-only or live on a different server, so require a successful
    /// GET on this authenticated socket before offering it any edits, even
    /// when the local root already exists.
    ///
    /// `root` may also be a single document someone shared. Its edits belong
    /// to a drive this account cannot read, so the server that serves the
    /// document becomes the one of that drive, unless it already has one. A
    /// document says itself which drive it is in; a drive this device holds is
    /// therefore confirmed by its own GET.
    async fn confirm_drive(
        store: &atomic_lib::Db,
        client: &WsClient,
        link: &Mutex<Link>,
        denied: &Mutex<DeniedDrives>,
        drive: &str,
        chosen: bool,
    ) -> Result<(), String> {
        let subject = atomic_lib::Subject::from_raw(drive, store.get_base_domain().as_deref());
        if !drive_belongs_to_origin(drive, client.origin()) {
            return Err(format!("{drive} is hosted elsewhere"));
        }
        let identity = store.get_default_agent().map_err(err)?;
        let agent = identity.subject.to_string();
        let account = store.with_own_agent(Some(identity));
        let origin = public_node_origin(client.origin());
        let elsewhere = |drive: &str| match Outbox::drive_server(&account, drive) {
            Ok(Some(host)) => format!("it is kept on {host}"),
            _ => "it is kept on another server".to_string(),
        };
        if !Outbox::may_serve(&account, drive, origin, chosen).map_err(err)? {
            return Err(elsewhere(drive));
        }
        // A choice asks again what an automatic attempt no longer does.
        if !chosen {
            if let Some(why) = denied
                .lock()
                .unwrap()
                .check(&agent, drive, origin, Instant::now())
            {
                return Err(why);
            }
        }
        let bytes = match Self::fetch_resource_state(client, drive).await {
            Ok(b) => b,
            Err(e) => {
                if is_access_denied(&e) {
                    denied.lock().unwrap().deny(&agent, drive, origin, Instant::now());
                }
                return Err(e);
            }
        };
        if !store.get_default_agent().is_ok_and(|a| a.subject.to_string() == agent) {
            return Err("Account changed while fetching drive".into());
        }
        if bytes.is_empty() {
            return Err("Drive not found on server".into());
        }
        // One that is not here yet is stored once this server is recorded.
        let root = if store.has_stored_resource(&subject) {
            store.get_resource_shallow(&subject).map_err(err)?
        } else {
            let update = ws_apply::resolve_update(store, drive, &bytes).await;
            update.ok_or("The server's answer cannot be read")?.resource().clone_shallow()
        };
        let state = [(drive.to_owned(), bytes)];
        if !answers_for(&root, &state[0].1) {
            return Err(format!("{origin} has something else under {drive}"));
        }
        let owner = match root.get_drive() {
            Some(owner) if !super::sync::same_drive(&owner.to_string(), drive) => owner.to_string(),
            _ => drive.to_owned(),
        };
        let current = Outbox::drive_server(&account, &owner).map_err(err)?;
        let moves = current.as_deref().is_some_and(|host| host != origin);
        let refresh = || async {
            ws_apply::apply_server_updates(&account, &state, origin).await.map_err(err)?;
            if !store.has_stored_resource(&subject) {
                return Err(format!("{drive} belongs to a drive that is kept elsewhere"));
            }
            Ok(())
        };
        if owner != drive {
            if current.is_some() && !moves {
                return refresh().await;
            }
            if store.has_resource_locally(&owner) {
                Box::pin(Self::confirm_drive(store, client, link, denied, &owner, chosen)).await?;
                return refresh().await;
            }
        }
        let is_drive = owner == drive && root.has_class(atomic_lib::urls::DRIVE);
        if (moves && !is_drive)
            || !Outbox::confirm_server(&account, &owner, origin, chosen && is_drive)
                .await
                .map_err(err)?
        {
            return Err(elsewhere(&owner));
        }
        if current.as_deref() != Some(origin) {
            crate::api::browser_sync::server_changed(&account);
        }
        refresh().await?;
        if moves {
            let mut link = link.lock().unwrap();
            link.moved.insert(owner);
            link.has_moved.notify_one();
        }
        Ok(())
    }

    fn denied_lock(&self) -> std::sync::MutexGuard<'_, DeniedDrives> {
        self.denied.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Forget which drives were refused (the user signed in, the agent changed).
    pub(crate) fn clear_denied(&self) {
        self.denied_lock().clear();
    }

    /// Whether any server refused this agent the drive: for the drive list.
    pub(crate) fn is_drive_denied(&self, store: &atomic_lib::Db, drive: &str) -> bool {
        let Ok(agent) = store.get_default_agent() else { return false };
        self.denied_lock().is_denied_anywhere(&agent.subject.to_string(), drive, Instant::now())
    }

    async fn fetch_resource_state(client: &WsClient, subject: &str) -> Result<Vec<u8>, String> {
        let request_id = client.next_request_id();
        let frame = protocol::encode_get(request_id, subject);
        let mut rx = client.subscribe();
        tokio::time::timeout(Duration::from_secs(15), async {
            client.send_binary(frame).await.map_err(err)?;
            while let Ok(msg) = rx.recv().await {
                match msg {
                    // A subscription push is not an answer to our GET.
                    WsMessage::Update {
                        request_id: rid,
                        subject: s,
                        loro_bytes,
                        is_push: false,
                        is_snapshot: true,
                        ..
                    } if rid == request_id && super::sync::same_drive(&s, subject) => {
                        return Ok(loro_bytes);
                    }
                    WsMessage::Error {
                        request_id: rid,
                        message,
                        ..
                    } if rid == request_id => return Err(message),
                    _ => {}
                }
            }
            Err("WebSocket closed".into())
        })
        .await
        .map_err(|_| "GET timed out")?
    }

    /// Search on this session's server and make every hit readable here: one in
    /// a drive this session follows is already kept up, any other is fetched,
    /// with the ancestors this store lacks.
    /// Returns the subjects in the server's order; one that could not be
    /// fetched in time, or that was deleted here, may be missing from `store`.
    pub(crate) async fn search(
        &self,
        store: &atomic_lib::Db,
        query: &str,
        mut opts: atomic_lib::client::search::SearchOpts,
    ) -> Result<Vec<String>, String> {
        let client = self.client()?;
        let agent = store.get_default_agent().map_err(err)?;
        let store = &store.with_own_agent(Some(agent.clone()));
        opts.agent = Some(agent);
        let search = atomic_lib::client::search::search_server(client.origin(), query, opts);
        let subjects = tokio::time::timeout(SEARCH_TIMEOUT, search)
            .await
            .map_err(|_| "Search timed out")?
            .map_err(err)?;

        let followed = self.connection().link.lock().unwrap().drives.clone();
        let kept: BTreeSet<String> = atomic_lib::host::lists::rows_of_subjects(store, &subjects)
            .iter()
            .filter(|row| row["drive"].as_str().is_some_and(|d| followed.contains(d)))
            .filter_map(|row| row["subject"].as_str().map(str::to_string))
            .collect();
        // The hits, then what they sit in, up to the drive.
        let mut asked = kept;
        let deadline = tokio::time::Instant::now() + SEARCH_TIMEOUT;
        let hits = Self::fetch_hits(&client, store, subjects.clone(), &mut asked, deadline).await;
        Self::store_hits(&client, store, hits, &mut asked, deadline).await?;
        Ok(subjects)
    }

    /// The states of `wanted`, without what was `asked` before.
    async fn fetch_hits(
        client: &WsClient,
        store: &atomic_lib::Db,
        mut wanted: Vec<String>,
        asked: &mut BTreeSet<String>,
        deadline: tokio::time::Instant,
    ) -> Vec<(String, Vec<u8>)> {
        use futures::StreamExt;
        // The server may not know yet that something was deleted here.
        wanted.retain(|s| {
            // A slot can be made again: storing it compares the two times.
            asked.insert(s.clone())
                && (atomic_lib::identifiers::is_slot_id(s)
                    || !atomic_lib::sync::tombstones::is_tombstoned(store, s))
        });
        let mut fetching = futures::stream::iter(wanted)
            .map(|subject| Self::fetch_hit(client, subject))
            .buffer_unordered(8);
        // Past the deadline, go on with what arrived.
        let mut states = Vec::new();
        while let Ok(Some(hit)) = tokio::time::timeout_at(deadline, fetching.next()).await {
            states.extend(hit);
        }
        states
    }

    /// Store `states`, and what they sit in, up to the drive. This server is
    /// noted for the drives that are new here ([`ws_apply::note_found`]), so
    /// that a later search can refresh what came of them.
    async fn store_hits(
        client: &WsClient,
        store: &atomic_lib::Db,
        mut states: Vec<(String, Vec<u8>)>,
        asked: &mut BTreeSet<String>,
        deadline: tokio::time::Instant,
    ) -> Result<(), String> {
        while !states.is_empty() {
            let mut wanted = Vec::new();
            let mut new: Vec<String> = states
                .iter()
                .map(|(subject, _)| subject.clone())
                .filter(|s| !store.has_stored_resource(&s.as_str().into()))
                .collect();
            ws_apply::apply_server_updates(store, &states, client.origin())
                .await
                .map_err(err)?;
            new.retain(|s| store.has_stored_resource(&s.as_str().into()));
            for subject in &new {
                if store
                    .get_resource_shallow(&subject.as_str().into())
                    .is_ok_and(|r| r.has_class(atomic_lib::urls::DRIVE))
                {
                    first_transfer::root_only(store, subject).map_err(err)?;
                }
            }
            for subject in &new {
                let Some(drive) = ws_apply::resolve_destroy_drive(store, subject).await else {
                    continue;
                };
                ws_apply::note_found(store, &drive, client.origin()).map_err(err)?;
            }
            for (subject, _) in &states {
                let Ok(resource) = store.get_resource_shallow(&subject.as_str().into()) else {
                    continue;
                };
                let Ok(parent) = resource.get(atomic_lib::urls::PARENT) else {
                    continue;
                };
                if !store.has_stored_resource(&parent.to_string().as_str().into()) {
                    wanted.push(parent.to_string());
                }
            }
            states = Self::fetch_hits(client, store, wanted, asked, deadline).await;
        }
        Ok(())
    }

    /// Look for one resource `store` lacks, on `server` or else on the server
    /// this session is on, and store it with the ancestors it lacks. Another
    /// server than the session's is asked over a socket of its own, closed
    /// right after: the session stays where it is.
    pub(crate) async fn fetch_missing(
        &self,
        store: &atomic_lib::Db,
        subject: &str,
        server: Option<&str>,
    ) -> Lookup {
        let origin = server.map(str::to_string).or_else(|| self.origin());
        let (Some(origin), Ok(agent)) = (origin, store.get_default_agent()) else {
            return Lookup::Unreachable;
        };
        let account = store.with_own_agent(Some(agent.clone()));
        let deadline = tokio::time::Instant::now() + SEARCH_TIMEOUT;
        let get = async {
            let client = match self.client() {
                Ok(c) if canonical_origin(c.origin()) == canonical_origin(&origin) => c,
                _ => {
                    let client = WsClient::connect(&server_origin_to_ws_url(&origin)?)
                        .await
                        .map_err(err)?;
                    client.authenticate_from(store, &agent).await.map_err(err)?;
                    Arc::new(client)
                }
            };
            let state = Self::fetch_resource_state(&client, subject).await?;
            Ok::<_, String>((client, state))
        };
        let answer = tokio::time::timeout_at(deadline, get).await;
        let (client, state) = match answer.unwrap_or_else(|_| Err("timed out".into())) {
            Ok(answer) => answer,
            Err(e) => {
                tracing::debug!("[ws_sync] {subject} not fetched from {origin}: {e}");
                return why_not_fetched(&e);
            }
        };
        if !store.get_default_agent().is_ok_and(|a| a.subject == agent.subject) {
            return Lookup::Unreachable;
        }
        // A drive that was here before servers were recorded: its missing parts
        // may come from this server once that shows it has the drive.
        let found = ws_apply::resolve_update(&account, subject, &state).await;
        let named = found.as_ref().and_then(|f| f.resource().get_drive()).map(|d| d.to_string());
        let unrecorded = found.map(|f| f.drive_subject).into_iter().chain(named).find(|drive| {
            store
                .get_resource_shallow(&drive.as_str().into())
                .is_ok_and(|root| root.has_class(atomic_lib::urls::DRIVE))
                && matches!(Outbox::drive_server(&account, drive), Ok(None))
        });
        if let Some(drive) = unrecorded {
            let link = self.connection().link.clone();
            let confirm =
                Self::confirm_drive(&account, &client, &link, &self.denied, &drive, false);
            if let Ok(Err(e)) = tokio::time::timeout_at(deadline, confirm).await {
                tracing::debug!("[ws_sync] {origin} does not serve {drive}: {e}");
            }
        }
        let mut asked = BTreeSet::from([subject.to_string()]);
        let hit = vec![(subject.to_string(), state)];
        if let Err(e) = Self::store_hits(&client, &account, hit, &mut asked, deadline).await {
            tracing::warn!("[ws_sync] {subject} from {origin} not stored: {e}");
        }
        if store.has_stored_resource(&subject.into()) {
            Lookup::Found
        } else {
            Lookup::NotFound
        }
    }

    async fn fetch_hit(client: &WsClient, subject: String) -> Option<(String, Vec<u8>)> {
        match Self::fetch_resource_state(client, &subject).await {
            Ok(bytes) if !bytes.is_empty() => Some((subject, bytes)),
            Ok(_) => None,
            Err(e) => {
                tracing::debug!("[ws_sync] search hit {subject} not fetched: {e}");
                None
            }
        }
    }

    /// Drain the outbox of `store` over this session. `true` when nothing is
    /// left waiting. Without a session nothing is attempted; the entries
    /// stay on disk for the next `open`.
    pub(crate) async fn drain_outbox(&self, store: &atomic_lib::Db) -> bool {
        #[cfg(test)]
        {
            let recorder = self.connection().recorder.clone();
            if let Some(recorder) = recorder {
                let drives = store.get_active_drive().into_iter().collect();
                return Self::drain(store, recorder, &drives).await;
            }
        }
        let push = {
            let connection = self.connection();
            let link = connection.link.lock().unwrap();
            let Some(live) = &link.live else { return false };
            if live.client.is_closed() { return false; }
            live.push.clone()
        };
        let (reply, result) = oneshot::channel();
        push.send(reply).await.is_ok() && result.await.unwrap_or(false)
    }

    /// Deliver once on connect, then on a save or when a deferred entry
    /// becomes eligible. One worker owns the socket's commit request ids.
    pub(super) async fn deliver<F: Future<Output = BTreeSet<String>>>(
        store: &atomic_lib::Db,
        transport: impl CommitTransport + Clone,
        mut requests: mpsc::Receiver<oneshot::Sender<bool>>,
        sendable: impl Fn() -> F,
    ) {
        let mut reply: Option<oneshot::Sender<bool>> = None;
        loop {
            let drives = sendable().await;
            let empty = Self::drain(store, transport.clone(), &drives).await;
            note_undelivered(store, transport.server_origin()).await;
            if let Some(reply) = reply.take() {
                let _ = reply.send(empty);
            }
            let retry = if empty {
                None
            } else {
                Outbox::retry_delay(store, &drives, transport.server_origin())
                    .await
                    .ok()
                    .flatten()
            };
            reply = match retry {
                Some(delay) => tokio::time::timeout(delay, requests.recv()).await.unwrap_or_default(),
                None => requests.recv().await,
            };
            if reply.is_none() && requests.is_closed() {
                return;
            }
        }
    }

    async fn drain(
        store: &atomic_lib::Db,
        mut transport: impl CommitTransport,
        drives: &BTreeSet<String>,
    ) -> bool {
        match Outbox::drain_drives(store, &mut transport, drives).await {
            Ok(report) => {
                if report.remaining > 0 {
                    tracing::info!(?report, "[ws_sync] outbox still has pending entries");
                }
                report.remaining == 0
            }
            Err(e) => {
                tracing::warn!("[ws_sync] outbox drain failed: {e}");
                false
            }
        }
    }

    /// Follow another drive of the person over this session: fetch it when
    /// missing and subscribe to its commits. Fails when the server does not
    /// host it.
    pub(crate) async fn follow_drive(
        &self,
        store: &atomic_lib::Db,
        drive: &str,
    ) -> Result<(), String> {
        let client = self.client()?;
        if self.follows(drive) {
            return Ok(());
        }
        let link = self.connection().link.clone();
        // The person chose this server for the drive in use, not for this one.
        Self::follow(store, &client, &link, &self.denied, drive, false).await?;
        match &link.lock().unwrap().live {
            // A drive can become eligible while the worker is sleeping. A
            // queued request already wakes it with the latest set.
            Some(live) if !client.is_closed() && Arc::ptr_eq(&live.client, &client) => {
                let _ = live.push.try_send(oneshot::channel().0);
            }
            _ => return Err("Session changed while following drive".into()),
        }
        atomic_lib::host::presence::heartbeat(store);
        Ok(())
    }

    /// Follow future changes and request the history missed while offline.
    pub(crate) async fn follow_and_catch_up(
        &self,
        store: &atomic_lib::Db,
        drive: &str,
    ) -> Result<(), String> {
        self.follow_drive(store, drive).await?;
        self.catch_up_drive(store, drive).await
    }

    /// Ask the server for what `store` lacks of `drive`: a `SYNC` with its
    /// version vectors, which the server answers with the state of every
    /// resource it has newer (`SYNC_PUSH`, applied by the session's message
    /// loop). A `SUB` only delivers what happens from then on, so a drive
    /// already held needs this to get what was said while closed or offline.
    /// Does not wait for the answer.
    async fn catch_up_drive(
        &self,
        store: &atomic_lib::Db,
        drive: &str,
    ) -> Result<(), String> {
        Self::catch_up(self.client()?.as_ref(), store, drive).await
    }

    async fn catch_up(client: &WsClient, store: &atomic_lib::Db, drive: &str) -> Result<(), String> {
        client.catch_up_drive(store, drive).await.map_err(err)
    }

    /// Post a commit JSON-AD over the open session.
    pub(crate) async fn post_commit(&self, commit_json: &str) -> Result<String, String> {
        let client = self
            .client()
            .map_err(|_| "WS session not open — call open_ws_sync first".to_string())?;
        let request_id = client.next_request_id();
        WsClient::post_commit(&client, request_id, commit_json)
            .await
            .map_err(err)
    }
}

// ── The default store's session ────────────────────────────────────────────
//
// The same calls on the session of the store `open_db` opened.

pub async fn close_ws_sync() {
    if let Ok(store) = default_store() {
        store.sync.close();
    }
}

/// Where the app may report how long its start took (`POST
/// /telemetry/client`), or null: only the server it is signed in to, and only
/// when that server asked for it. A server that did not never gets a report.
#[flutter_rust_bridge::frb(sync)]
pub fn client_telemetry_server() -> Option<String> {
    default_store().ok()?.sync.client_telemetry_server()
}

/// Must equal `CAP_CLIENT_TELEMETRY` in `server/src/telemetry.rs`.
fn wants_client_telemetry(capabilities: &[String]) -> bool {
    capabilities.iter().any(|c| c == "client-telemetry")
}

pub async fn open_ws_sync(server_origin: &str, chosen: bool) -> Result<(), String> {
    default_store()?
        .open_ws_sync(server_origin.to_string(), chosen)
        .await
        .map_err(|e| e.message)
}

/// Drain the default store's outbox over its session. `true` when nothing is
/// left waiting.
#[flutter_rust_bridge::frb(ignore)]
pub async fn drain_outbox(store: &atomic_lib::Db) -> bool {
    match default_store() {
        Ok(default) => default.sync.drain_outbox(store).await,
        Err(_) => false,
    }
}

/// Post a commit JSON-AD over the default store's session (an error if closed).
pub async fn post_commit_over_ws(commit_json: &str) -> Result<String, String> {
    default_store()?.sync.post_commit(commit_json).await
}

/// Whether `state`, a server's answer for the stored `root`, is that same
/// resource: a drive answers as a drive, and with the same certificate.
fn answers_for(root: &atomic_lib::Resource, state: &[u8]) -> bool {
    use atomic_lib::{loro::AtomicLoroDoc, urls};

    let mut answer = atomic_lib::Resource::new(root.get_subject().to_string());
    let read = AtomicLoroDoc::from_snapshot(state).and_then(|doc| answer.apply_state_doc(doc));
    let certificate = |r: &atomic_lib::Resource| r.get(urls::GENESIS).ok().map(|c| c.to_string());
    let same = match (certificate(root), certificate(&answer)) {
        (Some(ours), Some(theirs)) => ours == theirs,
        _ => true,
    };
    read.is_ok() && same && (answer.has_class(urls::DRIVE) || !root.has_class(urls::DRIVE))
}

/// Lives inside the session's outgoing future, cancelled with the reader.
async fn forward_presence(
    client: Arc<WsClient>,
    mut events: tokio::sync::broadcast::Receiver<atomic_lib::db::EphemeralEvent>,
    link: &Mutex<Link>,
) {
    use tokio::sync::broadcast::error::RecvError;
    loop {
        match events.recv().await {
            Ok(event) if event.kind == protocol::ephemeral_kind::PRESENCE && event.from_peer != "ws" => {
                if !link.lock().unwrap().drives.iter().any(|d| super::sync::same_drive(d, &event.drive)) {
                    continue;
                }
                if let Err(e) = client.send_presence_update(&event.drive, &event.payload).await {
                    tracing::debug!("[ws_sync] presence send failed: {e}");
                }
            }
            Err(RecvError::Closed) => return,
            _ => {}
        }
    }
}

// ── Drives a server refused ────────────────────────────────────────────────

/// How long a 401/403 for a (drive, server) is remembered.
const DENIED_TTL: Duration = Duration::from_secs(6 * 60 * 60);

/// Whether a server's error text is a refusal of access (not a missing drive
/// or a dropped connection).
pub(crate) fn is_access_denied(message: &str) -> bool {
    let m = message.to_lowercase();
    m.contains("401") || m.contains("403") || m.contains("unauthorized")
        || m.contains("forbidden") || m.contains("not publicly readable")
}

/// What a failed GET says. The server names no code for these, only its text.
fn why_not_fetched(message: &str) -> Lookup {
    let m = message.to_lowercase();
    if m.contains("not found") {
        Lookup::NotFound
    } else if is_access_denied(&m) || m.contains(" right") {
        Lookup::Refused
    } else {
        Lookup::Unreachable
    }
}

fn host_of(subject: &str) -> Option<String> {
    let rest = subject.split_once("://")?.1;
    let host = rest.split(['/', '?', '#']).next()?.to_lowercase();
    // One server under two names is one host.
    let origin = format!("https://{host}");
    let host = public_node_origin(&origin).strip_prefix("https://")?;
    (!host.is_empty()).then(|| host.to_string())
}

/// A drive named by an http(s) URL is hosted at that URL's host; any other
/// subject (a DID) can be anywhere.
pub(crate) fn drive_belongs_to_origin(drive: &str, origin: &str) -> bool {
    if !(drive.starts_with("http://") || drive.starts_with("https://")) {
        return true;
    }
    match (host_of(drive), host_of(origin)) {
        (Some(d), Some(o)) => d == o,
        _ => true,
    }
}

/// (agent, drive, origin) refusals with the time they were seen.
#[flutter_rust_bridge::frb(ignore)]
#[derive(Default)]
struct DeniedDrives {
    seen: HashMap<(String, String, String), Instant>,
}

impl DeniedDrives {
    fn key(agent: &str, drive: &str, origin: &str) -> (String, String, String) {
        (agent.to_string(), drive.to_string(), origin.trim_end_matches('/').to_string())
    }

    fn deny(&mut self, agent: &str, drive: &str, origin: &str, now: Instant) {
        self.seen.insert(Self::key(agent, drive, origin), now);
    }

    /// `Some(reason)` while the refusal is remembered.
    fn check(&mut self, agent: &str, drive: &str, origin: &str, now: Instant) -> Option<String> {
        let key = Self::key(agent, drive, origin);
        match self.seen.get(&key) {
            Some(at) if now.saturating_duration_since(*at) < DENIED_TTL => {
                tracing::debug!("[ws_sync] {drive} on {origin}: refused before, not asked again");
                Some(format!("{drive} is not readable on {origin} (401/403, remembered)"))
            }
            Some(_) => {
                self.seen.remove(&key);
                None
            }
            None => None,
        }
    }

    fn is_denied_anywhere(&self, agent: &str, drive: &str, now: Instant) -> bool {
        self.seen.iter().any(|((a, d, _), at)| {
            a == agent && d == drive && now.saturating_duration_since(*at) < DENIED_TTL
        })
    }

    fn clear(&mut self) {
        self.seen.clear();
    }
}

#[cfg(test)]
mod denied_tests {
    use super::*;

    #[test]
    fn timings_go_only_to_a_server_that_asks() {
        let caps = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        assert!(wants_client_telemetry(&caps(&["keepalive", "client-telemetry"])));
        assert!(!wants_client_telemetry(&caps(&["keepalive"])));
        assert_eq!(SyncSession::default().client_telemetry_server(), None);
    }

    #[test]
    fn detects_refusals() {
        assert!(is_access_denied("Status: 401 Unauthorized, not publicly readable"));
        assert!(!is_access_denied("GET timed out"));
    }

    #[test]
    fn drive_is_tried_on_its_own_host_only() {
        let d = "https://atomicdata.dev/drive/0PXBdxdX";
        assert!(drive_belongs_to_origin(d, "https://atomicdata.dev"));
        assert!(!drive_belongs_to_origin(d, "https://staging.atomicdata.dev/"));
        assert!(drive_belongs_to_origin("did:ad:abc", "https://staging.atomicdata.dev"));
        // The same machine, under its old and its new name.
        let old = "https://node1.atomicserver.eu";
        assert!(drive_belongs_to_origin(&format!("{old}/drive/x"), "https://node1.atomic.place"));
        assert_eq!(canonical_origin(&format!("{old}/")), "https://node1.atomic.place");
    }

    #[test]
    fn refusal_is_remembered_per_agent_drive_origin_until_ttl_or_clear() {
        let mut m = DeniedDrives::default();
        let t0 = Instant::now();
        let (d, o) = ("https://atomicdata.dev/drive/x", "https://atomicdata.dev");
        assert!(m.check("me", d, o, t0).is_none());
        m.deny("me", d, o, t0);
        assert!(m.check("me", d, o, t0 + Duration::from_secs(60)).is_some());
        assert!(m.check("other", d, o, t0).is_none(), "another agent asks again");
        assert!(m.check("me", d, "https://elsewhere", t0).is_none());
        assert!(m.is_denied_anywhere("me", d, t0));
        assert!(m.check("me", d, o, t0 + DENIED_TTL + Duration::from_secs(1)).is_none());
        m.deny("me", d, o, t0);
        m.clear();
        assert!(m.check("me", d, o, t0).is_none());
    }
}
