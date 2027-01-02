//! Iroh peer-to-peer transport for the v2 binary protocol.
//!
//! Any device running atomic-lib with the `iroh` feature becomes a peer node.
//! Peers connect via NodeID — no port forwarding, DNS, or TLS needed.
//!
//! Addressing (relay URL, direct addresses) is handled by Iroh's n0 address
//! lookup (`presets::N0`) and mDNS on the local network.
//! Peer discovery (agent → NodeID) is handled by pkarr in `discovery.rs`.
//!
//! Wire format is the same v2 protocol used over WebSocket; see
//! `docs/src/websockets.md` (canonical spec) and [`super::protocol`] for
//! tags / encoders. The one extension peer streams add on top of the
//! browser-WS subset is the `HELLO (0x37)` device-name handshake sent
//! immediately after `AUTH_OK` — see `encode_hello` / `decode_hello` in
//! [`super::protocol`].

use crate::{agents::ForAgent, host::drive_sync, Db, Storelike};
use iroh::{protocol::Router, Endpoint, EndpointId as NodeId, Watcher};
use std::sync::atomic::Ordering;
use std::sync::OnceLock;
use tokio::io::AsyncReadExt;

/// Map Iroh I/O errors to AtomicError.
fn io_err(e: impl std::fmt::Display) -> crate::errors::AtomicError {
    format!("Iroh I/O error: {e}").into()
}

/// ALPN protocol identifier for Atomic Data over Iroh.
pub(crate) const ATOMIC_ALPN: &[u8] = b"atomic/1";

/// Canonical 64-char lowercase hex NodeID for map keys and UI matching.
pub fn normalize_node_id(id: &str) -> String {
    let mut s = id.trim().to_string();
    if let Some(rest) = crate::identifiers::node_id(&s) {
        s = rest.split(':').next().unwrap_or(rest).to_string();
    } else if let Some(rest) = s.strip_prefix("iroh:") {
        s = rest.to_string();
    }
    s.to_lowercase()
}

/// Global NodeID, set once on startup.
static NODE_ID: OnceLock<String> = OnceLock::new();

/// Resolve the device name this node announces in `HELLO` frames.
///
/// Order of precedence:
///  1. Whatever is persisted via [`set_device_name`] (flutter app UI, server
///     `--device-name` / `ATOMIC_DEVICE_NAME` written at startup).
///  2. The OS hostname (`gethostname()`).
///  3. The literal `"Unknown"`.
///
/// Truncates to [`crate::sync::protocol::HELLO_MAX_CHARS`] scalar values
/// so a misconfigured peer can't drive the on-wire length cap into reject.
pub fn effective_device_name(store: &Db) -> String {
    let from_db = get_device_name(store);
    let raw = if !from_db.trim().is_empty() {
        from_db
    } else {
        hostname::get()
            .ok()
            .and_then(|os| os.into_string().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Unknown".to_string())
    };
    let max = super::protocol::HELLO_MAX_CHARS;
    if raw.chars().count() > max {
        raw.chars().take(max).collect()
    } else {
        raw
    }
}

/// Returns the Iroh NodeID if the peer node is running.
pub fn get_node_id() -> Option<&'static str> {
    NODE_ID.get().map(|s| s.as_str())
}

const DEVICE_NAME_KEY: &[u8] = b"_device_name";

/// Get the persisted device name.
pub fn get_device_name(store: &Db) -> String {
    store
        .kv
        .get(crate::db::trees::Tree::PluginMeta, DEVICE_NAME_KEY)
        .ok()
        .flatten()
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_default()
}

/// Set the device name (persisted in DB).
pub fn set_device_name(store: &Db, name: &str) {
    let _ = store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        DEVICE_NAME_KEY,
        name.as_bytes(),
    );
}

// The endpoint is process-wide. Remember background startup even before
// the auto-connect task subscribes. Hosts without a lifecycle stay active.
static AUTO_CONNECT: LazyLock<tokio::sync::watch::Sender<bool>> =
    LazyLock::new(|| tokio::sync::watch::channel(true).0);

/// Pause proactive dials only. Incoming connections, explicit sync and
/// established streams must still work while the app is in the background.
pub fn set_auto_connect_enabled(enabled: bool) {
    // Duplicate lifecycle notifications must not bypass the retry delay.
    AUTO_CONNECT.send_if_modified(|active| {
        let changed = *active != enabled;
        *active = enabled;
        changed
    });
}

static NETWORK_CHANGED: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// The device may be on another network than before. Android tells only the
/// Java side of an app about this, so there the app has to pass it on; without
/// it the endpoint keeps announcing addresses that no longer reach it. Harmless
/// when nothing changed.
pub fn network_changed() {
    NETWORK_CHANGED.notify_one();
}

/// Start the Iroh peer node. Returns the NodeID and a Router that must be kept alive.
///
/// The NodeID is persistent — derived from a secret key stored in the DB.
/// Waits for the relay connection to be established before returning,
/// so that other peers can discover and connect to us immediately.
/// After [`stop`] it opens a new endpoint under the same NodeID.
///
/// An error after [`start_with_endpoint`]: this process then has the NodeID of
/// the app's endpoint. An app with an Iroh endpoint of its own calls only that
/// one.
///
/// For a server: its NodeID goes wherever its store goes. An app on somebody's
/// own computer calls [`start_on`].
pub async fn start(store: Db) -> anyhow::Result<(NodeId, Router)> {
    start_on(store, None).await
}

/// [`start`] on the computer `machine` ([`super::machine::fingerprint`]): a
/// store that was copied from another computer gets a NodeID of its own. With
/// `None` the NodeID always stays.
pub async fn start_on(
    store: Db,
    machine: Option<super::machine::Fingerprint>,
) -> anyhow::Result<(NodeId, Router)> {
    let (node_id, router, connect) = open(store, machine).await?;
    // Spawned, so a caller that gives up waiting does not lose the dialer.
    let _ = tokio::spawn(connect).await;
    Ok((node_id, router))
}

/// [`start_on`] that returns as soon as the endpoint is open and accepts
/// connections. The relay follows in the background: finding the nearest one
/// takes seconds, and offline it takes the full ten, while a server has
/// clients on its own computer waiting for it.
pub async fn start_in_background(
    store: Db,
    machine: Option<super::machine::Fingerprint>,
) -> anyhow::Result<(NodeId, Router)> {
    let (node_id, router, connect) = open(store, machine).await?;
    tokio::spawn(connect);
    Ok((node_id, router))
}

/// Opens the endpoint and accepts connections on it. The returned future waits
/// for the relay and then starts dialing known peers.
async fn open(
    store: Db,
    machine: Option<super::machine::Fingerprint>,
) -> anyhow::Result<(
    NodeId,
    Router,
    impl std::future::Future<Output = ()> + Send + 'static,
)> {
    crate::client::install_default_crypto_provider();
    let _turn = LIFECYCLE.lock().await;
    if APP_NODE.get().is_some() {
        anyhow::bail!("This process syncs over the app's own Iroh endpoint");
    }
    let secret_key =
        super::node_key::load(&store, machine, super::node_key::recently_published).await;
    // mDNS lookup is built here rather than handed to the builder, so
    // `local_directory::listen` can subscribe to what it hears.
    let mdns = iroh_mdns_address_lookup::MdnsAddressLookup::builder()
        .build(secret_key.public())
        .map_err(|e| anyhow::anyhow!("mDNS address lookup: {e}"))?;
    let endpoint: Endpoint = Endpoint::builder(iroh::endpoint::presets::N0)
        .secret_key(secret_key)
        // n0 discovery (relay + pkarr) reaches devices across networks, but two
        // devices on the same Wi-Fi should not have to round-trip through a
        // relay and hope hole-punching succeeds — which is exactly what fails on
        // restrictive/mobile networks (a tablet dialing a phone by the QR's node
        // id timed out). Local mDNS discovery lets same-LAN peers find and dial
        // each other directly.
        .address_lookup(mdns.clone())
        .bind()
        .await?;

    let node_id = endpoint.id();
    NODE_ID.set(node_id.to_string()).ok();
    // Offline discovery of the devices that hold a drive: listen to the tags
    // other devices advertise on the local network, and advertise ours.
    super::local_directory::listen(&mdns);
    super::local_directory::advertise_on(&endpoint, &super::local_directory::advertised_drives());

    let relay = endpoint.home_relay_status();

    let bg_store = store.clone();
    let router = Router::builder(endpoint.clone())
        .accept(
            super::app_stream::APP_ALPN,
            super::app_stream::AppHandler {
                store: store.clone(),
                my_node_id: node_id.to_string(),
            },
        )
        .accept(
            ATOMIC_ALPN,
            AtomicHandler {
                store,
                my_node_id: node_id.to_string(),
            },
        )
        .spawn();

    // Keep router alive globally — dropping it stops incoming connections
    running().get_or_insert_with(|| Running {
        endpoint,
        host: Host::Own(router.clone()),
    });

    // The loops below outlive the endpoint: they use whichever one runs, so a
    // start after a `stop` wakes the dialer and must not add a second set.
    let first_start = first_start_of(&bg_store);
    if first_start {
        // Watches for local changes, pushes to connected peers. Peers can
        // connect from here on, so this does not wait for the relay.
        start_live_sync(bg_store.clone());
    }

    let connect = async move {
        // Wait for relay connection so the n0 address lookup can find us
        tracing::info!("Iroh NodeID: {node_id}, waiting for relay...");
        let relay_url =
            tokio::time::timeout(std::time::Duration::from_secs(10), wait_for_relay(relay)).await;
        match relay_url {
            Ok(Some(url)) => tracing::info!("Iroh relay connected: {url}"),
            Ok(None) => tracing::warn!("Iroh relay: none (direct connections only)"),
            Err(_) => tracing::warn!("Iroh relay: timed out after 10s (connections may fail)"),
        }
        dial_known_peers(bg_store, first_start);
    };

    Ok((node_id, router, connect))
}

/// Starts the dialer, or wakes the one that an earlier start left.
fn dial_known_peers(store: Db, first_start: bool) {
    if first_start {
        spawn_dialer(store);
    } else {
        super::dial_gate::reset_unreachable_peers();
        AUTO_CONNECT.send_modify(|_| {});
    }
}

/// The loops that keep this device connected to the peers it knows.
fn spawn_dialer(auto_store: Db) {
    tokio::spawn(async {
        loop {
            NETWORK_CHANGED.notified().await;
            if let Some(endpoint) = self::endpoint() {
                endpoint.network_change().await;
            }
        }
    });

    // Auto-connect to known peers in background, retry until connected
    tokio::spawn(async move {
        let my_id = normalize_node_id(get_node_id().unwrap_or_default());

        // Brief delay so relay can register our NodeID
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;

        let mut enabled = AUTO_CONNECT.subscribe();
        let mut delay = 0;
        'round: loop {
            if delay > 0 {
                tokio::select! {
                    _ = enabled.changed() => {}
                    _ = tokio::time::sleep(std::time::Duration::from_secs(delay)) => {}
                }
            }
            if enabled.wait_for(|active| *active).await.is_err() {
                return;
            }
            if self::endpoint().is_none() {
                // Stopped. The next `start` changes the channel.
                if enabled.changed().await.is_err() {
                    return;
                }
                delay = 0;
                continue;
            }
            delay = 10;
            let Some(drive) = auto_store.get_active_drive() else {
                continue;
            };
            let peers = get_known_peers(&auto_store);
            if peers.is_empty() {
                continue;
            }

            let mut all_connected = true;
            for peer in &peers {
                // A drive switch is not consent to pair the new drive.
                if !peer.syncs_drive(&auto_store, &drive)
                    || normalize_node_id(&peer.node_id) == my_id
                {
                    continue;
                }
                let peer_key = normalize_node_id(&peer.node_id);
                if follows_live(&peer_key, &drive) {
                    continue;
                }

                // Prefer the device with the smaller NodeID to dial first (avoids
                // duplicate handshakes). The larger NodeID waits briefly, then
                // also dials if still offline — otherwise one side never connects
                // when relay discovery is flaky.
                if normalize_node_id(&my_id) > peer_key {
                    tokio::select! {
                        _ = enabled.changed() => {
                            delay = 0;
                            continue 'round;
                        }
                        _ = tokio::time::sleep(std::time::Duration::from_secs(3)) => {}
                    }
                    if follows_live(&peer_key, &drive) {
                        continue;
                    }
                }

                // Never dial a stale snapshot after a pause/resume during
                // the previous connection attempt. Re-read drive and peers.
                if enabled.has_changed().unwrap_or(true) {
                    delay = 0;
                    continue 'round;
                }
                all_connected = false;
                tracing::info!(
                    "[auto_connect] connecting to {}",
                    &peer.node_id[..peer.node_id.len().min(12)]
                );
                match sync_drive_with_peer_if_needed(&peer.node_id, &drive, &auto_store).await {
                    Ok(count) => {
                        tracing::info!(
                            "[auto_connect] synced {count} resources, live connection established"
                        );
                    }
                    Err(e) => {
                        tracing::debug!("[auto_connect] failed: {e}");
                    }
                }
            }

            delay = if all_connected { 30 } else { 5 };
        }
    });
}

/// [`start`] on an Iroh endpoint that the app already runs, so that it needs
/// only one. Register the result on the app's own [`Router`]:
///
/// ```no_run
/// # use atomic_lib::{iroh::{protocol::{ProtocolHandler, Router}, Endpoint}, Db};
/// # async fn example(
/// #     store: Db,
/// #     endpoint: Endpoint,
/// #     my_handler: impl ProtocolHandler,
/// # ) -> anyhow::Result<()> {
/// let protocols = atomic_lib::sync::peer::start_with_endpoint(store, endpoint.clone()).await?;
/// let router = protocols
///     .register(Router::builder(endpoint))
///     .accept(b"my-app/1", my_handler)
///     .spawn();
/// # Ok(())
/// # }
/// ```
///
/// Who may read and write is checked by the same code as with [`start`]. What
/// differs, because the endpoint belongs to the app:
///
/// - **Identity.** The NodeID is that of `endpoint`. The key in the store is
///   neither read nor changed. A process has one NodeID, so another one than
///   before is an error, and so is a peer that already runs.
/// - **Finding devices.** Known devices are dialed at their last known address
///   and through the address lookups of `endpoint`; none are added. Without any
///   lookup, give the address of a new device to [`add_endpoint_addr`]. The user
///   data of `endpoint` stays the app's, so this device does not announce its
///   drives on the local network, and [`super::local_directory::nearby`] finds
///   nobody, unless the app hands its own mDNS lookup to
///   [`super::local_directory::listen`].
/// - **Relay.** This does not wait for one. A dial right after the endpoint was
///   bound can fail; the reconnect loop tries again.
/// - **Stopping.** [`stop`] leaves the endpoint and the router open. Call it
///   before you close them, and before you start on another endpoint object.
///
/// The `iroh` of the app must be the same one as ours (1.7), or the types do
/// not match; [`crate::iroh`] is that one.
pub async fn start_with_endpoint(store: Db, endpoint: Endpoint) -> anyhow::Result<PeerProtocols> {
    crate::client::install_default_crypto_provider();
    let _turn = LIFECYCLE.lock().await;
    if endpoint.is_closed() {
        anyhow::bail!("This Iroh endpoint is closed");
    }
    // One that the app closed without a `stop` runs no more.
    if self::endpoint().is_some_and(|e| !e.is_closed()) {
        anyhow::bail!("Iroh sync already runs in this process, stop it first");
    }
    let node_id = endpoint.id();
    let ours = NODE_ID.get_or_init(|| node_id.to_string());
    if *ours != node_id.to_string() {
        anyhow::bail!("This process already has NodeID {ours}, this endpoint has {node_id}");
    }
    APP_NODE.set(node_id).ok();
    *running() = Some(Running {
        endpoint,
        host: Host::App {
            store: Box::new(store.clone()),
            links: Links::default(),
        },
    });
    tracing::info!("Iroh sync on the app's endpoint, NodeID: {node_id}");
    let first_start = first_start_of(&store);
    if first_start {
        start_live_sync(store.clone());
    }
    dial_known_peers(store, first_start);
    Ok(PeerProtocols { _private: () })
}

/// The protocols of the sync, for the [`Router`] of an app. Only
/// [`start_with_endpoint`] makes one.
#[derive(Debug)]
#[must_use = "without `register`, no other device can connect to this one"]
pub struct PeerProtocols {
    _private: (),
}

impl PeerProtocols {
    /// Accept the sync and the app streams ([`super::app_stream`]) on `router`,
    /// which must be for the endpoint given to [`start_with_endpoint`]: on
    /// another one every connection is refused.
    ///
    /// The registration outlasts a [`stop`]. It refuses connections until the
    /// next [`start_with_endpoint`] with this endpoint, and then serves the
    /// store given there; the new [`PeerProtocols`] need not be registered.
    pub fn register(self, router: iroh::protocol::RouterBuilder) -> iroh::protocol::RouterBuilder {
        let node = router.endpoint().id();
        router
            .accept(
                super::app_stream::APP_ALPN,
                OnAppEndpoint::AppStream { node },
            )
            .accept(ATOMIC_ALPN, OnAppEndpoint::Sync { node })
    }
}

/// Hands a connection on the app's router to the handler [`start`] registers,
/// while the sync runs. `node` is the endpoint of that router.
#[derive(Debug)]
enum OnAppEndpoint {
    Sync { node: NodeId },
    AppStream { node: NodeId },
}

impl iroh::protocol::ProtocolHandler for OnAppEndpoint {
    async fn accept(
        &self,
        connection: iroh::endpoint::Connection,
    ) -> Result<(), iroh::protocol::AcceptError> {
        let (Self::Sync { node } | Self::AppStream { node }) = self;
        let Some(store) = admit_on_app_endpoint(*node, &connection) else {
            connection.close(0u32.into(), b"stopped");
            return Ok(());
        };
        let my_node_id = node.to_string();
        match self {
            Self::Sync { .. } => AtomicHandler { store, my_node_id }.accept(connection).await,
            Self::AppStream { .. } => {
                super::app_stream::AppHandler { store, my_node_id }
                    .accept(connection)
                    .await
            }
        }
    }
}

/// The store to serve on an incoming connection, which [`stop`] then ends.
/// `None` when the sync does not run on the app's endpoint `node` now.
fn admit_on_app_endpoint(node: NodeId, connection: &iroh::endpoint::Connection) -> Option<Db> {
    match running().as_ref() {
        Some(Running {
            endpoint,
            host: Host::App { store, links },
        }) if endpoint.id() == node && links.add(connection) => Some(Db::clone(store)),
        _ => None,
    }
}

/// Every dial of this crate to another device. On the app's endpoint [`stop`]
/// must end the connection, and no new one may start after it.
pub(super) async fn connect(
    endpoint: &Endpoint,
    target: impl Into<iroh::EndpointAddr>,
    alpn: &[u8],
) -> Result<iroh::endpoint::Connection, String> {
    const STOPPED: &str = "Iroh is stopped on this device";
    let links = if is_app_endpoint(endpoint) {
        let running = running();
        let Some(Host::App { links, .. }) = running.as_ref().map(|r| &r.host) else {
            return Err(STOPPED.into());
        };
        Some(links.clone())
    } else {
        None
    };
    let connection = endpoint
        .connect(target, alpn)
        .await
        .map_err(|e| e.to_string())?;
    if links.is_some_and(|links| !links.add(&connection)) {
        connection.close(0u32.into(), b"stopped");
        return Err(STOPPED.into());
    }
    Ok(connection)
}

/// Wait until a home relay is connected, and return its url.
async fn wait_for_relay(
    mut watcher: impl Watcher<Value = Vec<iroh::endpoint::RelayStatus>>,
) -> Option<iroh::RelayUrl> {
    let connected = |relays: Vec<iroh::endpoint::RelayStatus>| {
        relays
            .into_iter()
            .find(|r| r.is_connected())
            .map(|r| r.url().clone())
    };
    // Check current value first
    if let Some(url) = connected(watcher.get()) {
        return Some(url);
    }
    // Wait for next update
    loop {
        match watcher.updated().await {
            Err(_) => return None,
            Ok(relays) => {
                if let Some(url) = connected(relays) {
                    return Some(url);
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
struct AtomicHandler {
    store: Db,
    /// This endpoint's node id: what a dialer's AUTH proof must name.
    my_node_id: String,
}

impl iroh::protocol::ProtocolHandler for AtomicHandler {
    fn accept(
        &self,
        connection: iroh::endpoint::Connection,
    ) -> impl std::future::Future<Output = Result<(), iroh::protocol::AcceptError>> + Send {
        let store = self.store.clone();
        let my_node_id = self.my_node_id.clone();
        async move {
            let remote = connection.remote_id();
            let remote_str = normalize_node_id(&remote.to_string());
            tracing::info!("[accept] incoming connection from {remote_str}");

            // Accept the first (and only) bi stream for sync + live
            let (send, recv) = match connection.accept_bi().await {
                Ok(pair) => pair,
                Err(e) => {
                    tracing::info!("[accept] connection closed from {remote}: {e}");
                    return Ok(());
                }
            };

            // Handle initial sync, then transition to live mode on the same stream
            let store_clone = store.clone();
            let remote_id = remote_str.clone();
            match handle_stream(send, recv, store_clone, remote_id, my_node_id).await {
                Ok(imported) => {
                    push_event(&remote_str, imported, "sync");
                }
                Err(e) => {
                    tracing::warn!("[accept] stream error: {e}");
                }
            }

            Ok(())
        }
    }
}

/// The endpoint of this process while it runs.
struct Running {
    endpoint: Endpoint,
    host: Host,
}

/// Whose endpoint it is.
enum Host {
    /// Ours ([`start`]). The router must be kept alive or incoming connections
    /// stop working.
    Own(Router),
    /// The app's ([`start_with_endpoint`]).
    App { store: Box<Db>, links: Links },
}

/// The NodeID of the app's endpoint, once [`start_with_endpoint`] ran.
static APP_NODE: OnceLock<NodeId> = OnceLock::new();

/// Whether `endpoint` is the app's, which also runs the app's own protocols.
pub(super) fn is_app_endpoint(endpoint: &Endpoint) -> bool {
    APP_NODE.get() == Some(&endpoint.id())
}

/// Our connections on the app's endpoint, accepted and dialed, so that [`stop`]
/// ends these and no others. Weak: a connection still closes by itself when its
/// last user drops it. `None` once they were closed.
#[derive(Clone)]
struct Links(std::sync::Arc<Mutex<Option<Vec<iroh::endpoint::WeakConnectionHandle>>>>);

impl Default for Links {
    fn default() -> Self {
        Self(std::sync::Arc::new(Mutex::new(Some(Vec::new()))))
    }
}

impl Links {
    fn open(&self) -> std::sync::MutexGuard<'_, Option<Vec<iroh::endpoint::WeakConnectionHandle>>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// False when it came too late: [`Links::close`] already ran.
    fn add(&self, connection: &iroh::endpoint::Connection) -> bool {
        let mut open = self.open();
        let Some(open) = open.as_mut() else {
            return false;
        };
        open.retain(|c| c.upgrade().is_some_and(|c| c.close_reason().is_none()));
        open.push(connection.weak_handle());
        true
    }

    fn close(&self) {
        let open = self.open().take().unwrap_or_default();
        for connection in open.iter().filter_map(|c| c.upgrade()) {
            connection.close(0u32.into(), b"stopped");
        }
    }
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

/// Held during a start or a stop: a stop that comes while the endpoint still
/// starts waits for it, instead of finding nothing to close.
static LIFECYCLE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn running() -> std::sync::MutexGuard<'static, Option<Running>> {
    RUNNING.lock().unwrap_or_else(|e| e.into_inner())
}

/// The endpoint the sync runs on, for dialing out. `None` before the start and
/// after [`stop`].
pub fn endpoint() -> Option<Endpoint> {
    running().as_ref().map(|r| r.endpoint.clone())
}

/// Close every connection and the endpoint itself, so that this device sends
/// nothing at all: no keepalives, relay pings or mDNS queries. For a phone in
/// the background whose changes travel another way. The NodeID stays, and
/// [`start`] opens a new endpoint under it.
///
/// An endpoint that came from the app ([`start_with_endpoint`]) stays open: only
/// our connections on it end, and new ones are refused.
pub async fn stop() {
    let _turn = LIFECYCLE.lock().await;
    let Some(old) = running().take() else {
        return;
    };
    if let Host::App { links, .. } = &old.host {
        links.close();
    }
    for peer in live_peer_ids() {
        remove_live_peer_any(&peer);
    }
    if let Host::Own(router) = &old.host {
        if let Err(e) = router.shutdown().await {
            tracing::warn!("Iroh did not stop cleanly: {e}");
            old.endpoint.close().await;
        }
    }
    tracing::info!("Iroh stopped");
}

/// Whether the background loops for `store` still have to be started. They
/// hold the store, so its address is not reused.
fn first_start_of(store: &Db) -> bool {
    static STARTED: Mutex<Vec<usize>> = Mutex::new(Vec::new());
    let key = std::sync::Arc::as_ptr(&store.kv).cast::<()>() as usize;
    let mut started = STARTED.lock().unwrap_or_else(|e| e.into_inner());
    let first = !started.contains(&key);
    if first {
        started.push(key);
    }
    first
}

/// Tell `endpoint` where `addr` lives (relay url, direct addresses), so a
/// later dial by bare node id needs no discovery. This was
/// `Endpoint::add_node_addr` in iroh 0.35; iroh 1.x does it with a
/// [`iroh::address_lookup::MemoryLookup`].
pub fn add_endpoint_addr(
    endpoint: &Endpoint,
    addr: iroh::EndpointAddr,
) -> crate::errors::AtomicResult<()> {
    let lookup = iroh::address_lookup::MemoryLookup::new();
    lookup.add_endpoint_info(addr);
    endpoint
        .address_lookup()
        .map_err(|e| format!("Iroh endpoint closed: {e}"))?
        .add(lookup);
    Ok(())
}

// ── Live sync (persistent connections) ──────────────────────────────────

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

/// Active outgoing send streams keyed by peer NodeID.
/// Used to push UPDATE frames to connected peers.
/// Value is `(connection generation, sender)`. The generation exists because a
/// reconnect installs a new entry under the SAME node id, and the old
/// connection's loops then tear down moments later. Keyed only by node id, that
/// teardown removed the entry the *new* connection had just installed — live
/// sync went silent while both ends still displayed "Connected", and nothing
/// recovered it until the next reconnect. Removal now only applies if the entry
/// still belongs to the connection asking to remove it.
static LIVE_PEERS: LazyLock<Mutex<HashMap<String, LivePeer>>> = LazyLock::new(Default::default);

/// The live peer map, whether or not a previous holder panicked. The map only
/// holds channel senders and connection handles, which a panic cannot leave
/// half-updated in a way that matters, so a poisoned lock is recovered rather
/// than propagated: unwrapping it here made one panic (in whichever task
/// happened to hold the lock) kill live broadcast for the rest of the process.
fn live_peers() -> std::sync::MutexGuard<'static, HashMap<String, LivePeer>> {
    LIVE_PEERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// One live peer: the write loop's channel, the generation that installed
/// it, and (dial side only) the QUIC connection kept alive for it. Dropping
/// the entry drops the connection, so a re-dial replaces the link it
/// supersedes and a removed peer releases it; before 2026-09 connections
/// were pinned in a separate append-only list for the life of the process.
struct LivePeer {
    generation: u64,
    /// The drives synced or subscribed on this link. Someone else's device
    /// gets these alone, and only what its agent may read.
    drives: std::collections::HashSet<String>,
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
    /// The peer listed `canonical-scheme`: live frames carry `atomic:`
    /// subjects. A peer that predates the rename gets `did:ad:`.
    canonical_scheme: bool,
    /// The identity this connection proved with AUTH; `ForAgent::Public` when
    /// it never did. Decides which subjects the live push may send to it. A
    /// late AUTH frame updates it (see the read loop).
    agent: ForAgent,
    /// Never read; held so the QUIC connection stays open exactly as long
    /// as the registration does.
    _connection: Option<iroh::endpoint::Connection>,
}

impl LivePeer {
    /// Whether this link takes `drive` at all; the reader's rights decide the
    /// rest. A device that proved our own agent takes every drive of the
    /// account, whichever one the link was dialled for.
    fn serves(&self, store: &Db, drive: &str) -> bool {
        self.drives.contains(drive) || is_own_agent(store, &self.agent)
    }
}

/// Monotonic id per live connection; see [`LIVE_PEERS`].
static LIVE_PEER_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// What live peers call themselves, learnt over HELLO.
///
/// In memory, not in the known-peers table: writing a name there marks a peer
/// as one to dial again forever, which an unsolicited inbound connection has
/// not earned (F9, planning/unified-sync.md). Saying who is connected right
/// now grants nothing — it ends when the connection does.
static LIVE_PEER_NAMES: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

/// Remember what a connected peer calls itself, for as long as it is connected.
pub fn set_live_peer_name(peer_id: &str, name: &str) {
    if name.is_empty() {
        return;
    }

    if let Ok(mut guard) = LIVE_PEER_NAMES.lock() {
        guard.insert(normalize_node_id(peer_id), name.to_string());
    }
}

/// What a live peer calls itself, if it said.
pub fn live_peer_name(peer_id: &str) -> Option<String> {
    LIVE_PEER_NAMES
        .lock()
        .ok()
        .and_then(|guard| guard.get(&normalize_node_id(peer_id)).cloned())
}

/// Returns the number of currently connected live peers.
pub fn live_peer_count() -> usize {
    live_peers().len()
}

/// Returns the node IDs of currently connected live peers.
pub fn live_peer_ids() -> Vec<String> {
    live_peers().keys().cloned().collect()
}

/// Live links this drive goes out on, in either identifier scheme.
pub fn live_peer_ids_for_drive(store: &Db, drive: &str) -> Vec<String> {
    let drive = crate::Subject::from(drive).pure_id();
    live_peers()
        .iter()
        .filter(|(_, peer)| peer.serves(store, &drive))
        .map(|(key, _)| key.clone())
        .collect()
}

/// Whether the link to `peer_id` was opened or subscribed for `drive`, so
/// nothing is left to reconcile. An own device without this still gets live
/// changes, but not yet what it missed earlier.
pub fn follows_live(peer_id: &str, drive: &str) -> bool {
    let drive = crate::Subject::from(drive).pure_id();
    live_peers()
        .get(&normalize_node_id(peer_id))
        .is_some_and(|peer| peer.drives.contains(&drive))
}

/// Whether `agent` is the account this device is signed in to. Holding its key
/// is what makes another device the person's own.
fn is_own_agent(store: &Db, agent: &ForAgent) -> bool {
    let ForAgent::AgentSubject(subject) = agent else {
        return false;
    };
    store
        .get_default_agent()
        .is_ok_and(|own| own.subject.pure_id() == subject.pure_id())
}

/// Live peers that are not in the known (paired) list, with the name each gave
/// over HELLO: devices that dialed us, e.g. by scanning our QR. For display
/// only. Nothing is saved, so the connection is the whole relationship.
pub fn live_unsaved_peers(store: &Db) -> Vec<(String, Option<String>)> {
    unsaved_peers(live_peer_ids(), &get_known_peers(store))
}

fn unsaved_peers(live: Vec<String>, known: &[KnownPeer]) -> Vec<(String, Option<String>)> {
    let known: std::collections::HashSet<String> = known
        .iter()
        .map(|p| normalize_node_id(&p.node_id))
        .collect();
    let mut out: Vec<(String, Option<String>)> = live
        .into_iter()
        .filter(|id| !known.contains(&normalize_node_id(id)))
        .map(|id| {
            let name = live_peer_name(&id);
            (id, name)
        })
        .collect();
    out.sort();
    out
}

type CommitWaiter =
    tokio::sync::oneshot::Sender<Result<String, crate::sync::outbox::CommitRefused>>;

/// `COMMIT`s sent over a live link and not yet answered, keyed by
/// `(peer, request id)`. The peer's read loop resolves one when the
/// matching `COMMIT_OK` or `ERROR` arrives on that link.
static COMMIT_WAITERS: LazyLock<Mutex<HashMap<(String, u16), CommitWaiter>>> =
    LazyLock::new(Default::default);

/// How long the dial side waits for the far side's verdict on each chunk of
/// its bulk-sync push before it reports the push as not confirmed. Every
/// accept side since 0.41 answers each chunk with `SYNC_OK` or `ERROR`, so
/// silence this long means something is wrong, not that the peer is old.
#[cfg(not(test))]
const PUSH_VERDICT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);
#[cfg(test)]
const PUSH_VERDICT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// How long the dial side waits for the next frame of a bulk exchange before
/// it gives up on it as incomplete.
const EXCHANGE_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

/// How long an automatic dial waits for the other device to say who it is. A
/// responder does so right behind its `AUTH_OK`; one without an agent never
/// does, and gets what anyone may read.
const AUTH_BACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// How much of a frame is read at once in a bulk exchange.
const READ_PART: usize = 256 * 1024;

/// The far side's answer to the dial side's bulk-sync push.
#[derive(Debug)]
enum PushVerdict {
    /// Every chunk was answered with `SYNC_OK`.
    Accepted,
    /// A chunk was refused (`ERROR` `SYNC_REJECTED`); the message says why.
    Refused(String),
}

struct PushVerdictWaiter {
    /// Chunks still waiting for their `SYNC_OK`.
    remaining: usize,
    tx: tokio::sync::oneshot::Sender<PushVerdict>,
}

/// Bulk-sync pushes written by the dial side and not yet answered, by peer.
/// The push is the last thing the dial side writes before the link goes
/// live, so its verdicts arrive on the live read loop, which resolves them
/// here. One per peer: a newer dial replaces the link, and its waiter the
/// older one (whose receiver then reports the push as not confirmed).
static PUSH_VERDICT_WAITERS: LazyLock<Mutex<HashMap<String, PushVerdictWaiter>>> =
    LazyLock::new(Default::default);

fn expect_push_verdict(
    peer_key: &str,
    chunks: usize,
) -> tokio::sync::oneshot::Receiver<PushVerdict> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    if let Ok(mut map) = PUSH_VERDICT_WAITERS.lock() {
        map.insert(
            normalize_node_id(peer_key),
            PushVerdictWaiter {
                remaining: chunks,
                tx,
            },
        );
    }
    rx
}

/// Count a `SYNC_OK` (`refused == None`) or a `SYNC_REJECTED` toward the
/// pending push of `peer_key`. Returns whether a push was waiting for it.
fn note_push_verdict(peer_key: &str, refused: Option<String>) -> bool {
    let Ok(mut map) = PUSH_VERDICT_WAITERS.lock() else {
        return false;
    };
    let key = normalize_node_id(peer_key);
    let Some(waiter) = map.get_mut(&key) else {
        return false;
    };
    match refused {
        Some(message) => {
            if let Some(waiter) = map.remove(&key) {
                let _ = waiter.tx.send(PushVerdict::Refused(message));
            }
        }
        None => {
            waiter.remaining = waiter.remaining.saturating_sub(1);
            if waiter.remaining == 0 {
                if let Some(waiter) = map.remove(&key) {
                    let _ = waiter.tx.send(PushVerdict::Accepted);
                }
            }
        }
    }
    true
}

/// Wait for the verdict on a push of `chunks` chunks: at most
/// [`PUSH_VERDICT_TIMEOUT`] per chunk, so a large push is not cut short.
async fn await_push_verdict(
    peer_key: &str,
    chunks: usize,
    rx: tokio::sync::oneshot::Receiver<PushVerdict>,
) -> Result<(), String> {
    let budget = PUSH_VERDICT_TIMEOUT * u32::try_from(chunks.max(1)).unwrap_or(u32::MAX);
    let outcome = tokio::time::timeout(budget, rx).await;
    if let Ok(mut map) = PUSH_VERDICT_WAITERS.lock() {
        // A timed-out waiter must not count a later verdict for another push.
        if outcome.is_err() {
            map.remove(&normalize_node_id(peer_key));
        }
    }
    match outcome {
        Ok(Ok(PushVerdict::Accepted)) => Ok(()),
        Ok(Ok(PushVerdict::Refused(message))) => Err(format!("Peer refused to sync: {message}")),
        Ok(Err(_)) => Err(
            "the push was not confirmed: the link closed or was replaced \
             before the other device answered"
                .to_string(),
        ),
        Err(_) => Err(format!(
            "the push was not confirmed: the other device did not answer within {}s",
            budget.as_secs()
        )),
    }
}

/// Request ids for live-link commits. Per process, not per drain pass, so
/// two drains over one link cannot collide.
static LIVE_COMMIT_REQUEST_ID: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(1);

fn resolve_commit_waiter(
    peer_key: &str,
    request_id: u16,
    result: Result<String, crate::sync::outbox::CommitRefused>,
) -> bool {
    let waiter = COMMIT_WAITERS
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&(normalize_node_id(peer_key), request_id)));
    match waiter {
        Some(tx) => {
            let _ = tx.send(result);
            true
        }
        None => false,
    }
}

/// The outbox transport for a live Iroh link: one signed `COMMIT` per call
/// through the peer's write loop, answered by its engine with `COMMIT_OK`
/// or `ERROR` on the same stream. This is the sending half of
/// `planning/serverless-p2p.md` P4: a device with no hub in reach delivers
/// its writes to a paired peer, which validates them like a hub would.
pub struct LivePeerCommitTransport {
    peer: String,
    generation: Option<u64>,
}

impl LivePeerCommitTransport {
    pub fn new(peer_id: &str) -> Self {
        let peer = normalize_node_id(peer_id);
        let generation = live_peers().get(&peer).map(|p| p.generation);
        Self { peer, generation }
    }

    /// Whether the peer currently has a live link.
    pub fn is_live(&self) -> bool {
        live_peers()
            .get(&self.peer)
            .is_some_and(|p| Some(p.generation) == self.generation)
    }
}

impl crate::sync::outbox::CommitTransport for LivePeerCommitTransport {
    async fn permits(
        &mut self,
        db: &Db,
        drive: &str,
        entry: &crate::sync::outbox::OutboxEntry,
    ) -> bool {
        let Some(generation) = self.generation else {
            return false;
        };
        let own = live_peers()
            .get(&self.peer)
            .is_some_and(|peer| is_own_agent(db, &peer.agent));
        if !own
            && !get_known_peers(db).iter().any(|peer| {
                normalize_node_id(&peer.node_id) == self.peer && peer.syncs_drive(db, drive)
            })
        {
            return false;
        }
        // Like live updates, check the authenticated reader, falling back
        // to the drive for a delete whose resource has already gone.
        let subject = if entry.destroy { drive } else { &entry.subject };
        readable_live_peers(db, subject)
            .await
            .contains(&(self.peer.clone(), generation))
    }

    async fn post_commit(
        &mut self,
        commit_json: &str,
    ) -> Result<String, crate::sync::outbox::CommitRefused> {
        use crate::sync::outbox::CommitRefused;
        use crate::sync::protocol::error_code;

        let transport_error = |message: String| CommitRefused {
            code: error_code::UNKNOWN,
            message,
        };
        let rid = LIVE_COMMIT_REQUEST_ID
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            .max(1);
        let (tx_wait, rx_wait) = tokio::sync::oneshot::channel();
        if let Ok(mut map) = COMMIT_WAITERS.lock() {
            map.insert((self.peer.clone(), rid), tx_wait);
        }
        let forget = || {
            if let Ok(mut map) = COMMIT_WAITERS.lock() {
                map.remove(&(self.peer.clone(), rid));
            }
        };

        let Some(tx) = live_peers()
            .get(&self.peer)
            .filter(|p| Some(p.generation) == self.generation)
            .map(|p| p.tx.clone())
        else {
            forget();
            return Err(transport_error(format!(
                "peer {} is not live",
                &self.peer[..self.peer.len().min(12)]
            )));
        };
        let frame = frame_with_len(&super::protocol::encode_commit(rid, commit_json));
        if tx.send(frame).await.is_err() {
            forget();
            return Err(transport_error(
                "live link closed before COMMIT was sent".into(),
            ));
        }

        match tokio::time::timeout(std::time::Duration::from_secs(30), rx_wait).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(transport_error(
                "live link closed while waiting for COMMIT_OK".into(),
            )),
            Err(_) => {
                forget();
                Err(transport_error(
                    "COMMIT over the live link timed out".into(),
                ))
            }
        }
    }
}

/// Drain the store's outbox to one live peer. `Err` only for a store or
/// link failure; refusals become outbox state.
pub async fn drain_outbox_to_live_peer(
    store: &Db,
    peer_id: &str,
) -> crate::errors::AtomicResult<crate::sync::outbox::DrainReport> {
    use crate::sync::outbox::Outbox;
    let mut transport = LivePeerCommitTransport::new(peer_id);
    // `permits` decides per drive whether this peer may have it.
    let drives = Outbox::pending_drives(store).await?;
    Outbox::drain_drives(store, &mut transport, drives).await
}

/// When the first entry that the link to `peer_id` may send can be sent (again).
/// `None` when nothing waits for this link.
async fn outbox_retry_delay(store: &Db, peer_id: &str) -> Option<std::time::Duration> {
    let mut transport = LivePeerCommitTransport::new(peer_id);
    crate::sync::outbox::Outbox::retry_delay_over(store, &mut transport)
        .await
        .ok()?
}

/// Deliver each drive to a live peer that takes it. A different drive's
/// link must not consume the queue or prevent trying the right one.
pub async fn drain_outbox_to_any_live_peer(store: &Db) -> Option<crate::sync::outbox::DrainReport> {
    let mut total = crate::sync::outbox::DrainReport::default();
    let mut attempted = false;
    for peer in live_peer_ids() {
        if !crate::sync::outbox::Outbox::any_pending(store) {
            break;
        }
        match drain_outbox_to_live_peer(store, &peer).await {
            Ok(report) => {
                attempted = true;
                total.sent += report.sent;
                total.blocked += report.blocked;
                total.dropped += report.dropped;
                total.deferred += report.deferred;
                total.remaining = report.remaining;
            }
            Err(e) => tracing::warn!(
                "[live] outbox drain to {} failed: {e}",
                &peer[..peer.len().min(12)]
            ),
        }
    }
    attempted.then_some(total)
}

/// Drop a live peer entry (dead write loop, closed channel, or reconnect).
///
/// `generation` is the connection doing the removing: a stale connection must
/// not evict the entry a newer one installed under the same node id.
pub fn remove_live_peer(peer_id: &str, generation: u64) {
    remove_live_peer_inner(peer_id, Some(generation), true);
}

/// Evict whatever connection is current, whoever installed it. For a deliberate
/// reconnect, where the caller means "drop the existing link" rather than "my
/// own connection ended".
fn remove_live_peer_any_quiet(peer_id: &str) {
    remove_live_peer_inner(peer_id, None, false);
}

/// Evict the current connection and tell the UI. For an explicit user action —
/// "Disconnect" / forget this peer — where the intent is to drop the link
/// whichever connection happens to hold it.
pub fn remove_live_peer_any(peer_id: &str) {
    remove_live_peer_inner(peer_id, None, true);
}

fn remove_live_peer_inner(peer_id: &str, generation: Option<u64>, notify: bool) {
    let key = normalize_node_id(peer_id);
    // Take the entry out under the lock and drop it (connection included)
    // after; the superseding-connection case is excluded, so this never
    // closes a link a newer registration is using.
    let removed = {
        let mut map = live_peers();
        let is_current = match generation {
            Some(generation) => map.get(&key).is_some_and(|p| p.generation == generation),
            None => true,
        };
        if is_current {
            map.remove(&key)
        } else {
            if map.contains_key(&key) {
                tracing::debug!(
                    "[live] stale connection for {} tried to deregister a newer one — ignored",
                    &key[..key.len().min(12)]
                );
            }
            None
        }
    };
    if let Some(peer) = removed {
        drop(peer);
        drive_sync::link_closed(&key);
        tracing::info!("[live] removed peer {}", &key[..key.len().min(12)]);
        if notify {
            push_event(&key, 0, "disconnected");
        }
    }
}

static LAST_EVENT_MS: OnceLock<std::sync::Mutex<std::collections::HashMap<(String, String), u64>>> =
    OnceLock::new();

const EVENT_DEBOUNCE_MS: u64 = 15_000;

fn last_event_ms() -> &'static std::sync::Mutex<std::collections::HashMap<(String, String), u64>> {
    LAST_EVENT_MS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Whether the current task is applying data from a remote peer (see
/// [`super::ws_apply::import_scope`]).
pub fn is_importing() -> bool {
    super::ws_apply::is_importing()
}

fn encode_live_update_wire_msg(
    subject_key: &str,
    loro_bytes: &[u8],
    wire: super::engine::WireScheme,
) -> Vec<u8> {
    let frame = super::protocol::encode_update(0, 0, &wire.subject(subject_key), None, loro_bytes);
    let len = frame.len() as u32;
    let mut msg = Vec::with_capacity(4 + frame.len());
    msg.extend_from_slice(&len.to_be_bytes());
    msg.extend_from_slice(&frame);
    msg
}

/// This device's own agent resource as a live UPDATE wire message, or `None`
/// when there's no default agent or it has no stored snapshot yet.
///
/// The agent resource (`did:ad:agent:…`) is owned by itself and sits outside
/// every drive's subtree, so drive sync — which walks the `parent` index down
/// from a drive root — never carries it. That left a freshly signed-in device
/// with a nameless stub agent and an empty `drives` list (you couldn't switch
/// back to a drive you'd just synced, because the switcher reads
/// `agent.drives`). Two same-agent devices are mutually authenticated and each
/// may write the shared agent resource (`hierarchy::check_write`: "Agents can
/// always edit themselves"), so handing it over as an ordinary UPDATE lets both
/// merge its Loro state — `name` converges last-writer-wins, `drives` unions.
fn own_agent_update_frame(store: &Db, wire: super::engine::WireScheme) -> Option<Vec<u8>> {
    let agent = store.get_default_agent().ok()?;
    let key = crate::Subject::from_raw(
        &agent.subject.to_string(),
        store.get_base_domain().as_deref(),
    )
    .pure_id();
    let snapshot = store
        .kv
        .get(crate::db::trees::Tree::LoroSnapshots, key.as_bytes())
        .ok()
        .flatten()
        .filter(|b| !b.is_empty())?;
    Some(encode_live_update_wire_msg(&key, &snapshot, wire))
}

/// The live links `subject` may be pushed to: those whose proven agent can
/// read it (`check_read`). A paired node is judged like any other: by the
/// agent it proved. The resource is resolved once; each peer is
/// judged on its own agent. Fails closed: a subject that does not resolve to a
/// resource can't be rights-checked, so nobody gets it.
///
/// Snapshots the peer list first so no lock is held across an await.
async fn readable_live_peers(
    store: &Db,
    subject: &str,
) -> std::collections::HashSet<(String, u64)> {
    let mut allowed = std::collections::HashSet::new();
    if live_peers().is_empty() {
        return allowed;
    }
    let subj = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());
    let Ok(resource) = store.get_resource(&subj).await else {
        return allowed;
    };
    let drive = super::ws_apply::owning_drive(store, &resource).await;
    let drive = crate::Subject::from(drive).pure_id();
    let candidates: Vec<_> = live_peers()
        .iter()
        .filter(|(_, peer)| peer.serves(store, &drive))
        .map(|(id, p)| (id.clone(), p.generation, p.agent.clone()))
        .collect();
    let by_id = crate::hierarchy::is_readable_by_id(resource.get_subject());
    for (id, generation, agent) in candidates {
        // Being readable for who knows the id is no reason to tell the id.
        let may_be_told = !by_id
            || super::engine::agent_may_read_drive(store, &drive, &agent).await
            || crate::hierarchy::check_granted_read(store, &resource, &agent, &Default::default())
                .await;
        if may_be_told
            && crate::hierarchy::check_read(store, &resource, &agent)
                .await
                .is_ok()
        {
            allowed.insert((id, generation));
        }
    }
    allowed
}

/// Fan an UPDATE out to live peers, except `skip_peer` — the peer an imported
/// update came from. Sending it back is what made two idle nodes trade the same
/// snapshot indefinitely.
///
/// `allowed` is the set of `(node id, generation)` links that may receive this
/// frame (see [`readable_live_peers`]). There is deliberately no "send to
/// everyone" form: every live frame carries content of some subject.
fn send_live_update_wire_msg_except(
    build: &dyn Fn(super::engine::WireScheme) -> Vec<u8>,
    skip_peer: Option<&str>,
    allowed: &std::collections::HashSet<(String, u64)>,
) {
    let mut dead_peers = Vec::new();
    let peers = live_peers();
    // One encoding per identifier scheme, built on first use: most links
    // speak the canonical scheme and the `did:ad:` copy is never made.
    let mut by_scheme: [Option<Vec<u8>>; 2] = [None, None];
    {
        for (
            peer_id,
            LivePeer {
                generation,
                tx,
                canonical_scheme,
                ..
            },
        ) in peers.iter()
        {
            if !allowed.contains(&(peer_id.clone(), *generation)) {
                continue;
            }
            if skip_peer.is_some_and(|skip| normalize_node_id(skip) == *peer_id) {
                continue;
            }
            let wire = if *canonical_scheme {
                super::engine::WireScheme::CANONICAL
            } else {
                super::engine::WireScheme::LEGACY
            };
            let msg = by_scheme[usize::from(*canonical_scheme)].get_or_insert_with(|| build(wire));

            match tx.try_send(msg.clone()) {
                Ok(_) => {}
                Err(tokio::sync::mpsc::error::TrySendError::Full(m)) => {
                    let peer = peer_id.clone();
                    let tx_retry = tx.clone();
                    tokio::spawn(async move {
                        if tx_retry.send(m).await.is_err() {
                            tracing::warn!(
                                "[live_sync] retry send failed for {}",
                                &peer[..peer.len().min(12)]
                            );
                        }
                    });
                }
                Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                    dead_peers.push((peer_id.clone(), *generation));
                }
            }
        }
    }
    drop(peers);
    for (peer_id, generation) in dead_peers {
        remove_live_peer(&peer_id, generation);
    }
}

/// Push live-collaboration state — presence, cursors, or the ops of an edit in
/// progress — to connected live peers. `kind` says which; see
/// `protocol::ephemeral_kind`.
///
/// `skip_peer` is the peer it arrived from, if this is a relay rather than a
/// local update — the same echo suppression `UPDATE` frames use, which matters
/// more here: these arrive at keystroke frequency, so a loop would saturate the
/// link far faster than resource changes ever could.
///
/// Nothing is stored and nothing is retried. If the channel is full the frame
/// is dropped, on the grounds that a stale cursor is better than a delayed
/// document — and that a dropped op costs a moment of divergence, which the
/// sender's next save repairs with a full snapshot.
///
/// `drive` names what the state is scoped to (the drive for presence, the
/// resource otherwise); only peers that may read it receive the frame. The
/// check is async, so the send happens on a spawned task: frames for one
/// subject can in principle reorder, which the above already tolerates.
pub fn broadcast_ephemeral(
    store: &Db,
    kind: u8,
    drive: &str,
    agent: &str,
    payload: &[u8],
    skip_peer: Option<&str>,
) {
    if payload.is_empty() || payload.len() > super::protocol::max_payload_for_kind(kind) {
        return;
    }

    if live_peers().is_empty() {
        return;
    }
    let store = store.clone();
    let drive = drive.to_string();
    let agent = agent.to_string();
    let payload = payload.to_vec();
    let skip_peer = skip_peer.map(str::to_string);
    tokio::spawn(async move {
        let allowed = readable_live_peers(&store, &drive).await;
        let (drive, agent, payload) = (&drive, &agent, &payload);
        // The drive and agent identifiers ride in the frame header, so they
        // follow the peer's scheme like every other subject on the link.
        send_live_update_wire_msg_except(
            &|wire| {
                let frame = super::protocol::encode_ephemeral(
                    kind,
                    &wire.subject(drive),
                    &wire.subject(agent),
                    payload,
                );
                let len = frame.len() as u32;
                let mut msg = Vec::with_capacity(4 + frame.len());
                msg.extend_from_slice(&len.to_be_bytes());
                msg.extend_from_slice(&frame);
                msg
            },
            skip_peer.as_deref(),
            &allowed,
        );
    });
}

/// Push an UPDATE frame to all connected live peers immediately (e.g. after a stroke save).
/// Only peers that may read the subject receive it.
pub fn broadcast_live_update(store: &Db, subject_key: &str, loro_bytes: &[u8]) {
    if loro_bytes.is_empty() || super::ws_apply::is_importing() || live_peers().is_empty() {
        return;
    }
    let store = store.clone();
    let subject_key = subject_key.to_string();
    let loro_bytes = loro_bytes.to_vec();
    tokio::spawn(async move {
        let allowed = readable_live_peers(&store, &subject_key).await;
        send_live_update_wire_msg_except(
            &|wire| encode_live_update_wire_msg(&subject_key, &loro_bytes, wire),
            None,
            &allowed,
        );
    });
}

/// Whole documents sent a moment ago. A change without a delta is sent as the
/// stored snapshot, and an import (a bulk pull, a Cloud Vault restore) writes
/// one document many times in a row. The first change goes out at once; of those
/// right after it only the last is worth sending.
#[derive(Default)]
struct RecentSnapshots(HashMap<String, RecentSnapshot>);

struct RecentSnapshot {
    sent: tokio::time::Instant,
    changed: tokio::time::Instant,
    /// What changed since it was sent: the peer it came from, when all of it
    /// came from that one.
    waiting: Option<Option<String>>,
}

impl RecentSnapshots {
    /// Sent again once the document was left alone this long.
    const QUIET: std::time::Duration = std::time::Duration::from_millis(300);
    /// And at least this often while it keeps changing.
    const LONGEST: std::time::Duration = std::time::Duration::from_secs(10);

    /// `subject` changed. True when it is to be sent now, false when
    /// [`Self::take_due`] will give it.
    fn changed(
        &mut self,
        subject: &str,
        from_peer: &Option<String>,
        now: tokio::time::Instant,
    ) -> bool {
        let Some(recent) = self.0.get_mut(subject) else {
            self.0.insert(
                subject.to_string(),
                RecentSnapshot {
                    sent: now,
                    changed: now,
                    waiting: None,
                },
            );
            return true;
        };
        recent.changed = now;
        recent.waiting = Some(match recent.waiting.take() {
            Some(other) if other != *from_peer => None,
            _ => from_peer.clone(),
        });
        false
    }

    fn due(recent: &RecentSnapshot) -> tokio::time::Instant {
        (recent.changed + Self::QUIET).min(recent.sent + Self::LONGEST)
    }

    /// When to call [`Self::take_due`] next.
    fn next(&self) -> Option<tokio::time::Instant> {
        self.0.values().map(Self::due).min()
    }

    /// Those to send now. What did not change since it was sent is forgotten.
    fn take_due(&mut self, now: tokio::time::Instant) -> Vec<(String, Option<String>)> {
        let mut send = Vec::new();
        self.0.retain(|subject, recent| {
            if Self::due(recent) > now {
                return true;
            }
            let Some(from_peer) = recent.waiting.take() else {
                return false;
            };
            send.push((subject.clone(), from_peer));
            recent.sent = now;
            recent.changed = now;
            true
        });
        send
    }
}

/// Send the stored snapshot of `subject_key` to the peers that may read it.
async fn send_stored_snapshot(store: &Db, subject_key: &str, from_peer: Option<&str>) {
    let bytes = store
        .kv
        .get(
            crate::db::trees::Tree::LoroSnapshots,
            subject_key.as_bytes(),
        )
        .ok()
        .flatten()
        .filter(|b| !b.is_empty());
    let Some(bytes) = bytes else { return };
    let allowed = readable_live_peers(store, subject_key).await;
    send_live_update_wire_msg_except(
        &|wire| encode_live_update_wire_msg(subject_key, &bytes, wire),
        from_peer,
        &allowed,
    );
}

/// Start the live sync system. Watches for local changes and pushes to all connected peers.
pub(crate) fn start_live_sync(store: Db) {
    // Spawn the push loop: watches db_events, pushes deltas/destroys to live peers
    tokio::spawn(async move {
        let mut rx = store.subscribe_events();
        tracing::info!("[live_sync] push loop started");
        // Changes whose events the channel dropped.
        let mut missed: Vec<crate::Subject> = Vec::new();
        let mut lag = crate::db::write_log::LagCursor::new(&store);

        let mut recent = RecentSnapshots::default();
        loop {
            // Checked before the next event too: a long import never pauses.
            for (subject, from_peer) in recent.take_due(tokio::time::Instant::now()) {
                send_stored_snapshot(&store, &subject, from_peer.as_deref()).await;
            }
            let event = if let Some(subject) = missed.pop() {
                // Sent as the current state, like any change without a delta.
                crate::DbEvent::Changed {
                    subject,
                    delta: None,
                    source_id: None,
                    is_new: false,
                    from_commit: false,
                }
            } else {
                if rx.is_empty() {
                    lag.caught_up(&store);
                }
                let received = match recent.next() {
                    Some(due) => match tokio::time::timeout_at(due, rx.recv()).await {
                        Ok(received) => received,
                        Err(_) => continue,
                    },
                    None => rx.recv().await,
                };
                match received {
                    Ok(e) => e,
                    // The channel holds 64 events and a bulk import sends
                    // hundreds. The dropped ones used to be lost to every
                    // live peer until its next full sync.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        missed = lag.missed(&store, skipped, "The live peer push");
                        continue;
                    }
                    Err(_) => {
                        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                        rx = store.subscribe_events();
                        continue;
                    }
                }
            };

            let subject_key = match &event {
                crate::DbEvent::Changed { subject, .. }
                | crate::DbEvent::Destroyed { subject, .. } => subject.pure_id(),
                _ => continue,
            };

            // Never send an update back to the peer it arrived from.
            let from_peer: Option<String> = match &event {
                crate::DbEvent::Changed { source_id, .. }
                | crate::DbEvent::Destroyed { source_id, .. } => source_id.clone(),
                _ => None,
            };

            let loro_bytes: Option<Vec<u8>> = match &event {
                crate::DbEvent::Changed {
                    delta: Some(delta), ..
                } if !delta.is_empty() => Some(delta.clone()),
                crate::DbEvent::Changed { .. } => {
                    if !live_peers().is_empty()
                        && recent.changed(&subject_key, &from_peer, tokio::time::Instant::now())
                    {
                        send_stored_snapshot(&store, &subject_key, from_peer.as_deref()).await;
                    }
                    continue;
                }
                // A destroy crosses the link as the signed commit that caused
                // it (planning/serverless-p2p.md, principle 3): the peer
                // validates signature and rights exactly as for any other
                // `COMMIT`, so a naked `DESTROY` frame is neither sent nor
                // accepted (see the read loop). A removal no commit authorises
                // — a cascade-deleted child, a local eviction — is not
                // propagated live; the peer's own apply of the parent commit
                // cascades there too.
                crate::DbEvent::Destroyed {
                    commit_json: Some(commit_json),
                    drive,
                    ..
                } => {
                    // The destroyed resource is gone, so its own rights can't
                    // be read. The drive it belonged to still is: only peers
                    // that may read that drive hear about the removal. No
                    // drive, or an unresolvable one, means nobody does.
                    let allowed = match drive {
                        Some(drive) => readable_live_peers(&store, &drive.pure_id()).await,
                        None => Default::default(),
                    };
                    let frame = super::protocol::encode_commit(0, commit_json);
                    let len = frame.len() as u32;
                    let mut msg = Vec::with_capacity(4 + frame.len());
                    msg.extend_from_slice(&len.to_be_bytes());
                    msg.extend_from_slice(&frame);
                    // Signed JSON: the same bytes whatever the peer speaks.
                    send_live_update_wire_msg_except(
                        &|_| msg.clone(),
                        from_peer.as_deref(),
                        &allowed,
                    );
                    continue;
                }
                crate::DbEvent::Destroyed {
                    commit_json: None, ..
                } => {
                    tracing::debug!(
                        "[live] not propagating unsigned removal of {}",
                        &subject_key[..subject_key.len().min(20)]
                    );
                    continue;
                }
                _ => None,
            };

            if let Some(bytes) = loro_bytes {
                // Resolved once per event, judged per peer.
                let allowed = readable_live_peers(&store, &subject_key).await;
                send_live_update_wire_msg_except(
                    &|wire| encode_live_update_wire_msg(&subject_key, &bytes, wire),
                    from_peer.as_deref(),
                    &allowed,
                );
            }
        }
    });
}

/// Per-connection cache of drive-level write verdicts for live UPDATE/DESTROY
/// frames, so a burst of writes to the same drive (e.g. live typing in one
/// document) doesn't re-walk the rights hierarchy on every single frame.
/// Scoped to one connection's lifetime — a fresh connection re-evaluates from
/// scratch, which is exactly when a changed enrollment/rights grant should
/// take effect anyway. Keyed by the drive and by whether the verdict was given
/// with owner trust: one never answers for the other.
type DriveCache = std::collections::HashMap<(String, bool), bool>;

/// Test window onto [admitted_for_drive] — the admission boundary the
/// agent-resource guard lives in — without standing up two Iroh endpoints and
/// forging a frame to reach it.
#[cfg(test)]
pub(crate) async fn admitted_for_drive_for_test(
    store: &Db,
    agent: &ForAgent,
    drive_subject: &str,
    trust_owned: bool,
    cache: &mut DriveCache,
) -> bool {
    admitted_for_drive(store, agent, drive_subject, trust_owned, cache).await
}

/// Queue `frame` on the live link to `peer_id`, as that link's own code would.
/// Lets a test send a frame no production path sends.
#[cfg(test)]
pub(crate) fn send_frame_to_live_peer_for_test(peer_id: &str, frame: &[u8]) -> bool {
    live_peers()
        .get(&normalize_node_id(peer_id))
        .is_some_and(|peer| peer.tx.try_send(frame_with_len(frame)).is_ok())
}

async fn admitted_for_drive(
    store: &Db,
    agent: &ForAgent,
    drive_subject: &str,
    trust_owned: bool,
    cache: &mut DriveCache,
) -> bool {
    let cache_key = (drive_subject.to_string(), trust_owned);
    if let Some(&verdict) = cache.get(&cache_key) {
        return verdict;
    }

    // Same split as `import_sync_push`: an existing drive is gated by
    // allowlist/quota then ACL; a drive we have never stored goes through
    // `admit_unknown_drive` (OQ5 — Public never creates, Owner enrolls only
    // the owner, Open still admits an authenticated first-sync).
    let drive_subj = crate::Subject::from_raw(drive_subject, store.get_base_domain().as_deref());
    let verdict = match store.get_resource(&drive_subj).await {
        Ok(drive_resource) => {
            if !store.sync_policy().admit_drive_write(drive_subject) {
                false
            } else {
                super::engine::may_accept_drive_write(store, &drive_resource, agent, trust_owned)
                    .await
            }
        }
        Err(_) => super::engine::admit_unknown_drive(store, drive_subject, agent, trust_owned),
    };

    cache.insert(cache_key, verdict);
    verdict
}

/// How a live link came to be, which decides where owner trust (see
/// [`super::engine::may_accept_drive_write`]) applies on it.
struct LiveLink {
    /// The peer's normalized node id.
    peer_key: String,
    /// Whether this device dialed the peer. A link the peer dialed has no owner
    /// trust.
    initiated_by_us: bool,
    /// The drive somebody asked this device to dial the peer for when it opened
    /// this link. `None` when the app dialed by itself.
    dialed_drive: Option<String>,
}

impl LiveLink {
    /// Whether this device dialed the peer for `drive_subject`: to open this
    /// link, or at another time according to [`KnownPeer::drives`]. One link
    /// serves every drive the two devices share, so a server that holds
    /// several of our drives keeps relaying all of them. A drive the peer was
    /// never dialed for is not covered.
    fn dialed_for(&self, store: &Db, drive_subject: &str) -> bool {
        let asked = self.dialed_drive.as_deref();
        self.initiated_by_us
            && !is_invited_to(store, &self.peer_key, drive_subject)
            && (asked.is_some_and(|dialed| same_drive(store, dialed, drive_subject))
                || is_paired_for(store, &self.peer_key, drive_subject))
    }

    /// Whether a live frame that writes to `drive_subject` is admitted: on the
    /// peer's own rights, or with owner trust for a drive we dialed it for.
    async fn admits(
        &self,
        store: &Db,
        agent: &ForAgent,
        drive_subject: &str,
        cache: &mut DriveCache,
    ) -> bool {
        admitted_for_drive(store, agent, drive_subject, false, cache).await
            || (self.dialed_for(store, drive_subject)
                && admitted_for_drive(store, agent, drive_subject, true, cache).await)
    }
}

impl LiveLink {
    /// Show on the drive that this device did not take `update`. Only on a link
    /// this device dialed, for a drive that is followed on it: that is where the
    /// drive otherwise shows as up to date with the peer.
    async fn note_not_taken(
        &self,
        store: &Db,
        agent: &ForAgent,
        drive: &str,
        update: &super::protocol::DecodedUpdate,
        cache: &mut DriveCache,
    ) {
        if !self.initiated_by_us || !follows_live(&self.peer_key, drive) {
            return;
        }
        let change = drive_sync::Change::update(store, &update.subject, &update.loro_bytes);
        if let Some(change) = change.filter(|c| c.is_missing_from(store)) {
            let connect_to_get = admitted_for_drive(store, agent, drive, true, cache).await;
            drive_sync::change_not_taken(drive, &self.peer_key, change, connect_to_get);
        }
    }
}

/// Keep a live UPDATE whose ops all wait for a base this store lacks (see
/// [`super::ws_apply::resolve_live_update`]), after the same admission check
/// an applied UPDATE gets, on the drive of the resource already stored here.
/// Returns whether it was admitted. Without this the delta was dropped and the
/// edit only came back with the next reconcile.
async fn park_live_update(
    store: &Db,
    agent: &ForAgent,
    parked: super::ws_apply::ParkedUpdate,
    link: &LiveLink,
    cache: &mut DriveCache,
) -> crate::errors::AtomicResult<bool> {
    if !link
        .admits(store, agent, &parked.drive_subject, cache)
        .await
    {
        return Ok(false);
    }
    let stored = store.get_resource(&parked.key.as_str().into()).await.ok();
    store
        .refuse_app_state(agent, stored.as_ref(), None, None)
        .await?;
    super::ws_apply::park_resolved(store, parked)?;
    Ok(true)
}

/// Apply what a peer removed (`SYNC_DIFF.remove[]`). Only a signed destroy
/// envelope deletes here: it is applied as a peer `COMMIT`, so the signature
/// and the signer's rights are the authority, same as the live link. What was
/// under a destroyed resource goes with it. Any other entry says that the peer
/// no longer keeps the subject, not that somebody deleted it, so it stays here
/// (`ws_apply::apply_server_removals` and `browser_peer` have the same rule).
async fn apply_peer_removals(
    store: &Db,
    agent: &ForAgent,
    remove: &[String],
    envelopes: &HashMap<String, String>,
) {
    for subject in remove {
        let Some(json) = envelopes.get(subject) else {
            continue;
        };
        let opts = super::engine::CommitIngestOpts::peer();
        let applied = super::ws_apply::passed_on(
            agent.clone(),
            super::engine::ingest_commit_json(store, json, &opts),
        );
        if let Err(e) = applied.await {
            tracing::warn!(
                "[sync] rejected signed SYNC_DIFF remove for {}: {e}",
                crate::utils::truncate_string(subject, 30)
            );
        }
    }
    let mut kept = 0;
    for subject in remove.iter().filter(|s| !envelopes.contains_key(*s)) {
        let subject = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());
        kept += usize::from(store.get_resource(&subject).await.is_ok());
    }
    if kept > 0 {
        tracing::info!("[sync] kept {kept} resources that the peer removed without a signature");
    }
}

/// Clear `drive_cache` when `agent` no longer matches `previous` — a late
/// AUTH frame mid-connection (see the `handle_frame` fallback dispatch in
/// `register_live_peer`'s read loop) can change the session's identity, and
/// verdicts cached under the old identity are stale. Most consequential
/// case: a `Public` verdict cached before AUTH would otherwise keep
/// rejecting a drive for the rest of the connection even after the peer
/// proves a stronger identity via a subsequent AUTH.
fn invalidate_drive_cache_on_identity_change(
    agent: &ForAgent,
    previous: &ForAgent,
    drive_cache: &mut DriveCache,
) {
    if agent != previous {
        drive_cache.clear();
    }
}

/// Reconnecting for a second workspace replaces the first stream. On a
/// link we dial, request the other drives this account opened and already
/// paired to this specific device.
///
/// `own_device`: the peer proved the account of this one. If not, it is only
/// asked for drives it was paired for itself, also when it was an own device
/// before.
fn paired_subscriptions(store: &Db, peer: &str, primary: &str, own_device: bool) -> Vec<String> {
    let Some(paired) = get_known_peers(store)
        .into_iter()
        .find(|p| normalize_node_id(&p.node_id) == peer)
    else {
        return Vec::new();
    };
    store
        .opened_drives()
        .into_iter()
        .chain(store.held_removed_drives())
        .map(|drive| crate::Subject::from(drive).pure_id())
        .filter(|drive| store.keeps_drive(drive))
        .filter(|drive| {
            drive != primary
                && !paired.predates_drive_list()
                && paired.syncs_drive(store, drive)
                && (own_device || is_paired_for(store, peer, drive))
        })
        .collect()
}

/// A validated SUB or UNSUB only affects the link that requested it.
fn apply_live_subscription(peer: &str, generation: u64, output: &super::engine::HandleOutput) {
    if output.subscribe.is_none() && output.unsubscribe.is_none() {
        return;
    }
    let mut peers = live_peers();
    let Some(link) = peers
        .get_mut(peer)
        .filter(|link| link.generation == generation)
    else {
        return;
    };
    if let Some(id) = &output.subscribe {
        link.drives
            .insert(crate::Subject::from(id.as_str()).pure_id());
    }
    if let Some(id) = &output.unsubscribe {
        link.drives
            .remove(&crate::Subject::from(id.as_str()).pure_id());
    }
}

/// Register a live peer connection. Spawns read/write loops.
#[allow(clippy::too_many_arguments)]
fn register_live_peer(
    peer_id: String,
    drive: Option<String>,
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
    store: Db,
    agent: ForAgent,
    // Whether WE dialed this peer, and the drive somebody asked us to dial it
    // for. Lets updates to that drive through when we own it, even when the
    // relaying peer is a different agent (a server holding our drive) — see
    // `LiveLink`. Never relaxed when the peer dialed into us.
    initiated_by_us: bool,
    dialed_drive: Option<String>,
    // Whether to hand the peer our own agent resource.
    introduce: bool,
    // Dial side: the QUIC connection this stream lives on, kept alive with
    // the registration so the live stream is not dropped under it. The
    // accept side's connection is owned by the protocol handler.
    connection: Option<iroh::endpoint::Connection>,
    // What the peer listed in its `AUTH_OK` (dial side) or `HELLO` (accept
    // side). Decides the identifier scheme on every frame this link carries.
    peer_caps: Vec<String>,
) {
    let key = normalize_node_id(&peer_id);
    let link = LiveLink {
        peer_key: key.clone(),
        initiated_by_us,
        dialed_drive,
    };
    let wire = super::engine::WireScheme::from_caps(&peer_caps);
    // F9 minimal (planning/unified-sync.md): this function upgrades BOTH
    // the initiator's own explicitly-dialed connection AND an accept-side
    // connection into live mode — it must not unconditionally register
    // `key` as a known peer, since the auto-connect loop (`start`'s
    // background task) treats "known" as "retry-forever." An unsolicited
    // inbound connection getting auto-registered here meant any Iroh node
    // that discovered and connected to us earned a permanent reconnect
    // slot with zero pairing/consent. The initiator side already records
    // the peer via its own HELLO handler in
    // `sync_drive_with_peer_using_outcome` (an explicit, user-initiated
    // action); nothing here needs to duplicate that.

    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
    // Cloned for the read loop so it can send responses (e.g. BLOB_RESPONSE
    // back to the requester) through the same write loop.
    let tx_for_read = tx.clone();

    let own_device = is_own_agent(&store, &agent);
    let mut drives: std::collections::HashSet<_> = drive.iter().cloned().collect();
    if let Some(primary) = drive.filter(|_| link.initiated_by_us) {
        for other in paired_subscriptions(&store, &key, &primary, own_device) {
            let frame = super::protocol::encode_sub(&wire.subject(&other));
            if tx.try_send(frame_with_len(&frame)).is_ok() {
                drives.insert(other);
            }
        }
    }
    if own_device {
        remember_own_device(&store, &key);
    }

    // Add to peer map — replace if already connected (incoming may supersede outgoing)
    let generation = LIVE_PEER_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let is_new_peer = {
        let mut map = live_peers();
        let replacing = map.contains_key(&key);
        if replacing {
            tracing::info!(
                "[live] replacing existing connection to {}",
                &key[..key.len().min(12)]
            );
        }
        // Two own devices with different drives open would otherwise keep
        // replacing each other's link. Never copy another agent's drives.
        if let Some(old) = map.get(&key).filter(|old| own_device && old.agent == agent) {
            drives.extend(old.drives.iter().cloned());
        }
        // Dropping the replaced entry closes the connection it pinned.
        let _replaced = map.insert(
            key.clone(),
            LivePeer {
                generation,
                drives,
                tx,
                canonical_scheme: wire.is_canonical(),
                agent: agent.clone(),
                _connection: connection,
            },
        );
        !replacing
    };

    let peer_short = key[..key.len().min(12)].to_string();
    tracing::info!("[live] registered peer {peer_short} (new={is_new_peer})");
    // Always notify so both sides refresh UI (replacing a dead channel still counts).
    push_event(&key, 0, "connected");

    // Whatever this device wrote while no link was up goes to the peer now,
    // as signed commits it validates like a hub would. Best effort: a
    // refusal lands in the outbox, a dead link is retried on the next one.
    {
        let store_drain = store.clone();
        let peer_drain = key.clone();
        tokio::spawn(async move {
            const AFTER_A_FAILED_DRAIN: std::time::Duration = std::time::Duration::from_secs(30);
            let is_current = || {
                live_peers()
                    .get(&peer_drain)
                    .is_some_and(|p| p.generation == generation)
            };
            // Let the HELLO and agent frames below go first.
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            while crate::sync::outbox::Outbox::any_pending(&store_drain) && is_current() {
                let drained = drain_outbox_to_live_peer(&store_drain, &peer_drain).await;
                match &drained {
                    Ok(report) => tracing::info!(
                        "[live] outbox drain to {}: {} sent, {} deferred, {} blocked, {} dropped, {} remaining",
                        &peer_drain[..peer_drain.len().min(12)],
                        report.sent,
                        report.deferred,
                        report.blocked,
                        report.dropped,
                        report.remaining
                    ),
                    Err(e) => tracing::warn!(
                        "[live] outbox drain to {} failed: {e}",
                        &peer_drain[..peer_drain.len().min(12)]
                    ),
                }
                // An entry that failed while the previous link went away is in
                // its backoff now, and nothing else sends it over this link.
                match outbox_retry_delay(&store_drain, &peer_drain).await {
                    // The store failed, so the entries got no backoff.
                    Some(_) if drained.is_err() => tokio::time::sleep(AFTER_A_FAILED_DRAIN).await,
                    Some(delay) => tokio::time::sleep(delay).await,
                    None => return,
                }
            }
        });
    }

    // Hand the peer our own agent resource on connect. It lives outside every
    // drive's subtree, so drive sync never carries it (see
    // `own_agent_update_frame`) — and yet it is the resource that says who owns
    // which drive. A device signing in with a secret has the key and no name,
    // no drive list, until this arrives; a server holding a drive for you can't
    // tell a browser whose it is without it. So it always goes, except to a
    // device that this one dialed by itself and that may not read the drive.
    //
    // It is our OWN identity only (`get_default_agent`), self-authored, so
    // handing it over grants nothing — and the receiver admits an agent
    // resource only from that agent (see `admitted_for_drive`), so nobody can
    // forge someone else's from it. What it does reveal is our name and drive
    // DIDs, to a peer we authenticated with; that is the point, not a leak.
    if let Some(frame) = own_agent_update_frame(&store, wire).filter(|_| introduce) {
        let _ = tx_for_read.try_send(frame);
    }

    // Write loop: sends queued UPDATE frames to the peer
    let write_peer_id = key.clone();
    tokio::spawn(async move {
        tracing::info!(
            "[live] write loop started for {}",
            &write_peer_id[..write_peer_id.len().min(12)]
        );
        loop {
            // Send a KEEPALIVE whenever there is nothing else to say, so the
            // peer can tell an idle link from a dead one. Without traffic the
            // far side has no way to distinguish "quiet" from "gone", and a
            // half-open connection survives until some lower layer eventually
            // notices — 15 minutes, in the case this was written for.
            let msg =
                match tokio::time::timeout(super::protocol::KEEPALIVE_INTERVAL, rx.recv()).await {
                    Ok(Some(msg)) => msg,
                    // Channel closed: the peer was deregistered.
                    Ok(None) => break,
                    Err(_) => super::protocol::encode_keepalive_wire_msg(),
                };

            match send.write_all(&msg).await {
                Ok(_) => {
                    tracing::trace!(
                        "[live] wrote {} bytes to {}",
                        msg.len(),
                        &write_peer_id[..write_peer_id.len().min(12)]
                    );
                }
                Err(e) => {
                    tracing::warn!(
                        "[live] write failed to {}: {e}",
                        &write_peer_id[..write_peer_id.len().min(12)]
                    );
                    break;
                }
            }
        }
        tracing::info!(
            "[live] write loop ended for {}",
            &write_peer_id[..write_peer_id.len().min(12)]
        );
        remove_live_peer(&write_peer_id, generation);
    });

    // Read loop: receives UPDATE frames from the peer, imports them
    let read_peer_id = key.clone();
    tokio::spawn(async move {
        tracing::info!(
            "[live] read loop started for {} as {agent:?}",
            &read_peer_id[..read_peer_id.len().min(12)]
        );
        // Mutable so a late AUTH frame (a well-behaved peer already sends one
        // during the handshake, but the protocol allows it at any point) can
        // strengthen the session's identity for the rest of the connection —
        // used consistently by both the UPDATE/DESTROY gate below and the
        // generic fallback dispatch, instead of each re-deciding independently.
        let mut agent = agent;
        let mut drive_cache = DriveCache::new();
        // Whether this peer has ever sent a KEEPALIVE. Older builds do not, and
        // silence from them means nothing — tearing the link down on a timeout
        // would turn every working idle connection to an older peer into a
        // 35-second reconnect loop. Observed for real against a peer that had
        // not been upgraded yet: 10 teardowns in as many minutes, each followed
        // by a full reconnect. So the timeout only becomes a liveness signal
        // once the peer has shown it speaks it.
        let mut peer_sends_keepalives = false;
        loop {
            // Silence is treated as death, not idleness. A half-open link is
            // otherwise invisible: this side keeps believing it is connected,
            // so `auto_connect` will not redial it (it skips peers already in
            // `live_peer_ids`) and every local change is broadcast into a
            // socket nobody reads — with no error anywhere. The peer sends a
            // KEEPALIVE every `KEEPALIVE_INTERVAL`, so hearing nothing for
            // `LIVENESS_TIMEOUT` means the connection is gone.
            let read =
                tokio::time::timeout(super::protocol::LIVENESS_TIMEOUT, recv.read_u32()).await;

            let len = match read {
                Ok(Ok(n)) => {
                    tracing::trace!(
                        "[live] received frame {} bytes from {}",
                        n,
                        &read_peer_id[..read_peer_id.len().min(12)]
                    );
                    n as usize
                }
                Ok(Err(e)) => {
                    tracing::info!(
                        "[live] read error from {}: {e}",
                        &read_peer_id[..read_peer_id.len().min(12)]
                    );
                    break;
                }
                Err(_) if peer_sends_keepalives => {
                    tracing::info!(
                        "[live] no traffic from {} for {:?} — treating the link as dead",
                        &read_peer_id[..read_peer_id.len().min(12)],
                        super::protocol::LIVENESS_TIMEOUT
                    );
                    break;
                }
                Err(_) => {
                    // Never heard a keepalive from this peer, so its silence
                    // carries no information. Keep waiting rather than
                    // manufacture a disconnect.
                    tracing::debug!(
                        "[live] {} is quiet and sends no keepalives — not assuming it is dead",
                        &read_peer_id[..read_peer_id.len().min(12)]
                    );
                    continue;
                }
            };
            // Same "no proven identity → tight budget" rule as the accept-side
            // dispatch loop (`handle_stream`): a connection can reach live
            // mode while still `ForAgent::Public` — an unauthenticated peer
            // that completes the sync handshake transitions into live mode
            // with whatever agent it has, which may be none. Gate on the
            // loop's own (mutable, AUTH-updatable) `agent`, not a flat cap.
            let frame_cap = if matches!(agent, ForAgent::Public) {
                super::protocol::IROH_PREAUTH_FRAME_MAX_BYTES
            } else {
                super::protocol::IROH_FRAME_MAX_BYTES
            };
            if len == 0 || len > frame_cap {
                break;
            }

            let mut buf = vec![0u8; len];
            if recv.read_exact(&mut buf).await.is_err() {
                break;
            }

            if buf.is_empty() {
                continue;
            }

            // Keepalive: nothing to do. Receiving it already did the job —
            // it reset the liveness timeout above.
            if buf[0] == super::protocol::tag::KEEPALIVE {
                peer_sends_keepalives = true;
                continue;
            }

            // Fail closed on identity (planning/serverless-p2p.md, principle 5):
            // a peer that dialed us and never proved who it is gets no live
            // frame processed — not even as `Public`. `handle_stream` already
            // refuses to reach live mode without an AUTH, so this is the same
            // rule restated where the frames actually land, in case the two
            // ever drift. Only for connections dialed *into* us: on the dial
            // side `agent` is the remote's best-effort auth-back, and every
            // write there is gated on its own rights or on `LiveLink`.
            if !link.initiated_by_us
                && matches!(agent, ForAgent::Public)
                && buf[0] != super::protocol::tag::AUTH
            {
                tracing::warn!(
                    "[live] closing: 0x{:02x} from {} before AUTH",
                    buf[0],
                    &read_peer_id[..read_peer_id.len().min(12)]
                );
                let _ = tx_for_read
                    .send(frame_with_len(&auth_required_error(buf[0])))
                    .await;
                break;
            }

            if buf[0] == super::protocol::tag::DRIVE_SCHEMA {
                super::schema::receive(&store, &buf[1..]);
                continue;
            }

            // The peer answered something we sent (a SYNC_PUSH it refused, a
            // BLOB_REQUEST it couldn't serve) with an ERROR. Nothing to apply;
            // say so and keep the link — an ERROR is a verdict, not a fault.
            if buf[0] == super::protocol::tag::ERROR {
                // A refusal of one of our outbox COMMITs: the drain is
                // waiting for exactly this verdict.
                if let Some(err) = super::protocol::decode_error(&buf[1..]) {
                    if resolve_commit_waiter(
                        &read_peer_id,
                        err.request_id,
                        Err(crate::sync::outbox::CommitRefused {
                            code: err.code,
                            message: err.message,
                        }),
                    ) {
                        continue;
                    }
                }
                let msg = std::str::from_utf8(buf.get(5..).unwrap_or(&[])).unwrap_or("(non-utf8)");
                tracing::warn!(
                    "[live] {} answered with an error: {msg}",
                    &read_peer_id[..read_peer_id.len().min(12)]
                );
                // The verdict on the push the dial side wrote just before
                // this link went live: a refusal of the whole push.
                if super::protocol::decode_error(&buf[1..])
                    .is_some_and(|e| e.code == super::protocol::error_code::SYNC_REJECTED)
                {
                    note_push_verdict(&read_peer_id, Some(msg.to_string()));
                }
                continue;
            }

            // An acknowledged chunk of the bulk-sync push the dial side wrote
            // before going live. Nothing to apply.
            if buf[0] == super::protocol::tag::SYNC_OK {
                note_push_verdict(&read_peer_id, None);
                continue;
            }

            // The peer applied one of our outbox COMMITs.
            if buf[0] == super::protocol::tag::COMMIT_OK {
                if let Some(ok) = super::protocol::decode_commit_ok(&buf[1..]) {
                    resolve_commit_waiter(&read_peer_id, ok.request_id, Ok(ok.commit_id));
                }
                continue;
            }

            // Live collaboration: presence, cursors, and the ops of an edit in
            // progress. Handled before every other frame type and returned from
            // immediately, because the one thing none of it may do is reach the
            // store: the paths below all end in a write, and cursor positions
            // merged into the CRDT would persist and sync forever. Uncommitted
            // ops become durable only if a local user saves the document they
            // land in, which produces a signed commit under that user's own
            // identity.
            //
            // Two different gates, because the kinds ask for different things.
            // Presence and cursors disclose who is looking at what, so a peer
            // that cannot read must not receive them — but they author nothing,
            // so read is enough. Uncommitted ops are somebody else's characters
            // appearing in a document, so those need write: a peer with read
            // access has no business putting text in front of an editor as
            // though it belonged there.
            if buf[0] == super::protocol::tag::EPHEMERAL {
                if let Some(decoded) = super::protocol::decode_ephemeral(&buf[1..]) {
                    let scope_subj = crate::Subject::from_raw(
                        &decoded.drive,
                        store.get_base_domain().as_deref(),
                    );

                    let admitted = if decoded.kind == super::protocol::ephemeral_kind::DOC {
                        // `None` means the resource isn't stored here: nothing
                        // to check rights against, and no local editor that
                        // could have it open either.
                        match super::ws_apply::resolve_destroy_drive(&store, &decoded.drive).await {
                            Some(drive_subject) => {
                                link.admits(&store, &agent, &drive_subject, &mut drive_cache)
                                    .await
                            }
                            None => false,
                        }
                    } else {
                        match store.get_resource(&scope_subj).await {
                            Ok(scope_resource) => {
                                crate::hierarchy::check_read(&store, &scope_resource, &agent)
                                    .await
                                    .is_ok()
                            }
                            // A drive we do not hold has nothing to disclose.
                            Err(_) => false,
                        }
                    };

                    if admitted {
                        store.publish_ephemeral(crate::db::EphemeralEvent {
                            kind: decoded.kind,
                            drive: decoded.drive,
                            agent: decoded.agent,
                            payload: decoded.payload,
                            from_peer: read_peer_id.clone(),
                        });
                    } else {
                        tracing::debug!(
                            "[live] dropped a kind-{} frame {} is not admitted for",
                            decoded.kind,
                            &read_peer_id[..read_peer_id.len().min(12)]
                        );
                    }
                }

                continue;
            }

            // A naked DESTROY frame carries no signature and no signer: the
            // only thing it could be checked against is the connection's
            // drive-level write verdict, which is not what authorises a
            // delete (planning/serverless-p2p.md, principle 3; unified-sync
            // OQ4). Peers send destroys as signed `COMMIT` frames, which the
            // fallback dispatch below validates like any other commit. So
            // this frame is ignored — logged, never applied, whoever sent it.
            if buf[0] == super::protocol::tag::DESTROY {
                let subject = buf
                    .get(3..)
                    .and_then(|b| std::str::from_utf8(b).ok())
                    .unwrap_or_default();
                tracing::warn!(
                    "[live] ignoring naked DESTROY for {} from {}: destroys must arrive as signed COMMIT frames",
                    &subject[..subject.len().min(20)],
                    &read_peer_id[..read_peer_id.len().min(12)]
                );
                continue;
            }

            // Handle UPDATE frames. Gated the same way as DESTROY above.
            // Authoritative source of truth for the wire format: [docs/src/websockets.md](file:///Users/joep/dev/atomic-server/docs/src/websockets.md)
            if buf[0] == super::protocol::tag::UPDATE {
                if let Some(decoded) = super::protocol::decode_update(&buf[1..]) {
                    if !decoded.loro_bytes.is_empty() {
                        let resolved = match super::ws_apply::resolve_live_update(
                            &store,
                            &decoded.subject,
                            &decoded.loro_bytes,
                        )
                        .await
                        {
                            super::ws_apply::LiveUpdate::Update(resolved) => Some(*resolved),
                            // Every op waits for a base we lack. Keep it for
                            // when the base arrives, but only after the same
                            // admission check, run on the drive of the
                            // resource we already hold.
                            super::ws_apply::LiveUpdate::Park(parked) => {
                                let drive = parked.drive_subject.clone();
                                match park_live_update(
                                    &store,
                                    &agent,
                                    parked,
                                    &link,
                                    &mut drive_cache,
                                )
                                .await
                                {
                                    Ok(true) => {}
                                    Ok(false) => {
                                        tracing::warn!(
                                            "[live] rejected parked UPDATE for {} from {}: not admitted for drive {}",
                                            &decoded.subject[..decoded.subject.len().min(20)],
                                            &read_peer_id[..read_peer_id.len().min(12)],
                                            &drive[..drive.len().min(20)]
                                        );
                                        link.note_not_taken(
                                            &store,
                                            &agent,
                                            &drive,
                                            &decoded,
                                            &mut drive_cache,
                                        )
                                        .await;
                                    }
                                    Err(e) => tracing::warn!(
                                        "[live] could not park UPDATE for {}: {e}",
                                        &decoded.subject[..decoded.subject.len().min(20)]
                                    ),
                                }
                                None
                            }
                            super::ws_apply::LiveUpdate::Nothing => None,
                        };
                        if let Some(resolved) = resolved {
                            if let Err(e) = resolved
                                .check_identity(&store, &decoded.subject, &agent)
                                .await
                            {
                                tracing::warn!(
                                    "[live] rejected UPDATE for {} from {}: {e}",
                                    crate::utils::truncate_string(&decoded.subject, 20),
                                    &read_peer_id[..read_peer_id.len().min(12)]
                                );
                            } else if link
                                .admits(&store, &agent, &resolved.drive_subject, &mut drive_cache)
                                .await
                            {
                                // Attribute this write to the peer it came
                                // from: `add_resource_opts` reads the import
                                // scope while the write is still on the stack
                                // and stamps it on the `DbEvent`, so the push
                                // loop skips exactly that peer. Without it an
                                // unconditional re-send of an identical
                                // snapshot ping-pongs between the two nodes
                                // (measured: 355 frames in 58s, ~50KB/s, for
                                // one agent resource and one drive). The scope
                                // is per task, so another connection's import
                                // or a concurrent local edit is never muted by
                                // this one (security audit C16). The WS
                                // announcer ignores it, so the local browser
                                // still sees the merged state.
                                let admitted_drive = resolved.drive_subject.clone();
                                let persisted = super::ws_apply::import_scope(
                                    Some(read_peer_id.clone()),
                                    super::ws_apply::persist_update(
                                        &store,
                                        &decoded.subject,
                                        resolved,
                                    ),
                                )
                                .await;
                                // A File introduced during a live link needs
                                // the same blob request as a bulk SYNC_PUSH. Request
                                // only after admission and successful persistence,
                                // and only from the peer that supplied this resource.
                                if persisted.is_ok() {
                                    let subject = crate::Subject::from_raw(
                                        &decoded.subject,
                                        store.get_base_domain().as_deref(),
                                    );
                                    if let Ok(resource) = store.get_resource(&subject).await {
                                        for frame in super::wanted_blobs::request_file(
                                            &store,
                                            &resource,
                                            &admitted_drive,
                                        )
                                        .await
                                        {
                                            let _ = tx_for_read.send(frame_with_len(&frame)).await;
                                        }
                                    }
                                }
                                tracing::trace!(
                                    "[live] imported update for {} from {}",
                                    &decoded.subject[..decoded.subject.len().min(20)],
                                    &read_peer_id[..read_peer_id.len().min(12)]
                                );
                            } else {
                                tracing::warn!(
                                    "[live] rejected UPDATE for {} from {}: not admitted for drive {}",
                                    &decoded.subject[..decoded.subject.len().min(20)],
                                    &read_peer_id[..read_peer_id.len().min(12)],
                                    &resolved.drive_subject[..resolved.drive_subject.len().min(20)]
                                );
                                link.note_not_taken(
                                    &store,
                                    &agent,
                                    &resolved.drive_subject,
                                    &decoded,
                                    &mut drive_cache,
                                )
                                .await;
                            }
                        }
                    }
                }
                continue;
            }

            // An AUTH frame on a live peer link changes who the link is, so it
            // is held to the same node binding the handshake uses, the dial
            // side and the accept side alike (`handle_peer_auth_frame`). The
            // generic fallback below runs AUTH as `AuthChallenge::None`, which
            // ignores the node binding and so must never reach an AUTH frame.
            if buf[0] == super::protocol::tag::AUTH {
                let my_node_key = normalize_node_id(get_node_id().unwrap_or_default());
                let agent_before_auth = agent.clone();
                let reply = handle_peer_auth_frame(
                    &buf[1..],
                    &store,
                    &mut agent,
                    &my_node_key,
                    link.initiated_by_us,
                )
                .await;
                let refused = !reply
                    .iter()
                    .any(|r| r.first() == Some(&super::protocol::tag::AUTH_OK));
                for r in &reply {
                    let _ = tx_for_read.send(frame_with_len(r)).await;
                }
                if refused {
                    tracing::warn!(
                        "[live] refusing AUTH from {}",
                        &read_peer_id[..read_peer_id.len().min(12)]
                    );
                    break;
                }
                invalidate_drive_cache_on_identity_change(
                    &agent,
                    &agent_before_auth,
                    &mut drive_cache,
                );
                if let Some(entry) = live_peers().get_mut(&read_peer_id) {
                    if entry.generation == generation {
                        entry.agent = agent.clone();
                    }
                }
                continue;
            }

            // Fallback: any unhandled tag (BLOB_REQUEST, BLOB_RESPONSE, future
            // additions) is dispatched through the sync engine, mirroring the
            // WS handler at server/src/handlers/web_sockets.rs. Live mode and
            // handshake mode share the same protocol surface; the read loop
            // shouldn't be selective about which tags it understands.
            //
            // Uses the session's own (mutable) agent, not a fresh Public one:
            // a SYNC_PUSH arriving in live mode must be checked as whoever
            // this connection actually authenticated as — dispatching as
            // Public here would silently downgrade every fallback-routed
            // frame regardless of the AUTH this connection already completed.
            //
            // Inside this connection's import scope, so a `COMMIT` the engine
            // applies is attributed to this peer and the push loop does not
            // send it straight back (see `ws_apply::import_scope`).
            let agent_before_frame = agent.clone();
            let output = super::ws_apply::import_scope(
                Some(read_peer_id.clone()),
                super::engine::handle_frame_full_for_caps(&buf, &store, &mut agent, wire),
            )
            .await;
            invalidate_drive_cache_on_identity_change(
                &agent,
                &agent_before_frame,
                &mut drive_cache,
            );
            if agent != agent_before_frame {
                // The live push judges this link by the identity it proved.
                if let Some(entry) = live_peers().get_mut(&read_peer_id) {
                    if entry.generation == generation {
                        if !matches!(agent_before_frame, ForAgent::Public) {
                            entry.drives.clear();
                        }
                        entry.agent = agent.clone();
                    }
                }
                if is_own_agent(&store, &agent) {
                    remember_own_device(&store, &read_peer_id);
                }
            }
            apply_live_subscription(&read_peer_id, generation, &output);
            let responses = output.frames;
            drive_sync::note_push(&read_peer_id, &buf, &responses);
            for response in responses {
                if tx_for_read.send(frame_with_len(&response)).await.is_err() {
                    tracing::warn!(
                        "[live] response channel closed for {}, dropping responses",
                        &read_peer_id[..read_peer_id.len().min(12)]
                    );
                    break;
                }
            }
        }

        remove_live_peer(&read_peer_id, generation);
    });
}

// ── Sync events (notifies UI of incoming connections) ────────────────────

/// A sync event that the UI can poll for.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SyncEvent {
    pub remote_node_id: String,
    pub resources_imported: usize,
    pub timestamp: u64,
    /// "sync", "connected", "disconnected"
    #[serde(default = "default_event_kind")]
    pub kind: String,
}

#[allow(dead_code)] // Used via #[serde(default = "...")] attribute above
fn default_event_kind() -> String {
    "sync".into()
}

static SYNC_EVENT_TX: OnceLock<tokio::sync::broadcast::Sender<SyncEvent>> = OnceLock::new();

fn get_event_tx() -> &'static tokio::sync::broadcast::Sender<SyncEvent> {
    SYNC_EVENT_TX.get_or_init(|| tokio::sync::broadcast::channel(32).0)
}

fn push_event(remote_node_id: &str, resources_imported: usize, kind: &str) {
    let now = crate::utils::now() as u64;
    let key = (remote_node_id.to_string(), kind.to_string());
    // Never debounce `connected` — both devices must refresh live-peer UI.
    if kind != "connected" {
        if let Ok(mut last) = last_event_ms().lock() {
            if let Some(&prev) = last.get(&key) {
                if now.saturating_sub(prev) < EVENT_DEBOUNCE_MS {
                    tracing::debug!(
                        "[live] debounced {kind} for {}",
                        &remote_node_id[..remote_node_id.len().min(12)]
                    );
                    return;
                }
            }
            last.insert(key, now);
            // Entries only matter inside the debounce window; without this
            // the map grew by one row per (peer, kind) for the life of the
            // process.
            last.retain(|_, at| now.saturating_sub(*at) < EVENT_DEBOUNCE_MS);
        }
    }

    let event = SyncEvent {
        remote_node_id: remote_node_id.to_string(),
        resources_imported,
        timestamp: now,
        kind: kind.to_string(),
    };
    let _ = get_event_tx().send(event);
}

/// Drain and return all pending sync events (legacy polling API).
pub fn poll_sync_events() -> Vec<SyncEvent> {
    let mut rx = get_event_tx().subscribe();
    let mut events = Vec::new();
    while let Ok(e) = rx.try_recv() {
        events.push(e);
    }
    events
}

/// Block until the next sync event arrives. Reactive — no polling.
pub async fn wait_for_sync_event() -> SyncEvent {
    let mut rx = get_event_tx().subscribe();
    loop {
        match rx.recv().await {
            Ok(event) => return event,
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            Err(_) => {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                rx = get_event_tx().subscribe();
            }
        }
    }
}

/// Block until the live peer count changes from `current`. Reactive.
pub async fn wait_for_peer_count_change(current: usize) -> usize {
    let mut rx = get_event_tx().subscribe();
    loop {
        // Check immediately
        let count = live_peer_count();
        if count != current {
            return count;
        }
        // Wait for any event (connect/disconnect changes count)
        match tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await {
            Ok(Ok(_)) => {
                let count = live_peer_count();
                if count != current {
                    return count;
                }
            }
            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(_)) => {
                rx = get_event_tx().subscribe();
            }
            Err(_) => {} // timeout, loop and check again
        }
    }
}

/// Inspect access and the device name without importing or pairing.
pub async fn inspect_workspace_peer(
    node_id: &str,
    drive: &str,
    store: &Db,
) -> crate::errors::AtomicResult<super::discover::WorkspacePeer> {
    let endpoint = endpoint().ok_or("Iroh peer has not started")?;
    super::discover::inspect_workspace(&endpoint, node_id, drive, store).await
}

/// Sync a drive with a remote peer over the global endpoint (set by
/// `start()`), replacing an existing live connection (QR pair / manual
/// sync). Returns the rich [`PeerSyncOutcome`].
///
/// Call it when somebody named this device; a device that the app picks goes
/// through [`sync_drive_with_peer_automatically`] or
/// [`sync_drive_with_peer_if_needed`]. [`sync_drive_with_peer_using`] takes an
/// explicit endpoint for tests that run several in one process.
pub async fn sync_drive_with_peer_outcome(
    remote_node_id: &str,
    drive: &str,
    store: &Db,
) -> crate::errors::AtomicResult<PeerSyncOutcome> {
    let endpoint = endpoint().ok_or("Iroh peer not started. Call start() first.")?;
    let agent = store.get_default_agent()?.subject;
    let outcome =
        sync_drive_with_peer_using_outcome(&endpoint, remote_node_id, drive, store, true).await?;
    // Somebody asked for this drive with this peer: the drive to reconnect to.
    remember_synced_drive(store, &agent, drive);
    Ok(outcome)
}

/// [`sync_drive_with_peer_automatically`], only when there is no healthy live
/// stream to this peer for this drive (auto-connect / nudge). Returns the number of resources imported.
pub async fn sync_drive_with_peer_if_needed(
    remote_node_id: &str,
    drive: &str,
    store: &Db,
) -> crate::errors::AtomicResult<usize> {
    let endpoint = endpoint().ok_or("Iroh peer not started. Call start() first.")?;
    sync_drive_with_peer_automatically(&endpoint, remote_node_id, drive, store, false)
        .await
        .map(|o| o.count)
}

/// Sync `drive` with a device that the app picked by itself: a known one on
/// reconnect, or one it found while looking for the drive. Unlike a dial a
/// person asked for, it does not add the drive to the ones the device is paired
/// for. A device that was not dialed for the drive before syncs it on its own
/// rights.
pub async fn sync_drive_with_peer_automatically(
    endpoint: &Endpoint,
    remote_node_id: &str,
    drive: &str,
    store: &Db,
    force: bool,
) -> crate::errors::AtomicResult<PeerSyncOutcome> {
    dial_and_sync(endpoint, remote_node_id, drive, store, force, false).await
}

/// Rich result for a peer sync round-trip. `peer_name` is whatever the
/// remote announced in its `HELLO` frame (or `None` for old peers that
/// don't speak HELLO yet). Display-only — see [`crate::sync::protocol::HELLO_MAX_CHARS`].
#[derive(Debug, Clone)]
pub struct PeerSyncOutcome {
    /// Resources taken from the peer.
    pub count: usize,
    /// Resources handed to the peer. A device sending its workspace somewhere
    /// that has none takes nothing back — reporting only `count` tells the
    /// person who just did that they did nothing.
    pub pushed: usize,
    /// The peer said both sides already hold the same thing. Nothing moved,
    /// and nothing needed to: the difference between "up to date" and "failed"
    /// is invisible in a count alone.
    pub in_sync: bool,
    /// The peer has changes that this device did not take. What this device had
    /// for the peer may still have been sent.
    pub not_taken: bool,
    /// The hash-first probe (`sync-probe`) found both sides level, so no
    /// version-vector table was sent. False when the probe missed, or the
    /// peer predates the capability and got the full `SYNC` straight away.
    pub probe_hit: bool,
    pub peer_name: Option<String>,
}

/// Sync a drive using a specific Iroh endpoint. Useful for tests where
/// multiple endpoints exist in the same process.
///
/// Returns the number of resources imported. For callers that also want
/// the remote's self-reported display name, use
/// [`sync_drive_with_peer_using_outcome`].
pub async fn sync_drive_with_peer_using(
    endpoint: &Endpoint,
    remote_node_id: &str,
    drive: &str,
    store: &Db,
    force: bool,
) -> crate::errors::AtomicResult<usize> {
    sync_drive_with_peer_using_outcome(endpoint, remote_node_id, drive, store, force)
        .await
        .map(|o| o.count)
}

/// Same as [`sync_drive_with_peer_using`] but returns [`PeerSyncOutcome`]
/// so callers can render the remote's friendly device name.
pub async fn sync_drive_with_peer_using_outcome(
    endpoint: &Endpoint,
    remote_node_id: &str,
    drive: &str,
    store: &Db,
    force: bool,
) -> crate::errors::AtomicResult<PeerSyncOutcome> {
    dial_and_sync(endpoint, remote_node_id, drive, store, force, true).await
}

/// `asked`: somebody named this device for this drive. Otherwise see
/// [`sync_drive_with_peer_automatically`].
async fn dial_and_sync(
    endpoint: &Endpoint,
    remote_node_id: &str,
    drive: &str,
    store: &Db,
    force: bool,
    asked: bool,
) -> crate::errors::AtomicResult<PeerSyncOutcome> {
    let remote_key = normalize_node_id(remote_node_id);
    let node_id: NodeId = remote_key
        .parse()
        .map_err(|e| format!("Invalid NodeID '{remote_node_id}': {e}"))?;

    if !force && follows_live(&remote_key, drive) {
        tracing::debug!(
            "[sync] already live with {}, skipping bulk reconnect",
            &remote_key[..remote_key.len().min(12)]
        );
        // The live link now carries this drive too, as a dial for it would.
        if asked {
            note_drive_dialed(store, &remote_key, drive);
        }
        return Ok(PeerSyncOutcome {
            count: 0,
            pushed: 0,
            in_sync: true,
            not_taken: false,
            probe_hit: false,
            peer_name: None,
        });
    }

    use super::dial_gate::REFUSED_DRIVES;
    let own_agent = store
        .get_default_agent()
        .ok()
        .map(|a| a.subject.to_string());
    let refusal_key = super::dial_gate::drive_key(&remote_key, drive, own_agent.as_deref());
    let remote_short = &node_id.to_string()[..node_id.to_string().len().min(16)];
    // Also with `force`, and before it closes a link that works: an app that
    // looks for a missing drive by itself forces a dial over a live link.
    if !asked {
        if let Some(left) = REFUSED_DRIVES.backoff_left(&refusal_key, std::time::Instant::now()) {
            return Err(format!(
                "Iroh connect to {remote_short} skipped: it refused this drive (retry in {}s)",
                left.as_secs()
            )
            .into());
        }
    }

    if force && live_peer_ids().contains(&remote_key) {
        remove_live_peer_any_quiet(&remote_key);
    }

    const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
    // Prefer a stored relay/address hint over a bare node id, so a re-dial does
    // not hinge on a pkarr lookup that fails behind restrictive NAT.
    let dial = dial_target(store, node_id);
    // A peer that just failed to answer is not dialled again by automatic
    // callers until its backoff passes, and never twice at once.
    use super::dial_gate::{Skip, DIAL_GATE};
    let attempt = match DIAL_GATE.begin(&remote_key, std::time::Instant::now(), force) {
        Ok(a) => a,
        Err(Skip::Backoff(left)) => {
            tracing::debug!(
                "[sync] not dialling {remote_short}: unreachable, retry in {}s",
                left.as_secs()
            );
            return Err(format!(
                "Iroh connect to {remote_short} skipped: recently unreachable (retry in {}s)",
                left.as_secs()
            )
            .into());
        }
        Err(Skip::InFlight) => {
            tracing::debug!("[sync] not dialling {remote_short}: an attempt is already running");
            return Err(
                format!("Iroh connect to {remote_short} skipped: already connecting").into(),
            );
        }
    };
    // Only a real dial: a caller that waits for a running one asks often.
    let my_node_id = endpoint.id();
    let my_relay = endpoint.addr().relay_urls().next().cloned();
    tracing::info!(
        "[sync] my NodeID: {}, relay: {:?}, connecting to: {}, drive: {}",
        &my_node_id.to_string()[..16],
        my_relay,
        remote_short,
        &drive[..drive.len().min(20)],
    );
    // Dropped before `done`, also by a caller's timeout: a failed attempt.
    let progress = drive_sync::begin(drive, drive_sync::Party::device(&remote_key));
    let connected =
        tokio::time::timeout(CONNECT_TIMEOUT, connect(endpoint, dial, ATOMIC_ALPN)).await;
    drop(attempt);
    match &connected {
        Ok(Ok(_)) => DIAL_GATE.record_success(&remote_key),
        _ => DIAL_GATE.record_failure(&remote_key, std::time::Instant::now()),
    }
    let conn = match connected {
        Ok(Ok(c)) => c,
        Ok(Err(e)) => {
            tracing::error!("[sync] connect failed to {remote_short}: {e}");
            return Err(format!("Iroh connect to {remote_short} failed: {e}").into());
        }
        Err(_) => {
            tracing::error!("[sync] connect timed out to {remote_short}");
            return Err(format!(
                "Iroh connect to {remote_short} timed out after {}s. \
                 Is the app open on the other device, with an internet connection \
                 and the latest version?",
                CONNECT_TIMEOUT.as_secs()
            )
            .into());
        }
    };

    progress.connected();
    tracing::info!("[sync] connected! Opening bi stream...");

    let (mut send, mut recv) = conn.open_bi().await.map_err(|e| {
        tracing::error!("[sync] open_bi failed: {e}");
        format!("Iroh open_bi failed: {e}")
    })?;

    tracing::info!("[sync] bi stream open, sending AUTH...");

    // Authenticate: send AUTH frame so the server knows who we are. The proof
    // names the drive AND the node we are talking to (`drive#nodeId`, in the
    // same fragment slot the WS CHALLENGE nonce uses): a proof captured by
    // one responder must not open another node hosting the same drive.
    let agent = store.get_default_agent()?;
    // AUTH goes out before the responder has said what it speaks, so it
    // names the drive in the spelling every responder parses. A responder
    // from before the rename cannot read `atomic:`; one from after binds
    // the drive by identity, so either spelling opens the same SYNC.
    let auth_frame = super::protocol::encode_auth(
        &agent,
        &auth_subject_for(&crate::identifiers::to_legacy_scheme(drive), &remote_key),
    )?;
    write_frame(&mut send, &auth_frame).await.map_err(io_err)?;

    // Read AUTH_OK or ERROR
    let auth_len = match recv.read_u32().await {
        Ok(n) => n as usize,
        Err(e) => return Err(format!("Failed to read auth response: {e}").into()),
    };
    // Cheap inconsistency sweep (planning/unified-sync.md Phase 0b): this
    // length prefix is attacker-controlled and, unlike every other
    // length-prefixed Iroh read in this file, was never bounded before
    // allocating — an unbounded `vec![0u8; auth_len]` from a hostile peer.
    // Pre-auth cap: we haven't yet learned whether this AUTH succeeded.
    if auth_len > super::protocol::IROH_PREAUTH_FRAME_MAX_BYTES {
        return Err(format!(
            "Auth response frame too large: {auth_len} bytes (max {})",
            super::protocol::IROH_PREAUTH_FRAME_MAX_BYTES
        )
        .into());
    }
    let mut auth_buf = vec![0u8; auth_len];
    recv.read_exact(&mut auth_buf).await.map_err(io_err)?;
    if auth_buf.is_empty() || auth_buf[0] != super::protocol::tag::AUTH_OK {
        let msg = auth_buf
            .get(1..)
            .and_then(super::protocol::decode_error)
            .map(|e| e.message)
            .unwrap_or_else(|| "auth rejected".to_string());
        return Err(format!("Authentication failed: {msg}").into());
    }
    let peer_caps = super::protocol::decode_auth_ok(&auth_buf[1..]);
    tracing::info!("Authenticated with peer (capabilities: {:?})", peer_caps);
    // Subjects on this stream follow what the peer listed; a responder that
    // predates the rename gets `did:ad:` and answers in kind.
    let wire = super::engine::WireScheme::from_caps(&peer_caps);

    let mut peer_display_name: Option<String> = None;
    // Best-effort mutual auth: the identity the remote proved to us, if any.
    // Stays Public (no special rights beyond whatever Public already has,
    // same as an unauthenticated HTTP request) if the remote has no local
    // agent to authenticate with — e.g. a truly anonymous guest. Every write
    // the remote's SYNC_DIFF/SYNC_PUSH frames cause below, and every subject
    // we serve back for its `pull` list, is gated on THIS identity: the accept
    // side writes its auth-back AUTH immediately after AUTH_OK — before any
    // SYNC_* response — and the QUIC bi-stream is ordered, so a peer that
    // authenticates is identified before its sync frames are processed; a peer
    // that never does stays Public and gets Public semantics. Dialing a peer
    // must not, by itself, grant that peer Sudo over our store.
    let mut remote_agent = ForAgent::Public;
    let mut schema = super::schema::SchemaSent::default();
    // Same per-connection drive-verdict cache the live loop uses; cleared on
    // a late identity change, since verdicts cached under the old identity
    // are stale (see `invalidate_drive_cache_on_identity_change`).
    let mut drive_cache = DriveCache::new();

    // Build our local sync state
    let drive_subject = crate::Subject::from_raw(drive, store.get_base_domain().as_deref());
    // Whether this peer may relay the drive when we own it: somebody asked for
    // this dial, or for an earlier one. Someone we let in with an invite gets
    // what the drive grants, not ours.
    let invited = is_invited_to(store, &remote_key, drive);
    let paired_for_drive = !invited && (asked || is_paired_for(store, &remote_key, drive));
    // A drive this device does not hold is fetched as a whole. Only its first
    // chunk finds nothing stored here.
    // One that was cut off halfway is still being fetched.
    let fetching = !store.has_stored_resource(&drive_subject)
        || super::first_transfer::is_unfinished(store, drive);
    // Unless nothing of the drive but its own resource is here, which came with
    // a page of it. That one says who may change the drive.
    let rights_known = fetching
        && store.has_stored_resource(&drive_subject)
        && super::first_transfer::root_came_first(store, drive);
    let mut refused_push = false;
    // The changes of the peer that this device leaves out and does not have.
    let mut not_taken: Vec<drive_sync::Change> = Vec::new();
    // Whether the peer named anything that it removed.
    let mut told_removals = false;
    // What the peer still has and this device deleted.
    let mut deleted_here: Vec<String> = Vec::new();
    // Whether the peer lacks the drive's own resource.
    let mut drive_not_at_peer = false;
    // Whether the peer offered the drive's own resource.
    let mut root_offered = false;
    let is_drive = |subject: &str| same_drive(store, subject, drive);
    let drive_subjects = super::engine::collect_drive_subjects(store, &drive_subject).await;
    let vvs = super::engine::build_drive_vvs(store, &drive_subjects);
    let sparse = peer_caps
        .iter()
        .any(|c| c == super::protocol::CAP_SPARSE_SYNC);
    let probed = peer_caps
        .iter()
        .any(|c| c == super::protocol::CAP_SYNC_PROBE);
    let offer = Offer {
        store,
        drive,
        wire,
        sparse,
        probed,
        subjects: drive_subjects,
        vvs,
        chosen: asked || is_chosen_for(store, &remote_key, drive),
        root_left_out: false.into(),
    };
    let mut full_sync_sent = !probed;
    // Our side of the exchange opens at once with a device that somebody chose.
    // For one that the app picked, what goes out depends on who it is.
    let mut waits_for_auth = None;
    if offer.chosen {
        for frame in offer.opening(&remote_agent).await {
            write_frame(&mut send, &frame).await.map_err(io_err)?;
        }
    } else {
        waits_for_auth = Some(tokio::time::Instant::now() + AUTH_BACK_TIMEOUT);
    }

    // Read response frames
    let mut total_imported = 0;
    // What we sent, and whether the remote said we were already level. A sync
    // that pushes a workspace up imports nothing — counting only imports calls
    // that a failure — and one that finds both sides equal moves nothing at
    // all, which is the definition of success.
    let mut total_pushed = 0usize;
    let mut acked_in_sync = false;
    let mut pull_subjects: Vec<String> = Vec::new();
    // Whether the exchange reached its end: `SYNC_OK`, a `SYNC_DIFF` with
    // nothing to push to us, or the `LAST` chunk of the peer's push. A stream
    // that ends before that is a truncated exchange, not a sync (E2).
    let mut exchange_complete = false;
    // Chunks of our own push, each of which the peer answers with `SYNC_OK`
    // or `ERROR` (E3).
    let mut push_chunks = 0usize;
    // Why the peer ended the exchange early, when it said.
    let mut ended_because: Option<String> = None;

    // Read frames until the peer is done
    loop {
        // One read, also when the wait ends halfway: giving it up could lose a
        // part of the length.
        let next = recv.read_u32();
        tokio::pin!(next);
        let mut early = None;
        if let Some(until) = waits_for_auth {
            early = tokio::time::timeout_at(until, &mut next).await.ok();
            if early.is_none() {
                waits_for_auth = None;
                if !offer.may_go_on(&remote_agent, fetching).await {
                    REFUSED_DRIVES.record_failure(&refusal_key, std::time::Instant::now());
                    return Err(NOTHING_TO_SHARE.into());
                }
                for frame in offer.opening(&remote_agent).await {
                    write_frame(&mut send, &frame).await.map_err(io_err)?;
                }
            }
        }
        let read = match early {
            Some(read) => Ok(read),
            None => tokio::time::timeout(EXCHANGE_IDLE_TIMEOUT, next).await,
        };
        let n = match read {
            Ok(Ok(n)) => n,
            Ok(Err(_)) => break,
            Err(_) => {
                ended_because = Some(format!(
                    "no answer for {}s",
                    EXCHANGE_IDLE_TIMEOUT.as_secs()
                ));
                break;
            }
        };
        let len = n as usize;
        if len == 0 || len > super::protocol::IROH_FRAME_MAX_BYTES {
            ended_because = Some(format!("invalid frame length {len}"));
            break;
        }

        let mut buf = vec![0u8; len];
        // In parts, so that a large frame over a slow link counts as moving.
        for part in buf.chunks_mut(READ_PART) {
            tokio::time::timeout(EXCHANGE_IDLE_TIMEOUT, recv.read_exact(part))
                .await
                .map_err(|_| "The other device stopped halfway a message")?
                .map_err(io_err)?;
            progress.moving();
        }

        let tag = buf[0];
        let payload = &buf[1..];

        // Nothing was asked yet, so this answers nothing.
        if waits_for_auth.is_some()
            && matches!(
                tag,
                super::protocol::tag::SYNC_OK
                    | super::protocol::tag::SYNC_RESEND
                    | super::protocol::tag::SYNC_DIFF
                    | super::protocol::tag::SYNC_PUSH
            )
        {
            REFUSED_DRIVES.record_failure(&refusal_key, std::time::Instant::now());
            return Err(NOTHING_TO_SHARE.into());
        }

        match tag {
            super::protocol::tag::DRIVE_SCHEMA => {
                super::schema::receive(store, payload);
            }
            super::protocol::tag::HELLO => {
                // First HELLO from the accept side wins; later ones are
                // ignored. Decoder enforces 64-char cap + UTF-8 + strips
                // control chars, so we don't need to sanitize again here.
                if peer_display_name.is_none() {
                    peer_display_name = super::protocol::decode_hello(payload);
                    if let Some(name) = &peer_display_name {
                        progress.named(name);
                        tracing::info!(
                            "[sync] peer {} introduced itself as \"{}\" (capabilities: {:?})",
                            &remote_key[..remote_key.len().min(12)],
                            name,
                            super::protocol::decode_hello_caps(payload)
                        );
                        // Persist into the known-peers table so any UI that
                        // re-reads `get_known_peers` (flutter dialog, server
                        // sidebar) shows the friendly name without needing
                        // a separate codepath. `add_known_peer` is upsert
                        // and only overwrites `name` when non-empty.
                        // Always, name or not: the drive is what a later
                        // `forget-peer` is authorized against.
                        if asked {
                            add_known_peer_for_drive(store, &remote_key, name, drive);
                        } else if is_paired_peer(store, &remote_key) {
                            add_known_peer(store, &remote_key, name);
                        }
                    }
                }
                continue;
            }
            super::protocol::tag::SYNC_OK => {
                tracing::info!("Peer says drive {drive} is in sync");
                acked_in_sync = true;
                exchange_complete = true;
                break;
            }
            super::protocol::tag::SYNC_RESEND => {
                // Our probe missed: send the full state, once.
                if !full_sync_sent {
                    full_sync_sent = true;
                    tracing::info!("Peer says drive {drive} differs, sending full SYNC");
                    let frame = offer.full_sync(&remote_agent).await;
                    write_frame(&mut send, &frame).await.map_err(io_err)?;
                }
                continue;
            }
            super::protocol::tag::SYNC_DIFF => {
                if let Some(diff) = super::protocol::decode_sync_diff(payload) {
                    tracing::info!(
                        "SYNC_DIFF: server pushes {}, server pulls {}, remove {}",
                        diff.push.len(),
                        diff.pull.len(),
                        diff.remove.len()
                    );
                    progress.expect(diff.push.len());
                    deleted_here = diff
                        .push
                        .iter()
                        .filter(|s| super::tombstones::is_tombstoned(store, s))
                        .cloned()
                        .collect();
                    root_offered = diff.push.iter().any(|s| is_drive(s));
                    drive_not_at_peer = super::first_transfer::sender_lacks_drive(
                        is_drive,
                        &diff.pull,
                        &diff.push,
                        &diff.pull_from,
                    );
                    told_removals = !diff.remove.is_empty();
                    apply_peer_removals(store, &remote_agent, &diff.remove, &diff.remove_commits)
                        .await;
                    pull_subjects = diff.pull;
                    // With no incoming chunks the peer is already waiting for our reply.
                    if diff.push.is_empty() {
                        (total_pushed, push_chunks) = send_requested(
                            &mut send,
                            store,
                            &remote_agent,
                            drive,
                            &pull_subjects,
                            wire,
                        )
                        .await?;
                        exchange_complete = true;
                        break;
                    }
                }
            }
            super::protocol::tag::SYNC_PUSH => {
                let Some(push) = super::protocol::decode_sync_push(payload) else {
                    continue;
                };
                // Owner trust and blob requests only apply to the drive we dialed for.
                // Everything else relies on the peer's own write rights.
                let in_dialed_drive = same_drive(store, &push.drive, drive);
                let may_fill = fetching
                    && (offer.chosen
                        || !rights_known
                        || may_supply(store, &drive_subject, &remote_agent).await);
                let trust_owned = in_dialed_drive && !invited && (paired_for_drive || may_fill);
                if !in_dialed_drive {
                    tracing::warn!(
                        "SYNC_PUSH for {} while syncing {}: applying without owner trust",
                        push.drive,
                        drive
                    );
                }
                // Without trust or rights the peer can still take what we have.
                let refused = in_dialed_drive
                    && !trust_owned
                    && !admitted_for_drive(store, &remote_agent, drive, false, &mut drive_cache)
                        .await;
                refused_push |= refused;
                let (count, blob_requests) = if refused {
                    tracing::info!("[sync] not taking changes to {drive} from this peer");
                    not_taken.extend(
                        push.entries
                            .iter()
                            .filter_map(|e| {
                                drive_sync::Change::update(store, &e.subject, &e.loro_bytes)
                            })
                            .filter(|change| change.is_missing_from(store)),
                    );
                    (0, Vec::new())
                } else {
                    if fetching && in_dialed_drive && !push.last {
                        super::first_transfer::started(store, drive)?;
                    }
                    super::engine::import_sync_push(&push, store, &remote_agent, trust_owned)
                        .await
                        .map_err(|rejected| format!("Dropped incoming SYNC_PUSH: {rejected}"))?
                };
                total_imported += count;
                if !refused {
                    progress.received(push.entries.len());
                }
                if in_dialed_drive {
                    for request in blob_requests {
                        write_frame(&mut send, &request).await.map_err(io_err)?;
                    }
                }
                // Wait for LAST before replying with our own snapshots.
                if push.last {
                    if in_dialed_drive {
                        (total_pushed, push_chunks) = send_requested(
                            &mut send,
                            store,
                            &remote_agent,
                            drive,
                            &pull_subjects,
                            wire,
                        )
                        .await?;
                    }
                    // LAST completes the exchange even when this drive
                    // was unsolicited and we sent nothing back.
                    exchange_complete = true;
                    break;
                }
            }
            super::protocol::tag::ERROR => {
                // [request_id: u16] [code: u16] [message: utf8] (F5,
                // planning/unified-sync.md).
                let code = payload
                    .get(2..4)
                    .map(|b| u16::from_be_bytes([b[0], b[1]]))
                    .unwrap_or(super::protocol::error_code::UNKNOWN);
                let msg =
                    std::str::from_utf8(payload.get(4..).unwrap_or(&[])).unwrap_or("unknown error");
                // A refused push or a refused identity is the peer saying
                // "nothing of yours landed". Going live and reporting
                // `pushed` as if it had would tell the user the opposite of
                // what happened, so this is the outcome of the sync.
                if code == super::protocol::error_code::SYNC_REJECTED
                    || code == super::protocol::error_code::AUTH_REQUIRED
                {
                    tracing::warn!("[sync] peer refused: {msg}");
                    REFUSED_DRIVES.record_failure(&refusal_key, std::time::Instant::now());
                    return Err(format!("Peer refused to sync: {msg}").into());
                }
                // A refusal of our SYNC itself (a drive we may not read, or
                // one the peer does not hold) ends the exchange. Any other
                // ERROR answers a single request, such as one of the blob
                // requests sent while importing; the exchange goes on and
                // still has to reach its end.
                if code == super::protocol::error_code::UNAUTHORIZED_READ
                    || code == super::protocol::error_code::AUTH_FAILED
                {
                    tracing::warn!("Peer returned error: {msg}");
                    if code == super::protocol::error_code::UNAUTHORIZED_READ {
                        REFUSED_DRIVES.record_failure(&refusal_key, std::time::Instant::now());
                    }
                    ended_because = Some(msg.to_string());
                    break;
                }
                tracing::warn!("Peer returned error, continuing: {msg}");
            }
            super::protocol::tag::AUTH => {
                // The remote's best-effort auth-back (see handle_stream). Same
                // verification as any other AUTH — pure signature/timestamp
                // proof of identity, no rights check here. The proof must be
                // signed for *our* node id (that is what `handle_stream` signs
                // it for): a proof the remote captured elsewhere, signed for
                // some other node or origin, does not identify it to us.
                if let Ok(json) = std::str::from_utf8(payload) {
                    match serde_json::from_str::<crate::authentication::AuthValues>(json) {
                        Ok(auth)
                            if normalize_node_id(&auth.requested_subject)
                                != normalize_node_id(&my_node_id.to_string()) =>
                        {
                            tracing::warn!(
                                "[sync] peer's auth-back ignored: signed for {}, not for this node",
                                auth.requested_subject
                            );
                        }
                        Ok(auth) => {
                            match crate::authentication::get_agent_from_auth_values_and_check(
                                Some(auth),
                                store,
                            )
                            .await
                            {
                                Ok(a) => {
                                    tracing::info!(
                                        "[sync] peer {} authenticated back as {a:?}",
                                        &remote_key[..remote_key.len().min(12)]
                                    );
                                    // Whether this agent may have anything of
                                    // ours is `check_read`'s answer, per
                                    // subject — not a question of whether they
                                    // are us. A peer holding a drive shared
                                    // with us is a different agent and has
                                    // every right to sync it.
                                    invalidate_drive_cache_on_identity_change(
                                        &a,
                                        &remote_agent,
                                        &mut drive_cache,
                                    );
                                    remote_agent = a;
                                    if waits_for_auth.take().is_some() {
                                        if !offer.may_go_on(&remote_agent, fetching).await {
                                            REFUSED_DRIVES.record_failure(
                                                &refusal_key,
                                                std::time::Instant::now(),
                                            );
                                            return Err(NOTHING_TO_SHARE.into());
                                        }
                                        for frame in offer.opening(&remote_agent).await {
                                            write_frame(&mut send, &frame).await.map_err(io_err)?;
                                        }
                                    }
                                    if offer.may_know_drive(&remote_agent).await {
                                        for frame in schema.offer(store, drive, &peer_caps).await {
                                            send.write_all(&frame_with_len(&frame))
                                                .await
                                                .map_err(io_err)?;
                                        }
                                    }
                                }
                                Err(e) => {
                                    tracing::debug!("[sync] peer's auth-back rejected: {e}");
                                }
                            }
                        }
                        Err(e) => {
                            tracing::debug!("[sync] invalid auth-back JSON from peer: {e}");
                        }
                    }
                }
            }
            _ => {
                tracing::debug!("Unexpected frame tag from peer: 0x{tag:02x}");
            }
        }
    }

    tracing::info!(
        "sync_drive_with_peer: imported {total_imported} resources from {remote_node_id}"
    );

    // Nothing moved in either direction, and the remote never said we were
    // level: the far side had nothing for us, wanted nothing from us, and never
    // acked us in sync. Report it rather than leave two devices sitting
    // "synced" and blank — but say what actually happened, not whose account it
    // is: a server holding your drive under a different agent is a device you
    // are meant to sync with, so identity is not the story here.
    //
    // The conditions are what matter, not who the peer is. Pushing a workspace
    // up to a device that had none imports nothing and is exactly what someone
    // came here to do; being already in sync (acked) moves nothing and is the
    // happy ending. Only the all-quiet, no-ack case is a real anomaly.
    let because = ended_because
        .map(|reason| format!(" The device said: {reason}."))
        .unwrap_or_default();
    let nothing_moved =
        total_imported == 0 && total_pushed == 0 && deleted_here.is_empty() && !told_removals;
    if nothing_moved && !acked_in_sync && !refused_push {
        return Err(format!(
            "Connected to that device, but nothing synced: it shared nothing \
             readable with you and took nothing of yours ({remote_agent}).{because}"
        )
        .into());
    }
    // Leaving the loop any other way (the stream ended, a refusal of our
    // SYNC, a long silence) cuts the exchange short: whatever arrived was
    // kept, but this is not a completed sync, and the next reconcile has to
    // finish it.
    if !exchange_complete {
        return Err(format!(
            "The sync with that device ended before it finished: received \
             {total_imported} and sent {total_pushed} resources so far.{because}"
        )
        .into());
    }

    // Transition to live mode: reuse the same bi stream for real-time updates.
    // Don't close it — the server's handle_stream will also transition after
    // the sync exchange completes.
    tracing::info!(
        "[live] transitioning to live mode with {}",
        &remote_node_id[..remote_node_id.len().min(12)]
    );
    // Our push, if any, is answered chunk by chunk; those answers arrive on
    // the live read loop, so expect them before it starts reading.
    let push_verdict = (push_chunks > 0).then(|| expect_push_verdict(&remote_key, push_chunks));

    // The peer can't know what was deleted here: it only sees that this device
    // lacks it, and would offer it again at every sync. The other direction
    // goes in `SYNC_DIFF.remove`. Only deletions that somebody signed: the
    // peer checks them like any commit.
    if !deleted_here.is_empty()
        && super::engine::agent_may_read_drive(store, drive, &remote_agent).await
    {
        for subject in &deleted_here {
            // Held here again: the deletion is stale.
            if store.has_stored_resource(&subject.as_str().into()) {
                continue;
            }
            if let Some(json) = super::tombstones::destroy_envelope(store, subject) {
                let frame = super::protocol::encode_commit(0, &json);
                write_frame(&mut send, &frame).await.map_err(io_err)?;
            }
        }
    }

    if !asked && is_own_agent(store, &remote_agent) {
        add_own_device(store, &remote_key, peer_display_name.as_deref());
    }
    let took_all = not_taken.is_empty();
    // Asked after the exchange, which may have brought the drive here.
    let may_know_drive = offer.may_know_drive(&remote_agent).await;
    if acked_in_sync && !refused_push {
        // Level, so the peer holds every File of the drive. It may have bytes
        // that did not arrive here in an earlier sync.
        let readable_by = (!may_know_drive).then_some(&remote_agent);
        for request in super::wanted_blobs::request_missing_files(store, drive, readable_by).await {
            write_frame(&mut send, &request).await.map_err(io_err)?;
        }
    }
    // Told before the link goes live, which can add to it, and whatever becomes
    // of our own push.
    let progress = if took_all {
        Some(progress)
    } else {
        // A dial that somebody asks for trusts the peer with this drive.
        let connect_to_get =
            admitted_for_drive(store, &remote_agent, drive, true, &mut drive_cache).await;
        progress.not_taken(not_taken, connect_to_get);
        None
    };

    // Dial side: when somebody asked for this dial, trust this peer to relay
    // this drive if we own it.
    // The connection goes into the registry with the stream, so a re-dial
    // replaces (and closes) the link it supersedes instead of leaking it.
    register_live_peer(
        remote_key.clone(),
        Some(crate::Subject::from(drive).pure_id()),
        send,
        recv,
        store.clone(),
        remote_agent.clone(),
        true,
        asked.then(|| drive.to_string()),
        may_know_drive,
        Some(conn),
        peer_caps.clone(),
    );

    // Written to the socket is not landed (E3): a push the peer refused
    // (quota, not enrolled) used to be reported as pushed and the peer
    // stamped as synced. Wait for its verdict. A refusal closes the link,
    // as one during the handshake does; a push left unanswered keeps it, since
    // the data may still land, but is reported as not confirmed.
    if let Some(verdict) = push_verdict {
        if let Err(reason) = await_push_verdict(&remote_key, push_chunks, verdict).await {
            if reason.starts_with("Peer refused") {
                tracing::warn!("[sync] {reason}");
                remove_live_peer_any_quiet(&remote_key);
                REFUSED_DRIVES.record_failure(&refusal_key, std::time::Instant::now());
                return Err(reason.into());
            }
            tracing::warn!("[sync] pushed {total_pushed} resources, but {reason}");
            return Err(format!("Pushed {total_pushed} resources, but {reason}").into());
        }
    }

    REFUSED_DRIVES.record_success(&refusal_key);
    if let Some(progress) = progress {
        if store.waits_for_blobs_since(drive).is_some() {
            // The resources are here, but files are still on their way.
            tokio::spawn(done_after_files(store.clone(), drive.to_string(), progress));
        } else {
            progress.done();
        }
        // A peer that was not told of the drive's own resource can't ask for it,
        // so it says nothing about having the drive unless it offers it.
        let peer_has_said = root_offered || !offer.root_left_out.load(Ordering::Relaxed);
        // Who may not supply the drive does not say that all of it is here.
        if peer_has_said
            && (offer.chosen
                || !rights_known
                || may_supply(store, &drive_subject, &remote_agent).await)
        {
            super::first_transfer::completed(store, drive, &remote_key, !drive_not_at_peer)?;
        }
        if let Ok(home) = store.private_drive_subject() {
            if peer_has_said && same_drive(store, &home, drive) {
                if drive_not_at_peer {
                    store.private_drive_given_to(&home, &remote_key)?;
                } else if !store.private_drive_was_given_to(&home, &remote_key) {
                    store.mark_private_drive_synced(&home)?;
                }
            }
        }
    }
    // The exchange completed and this is a real peer we hold a drive with —
    // stamp it so the UI can show when we last synced, and remember where it
    // lives now (relay + direct addrs) so the next dial skips discovery.
    // A device the app found by itself is not added to the list here.
    if asked || is_paired_peer(store, &remote_key) {
        if took_all {
            mark_peer_synced(
                store,
                &remote_key,
                Some(total_pushed as u32),
                Some(total_imported as u32),
            );
        }
        if let Some(info) = endpoint.remote_info(node_id).await {
            let addr =
                iroh::EndpointAddr::from_parts(info.id(), info.into_addrs().map(|a| a.into_addr()));
            remember_peer_addr(
                store,
                &remote_key,
                addr.relay_urls().next().map(|u| u.to_string()),
                addr.ip_addrs().map(|a| a.to_string()).collect(),
            );
        }
    }

    // Remember which drive this node syncs, so it can rebuild this link on its
    // own after a restart. The auto-connect loop above reads `get_active_drive`
    // and sleeps while it is `None` — and `None` is exactly what a device that
    // *received* its drive by pairing has: only `create_drive` and a secret
    // carrying an `initial_drive` ever set it, and the browser's secret carries
    // just a key. Such a pair reconnects only when a human presses "Sync now".
    //
    // Recorded here, after a completed exchange, rather than on the way in: by
    // this point the peer has proved it holds our agent key and the drive has
    // survived the reconcile, so the value is one we're willing to dial again
    // unattended. Only when there is none: most syncs fetch some other drive in
    // the background, and that must not move the person to it.
    if store.get_active_drive().is_none() {
        remember_synced_drive(store, &agent.subject, drive);
    }

    // The link's own worker may have stopped by now. Not awaited: the peer
    // answers each edit on this link.
    if super::outbox::retry_after_sync(store, drive).await > 0 {
        let (store, peer) = (store.clone(), remote_key.clone());
        tokio::spawn(async move {
            if let Err(e) = drain_outbox_to_live_peer(&store, &peer).await {
                tracing::warn!("[sync] edits could not be sent again: {e}");
            }
        });
    }

    Ok(PeerSyncOutcome {
        count: total_imported,
        pushed: total_pushed,
        in_sync: acked_in_sync,
        not_taken: !took_all,
        probe_hit: acked_in_sync && probed && !full_sync_sent,
        peer_name: peer_display_name,
    })
}

/// Why an automatic dial ends before the exchange: the drive is here and the
/// other device may read nothing of it, or it may not supply the drive.
const NOTHING_TO_SHARE: &str = "The other device has no rights on this drive";

/// What this device sends to open an exchange about `drive`.
struct Offer<'a> {
    store: &'a Db,
    drive: &'a str,
    wire: super::engine::WireScheme,
    /// The peer speaks `sparse-sync`.
    sparse: bool,
    /// The peer speaks `sync-probe`.
    probed: bool,
    subjects: std::collections::HashSet<String>,
    vvs: super::engine::DriveVectors,
    /// Somebody asked for this dial, or paired or invited the device for the
    /// drive. For a device that the app picked by itself, the rights of the
    /// agent it proved decide what it is told.
    chosen: bool,
    /// The full `SYNC` went out without the drive's own resource.
    root_left_out: std::sync::atomic::AtomicBool,
}

impl Offer<'_> {
    /// Whether `agent` may know everything that is here of the drive, and who
    /// this device is.
    async fn may_know_drive(&self, agent: &ForAgent) -> bool {
        self.chosen
            || is_own_agent(self.store, agent)
            || super::engine::agent_may_read_drive(self.store, self.drive, agent).await
    }

    /// Whether `agent` may know of anything that is here of the drive. If not,
    /// a sync has nothing to bring: this device would send nothing, and the
    /// other one its whole copy, which is not taken from it either.
    async fn may_know_any(&self, agent: &ForAgent) -> bool {
        self.may_know_drive(agent).await || !self.readable(agent).await.is_empty()
    }

    /// Whether to open the exchange with a device that the app picked by itself.
    async fn may_go_on(&self, agent: &ForAgent, fetching: bool) -> bool {
        if fetching {
            // What is not here can't say who may supply it.
            super::first_transfer::may_bring(self.store, self.drive, agent)
        } else {
            self.may_know_any(agent).await
        }
    }

    /// The version vectors of what `agent` may read.
    async fn readable(&self, agent: &ForAgent) -> super::engine::DriveVectors {
        super::engine::build_readable_drive_vvs(self.store, self.drive, &self.subjects, agent).await
    }

    /// Our `HELLO`, and the first frame about the drive. The `HELLO` always
    /// goes: it lists what this build speaks. An empty name is none.
    ///
    /// Hash first when the peer can answer a probe: one hash instead of the
    /// drive's version vectors. `SYNC_OK` ends it; `SYNC_RESEND` makes us send
    /// the full `SYNC`. The peer hashes what our identity may read, we hash
    /// everything we hold, so a miss is expected whenever we hold more than it
    /// may show us. Peers without `sync-probe` get the full `SYNC` straight
    /// away.
    async fn opening(&self, agent: &ForAgent) -> [Vec<u8>; 2] {
        use super::{engine, protocol};
        let name = if self.may_know_drive(agent).await {
            effective_device_name(self.store)
        } else {
            String::new()
        };
        let first = if !self.probed {
            self.full_sync(agent).await
        } else if self.sparse {
            let hash = engine::compute_drive_hash_v2(&self.wire_vvs(&self.vvs));
            protocol::encode_sync_probe_v2(&self.wire.subject(self.drive), &hash)
        } else {
            let hash = engine::compute_drive_hash(&self.wire_vvs(&self.vvs));
            protocol::encode_sync_probe(&self.wire.subject(self.drive), &hash)
        };
        [protocol::encode_hello(&name), first]
    }

    /// The full `SYNC`, with the resources that `agent` may know of: sparse
    /// vectors and hash v2 for a peer that speaks `sparse-sync`, else the dense
    /// peer table and hash v1 (R x R numbers).
    async fn full_sync(&self, agent: &ForAgent) -> Vec<u8> {
        use super::{engine, protocol};
        let readable;
        let vvs = if self.chosen || is_own_agent(self.store, agent) {
            &self.vvs
        } else {
            readable = self.readable(agent).await;
            &readable
        };
        let has_root = vvs.keys().any(|s| same_drive(self.store, s, self.drive));
        self.root_left_out.store(!has_root, Ordering::Relaxed);
        if self.sparse {
            let wire_vvs = self.wire_vvs(vvs);
            let hash = engine::compute_drive_hash_v2(&wire_vvs);
            return protocol::encode_sync_sparse(&self.wire.subject(self.drive), &hash, &wire_vvs);
        }
        engine::encode_dense_sync(self.drive, vvs, Some(self.wire))
    }

    /// Version vectors in the peer's subject spelling, which is what it hashes.
    fn wire_vvs(&self, vvs: &super::engine::DriveVectors) -> super::engine::DriveVectors {
        vvs.iter()
            .map(|(subject, vv)| (self.wire.subject(subject), vv.clone()))
            .collect()
    }
}

/// Whether `agent` may supply the content of `drive`, going by the drive's own
/// resource here: it may change the drive or made it, or the drive is public.
async fn may_supply(store: &Db, drive: &crate::Subject, agent: &ForAgent) -> bool {
    let Ok(root) = store.get_resource(drive).await else {
        return false;
    };
    let ForAgent::AgentSubject(subject) = agent else {
        return crate::hierarchy::check_read(store, &root, agent)
            .await
            .is_ok();
    };
    let made_by = root.genesis_signer().map(crate::Subject::from);
    made_by.is_some_and(|maker| maker.pure_id() == subject.pure_id())
        || crate::hierarchy::check_write(store, &root, agent)
            .await
            .is_ok()
        || crate::hierarchy::check_read(store, &root, &ForAgent::Public)
            .await
            .is_ok()
}

/// How long the bytes of files may stay away before the other side is taken not
/// to have them.
const FILES_IDLE: std::time::Duration = std::time::Duration::from_secs(30);

/// Ends `progress` once the bytes of files that were asked for are here. The
/// other side may lack them as well, so it does not wait for them forever.
async fn done_after_files(store: Db, drive: String, progress: drive_sync::Run) {
    while let Some(since) = store.waits_for_blobs_since(&drive) {
        if since.elapsed() > FILES_IDLE {
            tracing::warn!("[sync] some files of {drive} did not arrive; asking again next sync");
            break;
        }
        progress.moving();
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    progress.done();
}

/// Makes `drive` the active one after `agent` synced it. Not when someone else is
/// signed in by now, or nobody: signing out during a sync would otherwise put
/// the drive back in front of the next account on this device.
fn remember_synced_drive(store: &Db, agent: &crate::Subject, drive: &str) {
    let still_signed_in = store
        .get_default_agent()
        .is_ok_and(|now| now.subject == *agent);
    if !still_signed_in || store.get_active_drive().as_deref() == Some(drive) {
        return;
    }
    if let Err(e) = store.set_active_drive(drive) {
        tracing::warn!("[sync] could not remember the drive to reconnect to: {e}");
    }
}

// ── Known peers (persisted in DB) ────────────────────────────────────────

const KNOWN_PEERS_KEY: &[u8] = b"_iroh_known_peers_v2";

/// A known peer with optional device name.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct KnownPeer {
    pub node_id: String,
    pub name: String,
    /// What the LAST completed sync with this peer moved, in resources. A
    /// per-sync figure rather than a lifetime total on purpose: a running
    /// counter has to survive re-pairs, store resets and partial syncs, and
    /// quietly becomes fiction the first time one of those is missed. These
    /// two are checkable against the number the sync itself reported.
    #[serde(default)]
    pub last_sent: Option<u32>,
    #[serde(default)]
    pub last_received: Option<u32>,
    /// Unix millis of the last successful sync with this peer, if ever. Absent
    /// for peers stored before this was tracked (serde default), so the UI shows
    /// "not yet" rather than a bogus epoch time.
    #[serde(default)]
    pub last_synced: Option<i64>,
    /// The peer's relay URL, captured from a live connection. Re-dialing with
    /// this avoids a pkarr lookup — which is the difference between reconnecting
    /// reliably and timing out on networks where hole-punching is blocked.
    #[serde(default)]
    pub relay_url: Option<String>,
    /// The peer's last-known direct socket addresses ("ip:port"), captured from
    /// a live connection. A hint alongside the relay, not a requirement.
    #[serde(default)]
    pub direct_addrs: Vec<String>,
    /// The drives somebody asked this node to dial the peer for. A dial the app
    /// makes by itself adds none. On a link we dialed, the
    /// peer may relay these drives when we own them (see [`LiveLink`]). It is
    /// also what a `forget-peer` request is authorized against: whoever may
    /// write one of these drives chose to sync it with that device, and may
    /// undo that.
    /// Empty for peers recorded before this was tracked; those can only be
    /// forgotten by the node's own agent.
    #[serde(default)]
    pub drives: Vec<String>,
    /// Those of `drives` it was only remembered for because it redeemed an
    /// invite made here. This device dials it for them, but it relays nothing
    /// on our authority: its agent needs rights of its own on the drive.
    /// [`choose_peer`] ends that.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub invited_to: Vec<String>,
    /// The account this device was signed in to when the peer proved the same
    /// one ([`is_own_agent`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_device_of: Option<String>,
}

impl KnownPeer {
    fn predates_drive_list(&self) -> bool {
        self.drives.is_empty() && self.own_device_of.is_none()
    }

    /// Whether to sync `drive` with this device without being asked: the
    /// person paired it for that drive, or it is their own device. A pairing
    /// without a list predates the list, so it is unknown rather than none and
    /// keeps syncing. What is sent still depends on what the peer may read.
    /// A device the app found by itself has no list either, but is known by
    /// its account.
    pub fn syncs_drive(&self, store: &Db, drive: &str) -> bool {
        let target = crate::Subject::from(drive).pure_id();
        let own = store.get_default_agent().map(|a| a.subject.pure_id()).ok();
        self.predates_drive_list()
            || (own.is_some() && self.own_device_of == own)
            || self
                .drives
                .iter()
                .any(|id| crate::Subject::from(id.as_str()).pure_id() == target)
    }
}

/// Whether somebody asked this node to dial `node_id` for `drive`.
fn is_paired_for(store: &Db, node_id: &str, drive: &str) -> bool {
    let key = normalize_node_id(node_id);
    get_known_peers(store)
        .iter()
        .filter(|p| normalize_node_id(&p.node_id) == key)
        .flat_map(|p| &p.drives)
        .any(|d| same_drive(store, d, drive))
}

/// Whether somebody chose `node_id` for `drive`: paired it for the drive (or
/// for any, before that was kept) or invited it.
fn is_chosen_for(store: &Db, node_id: &str, drive: &str) -> bool {
    let key = normalize_node_id(node_id);
    is_paired_for(store, &key, drive)
        || get_known_peers(store)
            .iter()
            .any(|p| normalize_node_id(&p.node_id) == key && p.predates_drive_list())
}

/// Remember a device of this account that the app found by itself, for no drive
/// in particular. Keeps what is known of a device that is on the list already.
fn add_own_device(store: &Db, node_id: &str, name: Option<&str>) {
    if is_paired_peer(store, node_id) {
        return;
    }
    let mut peers = get_known_peers(store);
    peers.push(KnownPeer {
        node_id: normalize_node_id(node_id),
        name: name.unwrap_or_default().to_string(),
        last_sent: None,
        last_received: None,
        last_synced: None,
        relay_url: None,
        direct_addrs: Vec::new(),
        drives: Vec::new(),
        invited_to: Vec::new(),
        own_device_of: store.get_default_agent().map(|a| a.subject.pure_id()).ok(),
    });
    let _ = store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        KNOWN_PEERS_KEY,
        &serde_json::to_vec(&peers).unwrap_or_default(),
    );
    let _ = store.flush();
}

/// Record that a paired device proved the account of this one. Does not add
/// an unknown device to the list.
fn remember_own_device(store: &Db, node_id: &str) {
    let own = store.get_default_agent().map(|a| a.subject.pure_id()).ok();
    let key = normalize_node_id(node_id);
    let mut peers = get_known_peers(store);
    let Some(peer) = peers
        .iter_mut()
        .find(|p| normalize_node_id(&p.node_id) == key && p.own_device_of != own)
    else {
        return;
    };
    peer.own_device_of = own;
    let _ = store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        KNOWN_PEERS_KEY,
        &serde_json::to_vec(&peers).unwrap_or_default(),
    );
}

/// Get all known peers from the DB.
/// Whether this node's user deliberately paired with `node_id`.
///
/// Only the initiator side records a peer (`add_known_peer` is called after we
/// dial and the remote says HELLO); the accept side deliberately does not, on
/// the grounds that the local user never chose an unsolicited inbound
/// connection. So this answers "did the owner of this node choose to sync with
/// that one", which is the authority a replica needs — rather than an ACL entry
/// the owner has to write by hand for every device and every drive.
pub fn is_paired_peer(store: &Db, node_id: &str) -> bool {
    let key = normalize_node_id(node_id);

    get_known_peers(store)
        .iter()
        .any(|p| normalize_node_id(&p.node_id) == key)
}

/// Whether `node_id` is only known for `drive` because it redeemed an invite
/// made here ([`KnownPeer::invited_to`]).
pub(super) fn is_invited_to(store: &Db, node_id: &str, drive: &str) -> bool {
    let key = normalize_node_id(node_id);
    get_known_peers(store).iter().any(|p| {
        normalize_node_id(&p.node_id) == key
            && p.invited_to.iter().any(|d| same_drive(store, d, drive))
    })
}

pub fn get_known_peers(store: &Db) -> Vec<KnownPeer> {
    if let Ok(Some(bytes)) = store
        .kv
        .get(crate::db::trees::Tree::PluginMeta, KNOWN_PEERS_KEY)
    {
        serde_json::from_slice(&bytes).unwrap_or_default()
    } else {
        vec![]
    }
}

/// Add a peer to the known peers list. Updates name if already known.
pub fn add_known_peer(store: &Db, node_id: &str, name: &str) {
    add_known_peer_for_drive(store, node_id, name, "");
}

/// Record that a peer this device already knows was asked for `drive` as well.
/// Does nothing for an unknown peer: only a completed dial makes one known.
fn note_drive_dialed(store: &Db, node_id: &str, drive: &str) {
    let key = normalize_node_id(node_id);
    if is_paired_peer(store, &key) && !is_paired_for(store, &key, drive) {
        add_known_peer_for_drive(store, &key, "", drive);
    }
}

/// [`add_known_peer`], also recording `drive` (when non-empty) as one of the
/// drives this node dialed the peer for. See [`KnownPeer::drives`].
pub fn add_known_peer_for_drive(store: &Db, node_id: &str, name: &str, drive: &str) {
    upsert_known_peer(store, node_id, name, drive, false);
}

/// The person paired with this device themselves: end what it only had through
/// an invite for `drive` ([`KnownPeer::invited_to`]), so that it counts as a
/// device they chose. Does not add an unknown one.
///
/// Apart from [`add_known_peer_for_drive`], which automatic dials, "sync now"
/// and a rename go through too: none of those is a choice to trust the device.
/// Call it only where the person entered, scanned or confirmed a pairing code.
pub fn choose_peer(store: &Db, node_id: &str, drive: &str) {
    if !is_invited_to(store, node_id, drive) {
        return;
    }
    let key = normalize_node_id(node_id);
    let mut peers = get_known_peers(store);
    for peer in &mut peers {
        if normalize_node_id(&peer.node_id) == key {
            peer.invited_to.retain(|d| !same_drive(store, d, drive));
        }
    }
    let _ = store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        KNOWN_PEERS_KEY,
        &serde_json::to_vec(&peers).unwrap_or_default(),
    );
    let _ = store.flush();
}

pub(super) fn upsert_known_peer(store: &Db, node_id: &str, name: &str, drive: &str, invited: bool) {
    let key = normalize_node_id(node_id);
    let mut peers = get_known_peers(store);
    if let Some(existing) = peers
        .iter_mut()
        .find(|p| normalize_node_id(&p.node_id) == key)
    {
        if !name.is_empty() {
            existing.name = name.to_string();
        }
        if invited && !existing.drives.iter().any(|d| same_drive(store, d, drive)) {
            existing.invited_to.push(drive.to_string());
        }
        if !drive.is_empty() && !existing.drives.iter().any(|d| d == drive) {
            existing.drives.push(drive.to_string());
        }
    } else {
        peers.push(KnownPeer {
            node_id: key,
            drives: if drive.is_empty() {
                vec![]
            } else {
                vec![drive.to_string()]
            },
            invited_to: invited.then(|| drive.to_string()).into_iter().collect(),
            last_sent: None,
            last_received: None,
            name: name.to_string(),
            last_synced: None,
            relay_url: None,
            direct_addrs: Vec::new(),
            own_device_of: None,
        });
    }
    let _ = store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        KNOWN_PEERS_KEY,
        &serde_json::to_vec(&peers).unwrap_or_default(),
    );
    // Durable now: a paired peer that vanishes on the next app kill means a
    // re-scan. These writes are rare (pairing / first sync), so the fsync cost
    // is negligible.
    let _ = store.flush();
}

/// Remember where a peer can be reached, captured from a live connection. Stored
/// so the next dial can skip discovery and go straight to the relay. Empty
/// values are ignored so a momentary lack of info never erases a good address.
pub fn remember_peer_addr(
    store: &Db,
    node_id: &str,
    relay_url: Option<String>,
    direct_addrs: Vec<String>,
) {
    if relay_url.is_none() && direct_addrs.is_empty() {
        return;
    }
    let key = normalize_node_id(node_id);
    let mut peers = get_known_peers(store);
    let entry = if let Some(existing) = peers
        .iter_mut()
        .find(|p| normalize_node_id(&p.node_id) == key)
    {
        existing
    } else {
        peers.push(KnownPeer {
            node_id: key.clone(),
            last_sent: None,
            last_received: None,
            name: String::new(),
            last_synced: None,
            relay_url: None,
            direct_addrs: Vec::new(),
            drives: Vec::new(),
            invited_to: Vec::new(),
            own_device_of: None,
        });
        peers.last_mut().unwrap()
    };
    if relay_url.is_some() {
        entry.relay_url = relay_url;
    }
    if !direct_addrs.is_empty() {
        entry.direct_addrs = direct_addrs;
    }
    let _ = store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        KNOWN_PEERS_KEY,
        &serde_json::to_vec(&peers).unwrap_or_default(),
    );
    // Durable now: a paired peer that vanishes on the next app kill means a
    // re-scan. These writes are rare (pairing / first sync), so the fsync cost
    // is negligible.
    let _ = store.flush();
}

/// Build a dial target for a peer, preferring a stored relay/address hint over a
/// bare node id. The bare id forces Iroh to discover the address via pkarr,
/// which is exactly what fails on restrictive networks; a stored relay url lets
/// the connection go straight through the relay.
pub(crate) fn dial_target(store: &Db, node_id: NodeId) -> iroh::EndpointAddr {
    let key = node_id.to_string();
    for peer in get_known_peers(store) {
        if normalize_node_id(&peer.node_id) != normalize_node_id(&key) {
            continue;
        }
        let mut addr = iroh::EndpointAddr::new(node_id);
        if let Some(relay) = peer.relay_url.as_deref().and_then(|s| s.parse().ok()) {
            addr = addr.with_relay_url(relay);
        }
        let socks = peer
            .direct_addrs
            .iter()
            .filter_map(|s| s.parse::<std::net::SocketAddr>().ok());
        for sock in socks {
            addr = addr.with_ip_addr(sock);
        }
        return addr;
    }
    iroh::EndpointAddr::new(node_id)
}

/// Stamp a peer's `last_synced` to now, upserting it if unknown. Called when a
/// sync exchange with the peer completes, so the UI can say "synced 2m ago"
/// without a separate bookkeeping path.
/// Record a completed sync with `node_id`.
///
/// `sent` / `received` are optional because the two sides know different
/// things: the dialling side tallies both directions itself, while the
/// accepting side answers frames through the engine and only counts what came
/// in. Reporting an unknown figure as 0 would be the same class of lie this
/// status work exists to remove, so absent stays absent.
/// Record a sync against a peer we ALREADY know, and do nothing otherwise.
///
/// For the accepting side. `mark_peer_synced` inserts a `KnownPeer` when it
/// finds none, which is right when we did the dialling — choosing to dial is
/// the consent. On the accept side the peer chose us, so inserting would hand
/// any stranger who completes a handshake a permanent entry in known-peers, and
/// with it an auto-reconnect slot that no pairing ever granted.
pub fn mark_known_peer_synced(store: &Db, node_id: &str, sent: Option<u32>, received: Option<u32>) {
    if !is_paired_peer(store, node_id) {
        return;
    }

    mark_peer_synced(store, node_id, sent, received);
}

pub fn mark_peer_synced(store: &Db, node_id: &str, sent: Option<u32>, received: Option<u32>) {
    let key = normalize_node_id(node_id);
    let mut peers = get_known_peers(store);
    let now = crate::utils::now();
    if let Some(existing) = peers
        .iter_mut()
        .find(|p| normalize_node_id(&p.node_id) == key)
    {
        existing.last_synced = Some(now);
        existing.last_sent = sent;
        existing.last_received = received;
    } else {
        peers.push(KnownPeer {
            node_id: key,
            name: String::new(),
            last_sent: sent,
            last_received: received,
            last_synced: Some(now),
            relay_url: None,
            direct_addrs: Vec::new(),
            drives: Vec::new(),
            invited_to: Vec::new(),
            own_device_of: None,
        });
    }
    let _ = store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        KNOWN_PEERS_KEY,
        &serde_json::to_vec(&peers).unwrap_or_default(),
    );
    // Durable now: a paired peer that vanishes on the next app kill means a
    // re-scan. These writes are rare (pairing / first sync), so the fsync cost
    // is negligible.
    let _ = store.flush();
}

/// Remove a peer from the known peers list.
pub fn remove_known_peer(store: &Db, node_id: &str) {
    let key = normalize_node_id(node_id);
    let mut peers = get_known_peers(store);
    peers.retain(|p| normalize_node_id(&p.node_id) != key);
    let _ = store.kv.insert(
        crate::db::trees::Tree::PluginMeta,
        KNOWN_PEERS_KEY,
        &serde_json::to_vec(&peers).unwrap_or_default(),
    );
    // Durable now: a paired peer that vanishes on the next app kill means a
    // re-scan. These writes are rare (pairing / first sync), so the fsync cost
    // is negligible.
    let _ = store.flush();
}

/// Write the length and payload separately so even large pushes need no framing copy.
pub(super) async fn write_frame(
    send: &mut iroh::endpoint::SendStream,
    frame: &[u8],
) -> Result<(), String> {
    send.write_all(&(frame.len() as u32).to_be_bytes())
        .await
        .map_err(|e| e.to_string())?;
    send.write_all(frame).await.map_err(|e| e.to_string())
}

/// Serve the peer's pull list, either immediately after SYNC_DIFF or after
/// the last chunk of its own push. Return the number of resources for
/// reporting and the number of chunks for the live verdict waiter.
async fn send_requested(
    send: &mut iroh::endpoint::SendStream,
    store: &Db,
    agent: &ForAgent,
    drive: &str,
    subjects: &[String],
    wire: super::engine::WireScheme,
) -> crate::errors::AtomicResult<(usize, usize)> {
    if subjects.is_empty() {
        return Ok((0, 0));
    }
    let entries = super::engine::collect_readable_snapshots(store, agent, subjects).await;
    let mut push_chunks = 0;
    if !entries.is_empty() {
        for chunk in super::engine::sync_push_chunks_for_wire(store, drive, &entries, wire) {
            write_frame(send, &chunk).await.map_err(io_err)?;
            push_chunks += 1;
        }
        tracing::info!("Pushed {} resources to peer", entries.len());
    }
    Ok((entries.len(), push_chunks))
}

/// The `ERROR` frame a peer gets for sending `tag` before it authenticated.
fn auth_required_error(tag: u8) -> Vec<u8> {
    super::protocol::encode_error(
        0,
        super::protocol::error_code::AUTH_REQUIRED,
        &format!("AUTH required before frame 0x{tag:02x}"),
    )
}

/// Prefix a frame with the u32 length the Iroh stream framing expects.
fn frame_with_len(frame: &[u8]) -> Vec<u8> {
    let mut framed = Vec::with_capacity(4 + frame.len());
    framed.extend_from_slice(&(frame.len() as u32).to_be_bytes());
    framed.extend_from_slice(frame);
    framed
}

/// Write `frames`, close our half of the stream, and wait (briefly) for the
/// peer to acknowledge them. Best effort: the peer is being refused, so a
/// failed write changes nothing. The wait matters, though: the caller
/// returns straight after, `accept` then drops the connection, and QUIC
/// would discard anything not yet delivered — the peer would see a closed
/// stream with no ERROR in it, which is the silence this exists to replace.
pub(super) async fn refuse_stream(send: &mut iroh::endpoint::SendStream, frames: &[Vec<u8>]) {
    for frame in frames {
        let _ = send.write_all(&frame_with_len(frame)).await;
    }
    let _ = send.finish();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), send.stopped()).await;
}

/// The drive an `AUTH` frame was signed for (`requestedSubject`). `None`
/// when the payload does not parse — a frame that did not parse did not
/// authenticate either, so nothing is bound.
pub(super) fn auth_requested_subject(payload: &[u8]) -> Option<String> {
    let json = std::str::from_utf8(payload).ok()?;
    let auth: crate::authentication::AuthValues = serde_json::from_str(json).ok()?;
    Some(auth.requested_subject)
}

/// What a dialer signs in its AUTH: the drive it wants, bound to the node it
/// is dialing. The node id rides in the fragment slot the WS CHALLENGE nonce
/// uses (`split_challenge_fragment`), so the signed string keeps its
/// `"{requestedSubject} {timestamp}"` shape.
pub fn auth_subject_for(drive: &str, responder_node_id: &str) -> String {
    format!("{drive}#{}", normalize_node_id(responder_node_id))
}

fn is_web_address(subject: &str) -> bool {
    url::Url::parse(subject).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
}

/// One AUTH policy for every peer (Iroh) link: the handshake and the live
/// loop, the side that dialed and the side that was dialed. A peer link
/// carries no origin binding, so a proof is pinned by the node id in its
/// `requestedSubject`. Only two shapes are honoured:
///
///  - `drive#thisNode`: the ordinary node-bound proof, held to this node's id
///    by [`engine::AuthChallenge::Issued`]. The drive is never a web address.
///    Every dialer at v0.41.0 or later sends this; see [`auth_subject_for`].
///  - on the side that dialed, a fragment-less proof that names this node's
///    own id: the responder's best-effort auth-back, which it signs for the
///    node it is answering (us).
///
/// Every other shape is refused, so no proof signed for another subject — a
/// node id, a challenge answer, an http origin — decides who the link is, even
/// when a paired peer sends one. A dialer older than v0.41.0 omits the node
/// binding and must update before peer-to-peer sync works.
pub(super) async fn handle_peer_auth_frame(
    payload: &[u8],
    store: &Db,
    agent: &mut ForAgent,
    my_node_key: &str,
    initiated_by_us: bool,
) -> Vec<Vec<u8>> {
    let requested = auth_requested_subject(payload);
    let parsed = requested
        .as_deref()
        .map(super::protocol::split_challenge_fragment);
    let honoured = match parsed {
        // A fragment is present; `handle_auth_frame` holds it to this node's id.
        // The part before it names a drive. Drives with a web address do not
        // sync between nodes.
        Some((base, Some(_))) => !is_web_address(base),
        // Fragment-less: only the responder's auth-back, on the side we dialed.
        Some((base, None)) => initiated_by_us && normalize_node_id(base) == my_node_key,
        None => false,
    };
    if !honoured {
        return vec![super::protocol::encode_error(
            0,
            super::protocol::error_code::AUTH_FAILED,
            "Auth failed: the AUTH proof must name this node (requestedSubject `drive#nodeId`)",
        )];
    }
    super::engine::handle_auth_frame(
        payload,
        store,
        agent,
        super::engine::AuthBinding::Unbound,
        super::engine::AuthChallenge::Issued(my_node_key),
    )
    .await
}

/// Accept a handshake and hand the stream to live sync when the exchange ends.
/// The peer statistics count entries in acknowledged pushes.
async fn handle_stream(
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
    store: Db,
    remote_id: String,
    my_node_id: String,
) -> anyhow::Result<usize> {
    use super::{
        engine::{self, Request},
        protocol::{self, tag},
    };
    let remote_key = normalize_node_id(&remote_id);
    let my_node_key = normalize_node_id(&my_node_id);
    let mut agent = ForAgent::Public;
    // The drive the peer's AUTH was signed for. The AUTH proof is bound to
    // this (`requestedSubject` is what the signature covers), so a proof
    // minted for one drive must not open a SYNC on another. Set once, when
    // the AUTH succeeds; checked against every handshake SYNC / SYNC_PUSH.
    let mut bound_drive: Option<crate::Subject> = None;
    let mut schema = super::schema::SchemaSent::default();
    let mut peer_display_name: Option<String> = None;
    // What the dialer listed in its HELLO, which precedes its SYNC. A dialer
    // that sends none predates the rename and is answered in `did:ad:`.
    let mut peer_caps: Vec<String> = Vec::new();
    let mut progress: Option<drive_sync::Run> = None;

    while let Ok(n) = recv.read_u32().await {
        let len = n as usize;

        // `agent` is still `Public` until AUTH succeeds — and stays `Public`
        // for a peer that never authenticates at all. Either way, "no proven
        // identity yet" is exactly when this frame budget should be tight:
        // an unauthenticated dialer (anyone who learned our NodeID via pkarr
        // discovery, same threat model as F9) shouldn't be able to force a
        // 50MB allocation before proving who they are. Once `agent` carries
        // a real identity, subsequent frames (bulk SYNC_PUSH payloads etc.)
        // get the larger, authenticated-connection budget.
        let frame_cap = if matches!(agent, ForAgent::Public) {
            super::protocol::IROH_PREAUTH_FRAME_MAX_BYTES
        } else {
            super::protocol::IROH_FRAME_MAX_BYTES
        };
        if len == 0 || len > frame_cap {
            break;
        }

        let mut buf = vec![0u8; len];
        recv.read_exact(&mut buf).await.map_err(io_err)?;
        let tag = buf[0]; // len is nonzero
        let payload = &buf[1..];

        // Fail closed on identity (planning/serverless-p2p.md, principle 5;
        // planning/authorization-sync.md phase 1). Until an AUTH has
        // succeeded, the only frame this loop processes is AUTH. Anything
        // else — SYNC, SYNC_PUSH, even HELLO — gets an ERROR and the stream
        // closed, rather than being handled as `Public`. "Public semantics"
        // was never nothing: an unauthenticated SYNC still walked the drive
        // and served every publicly readable subject, and an unauthenticated
        // SYNC_PUSH could bootstrap a brand-new drive onto an open node. A
        // dialer that wants either can say who it is first; every initiator
        // in this codebase already does.
        if matches!(agent, ForAgent::Public) && tag != tag::AUTH {
            tracing::warn!(
                "[accept] closing: 0x{tag:02x} from {} before AUTH",
                &remote_key[..remote_key.len().min(12)]
            );
            refuse_stream(&mut send, &[auth_required_error(tag)]).await;
            return Ok(0);
        }

        // Inspect the same decoded request the engine will handle. Malformed
        // frames still get the engine's normal error response.
        let request = Request::decode(tag, payload);
        let subject = |s: &str| crate::Subject::from_raw(s, store.get_base_domain().as_deref());
        let named = match &request {
            Request::Sync(sync) => Some(subject(&sync.drive)),
            Request::Push(push) => Some(subject(&push.drive)),
            Request::Raw(tag::CALL, data) => super::call::frame_drive(data).as_deref().map(subject),
            Request::Raw(tag::INVITE, data) => {
                super::invite::frame_drive(data).as_deref().map(subject)
            }
            _ => None,
        };
        if let (Some(bound), Some(named)) = (&bound_drive, named) {
            if &named != bound {
                tracing::warn!(
                    "[accept] closing: {} authenticated for {bound} but sent 0x{tag:02x} for {named}",
                    &remote_key[..remote_key.len().min(12)]
                );
                refuse_stream(
                    &mut send,
                    &[protocol::encode_error(
                        0,
                        protocol::error_code::AUTH_REQUIRED,
                        &format!("AUTH was for {bound}, not {named}"),
                    )],
                )
                .await;
                return Ok(0);
            }
        }

        if let Some(bound) = &bound_drive {
            if tag == super::protocol::tag::DRIVE_SCHEMA {
                super::schema::receive(&store, &buf[1..]);
                continue;
            }
            if tag == super::protocol::tag::SYNC
                && super::engine::agent_may_read_drive(&store, &bound.to_string(), &agent).await
            {
                for frame in schema.offer(&store, &bound.to_string(), &peer_caps).await {
                    send.write_all(&frame_with_len(&frame))
                        .await
                        .map_err(io_err)?;
                }
            }
        }

        let push_entries = match &request {
            Request::Push(push) => push.entries.len(),
            _ => 0,
        };
        let introduce = tag == tag::AUTH && bound_drive.is_none();
        let responses = match request {
            Request::Raw(tag::HELLO, payload) => {
                peer_caps = protocol::decode_hello_caps(payload);
                if peer_display_name.is_none() {
                    peer_display_name = protocol::decode_hello(payload);
                    if let Some(name) = &peer_display_name {
                        tracing::info!(
                            "[accept] peer {} introduced itself as \"{}\" (capabilities: {:?})",
                            &remote_key[..remote_key.len().min(12)],
                            name,
                            peer_caps
                        );
                        // An incoming connection is not consent to pair. The
                        // name only lives as long as this connection.
                        set_live_peer_name(&remote_key, name);
                    }
                }
                continue;
            }
            Request::Raw(tag::AUTH, payload) => {
                // One policy for every peer-link AUTH (`handle_peer_auth_frame`).
                // The accept side never dialed, so `initiated_by_us` is false.
                let requested = auth_requested_subject(payload);
                let proof = requested.as_deref().map(protocol::split_challenge_fragment);
                let reply =
                    handle_peer_auth_frame(payload, &store, &mut agent, &my_node_key, false).await;
                if !reply.iter().any(|r| r.first() == Some(&tag::AUTH_OK)) {
                    tracing::warn!(
                        "[accept] closing: AUTH from {} failed",
                        &remote_key[..remote_key.len().min(12)]
                    );
                    refuse_stream(&mut send, &reply).await;
                    return Ok(0);
                }
                if introduce {
                    bound_drive = proof.map(|(drive, _)| subject(drive));
                }
                tracing::info!(
                    "[accept] {} authenticated as {agent} — serving what they may read",
                    &remote_key[..remote_key.len().min(12)]
                );
                reply
            }
            Request::Raw(tag::CHALLENGE, payload) => {
                super::invite::answer_challenge(payload, &my_node_key, &store)
            }
            // The token authorizes an invite, even without pairing.
            Request::Raw(tag::INVITE, payload) => {
                let answer = super::invite::serve(payload, &store, &agent).await;
                // An inbound connection is normally not remembered (F9), but
                // the owner made this invite. Dial the device from here too,
                // or nothing flows while its app is closed.
                if let Some(granted) = answer
                    .first()
                    .filter(|f| f.first() == Some(&tag::INVITE_OK))
                    .and_then(|f| protocol::decode_invite_ok(&f[1..]))
                {
                    let name = peer_display_name.as_deref().unwrap_or_default();
                    upsert_known_peer(&store, &remote_key, name, &granted.drive, true);
                }
                answer
            }
            Request::Raw(tag::CALL, payload) => {
                let chosen = is_paired_peer(&store, &remote_key)
                    && !super::call::frame_drive(payload)
                        .is_some_and(|drive| is_invited_to(&store, &remote_key, &drive));
                super::call::serve(payload, &store, &agent, chosen).await
            }
            other => {
                engine::handle_request(
                    other,
                    &store,
                    &mut agent,
                    engine::WireScheme::from_caps(&peer_caps),
                )
                .await
                .frames
            }
        };

        let sync_ok = responses.iter().any(|r| r.first() == Some(&tag::SYNC_OK));
        let no_pushback = responses.iter().any(|r| {
            r.first() == Some(&tag::SYNC_DIFF)
                && protocol::decode_sync_diff(&r[1..]).is_some_and(|diff| diff.pull.is_empty())
        });
        if tag == tag::SYNC {
            let name = peer_display_name.as_deref();
            progress = drive_sync::serve(bound_drive.as_ref(), &remote_key, name, &responses);
        }
        drive_sync::note_push(&remote_key, &buf, &responses);
        for response in responses {
            if let Err(e) = write_frame(&mut send, &response).await {
                progress = None;
                tracing::warn!(
                    "[accept] failed to write response to {}: {e}",
                    &remote_key[..remote_key.len().min(12)]
                );
                break;
            }
        }

        // Send our name and optional identity once, after AUTH_OK. Both are
        // best effort: a node without a local agent stays Public at the peer.
        if introduce {
            let hello = protocol::encode_hello(&effective_device_name(&store));
            if let Err(e) = write_frame(&mut send, &hello).await {
                tracing::warn!(
                    "[accept] failed to write HELLO to {}: {e}",
                    &remote_key[..remote_key.len().min(12)]
                );
            }
            if let Ok(auth) = store
                .get_default_agent()
                .and_then(|a| protocol::encode_auth(&a, &remote_key))
            {
                if let Err(e) = write_frame(&mut send, &auth).await {
                    tracing::warn!(
                        "[accept] failed to write auth-back to {}: {e}",
                        &remote_key[..remote_key.len().min(12)]
                    );
                }
            }
        }

        // Even if the last write failed the dialer may have entered live mode.
        // Only a push acknowledged by the engine contributes to the count.
        if sync_ok || tag == tag::SYNC_PUSH || no_pushback {
            let imported = if sync_ok { push_entries } else { 0 };
            tracing::info!(
                "[accept] sync complete, transitioning to live mode with {}",
                &remote_key[..remote_key.len().min(12)]
            );
            match progress.take() {
                Some(run) if no_pushback => run.done(),
                Some(run) => run.leave_to_the_link(),
                None => {}
            }
            // Never introduce an unknown peer by recording an incoming sync. A
            // push that was not taken is none.
            if sync_ok || no_pushback {
                mark_known_peer_synced(&store, &remote_key, None, Some(imported as u32));
            }
            // The AUTH-bound drive was compared with this decoded SYNC or
            // SYNC_PUSH above. A rejected push does not earn a subscription.
            let drive = if sync_ok || no_pushback {
                bound_drive.as_ref().map(crate::Subject::pure_id)
            } else {
                None
            };
            register_live_peer(
                remote_key, drive, send, recv, store, agent, false, None, true, None, peer_caps,
            );
            return Ok(imported);
        }
    }
    Ok(0)
}

#[cfg(test)]
mod live_write_admission_tests {
    use super::*;
    use crate::Db;
    use std::collections::HashMap;

    /// Regression coverage for the live-sync write bypass: `apply_state_update`
    /// / `apply_destroy` used to run with no ACL check and no admission-gate
    /// check at all once a connection reached live mode. `admitted_for_drive`
    /// is what closes it — these tests exercise it directly (rather than via a
    /// full two-peer Iroh handshake) so the ACL and admission-gate layers are
    /// each provable in isolation.
    /// The relay case: a server holding our drive authenticates as its OWN
    /// agent, which can't write our drive — so gating on the transport peer's
    /// identity dropped every update it relayed back (a phone stopped receiving
    /// a browser's edits once its drive already existed on the server). When WE
    /// dialed the peer (`trust_owned`), an update to a drive our own agent owns
    /// is accepted; a peer dialing into us gets no such relaxation.
    #[tokio::test]
    async fn relayed_write_to_our_own_drive_accepted_only_when_we_dialed() {
        let db = Db::init_temp("relay_owned_drive").await.unwrap();
        // Alice is this device's agent and owns the drive.
        let (_alice, drive) = db.setup("Alice").await.unwrap();
        // The server: a different agent with no rights to Alice's drive.
        let server = db.create_agent(Some("Server")).await.unwrap();
        let server_agent = ForAgent::AgentSubject(server.subject.clone());

        // Peer dialed into us (trust_owned=false): the server's own identity
        // can't write our drive, so its relayed write is refused.
        let mut cache = HashMap::new();
        assert!(
            !admitted_for_drive(&db, &server_agent, &drive, false, &mut cache).await,
            "a peer that dialed us may not write our drive on its own identity"
        );

        // We dialed the server (trust_owned=true): it is relaying updates to a
        // drive we own, which is the whole point of pairing with it.
        let mut cache = HashMap::new();
        assert!(
            admitted_for_drive(&db, &server_agent, &drive, true, &mut cache).await,
            "a server we dialed must be able to relay updates to our own drive"
        );
    }

    /// On a link we dialed, owner trust covers the drive we dialed for and the
    /// drives this peer is recorded as dialed for, in either spelling of the
    /// id, and no other drive. A link the peer dialed has none.
    #[tokio::test]
    async fn owner_trust_covers_the_drives_a_peer_was_dialed_for() {
        let db = Db::init_temp("link_trust_scope").await.unwrap();
        db.setup("Alice").await.unwrap();
        let dialed = db.create_drive("Dialed").await.unwrap();
        let recorded = db.create_drive("Recorded").await.unwrap();
        let other = db.create_drive("Other").await.unwrap();
        let server = db.create_agent(Some("Server")).await.unwrap();
        let server = ForAgent::AgentSubject(server.subject.clone());
        add_known_peer_for_drive(&db, "aa", "Server", &recorded);
        add_known_peer_for_drive(&db, "bb", "Someone else", &other);
        let link = |dialed_drive: Option<String>| LiveLink {
            peer_key: "aa".into(),
            initiated_by_us: dialed_drive.is_some(),
            dialed_drive,
        };

        let mut cache = DriveCache::new();
        for spelling in [
            dialed.clone(),
            crate::identifiers::to_legacy_scheme(&dialed),
        ] {
            let link = link(Some(spelling));
            for (drive, expected) in [(&dialed, true), (&recorded, true), (&other, false)] {
                assert_eq!(
                    link.admits(&db, &server, drive, &mut cache).await,
                    expected,
                    "{drive}"
                );
            }
        }

        // Syncing a drive with a device is not trusting it: neither a pairing
        // without a drive list nor an earlier proof of our account counts.
        add_known_peer(&db, "dd", "Paired long ago");
        remember_own_device(&db, "aa");
        for key in ["dd", "aa"] {
            let known = get_known_peers(&db)
                .into_iter()
                .find(|p| p.node_id == key)
                .unwrap();
            assert!(known.syncs_drive(&db, &other), "{key}");
            let link = LiveLink {
                peer_key: key.into(),
                initiated_by_us: true,
                dialed_drive: Some(dialed.clone()),
            };
            assert!(!link.admits(&db, &server, &other, &mut cache).await);
        }

        // The same cache: a verdict given with owner trust does not answer for
        // a link without it.
        for drive in [&dialed, &recorded, &other] {
            assert!(!link(None).admits(&db, &server, drive, &mut cache).await);
        }

        // And a refusal does not outlive a dial for that drive.
        note_drive_dialed(&db, "aa", &other);
        assert!(
            link(Some(dialed))
                .admits(&db, &server, &other, &mut cache)
                .await
        );
        // Asking a peer we do not know for a drive does not make it known.
        note_drive_dialed(&db, "cc", &other);
        assert!(!is_paired_peer(&db, "cc"));
    }

    /// Only the person's own choice turns a device that came in through an
    /// invite into one that relays on our authority, for that drive alone.
    #[tokio::test]
    async fn an_invited_peer_relays_only_once_the_person_pairs_with_it() {
        let db = Db::init_temp("invited_then_chosen").await.unwrap();
        db.setup("Alice").await.unwrap();
        let drive = db.create_drive("Shared").await.unwrap();
        let other = db.create_drive("Other").await.unwrap();
        let bob = db.create_agent(Some("Bob")).await.unwrap();
        let bob = ForAgent::AgentSubject(bob.subject.clone());
        let legacy = crate::identifiers::to_legacy_scheme(&drive);
        let link = LiveLink {
            peer_key: "aa".into(),
            initiated_by_us: true,
            dialed_drive: Some(drive.clone()),
        };
        let mut cache = DriveCache::new();
        upsert_known_peer(&db, "aa", "Bob", &drive, true);
        upsert_known_peer(&db, "aa", "Bob", &other, true);

        // A dial, a live link that takes a drive along, a finished sync, a
        // rename and the invite opened again.
        add_known_peer_for_drive(&db, "aa", "Bob's phone", &drive);
        add_known_peer_for_drive(&db, "aa", "", &legacy);
        note_drive_dialed(&db, "aa", &drive);
        mark_known_peer_synced(&db, "aa", None, Some(1));
        add_known_peer(&db, "aa", "Bob");
        upsert_known_peer(&db, "aa", "Bob", &drive, true);
        for spelling in [&drive, &legacy] {
            assert!(is_invited_to(&db, "aa", spelling));
            assert!(!link.admits(&db, &bob, spelling, &mut cache).await);
        }

        choose_peer(&db, "aa", &legacy);
        for spelling in [&drive, &legacy] {
            assert!(link.admits(&db, &bob, spelling, &mut cache).await);
        }
        assert!(!link.admits(&db, &bob, &other, &mut cache).await);
        // Opening an invite later takes nothing back.
        upsert_known_peer(&db, "aa", "Bob", &drive, true);
        assert!(!is_invited_to(&db, "aa", &drive));

        choose_peer(&db, "bb", &drive);
        assert!(!is_paired_peer(&db, "bb"));
    }

    /// A live UPDATE whose ops all wait for a missing base is parked for an
    /// admitted peer (and lands once the base arrives) and dropped for a peer
    /// that may not write the stored resource's drive.
    #[tokio::test]
    async fn parked_live_update_is_admitted_before_it_is_kept() {
        use crate::loro::AtomicLoroDoc;
        use crate::values::Value;
        use crate::Storelike;

        async fn name(db: &Db, subject: &str) -> String {
            db.get_resource(&subject.into())
                .await
                .unwrap()
                .get(crate::urls::NAME)
                .unwrap()
                .to_string()
        }

        for (label, admitted) in [("owner", true), ("stranger", false)] {
            let db = Db::init_temp(&format!("live_park_{label}")).await.unwrap();
            let (alice, drive) = db.setup("Alice").await.unwrap();
            let mallory = db.create_agent(Some("Mallory")).await.unwrap();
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
                .set_property(crate::urls::DESCRIPTION, &Value::String("base".into()))
                .unwrap();
            device.commit_with_message("base");
            let base = device.export_updates_since(&synced);
            let after_base = device.oplog_vv();
            device
                .set_property(crate::urls::NAME, &Value::String("Renamed".into()))
                .unwrap();
            device.commit_with_message("orphan");
            let orphan = device.export_updates_since(&after_base);

            let parked =
                match super::super::ws_apply::resolve_live_update(&db, &subject, &orphan).await {
                    super::super::ws_apply::LiveUpdate::Park(parked) => parked,
                    _ => panic!("an all-pending update must resolve as Park"),
                };
            let agent = if admitted {
                alice.subject.clone()
            } else {
                mallory.subject.clone()
            };
            let link = LiveLink {
                peer_key: "aa".into(),
                initiated_by_us: false,
                dialed_drive: None,
            };
            let mut cache = HashMap::new();
            assert_eq!(
                park_live_update(
                    &db,
                    &ForAgent::AgentSubject(agent),
                    parked,
                    &link,
                    &mut cache
                )
                .await
                .unwrap(),
                admitted,
                "{label}"
            );

            super::super::ws_apply::apply_state_update(&db, &subject, &base)
                .await
                .unwrap();
            let expected = if admitted { "Renamed" } else { "Original" };
            assert_eq!(name(&db, &subject).await, expected, "{label}");
        }
    }

    /// What an app may do is changed only by a person, also over a live link:
    /// in an UPDATE that applies and in one that waits for its base.
    #[tokio::test]
    async fn a_live_update_of_an_app_does_not_change_what_it_may_do() {
        use super::super::ws_apply::{self, LiveUpdate};
        use crate::db::app_agent::{AppAgent, AppAgentKey};
        use crate::{loro::AtomicLoroDoc, urls, Storelike, Value};

        let db = Db::init_temp("live_app").await.unwrap();
        db.set_node_key([3u8; crate::vault::keys::KEK_LEN]);
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let app = crate::agents::Agent::new(Some("The app")).unwrap();
        let writers = [&alice, &app].map(|a| a.subject.to_string());
        let list =
            |all: &[String]| Value::ResourceArray(all.iter().map(|s| s.as_str().into()).collect());
        let mut root = db.get_resource(&drive.as_str().into()).await.unwrap();
        root.set_unsafe(urls::WRITE.into(), list(&writers)).unwrap();
        root.save(&db).await.unwrap();
        let installed = db
            .create_resource(urls::FOLDER, &drive, "Installed", None)
            .await
            .unwrap();
        db.set_app_agent(
            &AppAgentKey::new(&drive, &installed),
            &AppAgent::new(writers[1].clone(), app.build_secret().unwrap(), 0),
        )
        .unwrap();
        let link = LiveLink {
            peer_key: "aa".into(),
            initiated_by_us: false,
            dialed_drive: None,
        };

        // The app itself, and what holds it.
        for (subject, property) in [(&installed, urls::GRANTS), (&drive, urls::WRITE)] {
            let value = list(&writers[..1]);
            let stored = || async {
                let resource = db.get_resource(&subject.as_str().into()).await.unwrap();
                resource.get_subjects(property)
            };
            let before = stored().await;
            assert_ne!(before, writers[..1]);
            let key = crate::Subject::from(subject.as_str()).pure_id();
            let snapshot = db.get_loro_snapshot_bytes(&key).unwrap();
            let device = AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
            device.use_fresh_peer().unwrap();
            let synced = device.oplog_vv();
            let text = Value::String("base".into());
            device.set_property(urls::DESCRIPTION, &text).unwrap();
            device.commit_with_message("base");
            let base = device.export_updates_since(&synced);
            let after_base = device.oplog_vv();
            device.set_property(property, &value).unwrap();
            device.commit_with_message("change");
            let parked = device.export_updates_since(&after_base);
            let whole = device.export_updates_since(&synced);

            for (agent, may) in [(&app, false), (&alice, true)] {
                let agent = ForAgent::from(agent);
                let LiveUpdate::Update(resolved) =
                    ws_apply::resolve_live_update(&db, subject, &whole).await
                else {
                    panic!("it applies");
                };
                let allowed = resolved.check_identity(&db, subject, &agent).await;
                assert_eq!(allowed.is_ok(), may, "{property}");

                let LiveUpdate::Park(update) =
                    ws_apply::resolve_live_update(&db, subject, &parked).await
                else {
                    panic!("it waits");
                };
                let mut cache = HashMap::new();
                let kept = park_live_update(&db, &agent, update, &link, &mut cache).await;
                assert_eq!(kept.is_ok_and(|kept| kept), may, "{property}");
                if !may {
                    ws_apply::apply_state_update(&db, subject, &base)
                        .await
                        .unwrap();
                    assert_eq!(stored().await, before, "{property}");
                    // As it was, so that the next one waits for the same.
                    db.kv
                        .insert(
                            crate::db::trees::Tree::LoroSnapshots,
                            key.as_bytes(),
                            &snapshot,
                        )
                        .unwrap();
                }
            }
            ws_apply::apply_state_update(&db, subject, &base)
                .await
                .unwrap();
            assert_eq!(stored().await, writers[..1], "{property}");
        }
    }

    #[tokio::test]
    async fn owner_admitted_stranger_rejected() {
        let db = Db::init_temp("live_admission_owner_vs_stranger")
            .await
            .unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let mallory = db.create_agent(Some("Mallory")).await.unwrap();

        let mut cache = HashMap::new();
        assert!(
            admitted_for_drive(
                &db,
                &ForAgent::AgentSubject(alice.subject.clone()),
                &drive,
                false,
                &mut cache
            )
            .await,
            "the drive's own owner must be admitted"
        );

        let mut cache = HashMap::new();
        assert!(
            !admitted_for_drive(
                &db,
                &ForAgent::AgentSubject(mallory.subject.clone()),
                &drive,
                false,
                &mut cache
            )
            .await,
            "an unrelated agent with no rights to the drive must be rejected"
        );
    }

    #[tokio::test]
    async fn missing_drive_is_not_a_free_pass_for_public() {
        let db = Db::init_temp("live_admission_missing_public")
            .await
            .unwrap();
        let mut cache = HashMap::new();
        assert!(
            !admitted_for_drive(&db, &ForAgent::Public, "did:ad:brandnew", false, &mut cache).await,
            "Public must not live-write a drive this node has never stored"
        );
    }

    #[tokio::test]
    async fn missing_drive_on_owner_mode_admits_only_the_owner() {
        let db = Db::init_temp("live_admission_missing_owner").await.unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();
        let stranger = db.create_agent(Some("Stranger")).await.unwrap();
        db.set_sync_policy(std::sync::Arc::new(crate::sync::policy::OwnerPolicy::new(
            owner.subject.to_string(),
        )));

        let missing = "did:ad:notonthisnode";
        let mut cache = HashMap::new();
        assert!(
            !admitted_for_drive(
                &db,
                &ForAgent::AgentSubject(stranger.subject.clone()),
                missing,
                false,
                &mut cache
            )
            .await,
            "a stranger must not live-write a drive this node has never stored"
        );

        let mut cache = HashMap::new();
        assert!(
            admitted_for_drive(
                &db,
                &ForAgent::AgentSubject(owner.subject.clone()),
                missing,
                false,
                &mut cache
            )
            .await,
            "the owner may live-write a drive arriving for the first time"
        );
        assert!(
            db.sync_policy().admit_drive_write(missing),
            "admitting the owner must enroll the drive"
        );
    }

    /// The admission gate (allowlist/quota) is checked too, not just the ACL —
    /// even the rightful owner is rejected once their drive isn't admitted
    /// (e.g. a managed node whose allowlist doesn't include this drive).
    #[tokio::test]
    async fn owner_rejected_when_drive_not_admitted() {
        let db = Db::init_temp("live_admission_policy_gate").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();

        let policy = std::sync::Arc::new(crate::sync::policy::AllowlistPolicy::new());
        policy.set_grace(std::time::Duration::ZERO);
        db.set_sync_policy(policy);

        let mut cache = HashMap::new();
        assert!(
            !admitted_for_drive(
                &db,
                &ForAgent::AgentSubject(alice.subject.clone()),
                &drive,
                false,
                &mut cache
            )
            .await,
            "the owner's ACL rights don't matter if the drive isn't admitted by policy"
        );
    }

    /// The cache actually gets populated after the first check, so a burst of
    /// frames to the same drive on one connection doesn't re-walk the rights
    /// hierarchy every time.
    #[tokio::test]
    async fn verdict_is_cached_after_first_check() {
        let db = Db::init_temp("live_admission_cache").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();

        let mut cache = HashMap::new();
        assert!(cache.is_empty());
        admitted_for_drive(
            &db,
            &ForAgent::AgentSubject(alice.subject.clone()),
            &drive,
            false,
            &mut cache,
        )
        .await;
        assert_eq!(cache.get(&(drive, false)), Some(&true));
    }

    /// F3 follow-up: a `drive_cache` verdict computed under a weaker
    /// identity (e.g. `Public`, before a late AUTH frame) must not survive
    /// the identity change — otherwise a peer that proves a stronger
    /// identity mid-connection keeps being rejected for a drive it now
    /// legitimately has rights to, until reconnect.
    #[tokio::test]
    async fn stale_public_verdict_cleared_after_late_auth_upgrades_identity() {
        let db = Db::init_temp("live_admission_cache_identity_change")
            .await
            .unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();

        // Simulate the connection starting as Public and getting rejected
        // for Alice's drive — the verdict lands in the cache.
        let mut cache = HashMap::new();
        assert!(
            !admitted_for_drive(&db, &ForAgent::Public, &drive, false, &mut cache).await,
            "Public should not be admitted for Alice's drive"
        );
        assert_eq!(cache.get(&(drive.clone(), false)), Some(&false));

        // A late AUTH frame strengthens the session to Alice herself.
        let previous = ForAgent::Public;
        let upgraded = ForAgent::AgentSubject(alice.subject.clone());
        invalidate_drive_cache_on_identity_change(&upgraded, &previous, &mut cache);
        assert!(
            cache.is_empty(),
            "the stale Public verdict must be gone after the identity change"
        );

        // Re-checking now correctly admits Alice — proving the clear
        // wasn't just cosmetic; a *stale* cache would have kept returning
        // the cached `false` regardless of the new identity.
        assert!(
            admitted_for_drive(&db, &upgraded, &drive, false, &mut cache).await,
            "Alice must be admitted for her own drive once the stale cache is cleared"
        );
    }

    /// Sanity check for the inverse: no identity change means no
    /// invalidation — the whole point of the cache (skip re-walking rights
    /// on every frame) would be defeated by clearing it unconditionally.
    #[tokio::test]
    async fn cache_survives_when_identity_is_unchanged() {
        let db = Db::init_temp("live_admission_cache_identity_stable")
            .await
            .unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();

        let mut cache = HashMap::new();
        admitted_for_drive(
            &db,
            &ForAgent::AgentSubject(alice.subject.clone()),
            &drive,
            false,
            &mut cache,
        )
        .await;
        assert_eq!(cache.get(&(drive.clone(), false)), Some(&true));

        let same = ForAgent::AgentSubject(alice.subject.clone());
        invalidate_drive_cache_on_identity_change(&same, &same, &mut cache);
        assert_eq!(
            cache.get(&(drive, false)),
            Some(&true),
            "an unchanged identity must not clear the cache"
        );
    }
}

#[cfg(test)]
mod initiator_trust_tests {
    //! When THIS node dials a peer (the initiator side,
    //! `sync_drive_with_peer_using_outcome`), it used to trust that peer
    //! unconditionally — serve any subject it named in `pull` straight from the
    //! snapshot tree with no `check_read`, import its `SYNC_PUSH` as
    //! `ForAgent::Sudo`, and apply its `remove[]` deletes with no rights check.
    //! Dialing a peer never established the peer's rights. These tests exercise
    //! the three gate helpers directly, mirroring how
    //! `live_write_admission_tests` exercises `admitted_for_drive`.
    use super::*;
    use crate::Db;
    use std::collections::HashMap;

    /// Build a drive whose read/write is restricted to `owner` (no public
    /// grant) plus one child resource under it. Returns `(drive_did, child)`.
    pub(super) async fn private_drive_with_child(
        db: &Db,
        owner: &crate::agents::Agent,
    ) -> (String, String) {
        let mut builder = crate::commit::CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::IS_A.into(),
            crate::Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
        );
        builder.set(
            crate::urls::NAME.into(),
            crate::Value::String("Private Drive".into()),
        );
        builder.set(
            crate::urls::WRITE.into(),
            crate::Value::ResourceArray(vec![owner.subject.to_string().into()]),
        );
        builder.set(
            crate::urls::READ.into(),
            crate::Value::ResourceArray(vec![owner.subject.to_string().into()]),
        );
        let commit = crate::commit::Commit::create_did(builder, owner, db)
            .await
            .unwrap();
        let drive_did = commit.subject.to_string();
        let opts = crate::commit::CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            update_index: true,
            ..crate::commit::CommitOpts::no_validations_no_index()
        };
        db.apply_commit(commit, &opts).await.unwrap();
        db.set_active_drive(&drive_did).unwrap();

        let child = db
            .create_resource(
                crate::urls::CLASS,
                &drive_did,
                "Secret Doc",
                // A schema-valid Class instance (shortname + description), so
                // a later commit against it, a destroy included, is judged on
                // signature and rights rather than tripping validation.
                Some(vec![
                    (
                        crate::urls::DESCRIPTION,
                        crate::Value::String("top secret".into()),
                    ),
                    (
                        crate::urls::SHORTNAME,
                        crate::Value::Slug("secret-doc".into()),
                    ),
                ]),
            )
            .await
            .unwrap();
        (drive_did, child)
    }

    /// A peer we dialed that only proved `Public` (or nothing) must NOT be
    /// served snapshots for subjects it can't read — even though it named them
    /// in its `pull` list. The old code read `Tree::LoroSnapshots` directly and
    /// handed the bytes over regardless.
    #[tokio::test]
    async fn pull_serving_refuses_unreadable_subjects_for_public_peer() {
        let db = Db::init_temp("initiator_pull_public").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (_drive, child) = private_drive_with_child(&db, &alice).await;

        // Public peer asks for the secret child — must get nothing.
        let served = crate::sync::engine::collect_readable_snapshots(
            &db,
            &ForAgent::Public,
            std::slice::from_ref(&child),
        )
        .await;
        assert!(
            served.is_empty(),
            "a Public peer must not be served a snapshot for a subject it can't read"
        );

        // The rightful owner asking for the same subject IS served — proving
        // the gate rejects on rights, not on some unrelated failure.
        let served_owner = crate::sync::engine::collect_readable_snapshots(
            &db,
            &ForAgent::AgentSubject(alice.subject.clone()),
            std::slice::from_ref(&child),
        )
        .await;
        assert_eq!(
            served_owner.len(),
            1,
            "the owner must still be served the snapshot it can read"
        );
        assert_eq!(served_owner[0].0, child);
    }

    /// A stranger agent (proved identity, but no rights on this drive) is
    /// treated the same as Public for the pull-serving gate.
    #[tokio::test]
    async fn pull_serving_refuses_unreadable_subjects_for_stranger() {
        let db = Db::init_temp("initiator_pull_stranger").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (_drive, child) = private_drive_with_child(&db, &alice).await;
        let mallory = db.create_agent(Some("Mallory")).await.unwrap();

        let served = crate::sync::engine::collect_readable_snapshots(
            &db,
            &ForAgent::AgentSubject(mallory.subject.clone()),
            &[child],
        )
        .await;
        assert!(
            served.is_empty(),
            "a peer that authenticated as an unrelated agent must not receive unreadable snapshots"
        );
    }

    /// A node the owner deliberately paired with may replicate what the owner
    /// can read, even though its own agent holds no rights on the drive.
    ///
    /// Without this, two of the same person's machines sync nothing: the
    /// serving node refuses every subject because the peer's node agent is a
    /// stranger to the drive, and the only remedy is hand-writing an ACL entry
    /// naming that agent — per device, per drive, with no prompt and no error.
    /// Pairing is already an authenticated choice by the owner; this treats it
    /// as one.
    #[tokio::test]
    async fn a_paired_node_is_served_by_the_agent_it_authenticated_as() {
        let db = Db::init_temp("paired_replica_serves").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (_drive, child) = private_drive_with_child(&db, &alice).await;

        // Paired, but authenticated as a different agent that was granted
        // nothing: pairing widens nothing, so it gets nothing.
        let replica_node = "aaaabbbbccccddddeeeeffff0000111122223333444455556666777788889999";
        add_known_peer(&db, replica_node, "Replica");
        let other = db.create_agent(Some("Replica")).await.unwrap();
        let as_other = ForAgent::AgentSubject(other.subject.clone());
        let served = crate::sync::engine::collect_readable_snapshots(
            &db,
            &as_other,
            std::slice::from_ref(&child),
        )
        .await;
        assert!(
            served.is_empty(),
            "a paired node is not entitled by pairing"
        );

        // Authenticated as the owner's own agent: served.
        let as_owner = ForAgent::AgentSubject(alice.subject.clone());
        let served =
            crate::sync::engine::collect_readable_snapshots(&db, &as_owner, &[child]).await;
        assert_eq!(served.len(), 1, "the owner's own agent is served");
    }

    /// `remove[]` without a signed destroy deletes nothing, whoever sent it.
    #[tokio::test]
    async fn an_unsigned_remove_does_not_delete() {
        let db = Db::init_temp("initiator_remove_unsigned").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (_drive, child) = private_drive_with_child(&db, &alice).await;

        apply_peer_removals(
            &db,
            &ForAgent::Public,
            std::slice::from_ref(&child),
            &HashMap::new(),
        )
        .await;

        assert!(db.get_resource(&child.as_str().into()).await.is_ok());
        assert!(!crate::sync::tombstones::is_tombstoned(&db, &child));
    }

    /// A signed destroy envelope is applied as a COMMIT: its signer authorises
    /// the delete, whoever relayed it.
    #[tokio::test]
    async fn signed_remove_envelope_applies() {
        let db = Db::init_temp("initiator_remove_signed").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (_drive, child) = private_drive_with_child(&db, &alice).await;

        let subject = crate::Subject::from_raw(&child, None);
        let resource = db.get_resource(&subject).await.unwrap();
        let mut builder = crate::commit::CommitBuilder::new(subject.clone());
        builder.destroy(true);
        let commit = builder.sign(&alice, &db, &resource).await.unwrap();
        let commit_json = commit
            .into_resource(&db)
            .await
            .unwrap()
            .to_json_ad(None)
            .unwrap();

        let envelopes = HashMap::from([(child.clone(), commit_json)]);
        apply_peer_removals(
            &db,
            &ForAgent::Public,
            std::slice::from_ref(&child),
            &envelopes,
        )
        .await;

        assert!(
            db.get_resource(&subject).await.is_err(),
            "a valid destroy envelope must apply"
        );
        assert!(crate::sync::tombstones::is_tombstoned(&db, &child));
        assert!(
            crate::sync::tombstones::destroy_envelope(&db, &child).is_some(),
            "the applied destroy must leave its envelope on the tombstone"
        );
    }

    /// A tampered envelope must not fall back to the unsigned tombstone path.
    #[tokio::test]
    async fn tampered_remove_envelope_does_not_delete() {
        let db = Db::init_temp("initiator_remove_tampered").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (_drive, child) = private_drive_with_child(&db, &alice).await;

        let subject = crate::Subject::from_raw(&child, None);
        let resource = db.get_resource(&subject).await.unwrap();
        let mut builder = crate::commit::CommitBuilder::new(subject.clone());
        builder.destroy(true);
        let commit = builder.sign(&alice, &db, &resource).await.unwrap();
        let commit_json = commit
            .into_resource(&db)
            .await
            .unwrap()
            .to_json_ad(None)
            .unwrap();
        let mut json: serde_json::Value = serde_json::from_str(&commit_json).unwrap();
        json[crate::urls::SIGNATURE] = serde_json::Value::String("AAAA".into());
        let tampered = json.to_string();

        let envelopes = HashMap::from([(child.clone(), tampered)]);
        apply_peer_removals(
            &db,
            &ForAgent::Public,
            std::slice::from_ref(&child),
            &envelopes,
        )
        .await;

        assert!(
            db.get_resource(&subject).await.is_ok(),
            "a tampered destroy envelope must not delete, even from the owner"
        );
        assert!(!crate::sync::tombstones::is_tombstoned(&db, &child));
    }
}

#[cfg(all(test, feature = "db"))]
mod accept_gate_tests {
    //! The accept side of the Iroh transport (`handle_stream`) and the sync
    //! engine's `SYNC_PUSH` answer, exercised the way a hostile or merely
    //! confused peer would hit them: frames before AUTH, AUTH for one drive
    //! followed by a handshake for another, and a push from an agent with
    //! no write right. Each refusal must be *visible* — an `ERROR` frame with
    //! a registered code — never a silent drop or a `SYNC_OK` for nothing.
    use super::initiator_trust_tests::private_drive_with_child;
    use super::*;
    use crate::sync::protocol::{self, error_code, tag};
    use crate::Db;

    /// `(request_id, code, message)` of an ERROR frame, or `None` for any
    /// other frame.
    fn parse_error(frame: &[u8]) -> Option<(u16, u16, String)> {
        if frame.first() != Some(&tag::ERROR) || frame.len() < 5 {
            return None;
        }
        let request_id = u16::from_be_bytes([frame[1], frame[2]]);
        let code = u16::from_be_bytes([frame[3], frame[4]]);
        let message = String::from_utf8_lossy(&frame[5..]).into_owned();
        Some((request_id, code, message))
    }

    /// A SYNC_PUSH frame carrying the owner's current snapshot of `child`,
    /// as a peer that replays it would send it.
    async fn push_frame_for(
        db: &Db,
        owner: &crate::agents::Agent,
        drive: &str,
        child: &str,
    ) -> Vec<u8> {
        let snapshots = crate::sync::engine::collect_readable_snapshots(
            db,
            &ForAgent::AgentSubject(owner.subject.clone()),
            &[child.to_string()],
        )
        .await;
        assert_eq!(snapshots.len(), 1, "owner can read its own child");
        let entries: Vec<(&str, &[u8])> = snapshots
            .iter()
            .map(|(s, b)| (s.as_str(), b.as_slice()))
            .collect();
        protocol::encode_sync_push(drive, &entries, true)
    }

    #[tokio::test]
    async fn import_sync_push_refuses_agent_without_write_right() {
        let db = Db::init_temp("gate_import_stranger").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (drive, child) = private_drive_with_child(&db, &alice).await;
        let mallory = crate::agents::Agent::new(Some("Mallory")).unwrap();

        let frame = push_frame_for(&db, &alice, &drive, &child).await;
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();

        for (who, agent) in [
            ("Public", ForAgent::Public),
            (
                "a stranger",
                ForAgent::AgentSubject(mallory.subject.clone()),
            ),
        ] {
            let rejected = crate::sync::engine::import_sync_push(&push, &db, &agent, false)
                .await
                .expect_err(&format!(
                    "{who} must not be able to push into a private drive"
                ));
            assert_eq!(rejected.drive, drive);
            assert!(
                rejected.reason.contains("no write right"),
                "reason names the cause: {}",
                rejected.reason
            );
        }

        // The owner's push is admitted — the refusal is about rights, not a
        // blanket one.
        crate::sync::engine::import_sync_push(
            &push,
            &db,
            &ForAgent::AgentSubject(alice.subject.clone()),
            false,
        )
        .await
        .expect("the owner may push into its own drive");
    }

    /// The wire-level consequence: a refused push is answered with ERROR
    /// `SYNC_REJECTED`, and there is no `SYNC_OK` anywhere in the response.
    /// Before this, the engine answered `SYNC_OK` for a push it had dropped,
    /// so the sender believed its data had landed.
    #[tokio::test]
    async fn rejected_sync_push_is_answered_with_error_not_sync_ok() {
        let db = Db::init_temp("gate_push_error_frame").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (drive, child) = private_drive_with_child(&db, &alice).await;
        let mallory = crate::agents::Agent::new(Some("Mallory")).unwrap();

        let frame = push_frame_for(&db, &alice, &drive, &child).await;
        let mut as_mallory = ForAgent::AgentSubject(mallory.subject.clone());
        let responses = crate::sync::engine::handle_frame(&frame, &db, &mut as_mallory).await;

        assert!(
            !responses.iter().any(|f| f.first() == Some(&tag::SYNC_OK)),
            "a rejected push must never be acknowledged with SYNC_OK"
        );
        let (request_id, code, message) = responses
            .iter()
            .find_map(|f| parse_error(f))
            .expect("a rejected push is answered with an ERROR frame");
        assert_eq!(
            request_id, 0,
            "connection-level error, not tied to a request"
        );
        assert_eq!(code, error_code::SYNC_REJECTED);
        assert!(
            message.contains(&drive),
            "the message names the drive so the sender can act on it: {message}"
        );

        // And the owner's push still gets its SYNC_OK.
        let mut as_alice = ForAgent::AgentSubject(alice.subject.clone());
        let responses = crate::sync::engine::handle_frame(&frame, &db, &mut as_alice).await;
        assert!(
            responses.iter().any(|f| f.first() == Some(&tag::SYNC_OK)),
            "the owner's push is acknowledged"
        );
    }

    /// Dial a running accept side with a raw endpoint and return the stream.
    async fn raw_stream(
        router: &Router,
        node_id: &NodeId,
    ) -> (
        iroh::Endpoint,
        iroh::endpoint::SendStream,
        iroh::endpoint::RecvStream,
    ) {
        let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .relay_mode(iroh::RelayMode::Default)
            .bind()
            .await
            .unwrap();
        let addr = router.endpoint().addr();
        crate::sync::peer::add_endpoint_addr(&ep, addr).unwrap();
        let conn = ep.connect(*node_id, ATOMIC_ALPN).await.unwrap();
        let (send, recv) = conn.open_bi().await.unwrap();
        (ep, send, recv)
    }

    async fn write_frame(send: &mut iroh::endpoint::SendStream, frame: &[u8]) {
        send.write_all(&frame_with_len(frame)).await.unwrap();
    }

    /// The next frame from the accept side, or `None` once it closed the
    /// stream. The unsolicited HELLO and the auth-back AUTH the accept side
    /// sends after AUTH_OK are skipped; they are not what these tests are
    /// about.
    async fn read_frame(recv: &mut iroh::endpoint::RecvStream) -> Option<Vec<u8>> {
        loop {
            let n = tokio::time::timeout(std::time::Duration::from_secs(10), recv.read_u32())
                .await
                .expect("accept side answers within 10s")
                .ok()?;
            let mut buf = vec![0u8; n as usize];
            recv.read_exact(&mut buf).await.ok()?;
            // Not the answer being waited for: the accept side's handshake
            // chatter, the KEEPALIVE its live loop sends after
            // `KEEPALIVE_INTERVAL` of silence, and the live fan-out
            // (`UPDATE`, signed-destroy `COMMIT`) of writes made by the
            // *other* tests in this process, which reaches every stream in
            // the process-global peer registry. None of these tests waits
            // for a fan-out frame.
            if !matches!(
                buf.first(),
                Some(&tag::HELLO)
                    | Some(&tag::AUTH)
                    | Some(&tag::KEEPALIVE)
                    | Some(&tag::UPDATE)
                    | Some(&tag::COMMIT)
            ) {
                return Some(buf);
            }
        }
    }

    /// A handshake frame before AUTH — here a SYNC for a *public* drive,
    /// which the old code would happily have served as `Public` — gets
    /// `AUTH_REQUIRED` and a closed stream. Fail closed on identity.
    #[tokio::test]
    async fn iroh_sync_before_auth_is_refused_and_stream_closed() {
        let db = Db::init_temp("gate_iroh_preauth").await.unwrap();
        let (_alice, drive) = db.setup("Alice").await.unwrap();
        let (node_id, router) = start(db.clone()).await.unwrap();

        let (_ep, mut send, mut recv) = raw_stream(&router, &node_id).await;
        let sync = protocol::encode_sync(&drive, "", &[], &std::collections::HashMap::new());
        write_frame(&mut send, &sync).await;

        let reply = read_frame(&mut recv)
            .await
            .expect("an ERROR frame, not silence");
        let (_, code, message) = parse_error(&reply).expect("ERROR frame");
        assert_eq!(code, error_code::AUTH_REQUIRED, "{message}");
        assert!(
            read_frame(&mut recv).await.is_none(),
            "the accept side closes the stream after refusing"
        );
    }

    /// `AUTH.requestedSubject` is bound to the drive of the handshake that
    /// follows: an AUTH signed for drive X does not open drive Y.
    #[tokio::test]
    async fn iroh_auth_for_one_drive_does_not_open_another() {
        let db = Db::init_temp("gate_iroh_binding").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let (node_id, router) = start(db.clone()).await.unwrap();

        let auth = protocol::encode_auth(
            &alice,
            &auth_subject_for("did:key:z6MkSomeOtherDrive", &node_id.to_string()),
        )
        .unwrap();
        for frame in [
            protocol::encode_sync(&drive, "", &[], &std::collections::HashMap::new()),
            protocol::encode_sync_push(&drive, &[], true),
        ] {
            let (_ep, mut send, mut recv) = raw_stream(&router, &node_id).await;
            write_frame(&mut send, &auth).await;
            let reply = read_frame(&mut recv).await.expect("AUTH_OK");
            assert_eq!(reply.first(), Some(&tag::AUTH_OK), "AUTH itself is valid");

            write_frame(&mut send, &frame).await;
            let reply = read_frame(&mut recv).await.expect("an ERROR frame");
            let (_, code, message) = parse_error(&reply).expect("ERROR frame");
            assert_eq!(code, error_code::AUTH_REQUIRED, "{message}");
            assert!(message.contains(&drive), "{message}");
            assert!(read_frame(&mut recv).await.is_none(), "stream closed");
        }
    }

    /// The happy path through the same raw stream, so the two refusals
    /// above are known to be about the gate and not about the fixture:
    /// AUTH for the drive, then SYNC of it, yields a handshake answer.
    #[tokio::test]
    async fn iroh_auth_then_sync_for_same_drive_is_served() {
        let db = Db::init_temp("gate_iroh_happy").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let (node_id, router) = start(db.clone()).await.unwrap();

        let (_ep, mut send, mut recv) = raw_stream(&router, &node_id).await;
        write_frame(
            &mut send,
            &protocol::encode_auth(&alice, &auth_subject_for(&drive, &node_id.to_string()))
                .unwrap(),
        )
        .await;
        assert_eq!(
            read_frame(&mut recv).await.unwrap().first(),
            Some(&tag::AUTH_OK)
        );

        let sync = protocol::encode_sync(&drive, "", &[], &std::collections::HashMap::new());
        write_frame(&mut send, &sync).await;
        let reply = read_frame(&mut recv).await.expect("a handshake answer");
        assert!(
            matches!(
                reply.first(),
                Some(&tag::SYNC_DIFF) | Some(&tag::SYNC_PUSH) | Some(&tag::SYNC_OK)
            ),
            "expected a sync answer, got 0x{:02x}",
            reply[0]
        );
    }

    /// Complete the handshake on a raw stream as `owner` for `drive` and
    /// drain the accept side's answer until it has transitioned to live mode
    /// A proof that does not name this node is refused: signed for another
    /// node it is a capture a middleman could replay; without any node id it
    /// is a pre-binding dialer, honoured only from a peer we paired with.
    #[tokio::test]
    async fn iroh_auth_must_name_this_node() {
        let db = Db::init_temp("gate_iroh_node_binding").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let (node_id, router) = start(db.clone()).await.unwrap();

        // Signed for some other node: a replayed capture.
        let other_node = "did:ad:node:".to_string() + &"ab".repeat(32);
        let (_ep, mut send, mut recv) = raw_stream(&router, &node_id).await;
        let auth = protocol::encode_auth(&alice, &auth_subject_for(&drive, &other_node)).unwrap();
        write_frame(&mut send, &auth).await;
        let reply = read_frame(&mut recv).await.expect("an ERROR frame");
        let (_, code, message) = parse_error(&reply).expect("ERROR frame");
        assert_eq!(code, error_code::AUTH_FAILED, "{message}");
        assert!(
            message.contains("CHALLENGE") || message.contains("nonce"),
            "{message}"
        );

        // No node id at all, from a peer this node never paired with.
        let (_ep2, mut send, mut recv) = raw_stream(&router, &node_id).await;
        write_frame(&mut send, &protocol::encode_auth(&alice, &drive).unwrap()).await;
        let reply = read_frame(&mut recv).await.expect("an ERROR frame");
        let (_, code, message) = parse_error(&reply).expect("ERROR frame");
        assert_eq!(code, error_code::AUTH_FAILED, "{message}");
        assert!(message.contains("must name this node"), "{message}");
    }

    /// (the client sent an empty version vector, so the server pushes
    /// everything and expects nothing back).
    async fn handshake_to_live(
        send: &mut iroh::endpoint::SendStream,
        recv: &mut iroh::endpoint::RecvStream,
        owner: &crate::agents::Agent,
        drive: &str,
        node_id: &str,
    ) {
        write_frame(
            send,
            &protocol::encode_auth(owner, &auth_subject_for(drive, node_id)).unwrap(),
        )
        .await;
        let reply = read_frame(recv).await.expect("AUTH_OK");
        assert_eq!(reply.first(), Some(&tag::AUTH_OK));
        assert!(
            protocol::decode_auth_ok(&reply[1..])
                .iter()
                .any(|c| c == "canonical-scheme"),
            "AUTH_OK advertises this build's capabilities"
        );

        let sync = protocol::encode_sync(drive, "", &[], &std::collections::HashMap::new());
        write_frame(send, &sync).await;
        loop {
            let reply = read_frame(recv).await.expect("a handshake answer");
            match reply.first() {
                Some(&tag::SYNC_OK) => break,
                Some(&tag::SYNC_PUSH) => {
                    let push = protocol::decode_sync_push(&reply[1..]).unwrap();
                    if push.last {
                        break;
                    }
                }
                Some(&tag::SYNC_DIFF) => continue,
                other => panic!("unexpected handshake frame {other:?}"),
            }
        }
        // Give the accept side a moment to register the live loop.
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }

    /// The next frame from the accept side WITHOUT the `read_frame` skip list:
    /// here we must see the AUTH and UPDATE frames `read_frame` hides.
    async fn raw_next(recv: &mut iroh::endpoint::RecvStream) -> Option<Vec<u8>> {
        let n = tokio::time::timeout(std::time::Duration::from_secs(5), recv.read_u32())
            .await
            .ok()?
            .ok()?;
        let mut buf = vec![0u8; n as usize];
        recv.read_exact(&mut buf).await.ok()?;
        Some(buf)
    }

    /// Regression: on an inbound link, a mid-session AUTH is held to the same
    /// node binding the handshake enforces. The test authenticates a second
    /// agent, reaches live mode, then sends a further AUTH frame that is not
    /// bound to this node, and checks that a drive the connection has no rights
    /// to is not served.
    #[tokio::test]
    async fn inbound_live_mode_auth_requires_node_binding() {
        let db = Db::init_temp("gate_iroh_live_auth_binding").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (drive, child) = private_drive_with_child(&db, &alice).await;
        let (node_id, router) = start(db.clone()).await.unwrap();
        let node = node_id.to_string();

        // A second agent, with rights to one folder of the drive: without any
        // it is refused before live mode.
        let mallory = crate::agents::Agent::new(Some("Mallory")).unwrap();
        let read = crate::Value::from(vec![mallory.subject.to_string()]);
        db.create_resource(
            crate::urls::FOLDER,
            &drive,
            "Shared",
            Some(vec![(crate::urls::READ, read)]),
        )
        .await
        .unwrap();

        let (_ep, mut send, mut recv) = raw_stream(&router, &node_id).await;

        // Authenticate as that agent, bound to this node.
        write_frame(
            &mut send,
            &protocol::encode_auth(&mallory, &auth_subject_for(&drive, &node)).unwrap(),
        )
        .await;

        // Collect the handshake frames and keep the node's AUTH-back frame.
        let mut node_proof: Option<Vec<u8>> = None;
        let mut saw_auth_ok = false;
        for _ in 0..6 {
            let Some(frame) = raw_next(&mut recv).await else {
                break;
            };
            match frame.first() {
                Some(&tag::AUTH_OK) => saw_auth_ok = true,
                Some(&tag::AUTH) => {
                    node_proof = Some(frame);
                    break;
                }
                _ => {}
            }
        }
        assert!(saw_auth_ok, "the agent's own AUTH is accepted");
        let node_proof = node_proof.expect("the node sent an AUTH-back frame");

        // Reach live mode with a SYNC on the bound drive.
        write_frame(
            &mut send,
            &protocol::encode_sync(&drive, "", &[], &std::collections::HashMap::new()),
        )
        .await;
        let mut transitioned = false;
        for _ in 0..8 {
            let Some(frame) = raw_next(&mut recv).await else {
                break;
            };
            match frame.first() {
                Some(&tag::SYNC_OK) | Some(&tag::SYNC_DIFF) => {
                    transitioned = true;
                    break;
                }
                Some(&tag::SYNC_PUSH)
                    if protocol::decode_sync_push(&frame[1..])
                        .map(|p| p.last)
                        .unwrap_or(false) =>
                {
                    transitioned = true;
                    break;
                }
                _ => {}
            }
        }
        assert!(transitioned, "the second agent reaches live mode");
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;

        // Send the node's AUTH-back frame back on the live link, then request
        // the resource. A refused frame may close the stream, so the writes
        // are best effort.
        let _ = send.write_all(&frame_with_len(&node_proof)).await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;

        // Request a resource the connection has no rights to.
        let req_id: u16 = 4242;
        let _ = send
            .write_all(&frame_with_len(&protocol::encode_get(req_id, &child)))
            .await;

        let mut served = false;
        for _ in 0..12 {
            let Some(frame) = raw_next(&mut recv).await else {
                break;
            };
            match frame.first() {
                Some(&tag::UPDATE)
                    if frame.len() >= 4 && u16::from_be_bytes([frame[2], frame[3]]) == req_id =>
                {
                    served = true;
                    break;
                }
                Some(&tag::ERROR)
                    if frame.len() >= 3 && u16::from_be_bytes([frame[1], frame[2]]) == req_id =>
                {
                    served = false;
                    break;
                }
                _ => {}
            }
        }

        assert!(
            !served,
            "a drive the connection has no rights to must not be served"
        );
    }

    /// Regression: the same inbound mid-session AUTH path does not grant
    /// writes. A live state UPDATE is admitted on the connection's identity
    /// (`admitted_for_drive`), so the node binding above must hold before a
    /// state UPDATE for a drive the connection has no rights to is applied.
    /// This test checks that the resource keeps its name.
    #[tokio::test]
    async fn inbound_live_mode_auth_does_not_grant_writes() {
        use crate::loro::AtomicLoroDoc;
        use crate::values::Value;
        use crate::Storelike;

        let db = Db::init_temp("gate_iroh_live_auth_binding_write")
            .await
            .unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (drive, child) = private_drive_with_child(&db, &alice).await;
        let (node_id, router) = start(db.clone()).await.unwrap();
        let node = node_id.to_string();

        let mallory = crate::agents::Agent::new(Some("Mallory")).unwrap();
        let (_ep, mut send, mut recv) = raw_stream(&router, &node_id).await;

        write_frame(
            &mut send,
            &protocol::encode_auth(&mallory, &auth_subject_for(&drive, &node)).unwrap(),
        )
        .await;

        let mut node_proof: Option<Vec<u8>> = None;
        for _ in 0..6 {
            let Some(frame) = raw_next(&mut recv).await else {
                break;
            };
            if frame.first() == Some(&tag::AUTH) {
                node_proof = Some(frame);
                break;
            }
        }
        let node_proof = node_proof.expect("the node sent an auth-back AUTH");

        write_frame(
            &mut send,
            &protocol::encode_sync(&drive, "", &[], &std::collections::HashMap::new()),
        )
        .await;
        for _ in 0..8 {
            let Some(frame) = raw_next(&mut recv).await else {
                break;
            };
            match frame.first() {
                Some(&tag::SYNC_OK) | Some(&tag::SYNC_DIFF) => break,
                Some(&tag::SYNC_PUSH)
                    if protocol::decode_sync_push(&frame[1..])
                        .map(|p| p.last)
                        .unwrap_or(false) =>
                {
                    break;
                }
                _ => {}
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;

        // Send the node's AUTH-back frame, then a state UPDATE for the resource.
        let _ = send.write_all(&frame_with_len(&node_proof)).await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;

        // A delta renaming the resource, built the way a peer would.
        let key = crate::Subject::from_raw(&child, db.get_base_domain().as_deref()).pure_id();
        let stored = db
            .kv
            .get(crate::db::trees::Tree::LoroSnapshots, key.as_bytes())
            .unwrap()
            .unwrap();
        let device = AtomicLoroDoc::from_snapshot(&stored).unwrap();
        device.use_fresh_peer().unwrap();
        let synced = device.oplog_vv();
        device
            .set_property(crate::urls::NAME, &Value::String("Renamed".into()))
            .unwrap();
        device.commit_with_message("rename");
        let delta = device.export_updates_since(&synced);
        let _ = send
            .write_all(&frame_with_len(&protocol::encode_update(
                0, 0, &child, None, &delta,
            )))
            .await;
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;

        let name = db
            .get_resource(&crate::Subject::from_raw(
                &child,
                db.get_base_domain().as_deref(),
            ))
            .await
            .unwrap()
            .get(crate::urls::NAME)
            .unwrap()
            .to_string();
        assert_eq!(
            name, "Secret Doc",
            "a drive the connection has no rights to must not be written through a live UPDATE"
        );
    }

    /// A naked `DESTROY` frame carries no signature, so it authorises
    /// nothing — not even from the drive's owner, on an authenticated live
    /// link. The resource survives. (planning/serverless-p2p.md, principle 3.)
    #[tokio::test]
    async fn naked_destroy_on_the_live_link_is_ignored() {
        let db = Db::init_temp("gate_iroh_naked_destroy").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (drive, child) = private_drive_with_child(&db, &alice).await;
        let (node_id, router) = start(db.clone()).await.unwrap();

        let (_ep, mut send, mut recv) = raw_stream(&router, &node_id).await;
        handshake_to_live(&mut send, &mut recv, &alice, &drive, &node_id.to_string()).await;

        write_frame(&mut send, &protocol::encode_destroy(0, &child, None)).await;
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;

        let subject = crate::Subject::from_raw(&child, None);
        assert!(
            db.get_resource(&subject).await.is_ok(),
            "a naked DESTROY must never remove a resource"
        );
        assert!(
            !crate::sync::tombstones::is_tombstoned(&db, &child),
            "and must not leave a tombstone that would poison later imports"
        );
    }

    /// The same delete as a signed destroy `COMMIT` is applied: the live
    /// loop routes it through the engine's COMMIT arm, which verifies the
    /// signature and the signer's rights like any other write.
    #[tokio::test]
    async fn signed_destroy_commit_on_the_live_link_is_applied() {
        let db = Db::init_temp("gate_iroh_signed_destroy").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (drive, child) = private_drive_with_child(&db, &alice).await;
        let (node_id, router) = start(db.clone()).await.unwrap();

        let (_ep, mut send, mut recv) = raw_stream(&router, &node_id).await;
        handshake_to_live(&mut send, &mut recv, &alice, &drive, &node_id.to_string()).await;

        let subject = crate::Subject::from_raw(&child, None);
        let resource = db.get_resource(&subject).await.unwrap();
        // A bare destroy: no property edits ride along, so the only thing
        // the receiver validates is the signature and the signer's rights.
        let mut builder = crate::commit::CommitBuilder::new(subject.clone());
        builder.destroy(true);
        let commit = builder.sign(&alice, &db, &resource).await.unwrap();
        // The same serialisation the live push loop forwards.
        let commit_json = commit
            .into_resource(&db)
            .await
            .unwrap()
            .to_json_ad(None)
            .unwrap();
        write_frame(&mut send, &protocol::encode_commit(0, &commit_json)).await;

        // The engine answers the COMMIT: COMMIT_OK, or an ERROR that says
        // why it was refused (which is the useful failure message here).
        let reply = read_frame(&mut recv)
            .await
            .expect("an answer to the COMMIT");
        if let Some((_, code, message)) = parse_error(&reply) {
            panic!("signed destroy commit refused (code {code}): {message}");
        }
        assert_eq!(reply.first(), Some(&tag::COMMIT_OK), "expected COMMIT_OK");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while db.get_resource(&subject).await.is_ok() {
            assert!(
                std::time::Instant::now() < deadline,
                "COMMIT_OK was answered but the resource is still there after 5s"
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// A destroy commit signed by an agent without write rights is refused by
    /// the same COMMIT arm — the connection's identity does not matter, the
    /// signature does.
    #[tokio::test]
    async fn signed_destroy_from_stranger_on_the_live_link_is_refused() {
        let db = Db::init_temp("gate_iroh_stranger_destroy").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (drive, child) = private_drive_with_child(&db, &alice).await;
        let mallory = db.create_agent(Some("Mallory")).await.unwrap();
        let (node_id, router) = start(db.clone()).await.unwrap();

        let (_ep, mut send, mut recv) = raw_stream(&router, &node_id).await;
        handshake_to_live(&mut send, &mut recv, &alice, &drive, &node_id.to_string()).await;

        let subject = crate::Subject::from_raw(&child, None);
        let resource = db.get_resource(&subject).await.unwrap();
        let mut builder = crate::commit::CommitBuilder::new(subject.clone());
        builder.destroy(true);
        let commit = builder.sign(&mallory, &db, &resource).await.unwrap();
        let commit_json = commit
            .into_resource(&db)
            .await
            .unwrap()
            .to_json_ad(None)
            .unwrap();
        write_frame(&mut send, &protocol::encode_commit(0, &commit_json)).await;

        let reply = read_frame(&mut recv).await.expect("an ERROR frame");
        let (_, code, message) = parse_error(&reply).expect("ERROR frame");
        assert_eq!(code, error_code::UNAUTHORIZED_WRITE, "{message}");
        assert!(
            db.get_resource(&subject).await.is_ok(),
            "Mallory's destroy must not be applied"
        );
    }

    /// On a link this node dialed, an AUTH proof bound to another node is
    /// refused and leaves the link's identity unchanged.
    #[tokio::test]
    async fn dial_side_live_auth_rejects_a_proof_for_another_node() {
        let db = Db::init_temp("gate_dial_other_node").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let my_node = normalize_node_id(&"11".repeat(32));
        let responder_node = normalize_node_id(&"22".repeat(32));

        let proof =
            protocol::encode_auth(&alice, &auth_subject_for(&drive, &responder_node)).unwrap();

        let mut agent = ForAgent::Public;
        let reply = handle_peer_auth_frame(&proof[1..], &db, &mut agent, &my_node, true).await;

        assert_eq!(reply.first().and_then(|r| r.first()), Some(&tag::ERROR));
        assert!(
            matches!(agent, ForAgent::Public),
            "a proof bound to another node must not change the link's identity"
        );
    }

    /// The responder's auth-back — signed for this node's own id, no fragment —
    /// is honoured on the dial side and names the peer.
    #[tokio::test]
    async fn dial_side_live_auth_accepts_the_auth_back() {
        let db = Db::init_temp("gate_dial_authback").await.unwrap();
        db.setup("Alice").await.unwrap();
        let my_node = normalize_node_id(&"33".repeat(32));
        let responder = crate::agents::Agent::new(Some("Responder")).unwrap();

        let auth_back = protocol::encode_auth(&responder, &my_node).unwrap();

        let mut agent = ForAgent::Public;
        let reply = handle_peer_auth_frame(&auth_back[1..], &db, &mut agent, &my_node, true).await;

        assert_eq!(reply.first().and_then(|r| r.first()), Some(&tag::AUTH_OK));
        assert!(
            !matches!(agent, ForAgent::Public),
            "the auth-back identifies the peer"
        );
    }

    /// On a link this node accepted, a fragment-less proof is refused even from
    /// a paired peer. The accept loop answers a CHALLENGE with a proof our own
    /// agent signs for `urn:atomic:invite-proof:<thisNode>:<nonce>`; that answer
    /// must not authenticate as us when sent back as AUTH.
    #[tokio::test]
    async fn accept_side_live_auth_refuses_a_paired_peers_challenge_answer() {
        let db = Db::init_temp("gate_paired_challenge_answer").await.unwrap();
        let (alice, _drive) = db.setup("Alice").await.unwrap();
        let my_node = normalize_node_id(&"55".repeat(32));
        let peer_node = normalize_node_id(&"56".repeat(32));
        add_known_peer(&db, &peer_node, "Paired");

        // The exact subject the accept loop signs a challenge answer for.
        let nonce = "ab".repeat(32);
        let challenge_answer = protocol::encode_auth(
            &alice,
            &format!("urn:atomic:invite-proof:{my_node}:{nonce}"),
        )
        .unwrap();

        let mut agent = ForAgent::Public;
        let reply =
            handle_peer_auth_frame(&challenge_answer[1..], &db, &mut agent, &my_node, false).await;

        assert_eq!(reply.first().and_then(|r| r.first()), Some(&tag::ERROR));
        assert!(
            matches!(agent, ForAgent::Public),
            "a challenge answer must not change the link's identity"
        );
    }

    /// The same holds for a proof signed for an http origin: a paired peer that
    /// runs a server could present one, and it must not authenticate on a peer
    /// link, which carries no origin binding.
    #[tokio::test]
    async fn accept_side_live_auth_refuses_a_paired_peers_https_proof() {
        let db = Db::init_temp("gate_paired_https").await.unwrap();
        let (alice, _drive) = db.setup("Alice").await.unwrap();
        let my_node = normalize_node_id(&"77".repeat(32));
        let peer_node = normalize_node_id(&"78".repeat(32));
        add_known_peer(&db, &peer_node, "Paired");

        let proof = protocol::encode_auth(&alice, "https://example.com/some-resource").unwrap();

        let mut agent = ForAgent::Public;
        let reply = handle_peer_auth_frame(&proof[1..], &db, &mut agent, &my_node, false).await;

        assert_eq!(reply.first().and_then(|r| r.first()), Some(&tag::ERROR));
        assert!(
            matches!(agent, ForAgent::Public),
            "an http-origin proof must not change the link's identity on a peer link"
        );
    }

    /// A web address is not a drive that nodes sync, whichever side dialed.
    #[tokio::test]
    async fn live_auth_refuses_a_web_address_as_drive() {
        let db = Db::init_temp("gate_web_address").await.unwrap();
        let (alice, _drive) = db.setup("Alice").await.unwrap();
        let my_node = normalize_node_id(&"79".repeat(32));

        for server in [
            "https://other-server.example",
            "http://localhost:9883",
            "HTTPS://other-server.example/drive",
            " https://other-server.example",
        ] {
            let proof = protocol::encode_auth(&alice, &auth_subject_for(server, &my_node)).unwrap();
            for initiated_by_us in [false, true] {
                let mut agent = ForAgent::Public;
                let reply =
                    handle_peer_auth_frame(&proof[1..], &db, &mut agent, &my_node, initiated_by_us)
                        .await;

                assert_eq!(reply.first().and_then(|r| r.first()), Some(&tag::ERROR));
                assert!(matches!(agent, ForAgent::Public), "{server}");
            }
        }
    }
}

#[cfg(test)]
mod live_peer_registry_tests {
    use super::*;

    fn register(key: &str) -> u64 {
        let generation =
            LIVE_PEER_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        let (tx, _rx) = tokio::sync::mpsc::channel(4);
        live_peers().insert(
            normalize_node_id(key),
            LivePeer {
                generation,
                drives: Default::default(),
                tx,
                canonical_scheme: true,
                agent: ForAgent::Public,
                _connection: None,
            },
        );

        generation
    }

    fn is_registered(key: &str) -> bool {
        live_peers().contains_key(&normalize_node_id(key))
    }

    /// A reconnect installs a new connection under the same node id, and the
    /// old one's loops tear down a moment later. That teardown must not evict
    /// the live connection that replaced it — otherwise sync goes silent while
    /// both ends still show "Connected", and nothing recovers it until the next
    /// reconnect.
    #[test]
    fn a_stale_connection_does_not_deregister_its_replacement() {
        let peer = "test-peer-stale-vs-replacement";
        let old = register(peer);
        let new = register(peer);
        assert_ne!(old, new);

        remove_live_peer(peer, old);
        assert!(
            is_registered(peer),
            "the replacement connection must survive the old one's teardown"
        );

        remove_live_peer(peer, new);
        assert!(
            !is_registered(peer),
            "the current connection must still be able to deregister itself"
        );
    }

    #[test]
    fn a_deliberate_reconnect_evicts_whoever_is_current() {
        let peer = "test-peer-forced-reconnect";
        register(peer);
        remove_live_peer_any_quiet(peer);
        assert!(!is_registered(peer));
    }
}

#[cfg(all(test, feature = "db"))]
mod peer_sync_volume_tests {
    use super::*;

    /// The card needs to say what a sync moved, not just that one happened —
    /// a timestamp cannot distinguish a link carrying data from one being
    /// refused every subject.
    #[tokio::test]
    async fn a_completed_sync_records_what_it_moved() {
        let db = Db::init_temp("peer_sync_volume").await.unwrap();
        let node = "1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff";

        mark_peer_synced(&db, node, Some(49), Some(1));

        let peer = get_known_peers(&db)
            .into_iter()
            .find(|p| normalize_node_id(&p.node_id) == normalize_node_id(node))
            .expect("the sync must record the peer");

        assert_eq!(peer.last_sent, Some(49));
        assert_eq!(peer.last_received, Some(1));
        assert!(peer.last_synced.is_some());

        // A later, quieter sync replaces the figures rather than accumulating:
        // these describe the last pass, so they must be checkable against what
        // that pass reported.
        mark_peer_synced(&db, node, Some(0), Some(2));

        let peer = get_known_peers(&db)
            .into_iter()
            .find(|p| normalize_node_id(&p.node_id) == normalize_node_id(node))
            .unwrap();

        assert_eq!(peer.last_sent, Some(0));
        assert_eq!(peer.last_received, Some(2));
    }
}

/// Whether two drive subjects name the same drive, ignoring spelling
/// (routing hints, localized vs. absolute form).
pub(super) fn same_drive(store: &Db, a: &str, b: &str) -> bool {
    let base = store.get_base_domain();
    crate::Subject::from_raw(a, base.as_deref()).pure_id()
        == crate::Subject::from_raw(b, base.as_deref()).pure_id()
}

#[cfg(test)]
mod unsaved_peers_tests {
    use super::*;

    #[test]
    fn lists_only_live_peers_missing_from_known() {
        let known: Vec<KnownPeer> =
            serde_json::from_str(r#"[{"node_id":"aaaa","name":"Paired"}]"#).unwrap();
        set_live_peer_name("bbbb_unsaved_test", "Visitor");
        let got = unsaved_peers(
            vec![
                "aaaa".into(),
                "bbbb_unsaved_test".into(),
                "cccc_unsaved_test".into(),
            ],
            &known,
        );
        assert_eq!(
            got,
            vec![
                ("bbbb_unsaved_test".to_string(), Some("Visitor".to_string())),
                ("cccc_unsaved_test".to_string(), None),
            ]
        );
    }
}

#[cfg(test)]
mod recent_snapshot_tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_document_written_many_times_is_sent_first_and_last() {
        let start = tokio::time::Instant::now();
        let mut recent = RecentSnapshots::default();
        for i in 0..200 {
            let now = start + Duration::from_millis(i);
            assert_eq!(recent.changed("chat", &None, now), i == 0);
            assert!(recent.take_due(now).is_empty());
        }
        let end = start + Duration::from_millis(199) + RecentSnapshots::QUIET;
        assert_eq!(recent.next(), Some(end));
        assert_eq!(recent.take_due(end), vec![("chat".to_string(), None)]);
        // Nothing since: forgotten, and the next change goes out at once.
        let later = end + RecentSnapshots::QUIET;
        assert!(recent.take_due(later).is_empty());
        assert_eq!(recent.next(), None);
        assert!(recent.changed("chat", &None, later));
    }

    #[test]
    fn a_document_that_never_rests_is_still_sent() {
        let start = tokio::time::Instant::now();
        let mut recent = RecentSnapshots::default();
        let sent: usize = (0..250)
            .map(|i| {
                let now = start + Duration::from_millis(i * 100);
                usize::from(recent.changed("chat", &None, now)) + recent.take_due(now).len()
            })
            .sum();
        assert_eq!(sent, 3);
    }

    #[test]
    fn it_goes_back_to_a_peer_only_when_others_changed_it_too() {
        let now = tokio::time::Instant::now();
        let mut recent = RecentSnapshots::default();
        let peer = Some("peer".to_string());
        for subject in ["theirs", "both"] {
            recent.changed(subject, &peer, now);
            recent.changed(subject, &peer, now);
        }
        recent.changed("both", &None, now);
        let mut due = recent.take_due(now + RecentSnapshots::QUIET);
        due.sort();
        assert_eq!(due, vec![("both".into(), None), ("theirs".into(), peer)]);
    }
}

#[cfg(test)]
mod live_push_read_filter_tests {
    use super::initiator_trust_tests::private_drive_with_child;
    use super::*;

    fn register_as(
        key: &str,
        agent: ForAgent,
        drive: Option<&str>,
    ) -> (u64, tokio::sync::mpsc::Receiver<Vec<u8>>) {
        let generation =
            LIVE_PEER_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        // Room for what other tests in this process push to every live peer.
        let (tx, rx) = tokio::sync::mpsc::channel(4096);
        live_peers().insert(
            normalize_node_id(key),
            LivePeer {
                generation,
                drives: drive
                    .into_iter()
                    .map(|d| crate::Subject::from(d).pure_id())
                    .collect(),
                tx,
                canonical_scheme: true,
                agent,
                _connection: None,
            },
        );

        (generation, rx)
    }

    fn allowed(set: &std::collections::HashSet<(String, u64)>, key: &str, g: u64) -> bool {
        set.contains(&(normalize_node_id(key), g))
    }

    /// Another agent that may read each of `drives`.
    async fn reader_of(db: &Db, drives: &[&str]) -> ForAgent {
        let bob = db.create_agent(Some("Bob")).await.unwrap();
        for drive in drives {
            let mut root = db.get_resource(&(*drive).into()).await.unwrap();
            let readers = crate::Value::ResourceArray(vec![bob.subject.to_string().into()]);
            root.set_unsafe(crate::urls::READ.into(), readers).unwrap();
            db.add_resource_opts(&root, false, true, true)
                .await
                .unwrap();
        }
        ForAgent::AgentSubject(bob.subject)
    }

    #[tokio::test]
    async fn peer_outbox_requires_both_the_paired_drive_and_the_authenticated_reader() {
        use crate::host::{create::create_resource_of_class, NoPush};

        let db = Db::init_temp("live_peer_scope").await.unwrap();
        let (alice, a) = db.setup("Alice").await.unwrap();
        let b = db.create_drive("Second").await.unwrap();
        let node = crate::runtime::AtomicNode::from_db(db.clone());
        let first = create_resource_of_class(&node, &NoPush, &a, crate::urls::FOLDER, "A")
            .await
            .unwrap();
        let second = create_resource_of_class(&node, &NoPush, &b, crate::urls::FOLDER, "B")
            .await
            .unwrap();

        let peer = "3333aaaa00000000000000000000000000000000000000000000000000000001";
        let bob = reader_of(&db, &[&a, &b]).await;
        let (_, mut public) = register_as(peer, ForAgent::Public, Some(&a));
        add_known_peer_for_drive(&db, peer, "Replica", &a);
        let report = drain_outbox_to_live_peer(&db, peer).await.unwrap();
        assert_eq!(report.remaining, 2);
        assert!(public.try_recv().is_err());

        // Answers every commit the drain sends, which must be about `subject`.
        let deliver = async |mut link: tokio::sync::mpsc::Receiver<Vec<u8>>, subject: &str| {
            let drain = drain_outbox_to_live_peer(&db, peer);
            tokio::pin!(drain);
            loop {
                tokio::select! {
                    result = &mut drain => break result.unwrap(),
                    frame = link.recv() => {
                        let frame = frame.unwrap();
                        assert_eq!(frame[4], crate::sync::protocol::tag::COMMIT);
                        let commit = crate::sync::protocol::decode_commit(&frame[5..]).unwrap();
                        assert!(commit.commit_json.contains(subject));
                        assert!(resolve_commit_waiter(peer, commit.request_id, Ok("ok".into())));
                    }
                }
            }
        };
        let (_, link) = register_as(peer, bob, Some(&a));
        let report = deliver(link, &first).await;
        assert!(report.sent > 0);
        assert_eq!(report.remaining, 1);
        assert!(node.outbox().has_pending(&second));

        // Our own device takes the other drive too.
        let own = ForAgent::AgentSubject(alice.subject);
        let (generation, link) = register_as(peer, own, Some(&a));
        assert_eq!(deliver(link, &second).await.remaining, 0);
        remove_live_peer(peer, generation);
    }

    /// A link that follows a drive but may not send its edits must not keep
    /// looking at them.
    #[tokio::test]
    async fn an_entry_that_the_link_may_not_send_starts_no_timer() {
        use crate::host::{create::create_resource_of_class, NoPush};

        let db = Db::init_temp("live_retry_permits").await.unwrap();
        let (_, a) = db.setup("Alice").await.unwrap();
        let node = crate::runtime::AtomicNode::from_db(db.clone());
        create_resource_of_class(&node, &NoPush, &a, crate::urls::FOLDER, "A")
            .await
            .unwrap();
        let reader = reader_of(&db, &[&a]).await;

        // Found by the app itself, so not paired for the drive.
        let peer = "3333aaaa0000000000000000000000000000000000000000000000000000000a";
        let (generation, _link) = register_as(peer, reader, Some(&a));
        assert!(live_peer_ids_for_drive(&db, &a).contains(&peer.to_string()));
        let report = drain_outbox_to_live_peer(&db, peer).await.unwrap();
        assert_eq!((report.sent, report.remaining), (0, 1));
        assert_eq!(outbox_retry_delay(&db, peer).await, None);

        add_known_peer_for_drive(&db, peer, "Replica", &a);
        assert!(outbox_retry_delay(&db, peer).await.is_some());
        remove_live_peer(peer, generation);
    }

    /// The access boundary of a live link: a device that proved our own agent
    /// gets every drive of the account, whichever one it was dialled for.
    /// Someone else's gets the drives followed on its link, and of those only
    /// what its agent may read.
    #[tokio::test]
    async fn an_own_device_takes_every_drive_and_another_agent_only_what_it_may_read() {
        let db = Db::init_temp("live_own_device").await.unwrap();
        let (alice, a) = db.setup("Alice").await.unwrap();
        let b = db.create_drive("Second").await.unwrap();
        let in_b = db
            .create_resource(crate::urls::FOLDER, &b, "B note", None)
            .await
            .unwrap();
        let mallory = db.create_agent(Some("Mallory")).await.unwrap();
        let mallory = || ForAgent::AgentSubject(mallory.subject.clone());

        let own = "3333aaaa00000000000000000000000000000000000000000000000000000006";
        let other = "3333aaaa00000000000000000000000000000000000000000000000000000007";
        let nosy = "3333aaaa00000000000000000000000000000000000000000000000000000008";
        let nameless = "3333aaaa00000000000000000000000000000000000000000000000000000009";
        let (g_own, _r1) = register_as(own, ForAgent::AgentSubject(alice.subject), Some(&a));
        let (g_other, _r2) = register_as(other, mallory(), Some(&a));
        // Follows B, and is even paired for it, but may not read it.
        let (g_nosy, _r3) = register_as(nosy, mallory(), Some(&b));
        add_known_peer_for_drive(&db, nosy, "Nosy", &b);
        let (g_nameless, _r4) = register_as(nameless, ForAgent::Public, Some(&b));

        // The note, and the root that decides for deletes and presence.
        for subject in [&in_b, &b] {
            let set = readable_live_peers(&db, subject).await;
            assert!(allowed(&set, own, g_own));
            assert!(!allowed(&set, other, g_other));
            assert!(!allowed(&set, nosy, g_nosy));
            assert!(!allowed(&set, nameless, g_nameless));
        }

        // A reader of B that never followed it on this link gets nothing
        // either; following it is what the rights are then checked for.
        let mut root = db.get_resource(&b.as_str().into()).await.unwrap();
        let readers = vec![mallory().to_string().into()];
        root.set_unsafe(
            crate::urls::READ.into(),
            crate::Value::ResourceArray(readers),
        )
        .unwrap();
        db.add_resource_opts(&root, false, true, true)
            .await
            .unwrap();
        let set = readable_live_peers(&db, &in_b).await;
        assert!(!allowed(&set, other, g_other));
        assert!(allowed(&set, nosy, g_nosy));

        // Signed in as someone else, the same link is nobody special.
        db.set_default_agent(crate::agents::Agent::new(Some("Bob")).unwrap());
        assert!(!live_peer_ids_for_drive(&db, &b).contains(&normalize_node_id(own)));
        for (key, generation) in [
            (own, g_own),
            (other, g_other),
            (nosy, g_nosy),
            (nameless, g_nameless),
        ] {
            remove_live_peer(key, generation);
        }
    }

    #[tokio::test]
    async fn a_pairing_without_a_drive_list_is_unknown_and_an_own_device_syncs_all() {
        let db = Db::init_temp("known_peer_drives").await.unwrap();
        let (alice, a) = db.setup("Alice").await.unwrap();
        let id = "3333aaaa0000000000000000000000000000000000000000000000000000000a";
        let syncs = |drive: &str| get_known_peers(&db)[0].syncs_drive(&db, drive);

        add_known_peer(&db, id, "Paired long ago");
        assert!(syncs(&a) && syncs("did:ad:other"));
        add_known_peer_for_drive(&db, id, "", &a);
        assert!(syncs(&a) && !syncs("did:ad:other"));

        remember_own_device(&db, id);
        assert!(syncs("did:ad:other"));
        db.set_default_agent(crate::agents::Agent::new(Some("Bob")).unwrap());
        assert!(!syncs("did:ad:other"), "only for that account");
        db.set_default_agent(alice);
        remember_own_device(&db, &"b".repeat(64));
        assert_eq!(get_known_peers(&db).len(), 1, "never adds a device");
    }

    #[tokio::test]
    async fn live_profile_edits_only_reach_the_personal_drive_link() {
        let db = Db::init_temp("live_profile_scope").await.unwrap();
        let (alice, home) = db.setup("Alice").await.unwrap();
        let other = db.create_drive("Other").await.unwrap();
        let reader = reader_of(&db, &[&home, &other]).await;
        let personal = "3333aaaa00000000000000000000000000000000000000000000000000000004";
        let workspace = "3333aaaa00000000000000000000000000000000000000000000000000000005";
        let (g_home, mut link_home) = register_as(personal, reader.clone(), Some(&home));
        let (g_other, mut link_other) = register_as(workspace, reader, Some(&other));

        let allowed = readable_live_peers(&db, &alice.subject.pure_id()).await;
        send_live_update_wire_msg_except(
            &|wire| own_agent_update_frame(&db, wire).unwrap(),
            None,
            &allowed,
        );
        remove_live_peer(personal, g_home);
        remove_live_peer(workspace, g_other);
        assert_eq!(
            link_home.try_recv().unwrap()[4],
            crate::sync::protocol::tag::UPDATE
        );
        assert!(link_other.try_recv().is_err());
    }

    #[tokio::test]
    async fn reconnect_only_requests_this_accounts_other_paired_drives() {
        let db = Db::init_temp("live_reconnect_scope").await.unwrap();
        let (_, a) = db.setup("Alice").await.unwrap();
        let b = db.create_drive("Other").await.unwrap();
        let _local_only = db.create_drive("Never paired").await.unwrap();
        let id = "3333aaaa00000000000000000000000000000000000000000000000000000003";
        add_known_peer_for_drive(&db, id, "Replica", &a);
        add_known_peer_for_drive(&db, id, "Replica", &b);
        let primary = crate::Subject::from(b).pure_id();
        assert_eq!(
            paired_subscriptions(&db, id, &primary, false),
            [crate::Subject::from(a.as_str()).pure_id()]
        );

        // Of a device of this account that signed in as someone else, only the
        // ones it was paired for. While it is ours, all of them.
        let device = "3333aaaa0000000000000000000000000000000000000000000000000000000b";
        add_known_peer_for_drive(&db, device, "Phone", &primary);
        remember_own_device(&db, device);
        assert!(!paired_subscriptions(&db, device, &primary, true).is_empty());
        assert!(paired_subscriptions(&db, device, &primary, false).is_empty());

        // Not one that this device no longer keeps.
        let c = db.create_drive("Third").await.unwrap();
        db.set_active_drive(&c).unwrap();
        add_known_peer_for_drive(&db, id, "Replica", &c);
        let third = crate::Subject::from(c.as_str()).pure_id();
        assert!(paired_subscriptions(&db, id, &primary, false).contains(&third));
        db.set_active_drive(&primary).unwrap();
        db.keep_only_drives(std::slice::from_ref(&primary))
            .await
            .unwrap();
        assert!(!paired_subscriptions(&db, id, &primary, false).contains(&third));
        db.setup("Bob").await.unwrap();
        assert!(paired_subscriptions(&db, id, &primary, false).is_empty());
    }

    #[tokio::test]
    async fn inbound_live_updates_need_a_subscription_on_this_generation() {
        use crate::sync::{engine::handle_frame_full, protocol};
        let db = Db::init_temp("live_inbound_scope").await.unwrap();
        let (_, a) = db.setup("Alice").await.unwrap();
        let b = db.create_drive("Other").await.unwrap();
        let note = db
            .create_resource(crate::urls::FOLDER, &b, "B note", None)
            .await
            .unwrap();
        let mut reader = reader_of(&db, &[&b]).await;
        let id = "3333aaaa00000000000000000000000000000000000000000000000000000002";
        let (generation, _rx) = register_as(id, reader.clone(), Some(&a));
        let follows = |drive: &str| follows_live(id, drive);
        assert!(follows(&a));
        assert!(!follows(&b));
        assert!(!allowed(
            &readable_live_peers(&db, &note).await,
            id,
            generation
        ));
        // Root lookups are the same gate used for deletes and presence.
        assert!(!allowed(
            &readable_live_peers(&db, &b).await,
            id,
            generation
        ));
        let sub = handle_frame_full(&protocol::encode_sub(&b), &db, &mut reader).await;
        apply_live_subscription(id, generation, &sub);
        assert!(follows(&a) && follows(&b));
        assert!(allowed(
            &readable_live_peers(&db, &note).await,
            id,
            generation
        ));
        let unsub = handle_frame_full(&protocol::encode_unsub(&b), &db, &mut reader).await;
        apply_live_subscription(id, generation, &unsub);
        assert!(follows(&a) && !follows(&b));
        let (replacement, _rx) = register_as(id, reader, None);
        apply_live_subscription(id, generation, &sub);
        assert!(!follows(&a) && !follows(&b));
        remove_live_peer(id, replacement);
    }

    /// Whether `frame` arrived. The live peer map is shared by the whole
    /// process, so public data of other tests can arrive around it.
    fn received(rx: &mut tokio::sync::mpsc::Receiver<Vec<u8>>, frame: &[u8]) -> bool {
        std::iter::from_fn(|| rx.try_recv().ok()).any(|got| got == frame)
    }

    /// A live peer without read rights gets nothing for a private subject,
    /// paired or not; one proving an agent with read rights (the owner's own
    /// included) gets it. Fails
    /// closed for a subject that does not resolve.
    #[tokio::test]
    async fn live_push_only_reaches_peers_that_may_read() {
        let db = Db::init_temp("live_push_filter").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        db.set_default_agent(alice.clone());
        let (drive, child) = private_drive_with_child(&db, &alice).await;
        let mallory = db.create_agent(Some("Mallory")).await.unwrap();

        let stranger = "1111aaaa00000000000000000000000000000000000000000000000000000001";
        let public = "1111aaaa00000000000000000000000000000000000000000000000000000002";
        let reader = "1111aaaa00000000000000000000000000000000000000000000000000000003";
        let paired = "1111aaaa00000000000000000000000000000000000000000000000000000004";

        let (g_stranger, mut rx_stranger) = register_as(
            stranger,
            ForAgent::AgentSubject(mallory.subject.clone()),
            Some(&drive),
        );
        let (g_public, _rx_public) = register_as(public, ForAgent::Public, Some(&drive));
        let (g_reader, mut rx_reader) = register_as(
            reader,
            ForAgent::AgentSubject(alice.subject.clone()),
            Some(&drive),
        );
        // Paired, but proving another agent: pairing grants nothing.
        let (g_paired, mut rx_paired) = register_as(
            paired,
            ForAgent::AgentSubject(mallory.subject.clone()),
            Some(&drive),
        );
        add_known_peer(&db, paired, "Replica");

        let set = readable_live_peers(&db, &child).await;
        assert!(!allowed(&set, stranger, g_stranger));
        assert!(!allowed(&set, public, g_public));
        assert!(allowed(&set, reader, g_reader));
        assert!(!allowed(&set, paired, g_paired));

        // The send itself honours the set.
        let frame = b"live_push_filter private frame".to_vec();
        send_live_update_wire_msg_except(&|_| frame.clone(), None, &set);
        assert!(
            !received(&mut rx_stranger, &frame),
            "stranger got private data"
        );
        assert!(received(&mut rx_reader, &frame));
        assert!(
            !received(&mut rx_paired, &frame),
            "pairing alone must not leak"
        );

        // A subject that is not a resource we hold: nobody, not even a reader.
        let missing = readable_live_peers(&db, "did:ad:doesnotexist").await;
        assert!(!allowed(&missing, reader, g_reader));

        // Anyone may read a hashed Property who knows its id. A peer that
        // cannot read the drive does not get to know it here.
        let id =
            crate::property_identity::property_id(&drive, "medical-status", crate::urls::STRING)
                .unwrap();
        let mut property = crate::Resource::new(id.clone());
        for (prop, value) in [
            (
                crate::urls::PARENT,
                crate::Value::AtomicUrl(drive.as_str().into()),
            ),
            (
                crate::urls::SHORTNAME,
                crate::Value::Slug("medical-status".into()),
            ),
            (
                crate::urls::DATATYPE_PROP,
                crate::Value::AtomicUrl(crate::urls::STRING.into()),
            ),
        ] {
            property.set(prop.into(), value, &db).await.unwrap();
        }
        property.save_locally(&db).await.unwrap();
        let set = readable_live_peers(&db, &id).await;
        assert!(allowed(&set, reader, g_reader));
        assert!(!allowed(&set, stranger, g_stranger));
        assert!(!allowed(&set, public, g_public));

        for k in [stranger, public, reader, paired] {
            live_peers().remove(&normalize_node_id(k));
        }
    }
}

/// The dial side's verdicts on a bulk exchange against a scripted accept side
/// (E2/E3, sync audit 9 Dec): a stream that ends mid-exchange is not a
/// completed sync, and a push the far side refused is not a successful one.
#[cfg(test)]
mod dialer_verdict_tests {
    use super::*;
    use crate::sync::protocol::{self, error_code, tag};
    use crate::Db;

    struct Scripted {
        ep: iroh::Endpoint,
        node_id: String,
    }

    async fn scripted_acceptor() -> Scripted {
        let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .relay_mode(iroh::RelayMode::Default)
            .alpns(vec![ATOMIC_ALPN.to_vec()])
            .bind()
            .await
            .unwrap();
        let node_id = ep.id().to_string();
        Scripted { ep, node_id }
    }

    async fn dialer_for(acceptor: &Scripted) -> iroh::Endpoint {
        let ep = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .relay_mode(iroh::RelayMode::Default)
            .bind()
            .await
            .unwrap();
        crate::sync::peer::add_endpoint_addr(&ep, acceptor.ep.addr()).unwrap();
        ep
    }

    async fn write(send: &mut iroh::endpoint::SendStream, frame: &[u8]) {
        send.write_all(&frame_with_len(frame)).await.unwrap();
    }

    async fn read(recv: &mut iroh::endpoint::RecvStream) -> Option<Vec<u8>> {
        let n = tokio::time::timeout(std::time::Duration::from_secs(20), recv.read_u32())
            .await
            .ok()?
            .ok()?;
        let mut buf = vec![0u8; n as usize];
        recv.read_exact(&mut buf).await.ok()?;
        Some(buf)
    }

    /// Accept one stream, answer AUTH with AUTH_OK (no capabilities, so the
    /// dialer sends the full SYNC at once) plus an auth-back as `agent`, and
    /// read up to and including the dialer's SYNC.
    async fn accept_until_sync(
        acceptor: &iroh::Endpoint,
        agent: &crate::agents::Agent,
        dialer_id: String,
    ) -> (
        iroh::endpoint::Connection,
        iroh::endpoint::SendStream,
        iroh::endpoint::RecvStream,
    ) {
        let incoming = acceptor.accept().await.expect("an incoming connection");
        let conn = incoming.await.unwrap();
        let (mut send, mut recv) = conn.accept_bi().await.unwrap();
        let auth = read(&mut recv).await.expect("AUTH");
        assert_eq!(auth[0], tag::AUTH);
        write(&mut send, &protocol::encode_auth_ok_with_caps(&[])).await;
        write(
            &mut send,
            &protocol::encode_auth(agent, &dialer_id).unwrap(),
        )
        .await;
        loop {
            let frame = read(&mut recv).await.expect("the dialer's SYNC");
            if frame[0] == tag::SYNC {
                break;
            }
        }
        (conn, send, recv)
    }

    /// What a device that was dialed got to see.
    #[derive(Default)]
    struct Told {
        name: Option<String>,
        /// The ids in the full `SYNC`.
        ids: Vec<String>,
        /// The tags of everything else, `AUTH` and the probe left out.
        others: Vec<u8>,
        /// Whether it got a `HELLO` or `SYNC` at all.
        opened: bool,
    }

    /// Accept one stream, prove `agent` if there is one, say that the drive
    /// differs and, after the full `SYNC`, that it is level. Reads on over the
    /// live link that follows.
    async fn accept_and_note(
        acceptor: iroh::Endpoint,
        agent: Option<crate::agents::Agent>,
        caps: Vec<&'static str>,
        dialer_id: String,
    ) -> Told {
        let conn = acceptor.accept().await.unwrap().await.unwrap();
        let (mut send, mut recv) = conn.accept_bi().await.unwrap();
        assert_eq!(read(&mut recv).await.expect("AUTH")[0], tag::AUTH);
        write(&mut send, &protocol::encode_auth_ok_with_caps(&caps)).await;
        write(&mut send, &protocol::encode_hello("The other device")).await;
        if let Some(agent) = agent {
            let auth = protocol::encode_auth(&agent, &dialer_id).unwrap();
            write(&mut send, &auth).await;
        }
        let mut told = Told::default();
        let mut wait = std::time::Duration::from_secs(20);
        while let Ok(Some(frame)) = tokio::time::timeout(wait, read(&mut recv)).await {
            told.opened = true;
            match frame[0] {
                tag::HELLO => {
                    told.name = protocol::decode_hello(&frame[1..]).filter(|n| !n.is_empty());
                    let caps_told = protocol::decode_hello_caps(&frame[1..]);
                    assert_eq!(caps_told, protocol::CAPABILITIES);
                }
                tag::SYNC => {
                    let sync = protocol::decode_sync(&frame[1..]).unwrap();
                    if sync.probe {
                        write(&mut send, &protocol::encode_sync_resend(&sync.drive)).await;
                        continue;
                    }
                    told.ids = match sync.vvs {
                        Some(vvs) => vvs.into_keys().collect(),
                        None => sync.resources.into_keys().collect(),
                    };
                    told.ids = told
                        .ids
                        .iter()
                        .map(|id| crate::identifiers::canonicalize_scheme(id))
                        .collect();
                    told.ids.sort();
                    write(&mut send, &protocol::encode_sync_ok(&sync.drive)).await;
                    wait = std::time::Duration::from_millis(700);
                }
                other => told.others.push(other),
            }
        }
        told
    }

    /// Alice's drive with a page and a File of which the bytes are not here,
    /// and what a device with `agent` got to see of it when dialed.
    struct Drive {
        db: Db,
        alice: crate::agents::Agent,
        drive: String,
        page: String,
        ids: Vec<String>,
    }

    impl Drive {
        async fn new(name: &str) -> Self {
            let db = Db::init_temp(name).await.unwrap();
            let (alice, _) = db.setup("Alice").await.unwrap();
            let drive = db.create_drive("Shared").await.unwrap();
            let page = db
                .create_resource(crate::urls::FOLDER, &drive, "Page", None)
                .await
                .unwrap();
            let file = db
                .create_resource(crate::urls::FOLDER, &drive, "File", None)
                .await
                .unwrap();
            let mut file = db.get_resource(&file.into()).await.unwrap();
            let hash = blake3::hash(b"bytes that are not here").to_hex();
            let blob = crate::Value::AtomicUrl(format!("did:ad:blob:{hash}").into());
            file.set_unsafe(crate::urls::BLOB.into(), blob).unwrap();
            file.save_locally(&db).await.unwrap();
            assert!(file.blob_hash().is_some());
            set_device_name(&db, "Alice's Laptop");
            let subject = crate::Subject::from(drive.as_str());
            let mut ids: Vec<_> = crate::sync::engine::collect_drive_subjects(&db, &subject)
                .await
                .into_iter()
                .collect();
            ids.sort();
            Self {
                db,
                alice,
                drive,
                page,
                ids,
            }
        }

        async fn let_read(&self, subject: &str, readers: &[&str]) {
            let mut resource = self.db.get_resource(&subject.into()).await.unwrap();
            let readers: Vec<String> = readers.iter().map(|r| r.to_string()).collect();
            resource
                .set(crate::urls::READ.into(), readers.into(), &self.db)
                .await
                .unwrap();
            resource.save_locally(&self.db).await.unwrap();
        }

        async fn told_to(
            &self,
            agent: Option<&crate::agents::Agent>,
            caps: &[&'static str],
            dial: impl AsyncFnOnce(&iroh::Endpoint, &str),
        ) -> Told {
            let acceptor = scripted_acceptor().await;
            let dialer = dialer_for(&acceptor).await;
            let noted = tokio::spawn(accept_and_note(
                acceptor.ep.clone(),
                agent.cloned(),
                caps.to_vec(),
                dialer.id().to_string(),
            ));
            dial(&dialer, &acceptor.node_id).await;
            let told = noted.await.unwrap();
            remove_live_peer_any_quiet(&acceptor.node_id);
            told
        }

        async fn told_automatically(
            &self,
            agent: Option<&crate::agents::Agent>,
            caps: &[&'static str],
        ) -> Told {
            self.told_to(agent, caps, async |ep, node| {
                let outcome =
                    sync_drive_with_peer_automatically(ep, node, &self.drive, &self.db, false)
                        .await;
                if let Err(e) = outcome {
                    assert_eq!(e.to_string(), NOTHING_TO_SHARE);
                }
            })
            .await
        }
    }

    const NO_CAPS: &[&str] = &[];

    /// The app picked the device by itself. Unless its agent may read the
    /// drive, the exchange ends before it gets anything about the drive or this
    /// device, whether it answers a probe or not and whether it says who it is
    /// or not. The app then leaves it alone for a while.
    #[tokio::test]
    async fn an_automatic_dial_tells_a_device_without_rights_no_ids_and_no_name() {
        let it = Drive::new("auto_told_nothing").await;
        let stranger = crate::agents::Agent::new(Some("Stranger")).unwrap();
        for caps in [protocol::CAPABILITIES, NO_CAPS] {
            for agent in [Some(&stranger), None] {
                let told = it.told_automatically(agent, caps).await;
                assert_eq!(told.ids, Vec::<String>::new());
                assert_eq!(told.name, None);
                // Not the schema, the hash of a File or the profile either.
                assert_eq!(told.others, Vec::<u8>::new());
                assert!(!told.opened, "not even a hash");
            }
        }
    }

    /// A drive that is not here comes from any device that has it, until the
    /// person says that only their own may supply it. A device that somebody
    /// chose still may.
    #[tokio::test]
    async fn a_missing_drive_can_be_kept_to_own_devices() {
        let owner = Db::init_temp("own_only_owner").await.unwrap();
        let (alice, _) = owner.setup("Alice").await.unwrap();
        let stranger = crate::agents::Agent::new(Some("Stranger")).unwrap();
        let phone = Db::init_temp("own_only_phone").await.unwrap();
        phone.set_default_agent(alice.clone());
        let drive = owner.create_drive("Home").await.unwrap();
        let it = Drive {
            db: phone,
            alice,
            drive,
            page: String::new(),
            ids: vec![],
        };
        let caps = protocol::CAPABILITIES;
        assert!(it.told_automatically(Some(&stranger), caps).await.opened);

        crate::sync::first_transfer::only_from_own(&it.db, &it.drive, true).unwrap();
        for agent in [Some(&stranger), None] {
            let told = it.told_automatically(agent, caps).await;
            assert!(!told.opened);
            assert_eq!(told.name, None);
        }
        assert!(it.told_automatically(Some(&it.alice), caps).await.opened);
        let chosen = it.told_to(Some(&stranger), caps, async |ep, node| {
            dial_and_sync(ep, node, &it.drive, &it.db, false, true)
                .await
                .unwrap();
        });
        assert!(chosen.await.opened);

        // Nor when the other device brings it unasked, over a link of its own.
        let push = |agent: &crate::agents::Agent, chosen: bool| {
            let agent = ForAgent::from(agent);
            let (db, drive) = (it.db.clone(), it.drive.clone());
            async move { admitted_for_drive(&db, &agent, &drive, chosen, &mut Default::default()).await }
        };
        assert!(!push(&stranger, false).await);
        assert!(push(&stranger, true).await);
        assert!(push(&it.alice, false).await);

        crate::sync::first_transfer::only_from_own(&it.db, &it.drive, false).unwrap();
        assert!(it.told_automatically(Some(&stranger), caps).await.opened);
        assert!(push(&stranger, false).await);
    }

    /// An answer before the question could end the exchange as a success, and
    /// the link would stay open without a check of who the other device is.
    #[tokio::test]
    async fn an_answer_before_the_other_device_said_who_it_is_ends_the_dial() {
        let it = Drive::new("early_answer").await;
        let acceptor = scripted_acceptor().await;
        let dialer = dialer_for(&acceptor).await;
        let (ep, drive) = (acceptor.ep.clone(), it.drive.clone());
        let other = tokio::spawn(async move {
            let conn = ep.accept().await.unwrap().await.unwrap();
            let (mut send, mut recv) = conn.accept_bi().await.unwrap();
            assert_eq!(read(&mut recv).await.expect("AUTH")[0], tag::AUTH);
            let caps = protocol::CAPABILITIES;
            write(&mut send, &protocol::encode_auth_ok_with_caps(caps)).await;
            write(&mut send, &protocol::encode_sync_ok(&drive)).await;
            assert!(read(&mut recv).await.is_none());
        });
        let node = &acceptor.node_id;
        let outcome =
            sync_drive_with_peer_automatically(&dialer, node, &it.drive, &it.db, false).await;
        assert_eq!(outcome.err().unwrap().to_string(), NOTHING_TO_SHARE);
        assert!(!live_peers().contains_key(&normalize_node_id(node)));
        other.await.unwrap();
    }

    /// Someone with rights on a part gets the ids of that part.
    #[tokio::test]
    async fn an_automatic_dial_tells_a_reader_of_one_page_of_that_page() {
        let it = Drive::new("auto_told_page").await;
        let bob = crate::agents::Agent::new(Some("Bob")).unwrap();
        it.let_read(&it.page, &[bob.subject.as_str()]).await;
        for caps in [protocol::CAPABILITIES, NO_CAPS] {
            let told = it.told_automatically(Some(&bob), caps).await;
            assert_eq!(told.ids, std::slice::from_ref(&it.page));
            assert_eq!(told.name, None);
        }
    }

    /// A reader of the drive, an own device and, for a public drive, anyone
    /// get what they always got.
    #[tokio::test]
    async fn an_automatic_dial_tells_who_may_read_the_drive_all_of_it() {
        let it = Drive::new("auto_told_all").await;
        let bob = crate::agents::Agent::new(Some("Bob")).unwrap();
        let stranger = crate::agents::Agent::new(Some("Stranger")).unwrap();
        for (reader, agent) in [
            (None, Some(&it.alice)),
            (Some(bob.subject.as_str()), Some(&bob)),
            (Some(crate::urls::PUBLIC_AGENT), Some(&stranger)),
            (Some(crate::urls::PUBLIC_AGENT), None),
        ] {
            if let Some(reader) = reader {
                it.let_read(&it.drive, &[it.alice.subject.as_str(), reader])
                    .await;
            }
            for caps in [protocol::CAPABILITIES, NO_CAPS] {
                let told = it.told_automatically(agent, caps).await;
                assert_eq!(told.ids, it.ids);
                assert_eq!(told.name.as_deref(), Some("Alice's Laptop"));
                assert!(told.others.contains(&tag::UPDATE), "the profile");
            }
        }
    }

    /// A device that somebody asked for, paired for the drive or let in with an
    /// invite gets everything at once, whoever it runs as.
    #[tokio::test]
    async fn a_chosen_device_is_told_of_the_whole_drive() {
        let relay = crate::agents::Agent::new(Some("Relay")).unwrap();
        for how in ["asked", "paired", "paired long ago", "invited"] {
            let it = Drive::new(&format!("chosen_{}", how.replace(' ', "_"))).await;
            for caps in [protocol::CAPABILITIES, NO_CAPS] {
                let told = it
                    .told_to(Some(&relay), caps, async |ep, node| {
                        let (db, drive) = (&it.db, it.drive.as_str());
                        match how {
                            "asked" => {}
                            "paired" => add_known_peer_for_drive(db, node, "Relay", drive),
                            "invited" => upsert_known_peer(db, node, "Relay", drive, true),
                            _ => add_known_peer(db, node, "Relay"),
                        }
                        dial_and_sync(ep, node, drive, db, false, how == "asked")
                            .await
                            .unwrap();
                    })
                    .await;
                assert_eq!(told.ids, it.ids, "{how}");
                assert_eq!(told.name.as_deref(), Some("Alice's Laptop"), "{how}");
                assert!(told.others.contains(&tag::UPDATE), "{how}: the profile");
                assert!(told.others.contains(&tag::BLOB_REQUEST), "{how}: the File");
            }
        }
    }

    /// E2: chunk one of a push arrives, then the stream ends. The dialer used
    /// to treat the end of the stream as the end of the exchange and report
    /// the partial import as a completed sync.
    #[tokio::test]
    async fn a_stream_that_ends_mid_push_is_not_a_completed_sync() {
        let source = Db::init_temp("dialer_truncated_source").await.unwrap();
        let (alice, drive) = source.setup("Alice").await.unwrap();
        let dialer_db = Db::init_temp("dialer_truncated").await.unwrap();
        dialer_db
            .load_agent_from_secret(&alice.build_secret().unwrap())
            .await
            .unwrap();
        let drive_bytes = source
            .get_loro_snapshot_bytes(&crate::Subject::from(drive.clone()).pure_id())
            .expect("the drive has a snapshot");

        let acceptor = scripted_acceptor().await;
        let dialer = dialer_for(&acceptor).await;
        let dialer_id = dialer.id().to_string();
        let script = {
            let ep = acceptor.ep.clone();
            let drive = drive.clone();
            tokio::spawn(async move {
                let (conn, mut send, _recv) = accept_until_sync(&ep, &alice, dialer_id).await;
                write(
                    &mut send,
                    &protocol::encode_sync_diff(
                        &drive,
                        &[],
                        &[drive.clone(), "did:ad:second-chunk-subject".to_string()],
                        &[],
                        &Default::default(),
                        &Default::default(),
                    ),
                )
                .await;
                // Chunk one of two, not LAST; then the stream ends.
                write(
                    &mut send,
                    &protocol::encode_sync_push(&drive, &[(drive.as_str(), &drive_bytes)], false),
                )
                .await;
                send.finish().unwrap();
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                conn.close(0u32.into(), b"done");
            })
        };

        let outcome = sync_drive_with_peer_using_outcome(
            &dialer,
            &acceptor.node_id,
            &drive,
            &dialer_db,
            true,
        )
        .await;
        script.await.unwrap();
        let error = match outcome {
            Ok(outcome) => panic!(
                "a truncated exchange was reported as a sync of {} resources",
                outcome.count
            ),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("ended before"), "{error}");
        assert!(dialer_db.has_resource_locally(&drive));
        assert!(
            crate::sync::first_transfer::is_unfinished(&dialer_db, &drive),
            "the rest is still to be fetched"
        );
        remove_live_peer_any_quiet(&acceptor.node_id);
    }

    /// E3: the far side refuses the dialer's push (quota, not enrolled). The
    /// dialer used to write its push, go live and report it as pushed.
    #[tokio::test]
    async fn a_refused_push_is_not_reported_as_pushed() {
        let dialer_db = Db::init_temp("dialer_refused").await.unwrap();
        let (alice, drive) = dialer_db.setup("Alice").await.unwrap();

        let acceptor = scripted_acceptor().await;
        let dialer = dialer_for(&acceptor).await;
        let dialer_id = dialer.id().to_string();
        let script = {
            let ep = acceptor.ep.clone();
            let drive = drive.clone();
            tokio::spawn(async move {
                let (_conn, mut send, mut recv) = accept_until_sync(&ep, &alice, dialer_id).await;
                write(
                    &mut send,
                    &protocol::encode_sync_diff(
                        &drive,
                        std::slice::from_ref(&drive),
                        &[],
                        &[],
                        &Default::default(),
                        &Default::default(),
                    ),
                )
                .await;
                loop {
                    let frame = read(&mut recv).await.expect("the dialer's push");
                    if frame[0] == tag::SYNC_PUSH {
                        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
                        if push.last {
                            break;
                        }
                    }
                }
                write(
                    &mut send,
                    &protocol::encode_error(
                        0,
                        error_code::SYNC_REJECTED,
                        &format!("SYNC_PUSH rejected for drive {drive}: over quota"),
                    ),
                )
                .await;
                // Stay open, as a live accept side does.
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            })
        };

        let outcome = sync_drive_with_peer_using_outcome(
            &dialer,
            &acceptor.node_id,
            &drive,
            &dialer_db,
            true,
        )
        .await;
        let error = match outcome {
            Ok(outcome) => panic!("a refused push was reported as {} pushed", outcome.pushed),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("over quota"), "{error}");
        // The app does not try again by itself right away: it would recheck the
        // whole drive every few seconds to be refused again.
        let again = sync_drive_with_peer_automatically(
            &dialer,
            &acceptor.node_id,
            &drive,
            &dialer_db,
            false,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(again.contains("refused this drive"), "{again}");
        assert!(
            get_known_peers(&dialer_db)
                .iter()
                .all(|p| p.last_synced.is_none()),
            "a refused push must not stamp the peer as synced"
        );
        script.await.unwrap();
        remove_live_peer_any_quiet(&acceptor.node_id);
    }

    /// A device that says it does not have the drive, or may not share it, is
    /// not asked again by the app itself right away. Somebody who asks for it
    /// does not wait.
    #[tokio::test]
    async fn a_drive_that_the_peer_does_not_share_is_not_asked_for_again_at_once() {
        let dialer_db = Db::init_temp("dialer_not_shared").await.unwrap();
        let (alice, drive) = dialer_db.setup("Alice").await.unwrap();
        let acceptor = scripted_acceptor().await;
        let dialer = dialer_for(&acceptor).await;
        let script = {
            let (ep, dialer_id) = (acceptor.ep.clone(), dialer.id().to_string());
            tokio::spawn(async move {
                loop {
                    let (_conn, mut send, _recv) =
                        accept_until_sync(&ep, &alice, dialer_id.clone()).await;
                    let refusal =
                        protocol::encode_error(0, error_code::UNAUTHORIZED_READ, "not readable");
                    write(&mut send, &refusal).await;
                    send.finish().unwrap();
                    let _ = send.stopped().await;
                }
            })
        };
        let (from, node, db) = (&dialer, &acceptor.node_id, &dialer_db);
        let dial = |force| {
            let dial = sync_drive_with_peer_automatically(from, node, &drive, db, force);
            async { dial.await.unwrap_err().to_string() }
        };

        let first = dial(false).await;
        assert!(first.contains("not readable"), "{first}");
        for force in [false, true] {
            let again = dial(force).await;
            assert!(again.contains("refused this drive"), "{again}");
        }
        let asked = sync_drive_with_peer_using_outcome(from, node, &drive, db, false)
            .await
            .unwrap_err()
            .to_string();
        assert!(asked.contains("not readable"), "{asked}");
        script.abort();
    }

    /// E3: a far side that never answers the push. Bounded: reported as not
    /// confirmed, never as pushed.
    #[tokio::test]
    async fn an_unanswered_push_is_reported_unconfirmed() {
        let dialer_db = Db::init_temp("dialer_unanswered").await.unwrap();
        let (alice, drive) = dialer_db.setup("Alice").await.unwrap();

        let acceptor = scripted_acceptor().await;
        let dialer = dialer_for(&acceptor).await;
        let dialer_id = dialer.id().to_string();
        let script = {
            let ep = acceptor.ep.clone();
            let drive = drive.clone();
            tokio::spawn(async move {
                let (_conn, mut send, mut recv) = accept_until_sync(&ep, &alice, dialer_id).await;
                write(
                    &mut send,
                    &protocol::encode_sync_diff(
                        &drive,
                        std::slice::from_ref(&drive),
                        &[],
                        &[],
                        &Default::default(),
                        &Default::default(),
                    ),
                )
                .await;
                // Read whatever comes and never answer it.
                while read(&mut recv).await.is_some() {}
            })
        };

        let outcome = sync_drive_with_peer_using_outcome(
            &dialer,
            &acceptor.node_id,
            &drive,
            &dialer_db,
            true,
        )
        .await;
        let error = match outcome {
            Ok(outcome) => panic!(
                "an unanswered push was reported as {} pushed",
                outcome.pushed
            ),
            Err(error) => error.to_string(),
        };
        assert!(error.contains("not confirmed"), "{error}");
        remove_live_peer_any_quiet(&acceptor.node_id);
        script.abort();
    }
}

#[cfg(test)]
mod identity_format_tests {
    //! The secret key and the known peers are stored as iroh 0.35 wrote them.
    //! An install that upgrades must come up as the same node and still reach
    //! its peers, so the stored bytes must read back to the same identity.
    use super::*;

    /// A 32-byte seed as iroh 0.35 stored it under `_iroh_secret_key`.
    const SEED: [u8; 32] = [0x42; 32];
    /// The NodeID iroh 0.35 derived from [`SEED`] (Ed25519 public key, hex).
    const NODE_ID: &str = "2152f8d19b791d24453242e15f2eab6cb7cffa7b6a5ed30097960e069881db12";

    #[tokio::test]
    async fn a_stored_secret_key_keeps_its_node_id() {
        let db = Db::init_temp("identity_format_secret").await.unwrap();
        db.kv
            .insert(
                crate::db::trees::Tree::PluginMeta,
                crate::sync::node_key::IROH_SECRET_KEY,
                &SEED,
            )
            .unwrap();
        let key =
            crate::sync::node_key::load(&db, None, crate::sync::node_key::recently_published).await;
        assert_eq!(key.to_bytes(), SEED, "the stored seed is used as is");
        assert_eq!(key.public().to_string(), NODE_ID);
        // The same public key ed25519-dalek 2 (iroh 0.35's) derives.
        let dalek = ed25519_dalek::SigningKey::from_bytes(&SEED);
        assert_eq!(key.public().as_bytes(), dalek.verifying_key().as_bytes());
        // And the `did:ad:node:` form still parses back to it.
        let parsed: NodeId = normalize_node_id(&format!("did:ad:node:{NODE_ID}"))
            .parse()
            .unwrap();
        assert_eq!(parsed, key.public());
    }

    #[tokio::test]
    async fn a_known_peer_stored_by_iroh_0_35_still_dials() {
        let db = Db::init_temp("identity_format_peers").await.unwrap();
        let stored = serde_json::json!([{
            "node_id": NODE_ID,
            "name": "phone",
            "relay_url": "https://euw1-1.relay.iroh.network./",
            "direct_addrs": ["192.168.1.8:4433", "[fe80::1]:4433"]
        }]);
        db.kv
            .insert(
                crate::db::trees::Tree::PluginMeta,
                KNOWN_PEERS_KEY,
                &serde_json::to_vec(&stored).unwrap(),
            )
            .unwrap();
        let peers = get_known_peers(&db);
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].node_id, NODE_ID);
        let addr = dial_target(&db, NODE_ID.parse().unwrap());
        assert_eq!(addr.id.to_string(), NODE_ID);
        assert_eq!(
            addr.relay_urls().map(|u| u.to_string()).collect::<Vec<_>>(),
            vec!["https://euw1-1.relay.iroh.network./"]
        );
        let ips: Vec<String> = addr.ip_addrs().map(|a| a.to_string()).collect();
        assert_eq!(ips.len(), 2);
        assert!(ips.contains(&"192.168.1.8:4433".to_string()));
        assert!(ips.contains(&"[fe80::1]:4433".to_string()));
    }

    /// Signing out while a sync runs: its end must not open the drive again.
    #[tokio::test]
    async fn a_sync_that_ends_after_signing_out_leaves_no_drive_open() {
        let db = Db::init_temp("sync_ends_after_sign_out").await.unwrap();
        let agent = db.get_default_agent().unwrap().subject;
        remember_synced_drive(&db, &agent, "atomic:mine");
        assert_eq!(db.get_active_drive().as_deref(), Some("atomic:mine"));

        db.clear_default_agent();
        remember_synced_drive(&db, &agent, "atomic:mine");
        assert_eq!(db.get_active_drive(), None, "nobody is signed in");

        let next = db.create_agent(None).await.unwrap();
        db.set_default_agent(next);
        remember_synced_drive(&db, &agent, "atomic:mine");
        assert_eq!(db.get_active_drive(), None, "someone else is signed in");
    }
}
