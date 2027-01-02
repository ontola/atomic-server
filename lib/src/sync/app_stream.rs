//! App streams: an app's own traffic between two devices of a drive, on the
//! Iroh endpoint the sync already runs.
//!
//! Some apps need more than replicated resources: a baby monitor streams
//! sound, a game sends moves at 20 Hz. None of that belongs in the store. An
//! app stream gives such an app an authenticated QUIC connection to a peer,
//! without a second endpoint, a server or its own NAT traversal:
//!
//! - **messages** on one reliable, ordered stream (length-prefixed);
//! - **datagrams**, unreliable and unordered, for media that would rather
//!   lose a packet than wait for it.
//!
//! The ALPN is [`APP_ALPN`]. The dialer opens one bi stream and sends, each
//! as a `u32` length plus bytes: the channel name (UTF-8, chosen by the app,
//! for example `babywatch/monitor`) and an ordinary `AUTH` frame, signed by
//! its agent for `drive#responderNodeId`, exactly as for a sync. The
//! responder answers `AUTH_OK` or `ERROR`. It accepts only when
//!
//! 1. the proof verifies and names this node,
//! 2. the agent may read the drive the proof names (the drive's rights, the
//!    same check that decides who receives live updates), and
//! 3. an app on this node [`listen`]s on that channel.
//!
//! Discovery is not authorization: a peer that found this node but cannot
//! read the drive is refused before the app sees it. A drive anyone may read
//! lets in any agent, so an app that needs more checks
//! [`AppConnection::drive`] and [`AppConnection::peer_agent`] itself.

use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::Duration,
};

use iroh::{endpoint::Connection, EndpointId};
use tokio::sync::mpsc;

use super::agent_logs::SessionLogs;
use super::peer::{
    auth_requested_subject, auth_subject_for, dial_target, handle_peer_auth_frame,
    normalize_node_id, refuse_stream, write_frame,
};
use super::protocol;
use crate::{agents::ForAgent, errors::AtomicResult, Db, Storelike};

/// ALPN of app streams.
pub const APP_ALPN: &[u8] = b"atomic-app/1";

/// Longest message on the stream. Media goes in datagrams; messages are
/// control and status.
pub const MAX_MESSAGE_BYTES: usize = 256 * 1024;

const MAX_CHANNEL_BYTES: usize = 128;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// One authenticated app connection to a peer of a drive.
pub struct AppConnection {
    conn: Connection,
    send: tokio::sync::Mutex<iroh::endpoint::SendStream>,
    recv: tokio::sync::Mutex<iroh::endpoint::RecvStream>,
    /// The other device's node id.
    pub peer_node: String,
    /// The agent the other side proved. On the dialing side this is the
    /// agent this node dialed as (the responder does not prove one).
    pub peer_agent: String,
    /// The drive the connection was authorized for; on the responding side in
    /// the canonical `atomic:` spelling.
    pub drive: String,
    /// The channel name.
    pub channel: String,
}

impl std::fmt::Debug for AppConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppConnection")
            .field("peer_node", &self.peer_node)
            .field("peer_agent", &self.peer_agent)
            .field("drive", &self.drive)
            .field("channel", &self.channel)
            .finish()
    }
}

impl AppConnection {
    /// Send one message on the reliable stream.
    pub async fn send_message(&self, data: &[u8]) -> AtomicResult<()> {
        if data.len() > MAX_MESSAGE_BYTES {
            return Err(format!("App message too large: {} bytes", data.len()).into());
        }
        let mut send = self.send.lock().await;
        Ok(write_frame(&mut send, data).await?)
    }

    /// The next message on the reliable stream, `None` once the peer closed it.
    pub async fn recv_message(&self) -> AtomicResult<Option<Vec<u8>>> {
        let mut recv = self.recv.lock().await;
        read_frame(&mut recv, MAX_MESSAGE_BYTES).await
    }

    /// Send a datagram. Unreliable: it may be lost, and it is refused when
    /// larger than [`AppConnection::max_datagram_size`].
    pub fn send_datagram(&self, data: Vec<u8>) -> AtomicResult<()> {
        self.conn
            .send_datagram(data.into())
            .map_err(|e| format!("App datagram not sent: {e}").into())
    }

    /// The next datagram; an error once the connection is gone.
    pub async fn read_datagram(&self) -> AtomicResult<Vec<u8>> {
        self.conn
            .read_datagram()
            .await
            .map(|b| b.to_vec())
            .map_err(|e| format!("App connection closed: {e}").into())
    }

    /// Largest datagram the path takes now, `None` if the peer does not
    /// accept datagrams.
    pub fn max_datagram_size(&self) -> Option<usize> {
        self.conn.max_datagram_size()
    }

    /// Round-trip time as QUIC measures it on the path in use, `None` while
    /// there is no such path.
    pub fn rtt(&self) -> Option<Duration> {
        let paths = self.conn.paths();
        paths.iter().find(|p| p.is_selected()).map(|p| p.rtt())
    }

    /// Close the connection. The peer's reads end.
    pub fn close(&self) {
        self.conn.close(0u32.into(), b"closed");
    }

    /// Resolves when the connection is closed, by either side or by a
    /// timeout. Returns the reason.
    pub async fn closed(&self) -> String {
        self.conn.closed().await.to_string()
    }
}

type Listeners = Mutex<HashMap<String, mpsc::Sender<AppConnection>>>;

fn listeners() -> &'static Listeners {
    static LISTENERS: OnceLock<Listeners> = OnceLock::new();
    LISTENERS.get_or_init(Default::default)
}

/// Accept connections on `channel`. Replaces an earlier listener on the same
/// channel (whose receiver then ends). Connections arrive authenticated.
pub fn listen(channel: &str) -> mpsc::Receiver<AppConnection> {
    let (tx, rx) = mpsc::channel(16);
    if let Ok(mut map) = listeners().lock() {
        map.insert(channel.to_string(), tx);
    }
    rx
}

/// Stop accepting connections on `channel`. Open connections stay open.
pub fn unlisten(channel: &str) {
    if let Ok(mut map) = listeners().lock() {
        map.remove(channel);
    }
}

fn listener(channel: &str) -> Option<mpsc::Sender<AppConnection>> {
    let map = listeners().lock().ok()?;
    map.get(channel).filter(|tx| !tx.is_closed()).cloned()
}

/// Dial `remote_node_id` on `channel`, as this store's default agent, for
/// `drive`. Uses the endpoint [`super::peer::start`] opened.
pub async fn dial(
    store: &Db,
    remote_node_id: &str,
    drive: &str,
    channel: &str,
) -> AtomicResult<AppConnection> {
    let endpoint = super::peer::endpoint().ok_or("Iroh is not running on this device")?;
    dial_using(&endpoint, store, remote_node_id, drive, channel).await
}

/// [`dial`] from a given endpoint (tests, or a host with its own).
pub async fn dial_using(
    endpoint: &iroh::Endpoint,
    store: &Db,
    remote_node_id: &str,
    drive: &str,
    channel: &str,
) -> AtomicResult<AppConnection> {
    if channel.is_empty() || channel.len() > MAX_CHANNEL_BYTES {
        return Err("Invalid app channel name".into());
    }
    let remote_key = normalize_node_id(remote_node_id);
    let node_id: EndpointId = remote_key
        .parse()
        .map_err(|e| format!("Invalid NodeID '{remote_node_id}': {e}"))?;
    let dial = dial_target(store, node_id);
    let conn = tokio::time::timeout(CONNECT_TIMEOUT, endpoint.connect(dial, APP_ALPN))
        .await
        .map_err(|_| format!("Connecting to {} timed out", short(&remote_key)))?
        .map_err(|e| format!("Connecting to {} failed: {e}", short(&remote_key)))?;
    let (mut send, mut recv) = conn
        .open_bi()
        .await
        .map_err(|e| format!("Iroh open_bi failed: {e}"))?;

    let agent = store.get_default_agent()?;
    let auth = protocol::encode_auth(
        &agent,
        &auth_subject_for(&crate::identifiers::to_legacy_scheme(drive), &remote_key),
    )?;
    write_frame(&mut send, channel.as_bytes()).await?;
    if let Some(log) = super::agent_logs::own_log_before_auth(store) {
        write_frame(&mut send, &log).await?;
    }
    write_frame(&mut send, &auth).await?;
    let answer = tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        read_frame(&mut recv, protocol::IROH_PREAUTH_FRAME_MAX_BYTES),
    )
    .await
    .map_err(|_| "The peer did not answer the app handshake")??
    .ok_or("The peer closed the app stream")?;
    if answer.first() != Some(&protocol::tag::AUTH_OK) {
        let msg = answer
            .get(1..)
            .and_then(protocol::decode_error)
            .map(|e| e.message)
            .unwrap_or_else(|| "refused".to_string());
        conn.close(0u32.into(), b"refused");
        return Err(format!("App stream refused: {msg}").into());
    }
    Ok(AppConnection {
        conn,
        send: tokio::sync::Mutex::new(send),
        recv: tokio::sync::Mutex::new(recv),
        peer_node: remote_key,
        peer_agent: agent.subject.to_string(),
        drive: drive.to_string(),
        channel: channel.to_string(),
    })
}

/// The responder side, registered on the Router by [`super::peer::start`].
#[derive(Debug, Clone)]
pub(crate) struct AppHandler {
    pub(crate) store: Db,
    pub(crate) my_node_id: String,
}

impl iroh::protocol::ProtocolHandler for AppHandler {
    async fn accept(&self, conn: Connection) -> Result<(), iroh::protocol::AcceptError> {
        let remote = normalize_node_id(&conn.remote_id().to_string());
        match tokio::time::timeout(HANDSHAKE_TIMEOUT, self.handshake(conn, remote.clone())).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => tracing::info!("[app] refused {}: {e}", short(&remote)),
            Err(_) => tracing::info!("[app] handshake from {} timed out", short(&remote)),
        }
        Ok(())
    }
}

impl AppHandler {
    async fn handshake(&self, conn: Connection, remote: String) -> AtomicResult<()> {
        let (mut send, mut recv) = conn
            .accept_bi()
            .await
            .map_err(|e| format!("accept_bi: {e}"))?;
        let channel = read_frame(&mut recv, MAX_CHANNEL_BYTES)
            .await?
            .ok_or("closed before the channel")?;
        let channel = String::from_utf8(channel).map_err(|_| "channel is not UTF-8")?;
        let mut logs = SessionLogs::default();
        let auth = loop {
            let frame = read_frame(&mut recv, protocol::IROH_PREAUTH_FRAME_MAX_BYTES)
                .await?
                .ok_or("closed before AUTH")?;
            match frame.split_first() {
                Some((&protocol::tag::AGENT_LOG, log)) => {
                    let nobody = ForAgent::Public;
                    if !logs.receive(&self.store, log, &nobody, false).await {
                        return Err("Expected AUTH".into());
                    }
                }
                _ => break frame,
            }
        };

        let admitted = self
            .authorize(&channel, &auth, &mut logs)
            .await
            .and_then(|who| {
                let tx = listener(&channel).ok_or(format!("Nobody listens on {channel} here"))?;
                Ok((who, tx))
            });
        let ((agent, drive), tx) = match admitted {
            Ok(admitted) => admitted,
            Err(msg) => {
                let error = protocol::encode_error(0, protocol::error_code::AUTH_FAILED, &msg);
                refuse_stream(&mut send, &[error]).await;
                return Err(msg.into());
            }
        };
        let caps = super::engine::capabilities(&self.store, protocol::CAPABILITIES);
        write_frame(&mut send, &protocol::encode_auth_ok_with_caps(&caps)).await?;
        tokio::spawn(close_when_replaced(
            self.store.clone(),
            conn.clone(),
            logs,
            remote.clone(),
        ));
        tracing::info!("[app] {} opened {channel} as {agent}", short(&remote));
        let app = AppConnection {
            conn,
            send: tokio::sync::Mutex::new(send),
            recv: tokio::sync::Mutex::new(recv),
            peer_node: remote,
            peer_agent: agent,
            drive,
            channel,
        };
        tx.send(app)
            .await
            .map_err(|_| "the listener went away".to_string())?;
        Ok(())
    }

    /// Verify the AUTH frame and the agent's read right on the drive it names.
    async fn authorize(
        &self,
        channel: &str,
        auth: &[u8],
        logs: &mut SessionLogs,
    ) -> Result<(String, String), String> {
        if channel.is_empty() {
            return Err("Empty channel".into());
        }
        if auth.first() != Some(&protocol::tag::AUTH) {
            return Err("Expected AUTH".into());
        }
        // The one policy of every peer link: the proof must be `drive#thisNode`.
        let payload = &auth[1..];
        let mut agent = ForAgent::Public;
        let my_node = normalize_node_id(&self.my_node_id);
        let answer =
            handle_peer_auth_frame(payload, &self.store, &mut agent, &my_node, false, logs).await;
        if matches!(agent, ForAgent::Public) {
            return Err(answer
                .first()
                .and_then(|f| f.get(1..))
                .and_then(protocol::decode_error)
                .map_or_else(|| "Auth failed".into(), |e| e.message));
        }
        let requested = auth_requested_subject(payload).ok_or("AUTH does not parse")?;
        let (drive, _) = protocol::split_challenge_fragment(&requested);
        let subject = crate::Subject::from_raw(drive, self.store.get_base_domain().as_deref());
        let resource = self
            .store
            .get_resource(&subject)
            .await
            .ok()
            // Anyone may read their own agent, which must not open the app.
            .filter(|r| r.has_class(crate::urls::DRIVE))
            .ok_or("This device does not hold that drive")?;
        crate::hierarchy::check_read(&self.store, &resource, &agent)
            .await
            .map_err(|_| "This agent may not read the drive".to_string())?;
        let drive = crate::identifiers::canonicalize_scheme(&subject.pure_id());
        Ok((agent.to_string(), drive))
    }
}

/// An app stream can stay open for long, and the app that reads it knows nothing
/// of keys.
async fn close_when_replaced(store: Db, conn: Connection, logs: SessionLogs, remote: String) {
    let mut extended = store.subscribe_agent_logs();
    while logs.is_valid(&store) {
        tokio::select! {
            _ = conn.closed() => return,
            // Also when some were missed: every one is a reason to look again.
            _ = extended.recv() => {}
        }
    }
    super::peer::stop_trusting(&store, &remote);
    conn.close(0u32.into(), b"key replaced");
}

async fn read_frame(
    recv: &mut iroh::endpoint::RecvStream,
    max: usize,
) -> AtomicResult<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    match recv.read_exact(&mut len).await {
        Ok(()) => {}
        Err(iroh::endpoint::ReadExactError::FinishedEarly(0)) => return Ok(None),
        Err(e) => return Err(format!("App stream read: {e}").into()),
    }
    let len = u32::from_be_bytes(len) as usize;
    if len > max {
        return Err(format!("App frame too large: {len} bytes (max {max})").into());
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf)
        .await
        .map_err(|e| format!("App stream read: {e}"))?;
    Ok(Some(buf))
}

fn short(node: &str) -> &str {
    &node[..node.len().min(12)]
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const OTHER: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    /// Only `drive#thisNode` opens a channel. Every other proof one of our
    /// agents may sign (for another node, for a WebSocket origin, the answer
    /// a responder gives a dialer) is refused, also from a paired device.
    #[tokio::test]
    async fn a_proof_made_for_something_else_opens_nothing() {
        let store = Db::init_temp("app_stream_proofs").await.unwrap();
        let (alice, _) = store.setup("Alice").await.unwrap();
        let drive = store.create_drive("Family").await.unwrap();
        super::super::peer::add_known_peer_for_drive(&store, OTHER, "Phone", &drive);
        let handler = AppHandler {
            store: store.clone(),
            my_node_id: ME.into(),
        };
        let open = async |agent: &crate::agents::Agent, subject: &str| {
            let auth = protocol::encode_auth(agent, subject).unwrap();
            handler
                .authorize("test/channel", &auth, &mut SessionLogs::default())
                .await
        };

        let (agent, on) = open(&alice, &auth_subject_for(&drive, ME)).await.unwrap();
        assert_eq!(agent, alice.subject.to_string());
        assert_eq!(on, crate::identifiers::canonicalize_scheme(&drive));
        for subject in [
            auth_subject_for(&drive, OTHER),
            drive.clone(),
            ME.to_string(),
            format!("https://example.com#{ME}"),
        ] {
            assert!(open(&alice, &subject).await.is_err(), "{subject}");
        }

        // A stranger can prove who they are and read that, but it is no drive.
        let mallory = crate::agents::Agent::new(Some("Mallory")).unwrap();
        let own = auth_subject_for(mallory.subject.as_str(), ME);
        assert!(open(&mallory, &own).await.is_err());
    }
}
