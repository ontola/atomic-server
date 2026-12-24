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
//! read the drive is refused before the app sees it.

use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::Duration,
};

use iroh::{endpoint::Connection, NodeId};
use tokio::sync::mpsc;

use super::peer::{auth_subject_for, normalize_node_id};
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
    /// The drive the connection was authorized for.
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
        write_frame(&mut send, data).await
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

    /// Round-trip time as QUIC measures it.
    pub fn rtt(&self) -> Duration {
        self.conn.rtt()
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
    let node_id: NodeId = remote_key
        .parse()
        .map_err(|e| format!("Invalid NodeID '{remote_node_id}': {e}"))?;
    let dial = super::peer::dial_target(store, node_id);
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
    fn accept(&self, conn: Connection) -> futures::future::BoxFuture<'static, anyhow::Result<()>> {
        let this = self.clone();
        Box::pin(async move {
            let remote = normalize_node_id(&conn.remote_node_id()?.to_string());
            match tokio::time::timeout(HANDSHAKE_TIMEOUT, this.handshake(conn, remote.clone()))
                .await
            {
                Ok(Ok(())) => {}
                Ok(Err(e)) => tracing::info!("[app] refused {}: {e}", short(&remote)),
                Err(_) => tracing::info!("[app] handshake from {} timed out", short(&remote)),
            }
            Ok(())
        })
    }
}

impl AppHandler {
    async fn handshake(&self, conn: Connection, remote: String) -> AtomicResult<()> {
        let (mut send, mut recv) = conn
            .accept_bi()
            .await
            .map_err(|e| format!("accept_bi: {e}"))?;
        let refuse = |msg: &str| protocol::encode_error(0, protocol::error_code::AUTH_FAILED, msg);

        let channel = read_frame(&mut recv, MAX_CHANNEL_BYTES)
            .await?
            .ok_or("closed before the channel")?;
        let channel = String::from_utf8(channel).map_err(|_| "channel is not UTF-8")?;
        let auth = read_frame(&mut recv, protocol::IROH_PREAUTH_FRAME_MAX_BYTES)
            .await?
            .ok_or("closed before AUTH")?;

        let verdict = self.authorize(&channel, &auth).await;
        let (agent, drive) = match verdict {
            Ok(ok) => ok,
            Err(msg) => {
                let _ = write_frame(&mut send, &refuse(&msg)).await;
                let _ = send.finish();
                let _ = tokio::time::timeout(Duration::from_secs(2), send.stopped()).await;
                return Err(msg.into());
            }
        };
        let Some(tx) = listener(&channel) else {
            let msg = format!("Nobody listens on {channel} here");
            let _ = write_frame(&mut send, &refuse(&msg)).await;
            let _ = send.finish();
            let _ = tokio::time::timeout(Duration::from_secs(2), send.stopped()).await;
            return Err(msg.into());
        };
        write_frame(&mut send, &protocol::encode_auth_ok()).await?;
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
    async fn authorize(&self, channel: &str, auth: &[u8]) -> Result<(String, String), String> {
        if channel.is_empty() {
            return Err("Empty channel".into());
        }
        if auth.first() != Some(&protocol::tag::AUTH) {
            return Err("Expected AUTH".into());
        }
        let payload = &auth[1..];
        let requested = std::str::from_utf8(payload)
            .ok()
            .and_then(|json| {
                serde_json::from_str::<crate::authentication::AuthValues>(json).ok()
            })
            .map(|a| a.requested_subject)
            .ok_or("AUTH does not parse")?;
        let (drive, node) = protocol::split_challenge_fragment(&requested);
        if node.map(normalize_node_id) != Some(normalize_node_id(&self.my_node_id)) {
            return Err("The AUTH proof must name this node (drive#nodeId)".into());
        }
        let mut agent = ForAgent::Public;
        let answer = super::engine::handle_auth_frame(
            payload,
            &self.store,
            &mut agent,
            super::engine::AuthBinding::Unbound,
            super::engine::AuthChallenge::Issued(&normalize_node_id(&self.my_node_id)),
        )
        .await;
        if answer.first().and_then(|f| f.first()) != Some(&protocol::tag::AUTH_OK)
            || matches!(agent, ForAgent::Public)
        {
            let msg = answer
                .first()
                .and_then(|f| f.get(1..))
                .and_then(protocol::decode_error)
                .map(|e| e.message)
                .unwrap_or_else(|| "Auth failed".into());
            return Err(msg);
        }
        let drive = drive.to_string();
        let subject = crate::Subject::from_raw(&drive, self.store.get_base_domain().as_deref());
        let resource = self
            .store
            .get_resource(&subject)
            .await
            .map_err(|_| "This device does not hold that drive".to_string())?;
        crate::hierarchy::check_read(&self.store, &resource, &agent)
            .await
            .map_err(|_| "This agent may not read the drive".to_string())?;
        Ok((agent.to_string(), drive))
    }
}

async fn write_frame(send: &mut iroh::endpoint::SendStream, data: &[u8]) -> AtomicResult<()> {
    send.write_all(&(data.len() as u32).to_be_bytes())
        .await
        .map_err(|e| format!("App stream write: {e}"))?;
    send.write_all(data)
        .await
        .map_err(|e| format!("App stream write: {e}"))?;
    Ok(())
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
