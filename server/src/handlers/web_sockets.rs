/*!
## WebSockets

Binary-first WebSocket protocol (v2). All resource data travels as raw Loro bytes.
Every message is a binary `[tag][payload]` frame; the text verbs of earlier
protocol versions are gone.

**Canonical wire-format spec:** `docs/src/websockets.md` (published as
<https://docs.atomicdata.dev/websockets.html>). Frame encoders/decoders live
in [`atomic_lib::sync::protocol`]; the TypeScript counterparts are
`browser/lib/src/ws-v2.ts` (encoding) and `browser/lib/src/websockets.ts`
(high-level client). Update all four together when changing the protocol.
 */
use actix::{
    Actor, ActorContext, ActorFutureExt, Addr, AsyncContext, Handler, Message, Running,
    StreamHandler, WrapFuture,
};
use actix_http::ws::Item;
use actix_web::{web, HttpRequest, HttpResponse};
use actix_web_actors::ws::{self, WsResponseBuilder};
use atomic_lib::{
    agents::ForAgent, authentication::get_agent_from_auth_values_or_public,
    sync::agent_logs::SessionLogs, Db, Storelike,
};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tracing::Instrument;

use crate::{
    actor_messages::{EphemeralSource, EphemeralUpdate, SendFrame},
    appstate::AppState,
    commit_monitor::CommitMonitor,
    errors::{AtomicServerError, AtomicServerResult},
    handlers::ws_v2,
    helpers::get_auth_headers,
    telemetry::{FrameTimer, Outcome},
    vector_search::VectorSearchState,
};

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
// How long a connection can go without receiving anything from the
// client before we declare it dead. Generous on purpose — TCP RST
// already catches truly broken connections, and the renderer can
// legitimately stall PONG delivery for several seconds when the JS
// thread is saturated (parallel playwright workers, heavy WASM init).
// A tighter budget here disconnects healthy clients under load.
const CLIENT_TIMEOUT: Duration = Duration::from_secs(60);

/// Per-process counter for generating WebSocket connection identifiers.
/// Used as the `source_id` carried on `CommitOpts`/`CommitResponse` so
/// the commit monitor can suppress same-source broadcasts (no echo of
/// a client's own commit back to the connection that sent it).
/// Largest frame, and largest message reassembled from continuation frames,
/// a connection accepts.
const MAX_MESSAGE_SIZE: usize = 16 * 1024 * 1024;

static CONNECTION_COUNTER: AtomicU64 = AtomicU64::new(0);

fn new_connection_id() -> String {
    let n = CONNECTION_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}{n}", atomic_lib::sync::engine::CLIENT_SOURCE_PREFIX)
}

/// Upgrade an HTTP request to a WebSocket connection.
#[tracing::instrument(skip(appstate, stream))]
pub async fn web_socket_handler(
    req: HttpRequest,
    stream: web::Payload,
    appstate: web::Data<AppState>,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let auth_header_values = get_auth_headers(req.headers(), "ws")?;
    // A proof that has aged out opens the socket as the public agent rather
    // than refusing the upgrade: the client's own `AUTH` frame signs a fresh
    // one straight after connecting, and that frame is where a failure to
    // authenticate is reported.
    let header_key = auth_header_values
        .as_ref()
        .map(|auth| auth.public_key.clone());
    let for_agent =
        get_agent_from_auth_values_or_public(auth_header_values, &appstate.store).await?;
    let mut logs = SessionLogs::default();
    if let Some(key) = header_key {
        logs.sign_in(&for_agent, &key);
    }

    // The origin this socket was opened on, as the client sees it (scheme
    // and `Host`, honouring forwarded headers the way the rest of the server
    // does). The browser signs exactly this as `AUTH.requestedSubject`.
    let request_origin = Some(crate::context::RequestContext::new(&req, &appstate).origin);

    let scope = match for_agent {
        ForAgent::Public => Scope::Untouched,
        _ => Scope::Full,
    };

    let result = WsResponseBuilder::new(
        WebSocketConnection {
            hb: Instant::now(),
            request_origin,
            auth_nonce: atomic_lib::sync::protocol::new_challenge_nonce(),
            client_capabilities: Vec::new(),
            fragments: None,
            commit_monitor_addr: appstate.commit_monitor.clone(),
            scope,
            store: appstate.store.clone(),
            connection_id: new_connection_id(),
            vector_search_state: appstate.vector_search_state.clone(),
            index_status_broadcast: appstate.index_status_broadcast.clone(),
            write_rate_limiter: appstate.write_rate_limiter.clone(),
            write_load: appstate.write_load.clone(),
            peer_ip: crate::helpers::peer_ip(&req),
            index_status_subscribed: std::collections::HashSet::new(),
            sync_frames: Arc::default(),
            subscription_turns: SubscriptionTurns::default(),
            paced: PacedFrames::default(),
            logs,
        },
        &req,
        stream,
    )
    .protocols(&["atomicdata-ws.v2"])
    // actix-web-actors defaults `max_size` to 65 536 bytes (64 KiB). Real
    // Loro snapshots — especially for documents with editing history or
    // canvases with many strokes — routinely exceed that, and JSON/base64
    // wrapping (the text frames) adds another ~40% on top of the raw
    // bytes. A frame over the limit causes actix to drop the TCP socket
    // without sending a Close control frame, which the browser sees as a
    // CloseEvent `code=1006, wasClean=false`: an unexplained reconnect
    // every second when the client tries to ship a doc's snapshot back.
    // 16 MiB is well above realistic doc sizes (Loro's own snapshot
    // benchmarks top out in the low MBs even for multi-megabyte texts) and
    // still far below the ~4 GiB WebSocket frame ceiling, so we don't risk
    // silently truncating legitimate payloads.
    .frame_size(MAX_MESSAGE_SIZE)
    .start()
    // A request to `/ws` that is not a WebSocket upgrade (a crawler, a
    // health check, someone pasting the URL) fails the handshake. That is
    // the caller's mistake, so answer 400 rather than a 500 that Sentry
    // reports as an incident.
    .map_err(|e| AtomicServerError::bad_request(e.to_string()))?;

    Ok(result)
}

pub struct WebSocketConnection {
    hb: Instant,
    /// `scheme://host[:port]` the upgrade request arrived on; one of the two
    /// origins an `AUTH.requestedSubject` may name (the other is the
    /// configured server URL).
    request_origin: Option<String>,
    /// The nonce this connection sent in its `CHALLENGE` (0x42). An `AUTH`
    /// whose `requestedSubject` carries a fragment must carry this one, so a
    /// proof captured here cannot open a session anywhere else.
    auth_nonce: String,
    /// Capability names the client listed in a `HELLO` (0x37), if it sent
    /// one. Consulted before answering `COMMIT` with a slim `COMMIT_OK`.
    client_capabilities: Vec<String>,
    /// A message arriving in continuation frames, until its last frame:
    /// whether it is text, and the bytes so far. See `handle_fragment`.
    fragments: Option<(bool, Vec<u8>)>,
    commit_monitor_addr: Addr<CommitMonitor>,
    scope: Scope,
    store: Db,
    /// Unique-per-process identifier. Threaded through `CommitOpts` into
    /// `CommitResponse` and the emitted `DbEvent`s, so the commit monitor
    /// can suppress broadcasts back to this connection.
    connection_id: String,
    vector_search_state: VectorSearchState,
    index_status_broadcast: Arc<IndexStatusBroadcast>,
    index_status_subscribed: std::collections::HashSet<String>,
    /// Shared with the HTTP handlers: a `COMMIT` frame spends the same
    /// per-agent (or, before `AUTH`, per-peer) write token as `POST /commit`.
    write_rate_limiter: Arc<crate::rate_limit::WriteRateLimiter>,
    /// Shared in-flight commit counter; see `crate::write_load`.
    write_load: Arc<crate::write_load::WriteLoad>,
    /// Socket peer address of the upgrade request; the anonymous rate key.
    peer_ip: String,
    /// Held while a `SYNC` or `SYNC_PUSH` runs off the worker thread, so this
    /// connection's reconcile frames still run one at a time, in the order
    /// they arrived. The lock queues its waiters first come, first served.
    sync_frames: Arc<tokio::sync::Mutex<atomic_lib::sync::schema::SchemaSent>>,
    subscription_turns: SubscriptionTurns,
    /// Reconcile answers not yet handed to the socket writer. See
    /// [`PacedFrames`].
    paced: PacedFrames,
    /// The agent key logs of this session. Also who it is signed in as, together
    /// with the key that proved it: see [`Self::agent`].
    logs: SessionLogs,
}

/// The key log of an agent was extended on this node.
#[derive(Message)]
#[rtype(result = "()")]
enum LogExtended {
    Of(atomic_lib::agent_log::Key),
    /// Some of these messages were missed.
    Any,
}

/// What a connection may be used for.
enum Scope {
    /// Nothing was asked yet, so it can still become [`Scope::Replication`].
    Untouched,
    /// Everything, within the rights of its agent.
    Full,
    /// Opened with a replication proof: another server copies this one drive
    /// here for its owner, and may do nothing else as that owner. For good, also
    /// when the proof is refused. Holds the drive, and when the proof arrived.
    Replication(String, Instant),
}

/// The other server stops a copy after this long too.
const REPLICATION_LIMIT: Duration = atomic_lib::sync::replicate::TOTAL_TIMEOUT;

/// Whether a session opened with a replication proof for `drive`, this long
/// ago, may send a binary frame: only what a push of that drive takes.
fn replication_allows(drive: &str, age: Duration, bin: &[u8]) -> bool {
    use atomic_lib::identifiers::canonicalize_scheme;
    use ws_v2::tag;

    let same_drive = |other: &str| canonicalize_scheme(other) == canonicalize_scheme(drive);

    age < REPLICATION_LIMIT
        && match bin[0] {
            tag::HELLO | tag::KEEPALIVE => true,
            // Of the owner, and of who may use the drive.
            tag::AGENT_LOG => ws_v2::decode_agent_log(&bin[1..])
                .is_some_and(|(named, _)| named.is_empty() || same_drive(named)),
            // `subjects` could name resources outside the drive.
            tag::SYNC => ws_v2::decode_sync(&bin[1..])
                .is_some_and(|sync| sync.subjects.is_none() && same_drive(&sync.drive)),
            tag::SYNC_PUSH => {
                ws_v2::peek_sync_push(bin).is_some_and(|(drive, _, _)| same_drive(drive))
            }
            // Only stored when this server asked for exactly these bytes.
            tag::BLOB_RESPONSE => true,
            _ => false,
        }
}

#[derive(Message)]
#[rtype(result = "()")]
pub struct IndexStatusPush {
    pub drive: String,
    pub indexing: bool,
}

/// Fan-out for `INDEX_STATUS` websocket messages (per subscribed drive).
/// Generic over the subscriber so the bookkeeping can be tested without a
/// running socket; the server only uses the default.
pub struct IndexStatusBroadcast<A = Addr<WebSocketConnection>> {
    inner: Arc<Mutex<std::collections::HashMap<String, Vec<A>>>>,
}

impl<A: Clone + PartialEq> IndexStatusBroadcast<A> {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(std::collections::HashMap::new())),
        }
    }

    /// Subscribing the same address to the same drive twice keeps one entry.
    pub fn subscribe(&self, drive: String, addr: A) {
        let mut g = self.inner.lock().expect("index status broadcast mutex");
        let subscribers = g.entry(drive).or_default();
        if !subscribers.contains(&addr) {
            subscribers.push(addr);
        }
    }

    /// A drive left with no subscribers is dropped from the map.
    pub fn unsubscribe_drive(&self, drive: &str, addr: &A) {
        let mut g = self.inner.lock().expect("index status broadcast mutex");
        if let Some(v) = g.get_mut(drive) {
            v.retain(|a| a != addr);
            if v.is_empty() {
                g.remove(drive);
            }
        }
    }

    pub fn unsubscribe_all_for_addr(&self, addr: &A) {
        let mut g = self.inner.lock().expect("index status broadcast mutex");
        g.retain(|_, v| {
            v.retain(|a| a != addr);
            !v.is_empty()
        });
    }

    fn subscribers(&self, drive: &str) -> Vec<A> {
        let g = self.inner.lock().expect("index status broadcast mutex");
        g.get(drive).cloned().unwrap_or_default()
    }
}

impl IndexStatusBroadcast {
    pub fn notify(&self, drive: &str, indexing: bool) {
        for addr in self.subscribers(drive) {
            addr.do_send(IndexStatusPush {
                drive: drive.to_string(),
                indexing,
            });
        }
    }
}

impl Actor for WebSocketConnection {
    type Context = ws::WebsocketContext<Self>;

    fn started(&mut self, ctx: &mut Self::Context) {
        // First frame on the wire, before the client has said anything: the
        // nonce its AUTH proof can bind itself to. Clients that predate the
        // frame ignore it (every decoder in the tree drops unknown tags) and
        // authenticate on their timestamp as before.
        ctx.binary(atomic_lib::sync::protocol::encode_challenge(
            &self.auth_nonce,
        ));
        let extended = futures::stream::unfold(self.store.subscribe_agent_logs(), |mut rx| async {
            use tokio::sync::broadcast::error::RecvError;
            let message = match rx.recv().await {
                Ok(agent) => LogExtended::Of(agent),
                Err(RecvError::Lagged(_)) => LogExtended::Any,
                Err(RecvError::Closed) => return None,
            };
            Some((message, rx))
        });
        ctx.add_message_stream(extended);
        ctx.run_interval(HEARTBEAT_INTERVAL, |act, ctx| {
            if Instant::now().duration_since(act.hb) > CLIENT_TIMEOUT {
                tracing::info!("Websocket heartbeat failed, disconnecting");
                ctx.stop();

                return;
            }

            ctx.ping(b"");
        });
    }

    fn stopped(&mut self, ctx: &mut Self::Context) {
        // A client that never sent a HELLO predates v0.41.0-beta.5, older
        // still than the `DEPRECATED_CLIENT` baseline. It would not know the
        // notice either, so it is only logged.
        if self.is_authenticated() && self.client_capabilities.is_empty() {
            tracing::warn!(
                connection = %self.connection_id,
                "deprecated client: authenticated without a HELLO"
            );
        }
        // Remove ourselves from every subscription map. Without this,
        // closed connections leave stale `Addr`s in `CommitMonitor`,
        // which every subsequent fanout iterates over (do_send to a
        // stopped actor silently no-ops).
        let addr = ctx.address();
        self.commit_monitor_addr
            .do_send(crate::actor_messages::UnsubscribeAll { addr });
    }
    fn stopping(&mut self, ctx: &mut Self::Context) -> Running {
        self.index_status_broadcast
            .unsubscribe_all_for_addr(&ctx.address());
        Running::Stop
    }
}

// ---- Incoming message routing ----

impl StreamHandler<Result<ws::Message, ws::ProtocolError>> for WebSocketConnection {
    fn handle(&mut self, msg: Result<ws::Message, ws::ProtocolError>, ctx: &mut Self::Context) {
        match msg {
            Ok(ws::Message::Ping(msg)) => {
                self.hb = Instant::now();
                ctx.pong(&msg);
            }
            Ok(ws::Message::Pong(_)) => {
                self.hb = Instant::now();
            }
            Ok(ws::Message::Binary(bin)) => {
                self.handle_binary(&bin, ctx);
            }
            Ok(ws::Message::Text(text)) => {
                // Remaining text messages: Loro sync, presence, drive inventory
                self.handle_text(&text, ctx);
            }
            Ok(ws::Message::Continuation(item)) => {
                self.hb = Instant::now();
                self.handle_fragment(item, ctx);
            }
            Ok(ws::Message::Close(reason)) => {
                ctx.close(reason);
                ctx.stop();
            }
            Ok(ws::Message::Nop) => {}
            Err(e) => {
                tracing::warn!("ws {}: protocol error, closing: {e}", self.connection_id);
                ctx.close(Some(ws::CloseCode::Protocol.into()));
                ctx.stop();
            }
        }
    }
}

impl WebSocketConnection {
    /// Joins a message the client split over several frames and handles it
    /// once its last frame arrives.
    ///
    /// Chromium sends a message it reads from its data pipe as a first frame
    /// with FIN unset and continuation frames after it, so any large `COMMIT`
    /// (a drive app's entry point carries its whole module) arrives this way.
    /// actix-web-actors does not join them. This handler used to stop the
    /// actor on them, which drops the socket without a Close frame: the
    /// browser reports `1006` and goes offline mid-write.
    fn handle_fragment(&mut self, item: Item, ctx: &mut ws::WebsocketContext<Self>) {
        let (bytes, last) = match item {
            Item::FirstText(b) => {
                self.fragments = Some((true, Vec::new()));
                (b, false)
            }
            Item::FirstBinary(b) => {
                self.fragments = Some((false, Vec::new()));
                (b, false)
            }
            Item::Continue(b) => (b, false),
            Item::Last(b) => (b, true),
        };

        let Some((_, buffer)) = self.fragments.as_mut() else {
            tracing::warn!(
                "ws {}: continuation frame without a first frame, closing",
                self.connection_id
            );
            ctx.close(Some(ws::CloseCode::Protocol.into()));
            ctx.stop();
            return;
        };
        if buffer.len() + bytes.len() > MAX_MESSAGE_SIZE {
            tracing::warn!(
                "ws {}: fragmented message over {MAX_MESSAGE_SIZE} bytes, closing",
                self.connection_id
            );
            self.fragments = None;
            ctx.close(Some(ws::CloseCode::Size.into()));
            ctx.stop();
            return;
        }
        buffer.extend_from_slice(&bytes);

        if !last {
            return;
        }
        let Some((is_text, message)) = self.fragments.take() else {
            return;
        };
        if !is_text {
            self.handle_binary(&message, ctx);
            return;
        }
        match std::str::from_utf8(&message) {
            Ok(text) => self.handle_text(text, ctx),
            Err(_) => {
                tracing::warn!(
                    "ws {}: fragmented text is not UTF-8, closing",
                    self.connection_id
                );
                ctx.close(Some(ws::CloseCode::Invalid.into()));
                ctx.stop();
            }
        }
    }

    /// Whether this session has a proven identity: auth headers on the
    /// upgrade request, or an `AUTH` frame that succeeded. A session that
    /// has neither is `Public`.
    fn is_authenticated(&self) -> bool {
        !matches!(self.agent(), ForAgent::Public)
    }

    /// Who this session is signed in as.
    fn agent(&self) -> ForAgent {
        self.logs.agent()
    }

    /// Gate for frames that need an identity. Reads (`GET`, `SUB <drive>`,
    /// `SYNC`) stay open to anonymous sessions, gated per subject
    /// on `check_read` exactly like an anonymous HTTP GET — that is what
    /// lets a public drive's share link show live updates without an
    /// account. Everything that writes (`SYNC_PUSH`, `BLOB_RESPONSE`,
    /// `EPHEMERAL`, …) or that registers an
    /// identity-bearing subscription goes through here, and an anonymous
    /// session gets an `ERROR` (`AUTH_REQUIRED`, request_id 0) instead of
    /// being handled as `Public`. The socket stays open: the client can
    /// still `AUTH` and retry. See `docs/src/websockets.md`.
    fn require_auth(&self, what: &str, ctx: &mut ws::WebsocketContext<Self>) -> bool {
        if self.is_authenticated() {
            return true;
        }
        tracing::debug!("ws {}: refused {what} before AUTH", self.connection_id);
        ctx.binary(ws_v2::encode_error(
            0,
            ws_v2::error_code::AUTH_REQUIRED,
            &format!("AUTH required before {what}"),
        ));
        false
    }

    /// Whether the [`Scope`] of this connection has room for a binary frame.
    ///
    /// A replication proof sets the scope as soon as it arrives, not once it is
    /// verified: frames run side by side. For the same reason it must come
    /// first, or a subscription still being answered would go on as the owner.
    fn scope_allows(&mut self, bin: &[u8]) -> bool {
        use ws_v2::tag;

        if let Scope::Replication(drive, since) = &self.scope {
            return replication_allows(drive, since.elapsed(), bin);
        }
        if bin[0] == tag::AUTH {
            if let Some(drive) = atomic_lib::sync::engine::replication_proof_drive(&bin[1..]) {
                let untouched = matches!(self.scope, Scope::Untouched);
                if untouched {
                    self.scope = Scope::Replication(drive, Instant::now());
                }
                return untouched;
            }
        }
        if !matches!(bin[0], tag::HELLO | tag::KEEPALIVE | tag::AGENT_LOG) {
            self.scope = Scope::Full;
        }
        true
    }

    fn refuse_out_of_scope(&self, what: &str, ctx: &mut ws::WebsocketContext<Self>) {
        tracing::debug!("ws {}: {what} is out of scope", self.connection_id);
        let message = match &self.scope {
            Scope::Replication(drive, _) => format!(
                "This session can only copy {drive} here, for {} minutes: refused {what}",
                REPLICATION_LIMIT.as_secs() / 60
            ),
            _ => "A replication proof must be the first thing on a connection".into(),
        };
        ctx.binary(ws_v2::encode_error(
            0,
            ws_v2::error_code::AUTH_FAILED,
            &message,
        ));
    }

    /// Ends a session that was opened with a key which its agent has replaced
    /// since. Whoever did that may have done so because the key was stolen.
    fn key_still_counts(&self, ctx: &mut ws::WebsocketContext<Self>) -> bool {
        if self.logs.is_valid(&self.store) {
            return true;
        }
        tracing::info!("ws {}: the key was replaced, closing", self.connection_id);
        ctx.binary(ws_v2::encode_error(
            0,
            ws_v2::error_code::AUTH_FAILED,
            "This session was opened with a key that was replaced",
        ));
        ctx.close(Some(ws::CloseCode::Policy.into()));
        ctx.stop();
        false
    }

    /// Handle a binary v2 frame.
    fn handle_binary(&mut self, bin: &[u8], ctx: &mut ws::WebsocketContext<Self>) {
        if bin.is_empty() || !self.key_still_counts(ctx) {
            return;
        }
        if !self.scope_allows(bin) {
            self.refuse_out_of_scope(&format!("frame 0x{:02x}", bin[0]), ctx);
            return;
        }
        // One root span per frame worth timing; inert unless export is on.
        let timer = FrameTimer::new(|| crate::telemetry::classify_binary(bin));

        // Writes need an identity. The engine would refuse them for `Public`
        // anyway (no write right, no admission) — but "refuse" used to mean
        // a silent drop answered with `SYNC_OK`; now it is an explicit
        // `AUTH_REQUIRED` before the frame is even looked at.
        if matches!(bin[0], ws_v2::tag::SYNC_PUSH | ws_v2::tag::BLOB_RESPONSE)
            && !self.require_auth(&format!("frame 0x{:02x}", bin[0]), ctx)
        {
            timer.finish::<Vec<u8>>(Outcome::Error, &[]);
            return;
        }

        match bin[0] {
            // Before anything else that came in: the `AUTH` after it can need
            // this log.
            ws_v2::tag::AGENT_LOG => {
                let store = self.store.clone();
                let agent = self.agent();
                if let ForAgent::AgentSubject(subject) = &agent {
                    let limited = self.write_rate_limiter.check(subject.as_str(), false);
                    if let Err(limited) = limited {
                        tracing::debug!("ws {}: left out a key log: {limited}", self.connection_id);
                        return;
                    }
                }
                let payload = bin[1..].to_vec();
                let mut logs = std::mem::take(&mut self.logs);
                ctx.wait(
                    async move {
                        let go_on = logs.receive(&store, &payload, &agent, false).await;
                        (logs, go_on)
                    }
                    .into_actor(self)
                    .map(|(logs, go_on), actor, ctx| {
                        actor.logs = logs;
                        if !go_on {
                            ctx.close(Some(ws::CloseCode::Policy.into()));
                            ctx.stop();
                        }
                    }),
                );
            }

            // AUTH is engine-owned (verify + assign identity). It's the one
            // engine-delegated frame that MUTATES the session agent, so unlike
            // the read-only delegations below nothing else runs until it is
            // done: two of them side by side could leave the agent of one with
            // the key of the other. It takes one signature check, no network.
            ws_v2::tag::AUTH => {
                let store = self.store.clone();
                let before = self.agent();
                let mut agent = before.clone();
                let bin_vec = bin.to_vec();
                let mut logs = std::mem::take(&mut self.logs);
                let request_origin = self.request_origin.clone();
                let nonce = self.auth_nonce.clone();
                let replication = matches!(self.scope, Scope::Replication(..));
                let started = timer.clone();
                let span = timer.span();
                ctx.wait(
                    async move {
                        started.mark_started();
                        // The browser signs the server origin as
                        // `requestedSubject`; hold it to that, so a proof
                        // signed for another server (or an HTTP auth header
                        // for some resource URL) does not open a session
                        // here. Iroh binds the subject to the drive instead,
                        // in `peer.rs`. Two origins are acceptable, the same
                        // way the HTTP auth headers compare against the
                        // request URL: the origin this upgrade request came
                        // in on (a proxy or a test harness may reach the
                        // server under a name other than its configured
                        // URL, and the browser signs the one it used) and
                        // the configured server URL.
                        let base_domain = store.get_base_domain();
                        let accepted: Vec<&str> =
                            [request_origin.as_deref(), base_domain.as_deref()]
                                .into_iter()
                                .flatten()
                                .collect();
                        use atomic_lib::sync::engine::{AuthBinding, AuthChallenge};
                        // Whoever signed a replication proof is not on this
                        // connection and never saw its nonce.
                        let (binding, challenge) = if replication {
                            (AuthBinding::Replication(&accepted), AuthChallenge::None)
                        } else {
                            (
                                AuthBinding::Origins(&accepted),
                                AuthChallenge::Issued(&nonce),
                            )
                        };
                        let responses = atomic_lib::sync::engine::handle_auth_frame_with_log(
                            &bin_vec[1..],
                            &store,
                            &mut agent,
                            binding,
                            challenge,
                            &mut logs,
                        )
                        .await;
                        (responses, logs)
                    }
                    .instrument(span)
                    .into_actor(self)
                    .map(move |(responses, logs), actor, ctx| {
                        actor.logs = logs;
                        // It can have been replaced while this was checked.
                        if !actor.key_still_counts(ctx) {
                            return;
                        }
                        // Subscriptions were admitted under the previous
                        // identity; have the monitor re-check them against
                        // this one (see `Handler<RebindAgent>`).
                        let agent = actor.agent();
                        if before != agent {
                            actor
                                .commit_monitor_addr
                                .do_send(crate::actor_messages::RebindAgent {
                                    addr: ctx.address(),
                                    agent: agent.to_string(),
                                });
                        }
                        let responses: Vec<Vec<u8>> = responses
                            .into_iter()
                            .map(|frame| {
                                crate::telemetry::advertise_client_telemetry(
                                    frame,
                                    crate::telemetry::export_enabled(),
                                )
                            })
                            .collect();
                        timer.finish(Outcome::of_frames(&responses), &responses);
                        for response in responses {
                            ctx.binary(response);
                        }
                    }),
                );
            }

            // GET is engine-owned too (read-only: resolve subject, materialize
            // state, emit UPDATE). The engine resolves `internal:/` against the
            // node's base domain, so folding it in here also removed the drift
            // where only the server resolved it and an Iroh peer received raw
            // `internal:/` subjects. Delegated alongside the other read-only
            // frames below.
            //
            // SUB/UNSUB are engine-owned as of 2026-09: parse + `check_read`
            // live in `handle_frame_full`. This handler only registers the
            // connection with the commit monitor when the engine admits the
            // subscription. The monitor still re-checks on `Subscribe` as
            // defence in depth.
            ws_v2::tag::GET
            | ws_v2::tag::GET_MANY
            | ws_v2::tag::SYNC
            | ws_v2::tag::SYNC_PUSH
            | ws_v2::tag::BLOB_REQUEST
            | ws_v2::tag::BLOB_RESPONSE
            | ws_v2::tag::SUB
            | ws_v2::tag::UNSUB => {
                let store = self.store.clone();
                let mut agent = self.agent();
                let bin_vec = bin.to_vec();
                // Subjects in the answer follow what this client said it
                // speaks in its HELLO: a client that predates the rename
                // gets `did:ad:` back, not a scheme it cannot parse.
                let wire =
                    atomic_lib::sync::engine::WireScheme::from_caps(&self.client_capabilities)
                        .with_unsigned_removals();
                let tag = bin[0];
                let caps = self.client_capabilities.clone();
                let sync_frames = self.sync_frames.clone();
                let subscription_turn = matches!(tag, ws_v2::tag::SUB | ws_v2::tag::UNSUB)
                    .then(|| self.subscription_turns.start(&bin[1..]));
                let drive = match tag {
                    ws_v2::tag::SYNC => ws_v2::sync_drive(&bin[1..]),
                    ws_v2::tag::SYNC_PUSH => ws_v2::peek_sync_push(bin).map(|(drive, _, _)| drive),
                    _ => None,
                }
                .map(str::to_string);
                let started = timer.clone();
                let span = timer.span();
                // Instrumented inside, not around `run_frame`: off the worker
                // this future is polled on a blocking-pool thread, and the
                // engine's own spans should nest under the frame's.
                let work = move |mut sent: Option<
                    tokio::sync::OwnedMutexGuard<atomic_lib::sync::schema::SchemaSent>,
                >| {
                    async move {
                        // Everything before this (the blocking pool, the sync
                        // turn) was waiting.
                        started.mark_started();
                        // The drive this is about, if this agent may read it.
                        let mut whole = None;
                        let mut out = atomic_lib::sync::engine::handle_frame_full_for_caps(
                            &bin_vec, &store, &mut agent, wire,
                        )
                        .await;
                        // The drive's schema goes ahead of the first answer to a
                        // SYNC on this connection, also when the hashes match.
                        // It names every Property the drive uses, so only for
                        // who reads all of it; others ask for a Property once a
                        // resource they read uses it.
                        if bin_vec[0] == ws_v2::tag::SYNC
                            && out
                                .frames
                                .first()
                                .is_some_and(|frame| frame.first() != Some(&ws_v2::tag::ERROR))
                        {
                            if let (Some(sent), Some(drive)) =
                                (sent.as_mut(), ws_v2::sync_drive(&bin_vec[1..]))
                            {
                                if atomic_lib::sync::engine::agent_may_read_drive(
                                    &store, drive, &agent,
                                )
                                .await
                                {
                                    let schema = sent.offer(&store, drive, &caps).await;
                                    out.frames.splice(0..0, schema);
                                    whole = Some(drive.to_string());
                                }
                            }
                        }
                        // Also admitted for who may only read a page in it.
                        if let Some(subject) = &out.subscribe {
                            let may = atomic_lib::sync::engine::agent_may_read_drive(
                                &store, subject, &agent,
                            );
                            whole = may.await.then(|| subject.clone());
                        }
                        (out, whole)
                    }
                    .instrument(span)
                };
                ctx.spawn(run_frame(tag, sync_frames, work).into_actor(self).map(
                    move |(out, whole), actor, ctx| {
                        timer.finish(Outcome::of_frames(&out.frames), &out.frames);
                        let logs = whole.map(|drive| actor.logs.of_drive(&actor.store, &drive));
                        if let Some(logs) = logs.filter(|logs| !logs.is_empty()) {
                            actor.send_paced(logs, FrameTimer::default(), ctx);
                        }
                        if takes_sync_turn(tag) {
                            let drive = drive.unwrap_or_default();
                            let frames = actor.logs.with_logs(&actor.store, &drive, out.frames);
                            actor.send_paced(frames, timer, ctx);
                        } else {
                            for response in out.frames {
                                ctx.binary(response);
                            }
                        }
                        if subscription_turn
                            .is_some_and(|turn| !actor.subscription_turns.finish(turn))
                        {
                            return;
                        }
                        if let Some(subject) = out.subscribe {
                            actor
                                .commit_monitor_addr
                                .do_send(crate::actor_messages::Subscribe {
                                    addr: ctx.address(),
                                    subject,
                                    agent: actor.agent().to_string(),
                                    source_id: actor.connection_id.clone(),
                                    canonical_scheme: actor.client_capabilities.iter().any(|c| {
                                        c == atomic_lib::identifiers::CAP_CANONICAL_SCHEME
                                    }),
                                });
                        }
                        if let Some(subject) = out.unsubscribe {
                            actor
                                .commit_monitor_addr
                                .do_send(crate::actor_messages::Unsubscribe {
                                    addr: ctx.address(),
                                    subject,
                                });
                        }
                    },
                ));
            }

            ws_v2::tag::COMMIT => {
                let Some(decoded) = ws_v2::decode_commit(&bin[1..]) else {
                    timer.finish::<Vec<u8>>(Outcome::Error, &[]);
                    return;
                };
                let request_id = decoded.request_id;
                let limited = match &self.agent() {
                    ForAgent::Sudo => Ok(()),
                    ForAgent::AgentSubject(subject) => {
                        self.write_rate_limiter.check(&subject.to_string(), false)
                    }
                    ForAgent::Public => self.write_rate_limiter.check(&self.peer_ip, true),
                };
                if let Err(limited) = limited {
                    let refusal = ws_v2::encode_error(
                        request_id,
                        ws_v2::error_code::BUSY,
                        &limited.to_string(),
                    );
                    timer.finish(Outcome::Busy, std::slice::from_ref(&refusal));
                    ctx.binary(refusal);
                    return;
                }
                // Overloaded: refuse before any work, with a jittered delay.
                let guard = match self.write_load.try_begin() {
                    Ok(guard) => guard,
                    Err(busy) => {
                        let refusal = ws_v2::encode_error(
                            request_id,
                            ws_v2::error_code::BUSY,
                            &busy.message(),
                        );
                        timer.finish(Outcome::Busy, std::slice::from_ref(&refusal));
                        ctx.binary(refusal);
                        return;
                    }
                };
                let body = decoded.commit_json.to_string();
                let store = self.store.clone();
                let source_id = self.connection_id.clone();
                let origin = self
                    .store
                    .get_base_domain()
                    .unwrap_or_else(|| "http://localhost".to_string());
                let ack =
                    atomic_lib::sync::engine::CommitAck::negotiated(&self.client_capabilities);
                let started = timer.clone();
                let span = timer.span();
                ctx.spawn(
                    async move {
                        started.mark_started();
                        let result = crate::handlers::commit::apply_commit_json(
                            &store,
                            &origin,
                            &body,
                            Some(source_id),
                        )
                        .await;
                        // Read the hint while this commit still counts as in
                        // flight, then free the slot.
                        let pace_ms = guard.pace_ms();
                        drop(guard);
                        (request_id, result, pace_ms)
                    }
                    .instrument(span)
                    .into_actor(self)
                    .map(move |(rid, res, pace_ms), _actor, ctx| {
                        let frame = ack.frame(rid, &res, pace_ms);
                        let answer = std::slice::from_ref(&frame);
                        timer.finish(Outcome::of_frames(answer), answer);
                        ctx.binary(frame);
                    }),
                );
            }

            // Liveness probe from the browser. A browser cannot see the
            // protocol-level pings this actor sends, so it sends this and
            // expects it back; no answer within its deadline means the socket
            // is dead and it reconnects. Peer (QUIC) streams never echo it —
            // see `protocol::tag::KEEPALIVE`.
            // The echo also tells a client that everything answered before
            // it has arrived (`replicate` drains its blob requests with it),
            // so it waits behind reconcile answers still being paced out.
            ws_v2::tag::KEEPALIVE => {
                let echo = atomic_lib::sync::protocol::encode_keepalive();
                if self.paced.is_empty() {
                    ctx.binary(echo);
                } else {
                    self.send_paced(vec![echo], FrameTimer::default(), ctx);
                }
            }

            // A browser or Rust client introducing itself: display name plus
            // the capabilities it speaks. Nothing is answered (the server's
            // own list rides on AUTH_OK); the list steers what this
            // connection is sent from here on, e.g. a slim `COMMIT_OK`.
            ws_v2::tag::HELLO => {
                use atomic_lib::sync::protocol as p;
                let caps = p::decode_hello_caps(&bin[1..]);
                tracing::debug!(
                    connection = %self.connection_id,
                    ?caps,
                    "client HELLO"
                );
                if !caps.iter().any(|c| c == p::CAP_CANONICAL_SCHEME) {
                    tracing::warn!(connection = %self.connection_id, ?caps, "deprecated client");
                    ctx.binary(ws_v2::encode_error(
                        0,
                        p::error_code::DEPRECATED_CLIENT,
                        "This client predates AtomicServer v0.41.0-beta.8 and will stop working in a coming release; please update.",
                    ));
                }
                self.logs.set_capabilities(&caps);
                self.client_capabilities = caps;
            }

            // Live collaboration: an edit in progress (`DOC`), cursors
            // (`LORO`) or drive presence (`PRESENCE`). The payload itself is
            // not inspected; the commit monitor only fans it out when this
            // connection is a current subscriber of that subject (a writer,
            // for `DOC`), which is where the access check lives. The frame's
            // own `agent` field is ignored on the
            // way in: the broadcaster attributes it to the identity this
            // connection proved, and stamps that on the way out.
            ws_v2::tag::EPHEMERAL => {
                if !self.require_auth("EPHEMERAL", ctx) {
                    return;
                }
                let Some(decoded) = atomic_lib::sync::protocol::decode_ephemeral(&bin[1..]) else {
                    tracing::debug!(connection = %self.connection_id, "malformed EPHEMERAL");
                    return;
                };
                self.commit_monitor_addr.do_send(EphemeralUpdate {
                    source: EphemeralSource::Socket(ctx.address()),
                    kind: decoded.kind,
                    subject: decoded.drive.into(),
                    agent: self.agent().to_string(),
                    update: decoded.payload,
                });
            }

            _ => {
                tracing::debug!("Unhandled binary tag: 0x{:02x}", bin[0]);
            }
        }
    }

    /// Handle the remaining text messages (Loro and presence subscriptions,
    /// the drive inventory, index status).
    fn handle_text(&mut self, text: &str, ctx: &mut ws::WebsocketContext<Self>) {
        if matches!(self.scope, Scope::Replication(..)) {
            self.refuse_out_of_scope("text", ctx);
            return;
        }
        if !self.key_still_counts(ctx) {
            return;
        }
        self.scope = Scope::Full;
        let timer = FrameTimer::new(|| crate::telemetry::classify_text(text));
        if let Some(json) = text.strip_prefix("SUBSCRIBE_INDEX_STATUS ") {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(json) {
                if let Some(drive) = v.get("drive").and_then(|d| d.as_str()) {
                    // Same read gate as `SUB`: the drive must exist and this
                    // session's agent (anonymous included) may read it. A
                    // session that fails it is answered "not indexing" and is
                    // not registered, instead of with an error: the app asks
                    // for every drive it shows, also one this server does not
                    // hold, and the answer tells it nothing about the drive.
                    let drive = drive.to_string();
                    let checked = drive.clone();
                    let store = self.store.clone();
                    let agent = self.agent();
                    let started = timer.clone();
                    let span = timer.span();
                    ctx.spawn(
                        async move {
                            started.mark_started();
                            atomic_lib::sync::engine::readable_subject(&store, &checked, &agent)
                                .await
                                .map(|_| ())
                        }
                        .instrument(span)
                        .into_actor(self)
                        .map(move |res, actor, ctx| {
                            let readable = res.is_ok();
                            if readable {
                                actor
                                    .index_status_broadcast
                                    .subscribe(drive.clone(), ctx.address());
                                actor.index_status_subscribed.insert(drive.clone());
                            }
                            let indexing =
                                readable && actor.vector_search_state.is_drive_indexing(&drive);
                            let payload =
                                serde_json::json!({ "drive": drive, "indexing": indexing });
                            if let Ok(s) = serde_json::to_string(&payload) {
                                let answer = format!("INDEX_STATUS {s}");
                                timer.finish(Outcome::Ok, &[answer.as_bytes()]);
                                ctx.text(answer);
                            }
                        }),
                    );
                }
            }
        } else if let Some(json) = text.strip_prefix("UNSUBSCRIBE_INDEX_STATUS ") {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(json) {
                if let Some(drive) = v.get("drive").and_then(|d| d.as_str()) {
                    self.index_status_broadcast
                        .unsubscribe_drive(drive, &ctx.address());
                    self.index_status_subscribed.remove(drive);
                }
            }
        } else if let Some(json) = text.strip_prefix("LORO_SYNC_SUBSCRIBE ") {
            if !self.require_auth("LORO_SYNC_SUBSCRIBE", ctx) {
                return;
            }
            if let Ok(msg) =
                serde_json::from_str::<crate::actor_messages::LoroSubscriptionJSON>(json)
            {
                self.commit_monitor_addr
                    .do_send(crate::actor_messages::SubscribeLoroSync {
                        addr: ctx.address(),
                        subject: msg.subject,
                        agent: self.agent().to_string(),
                    });
            }
        } else if let Some(json) = text.strip_prefix("LORO_SYNC_UNSUBSCRIBE ") {
            if let Ok(msg) =
                serde_json::from_str::<crate::actor_messages::LoroSubscriptionJSON>(json)
            {
                self.commit_monitor_addr
                    .do_send(crate::actor_messages::UnsubscribeLoroSync {
                        addr: ctx.address(),
                        subject: msg.subject,
                    });
            }
        } else if let Some(json) = text.strip_prefix("PRESENCE_SUBSCRIBE ") {
            // Drive-scoped ephemeral presence (issue #1229). Reuses the
            // Loro subscription JSON shape: `{"subject": "<drive>"}`.
            if !self.require_auth("PRESENCE_SUBSCRIBE", ctx) {
                return;
            }
            if let Ok(msg) =
                serde_json::from_str::<crate::actor_messages::LoroSubscriptionJSON>(json)
            {
                self.commit_monitor_addr
                    .do_send(crate::actor_messages::SubscribePresence {
                        addr: ctx.address(),
                        drive: msg.subject,
                        agent: self.agent().to_string(),
                    });
            }
        } else if let Some(json) = text.strip_prefix("PRESENCE_UNSUBSCRIBE ") {
            if let Ok(msg) =
                serde_json::from_str::<crate::actor_messages::LoroSubscriptionJSON>(json)
            {
                self.commit_monitor_addr
                    .do_send(crate::actor_messages::UnsubscribePresence {
                        addr: ctx.address(),
                        drive: msg.subject,
                    });
            }
        } else if let Some(json) = text.strip_prefix("RBSR_FP ") {
            // Range fingerprints are no longer computed (RBSR was removed
            // 2026-09: it rebuilt the whole drive inventory on every round
            // trip, so it cost more than the full `SYNC` it tried to avoid).
            // Clients from before that still send this after `SYNC_RESEND`.
            // Answer at once without `fps`: their descent then fails on the
            // first range and they send the full version-vector `SYNC`, as
            // they do on any RBSR failure, instead of waiting out their 10s
            // query timeout. Nothing is read, so nothing needs gating.
            let drive = serde_json::from_str::<serde_json::Value>(json)
                .ok()
                .and_then(|v| v.get("drive").and_then(|d| d.as_str()).map(String::from))
                .unwrap_or_default();
            ctx.text(format!(
                "RBSR_FP {}",
                serde_json::json!({ "drive": drive, "unsupported": true })
            ));
        } else if let Some(json) = text.strip_prefix("RBSR_ITEMS ") {
            // The drive inventory: every subject in `[lo, hi)` this session's
            // agent may read, with its version vector. Once one step of the
            // RBSR descent, now used on its own (`makeDriveLocal` checks the
            // browser holds everything the server has before going local).
            if let Ok(req) = serde_json::from_str::<RbsrItemsRequest>(json) {
                let store = self.store.clone();
                let agent = self.agent();
                let wire =
                    atomic_lib::sync::engine::WireScheme::from_caps(&self.client_capabilities);
                let started = timer.clone();
                let span = timer.span();
                ctx.spawn(
                    async move {
                        started.mark_started();
                        let items = atomic_lib::sync::engine::drive_items_for_wire(
                            &store, &req.drive, &agent, wire,
                        )
                        .await;
                        items
                            .map(|items| {
                                let hi = req.hi.as_deref();
                                let out: Vec<(String, Vec<(String, i32)>)> = items
                                    .into_iter()
                                    .filter(|(s, _)| {
                                        s.as_str() >= req.lo.as_str()
                                            && hi.map(|h| s.as_str() < h).unwrap_or(true)
                                    })
                                    .map(|(s, vv)| (s, vv.into_iter().collect()))
                                    .collect();
                                serde_json::json!({ "drive": req.drive, "items": out }).to_string()
                            })
                            .map_err(|reason| (req.drive.clone(), reason))
                    }
                    .instrument(span)
                    .into_actor(self)
                    .map(move |resp, _actor, ctx| match resp {
                        Ok(resp) => {
                            let answer = format!("RBSR_ITEMS {resp}");
                            timer.finish(Outcome::Ok, &[answer.as_bytes()]);
                            ctx.text(answer);
                        }
                        Err((drive, reason)) => {
                            let refusal = ws_v2::encode_error(
                                0,
                                ws_v2::error_code::UNAUTHORIZED_READ,
                                &format!("RBSR_ITEMS refused for {drive}: {reason}"),
                            );
                            timer.finish(Outcome::Error, std::slice::from_ref(&refusal));
                            ctx.binary(refusal);
                        }
                    }),
                );
            }
        } else {
            tracing::debug!("Unknown text message: {}", &text[..text.len().min(50)]);
        }
    }
}

#[derive(serde::Deserialize)]
struct RbsrItemsRequest {
    drive: String,
    lo: String,
    hi: Option<String>,
}

impl WebSocketConnection {
    /// Write reconcile answers in order, a turn of the socket writer at a
    /// time, so that answers to other frames (a `GET`, a query) can go out in
    /// between. A drive pull is many megabytes; written at once, everything
    /// sent after it waited until the whole pull had reached the client.
    fn send_paced(
        &mut self,
        frames: Vec<Vec<u8>>,
        timer: FrameTimer,
        ctx: &mut ws::WebsocketContext<Self>,
    ) {
        self.paced.push(frames, timer);
        if !self.paced.waiting {
            self.release_paced(ctx);
        }
    }

    fn release_paced(&mut self, ctx: &mut ws::WebsocketContext<Self>) {
        let turn = self.paced.take_turn();
        for frame in turn.frames {
            ctx.binary(frame);
        }
        for timer in turn.done {
            timer.sent();
        }
        self.paced.waiting = turn.more;
        if turn.more {
            ctx.spawn(
                WriterTurns(PACED_WAIT_TURNS)
                    .into_actor(self)
                    .map(|(), actor, ctx| actor.release_paced(ctx)),
            );
        }
    }
}

/// How many bytes of queued reconcile answers one writer turn takes. At
/// least one frame always goes, however large.
const PACED_TURN_BYTES: usize = 64 * 1024;

/// Writer turns to wait between two releases. The first poll of the waiting
/// future is in the same turn as the release that spawned it, so 2 lets one
/// whole turn pass in which only other answers are written.
const PACED_WAIT_TURNS: u8 = 2;

/// Reconcile (`SYNC`, `SYNC_PUSH`) answers waiting for the socket writer,
/// oldest first, each batch with the timer of the frame that produced it.
///
/// The frames are moved in and out, never copied, so a pull is in memory once,
/// as it was when it was written at once.
#[derive(Default)]
struct PacedFrames {
    queue: std::collections::VecDeque<(Vec<u8>, Option<FrameTimer>)>,
    /// A release is scheduled; new frames join the queue behind it.
    waiting: bool,
}

/// What one writer turn sends.
struct PacedTurn {
    frames: Vec<Vec<u8>>,
    /// Timers whose last frame is in `frames`.
    done: Vec<FrameTimer>,
    /// Frames remain for a later turn.
    more: bool,
}

impl PacedFrames {
    fn is_empty(&self) -> bool {
        self.queue.is_empty()
    }

    /// Queue `frames`; `timer` is told when the last of them is written.
    fn push(&mut self, frames: Vec<Vec<u8>>, timer: FrameTimer) {
        let last = frames.len().saturating_sub(1);
        let mut timer = Some(timer);
        for (i, frame) in frames.into_iter().enumerate() {
            let done = if i == last { timer.take() } else { None };
            self.queue.push_back((frame, done));
        }
    }

    /// The next frames, up to [`PACED_TURN_BYTES`] and at least one.
    fn take_turn(&mut self) -> PacedTurn {
        let mut turn = PacedTurn {
            frames: Vec::new(),
            done: Vec::new(),
            more: false,
        };
        let mut bytes = 0;
        while let Some((frame, _)) = self.queue.front() {
            if !turn.frames.is_empty() && bytes + frame.len() > PACED_TURN_BYTES {
                break;
            }
            let (frame, timer) = self.queue.pop_front().expect("front was Some");
            bytes += frame.len();
            turn.frames.push(frame);
            turn.done.extend(timer);
        }
        turn.more = !self.queue.is_empty();
        turn
    }
}

/// Ready after it was polled `n` times without being ready, waking its task
/// each time.
///
/// A WebSocket actor runs only when actix-web-actors polls the response body
/// for its next chunk, and the HTTP dispatcher does that only while its write
/// buffer has room (`h1_write_buffer_size`, or a large chunk it writes
/// directly has gone out). So each poll of this future is a turn of the
/// writer: a frame released after it went into a socket that had taken the
/// frame before it, and whatever was answered meanwhile went first.
struct WriterTurns(u8);

impl std::future::Future for WriterTurns {
    type Output = ();

    fn poll(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<()> {
        if self.0 == 0 {
            return std::task::Poll::Ready(());
        }
        self.0 -= 1;
        cx.waker().wake_by_ref();
        std::task::Poll::Pending
    }
}

// ---- Outgoing message handlers (Actor → WebSocket) ----

impl Handler<SendFrame> for WebSocketConnection {
    type Result = ();

    /// `CommitMonitor` encodes once per broadcast. `Bytes::from_owner`
    /// lets Actix share the frame without copying it per connection.
    fn handle(&mut self, msg: SendFrame, ctx: &mut ws::WebsocketContext<Self>) {
        ctx.binary(actix_web::web::Bytes::from_owner(msg.frame));
    }
}

impl Handler<LogExtended> for WebSocketConnection {
    type Result = ();

    fn handle(&mut self, msg: LogExtended, ctx: &mut ws::WebsocketContext<Self>) {
        if !self.key_still_counts(ctx) {
            return;
        }
        let logs = match msg {
            LogExtended::Of(agent) => Vec::from_iter(self.logs.extended(&self.store, &agent)),
            LogExtended::Any => self.logs.all_extended(&self.store),
        };
        for log in logs {
            ctx.binary(log);
        }
    }
}

impl Handler<IndexStatusPush> for WebSocketConnection {
    type Result = ();

    fn handle(&mut self, msg: IndexStatusPush, ctx: &mut ws::WebsocketContext<Self>) {
        let payload = serde_json::json!({
            "drive": msg.drive,
            "indexing": msg.indexing,
        });
        if let Ok(s) = serde_json::to_string(&payload) {
            ctx.text(format!("INDEX_STATUS {}", s));
        }
    }
}

/// Run `fut` on the blocking pool, so the worker thread that owns this
/// connection keeps answering its other frames meanwhile. Tasks it spawns and
/// timers it sets still belong to the worker's runtime.
/// Frames whose work may hold a thread for seconds without yielding, and so
/// run on the blocking pool instead of on the actix worker.
///
/// A drive reconcile walks every resource in the drive, and a GET of a
/// collection (`/commits` sorts every commit on the server, 13 s on
/// atomicdata.dev) or a query materializes its whole member list. Run on the
/// worker, every other GET and query on this socket, and on the other
/// connections this worker serves, waited behind it. The client gives up on a
/// request after 10 s, so one page with `/commits` in it showed "Could not
/// reach the server" for every row and an empty sidebar.
fn runs_off_worker(tag: u8) -> bool {
    matches!(
        tag,
        ws_v2::tag::SYNC
            | ws_v2::tag::SYNC_PUSH
            | ws_v2::tag::GET
            | ws_v2::tag::GET_MANY
            | ws_v2::tag::SUB
    )
}

/// Only a drive reconcile takes the connection's turn: its frames must run
/// one at a time, in order, and the schema it sends is tracked per connection.
/// A read never needs it, and must not wait behind another one.
fn takes_sync_turn(tag: u8) -> bool {
    matches!(tag, ws_v2::tag::SYNC | ws_v2::tag::SYNC_PUSH)
}

/// Which `SUB` or `UNSUB` of a subject came last, while any is being answered.
/// A `SUB` can take a drive walk, so the `UNSUB` that follows it may finish
/// first; the late `SUB` must then not register.
#[derive(Default)]
struct SubscriptionTurns {
    count: u64,
    last: std::collections::HashMap<Vec<u8>, u64>,
}

impl SubscriptionTurns {
    fn start(&mut self, subject: &[u8]) -> (Vec<u8>, u64) {
        self.count += 1;
        self.last.insert(subject.to_vec(), self.count);
        (subject.to_vec(), self.count)
    }

    /// Whether this was still the last one for its subject.
    fn finish(&mut self, (subject, turn): (Vec<u8>, u64)) -> bool {
        let is_last = self.last.get(&subject) == Some(&turn);
        if is_last {
            self.last.remove(&subject);
        }
        is_last
    }
}

/// What the engine says to a frame, and the drive that it is about when the
/// agent may read that drive itself.
type Answer = (atomic_lib::sync::engine::HandleOutput, Option<String>);

/// Runs one engine-delegated frame: off the worker when [`runs_off_worker`],
/// holding the connection's sync turn only when [`takes_sync_turn`].
async fn run_frame<W, F>(
    tag: u8,
    sync_frames: Arc<tokio::sync::Mutex<atomic_lib::sync::schema::SchemaSent>>,
    work: W,
) -> Answer
where
    W: FnOnce(Option<tokio::sync::OwnedMutexGuard<atomic_lib::sync::schema::SchemaSent>>) -> F,
    F: std::future::Future<Output = Answer> + Send + 'static,
{
    if !runs_off_worker(tag) {
        return work(None).await;
    }
    let turn = if takes_sync_turn(tag) {
        Some(sync_frames.lock_owned().await)
    } else {
        None
    };
    run_off_worker(work(turn)).await
}

async fn run_off_worker<F>(fut: F) -> Answer
where
    F: std::future::Future<Output = Answer> + Send + 'static,
{
    let handle = tokio::runtime::Handle::current();
    match actix_web::rt::task::spawn_blocking(move || handle.block_on(fut)).await {
        Ok(out) => out,
        Err(e) => {
            tracing::error!("Off-worker frame task failed: {e}");
            let out = atomic_lib::sync::engine::HandleOutput {
                frames: vec![ws_v2::encode_error(
                    0,
                    ws_v2::error_code::UNKNOWN,
                    "Request failed on the server",
                )],
                ..Default::default()
            };
            (out, None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_replication_session_ends() {
        let drive = "atomic:drive";
        for frame in [
            ws_v2::encode_sync_probe(drive, ""),
            ws_v2::encode_sync_push(drive, &[], true),
            ws_v2::encode_blob_response(&[0; 32], b"x"),
            ws_v2::encode_keepalive(),
        ] {
            let last_moment = REPLICATION_LIMIT - Duration::from_secs(1);
            assert!(replication_allows(drive, last_moment, &frame));
            assert!(!replication_allows(drive, REPLICATION_LIMIT, &frame));
        }
    }

    #[test]
    fn reads_do_not_hold_the_worker() {
        // A slow GET (a large collection) must not stall the other GETs on
        // the socket: those time out in the client after 10 s.
        assert!(runs_off_worker(ws_v2::tag::GET));
        assert!(runs_off_worker(ws_v2::tag::GET_MANY));
        assert!(runs_off_worker(ws_v2::tag::SYNC));
        assert!(runs_off_worker(ws_v2::tag::SYNC_PUSH));
        // A SUB on a drive with an unreadable root walks that drive.
        assert!(runs_off_worker(ws_v2::tag::SUB));
        assert!(!runs_off_worker(ws_v2::tag::UNSUB));
    }

    #[test]
    fn a_late_sub_does_not_undo_the_unsub_after_it() {
        let mut turns = SubscriptionTurns::default();
        let sub = turns.start(b"drive");
        let unsub = turns.start(b"drive");
        let other = turns.start(b"other");
        assert!(turns.finish(unsub));
        assert!(!turns.finish(sub));
        assert!(turns.finish(other));
        assert!(turns.last.is_empty());
    }

    /// A drive pull goes out a turn at a time, in order, each frame moved
    /// rather than copied; a batch's timer is done with its last frame.
    #[test]
    fn paced_frames_keep_their_order_a_turn_at_a_time() {
        let mut paced = PacedFrames::default();
        let big = vec![0x33; PACED_TURN_BYTES + 1];
        paced.push(
            vec![vec![0x32], big.clone(), vec![0x33; 10]],
            FrameTimer::default(),
        );
        paced.push(vec![vec![0x31]], FrameTimer::default());

        // The diff alone would fit, but the big chunk does not fit beside it.
        let first = paced.take_turn();
        assert_eq!(first.frames, vec![vec![0x32]]);
        assert!(first.done.is_empty() && first.more);
        // An oversized frame still goes, alone.
        let second = paced.take_turn();
        assert_eq!(second.frames, vec![big]);
        assert!(second.done.is_empty() && second.more);
        // Small frames share a turn, across batches; both timers are done.
        let third = paced.take_turn();
        assert_eq!(third.frames, vec![vec![0x33; 10], vec![0x31]]);
        assert_eq!(third.done.len(), 2);
        assert!(!third.more);
        assert!(paced.is_empty());
    }

    /// The release after a turn waits for the writer's next turns.
    #[test]
    fn writer_turns_is_ready_on_the_turn_after_the_next() {
        use std::future::Future;
        let waker = std::task::Waker::noop();
        let mut cx = std::task::Context::from_waker(waker);
        let mut turns = std::pin::pin!(WriterTurns(PACED_WAIT_TURNS));
        assert!(turns.as_mut().poll(&mut cx).is_pending());
        assert!(turns.as_mut().poll(&mut cx).is_pending());
        assert!(turns.as_mut().poll(&mut cx).is_ready());
    }

    /// atomicdata.dev, 20 Dec 2026: every GET took the connection's sync turn
    /// once GETs ran off the worker, so a GET of `/commits` (13 s) held up
    /// every later GET and query on that socket; they answered at 23 s, after
    /// the client had given up on them at 10 s.
    #[actix_rt::test]
    async fn a_read_does_not_wait_for_the_sync_turn() {
        let sync_frames: Arc<tokio::sync::Mutex<atomic_lib::sync::schema::SchemaSent>> =
            Arc::default();
        let held = sync_frames.clone().lock_owned().await;
        let done = |_turn| async { Answer::default() };

        for tag in [ws_v2::tag::GET, ws_v2::tag::GET_MANY, ws_v2::tag::SUB] {
            let read = run_frame(tag, sync_frames.clone(), done);
            assert!(
                tokio::time::timeout(std::time::Duration::from_secs(5), read)
                    .await
                    .is_ok(),
                "frame 0x{tag:02x} waited for the sync turn"
            );
        }

        // A reconcile frame still waits for the one before it.
        let sync = run_frame(ws_v2::tag::SYNC, sync_frames.clone(), done);
        tokio::pin!(sync);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), &mut sync)
                .await
                .is_err()
        );
        drop(held);
        sync.await;
    }

    #[test]
    fn index_status_subscribe_is_idempotent_per_drive() {
        let broadcast = IndexStatusBroadcast::<u32>::new();
        broadcast.subscribe("drive".into(), 1);
        broadcast.subscribe("drive".into(), 1);
        broadcast.subscribe("drive".into(), 2);
        assert_eq!(broadcast.subscribers("drive"), vec![1, 2]);
    }

    #[test]
    fn index_status_empty_drives_are_removed() {
        let broadcast = IndexStatusBroadcast::<u32>::new();
        broadcast.subscribe("a".into(), 1);
        broadcast.subscribe("a".into(), 2);
        broadcast.subscribe("b".into(), 1);

        broadcast.unsubscribe_drive("a", &1);
        assert_eq!(broadcast.subscribers("a"), vec![2]);
        broadcast.unsubscribe_drive("a", &2);
        assert!(!broadcast.inner.lock().unwrap().contains_key("a"));

        broadcast.unsubscribe_all_for_addr(&1);
        assert!(broadcast.inner.lock().unwrap().is_empty());
    }
}
