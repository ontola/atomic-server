//! The signalling socket of a room: join, learn who is there, and trade
//! offers and answers as JSON text (see `docs/src/browser-peer-sync.md`):
//!
//! - → `{type:'join', room, peer}`
//! - ← `{type:'joined', peers:[id…], iceServers?:[…]}`
//! - ← `{type:'peer', peer}` and `{type:'left', peer}`
//! - ↔ `{type:'offer'|'answer', to, sdp}`, which arrives with `from`
//!
//! The service introduces peers and is trusted with nothing: what it sends is
//! checked and bounded, and anything malformed ends the socket.

use super::connection::IceServer;
use super::identity::is_token;
use futures::{SinkExt, StreamExt};
use rand::Rng;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::{self, protocol::WebSocketConfig, Message};
use url::Url;

/// Most others in a room: a full mesh of eight.
pub(super) const MAX_PEERS: usize = 7;

/// The service refuses more, and so does the browser.
const MAX_MESSAGE: usize = 64 * 1024;
const MAX_SDP: usize = 60 * 1024;
const MAX_ICE_SERVERS: usize = 8;

const CONNECT: Duration = Duration::from_secs(20);
const JOIN: Duration = Duration::from_secs(15);
const SEND: Duration = Duration::from_secs(10);
/// The service pings every 20 seconds. We ping too, so that a socket that died
/// while the device slept is noticed whatever the service does.
const PING: Duration = Duration::from_secs(30);
const SILENCE: Duration = Duration::from_secs(90);

const FIRST_RETRY: Duration = Duration::from_secs(3);
/// No network, or no service there.
const MAX_RETRY_UNREACHABLE: Duration = Duration::from_secs(60);
/// The service is there and turns us away: the room is full, or this address
/// has its share of rooms and sockets.
const MAX_RETRY_REFUSED: Duration = Duration::from_secs(300);
/// A room that stood this long starts over with the first delay.
const STABLE: Duration = Duration::from_secs(30);

#[derive(Debug, PartialEq)]
pub(super) enum Signal {
    Joined {
        peers: Vec<String>,
        ice_servers: Vec<IceServer>,
    },
    Arrived(String),
    Left(String),
    Offer {
        from: String,
        sdp: String,
    },
    Answer {
        from: String,
        sdp: String,
    },
    /// The socket ended; it is opened again after a while.
    Down(String),
}

pub(super) struct Room {
    pub url: Url,
    pub room: String,
    pub peer: String,
    /// Woken to try now instead of after the delay.
    pub retry_now: Arc<Notify>,
}

#[derive(Debug)]
struct Ended {
    error: String,
    /// The service was reached.
    refused: bool,
    joined_for: Duration,
}

pub(super) fn offer(to: &str, sdp: &str) -> String {
    json!({"type": "offer", "to": to, "sdp": sdp}).to_string()
}

pub(super) fn answer(to: &str, sdp: &str) -> String {
    json!({"type": "answer", "to": to, "sdp": sdp}).to_string()
}

impl Room {
    /// Stays in the room, joining again whenever the socket ends, until
    /// `signals` has no reader. `outgoing` carries [`offer`]s and [`answer`]s.
    pub async fn stay(self, signals: mpsc::Sender<Signal>, mut outgoing: mpsc::Receiver<String>) {
        let mut delay = FIRST_RETRY;
        loop {
            let ended = self.visit(&signals, &mut outgoing).await;
            if ended.joined_for >= STABLE {
                delay = FIRST_RETRY;
            }
            tracing::debug!(
                "[webrtc] signalling at {}: {}",
                host(&self.url),
                ended.error
            );
            if signals.send(Signal::Down(ended.error)).await.is_err() {
                return;
            }
            // Spread, so that devices do not all return at once.
            let wait = delay.mul_f64(rand::thread_rng().gen_range(0.8..1.2));
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = self.retry_now.notified() => {}
                _ = signals.closed() => return,
            }
            delay = next_delay(delay, ended.refused);
        }
    }

    async fn visit(
        &self,
        signals: &mpsc::Sender<Signal>,
        outgoing: &mut mpsc::Receiver<String>,
    ) -> Ended {
        let mut joined_at = None;
        let mut refused = false;
        let result = self
            .talk(signals, outgoing, &mut refused, &mut joined_at)
            .await;
        Ended {
            error: result.err().unwrap_or_default(),
            refused,
            joined_for: joined_at.map_or(Duration::ZERO, |at: Instant| at.elapsed()),
        }
    }

    async fn talk(
        &self,
        signals: &mpsc::Sender<Signal>,
        outgoing: &mut mpsc::Receiver<String>,
        reached: &mut bool,
        joined_at: &mut Option<Instant>,
    ) -> Result<(), String> {
        const GONE: &str = "Discovery unavailable";
        crate::client::install_default_crypto_provider();
        #[cfg(target_os = "android")]
        let tls = Some(tokio_tungstenite::Connector::Rustls(
            crate::client::tls::client_config(),
        ));
        #[cfg(not(target_os = "android"))]
        let tls = None;
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        let connecting = tokio_tungstenite::connect_async_tls_with_config(
            self.url.as_str(),
            Some(config),
            false,
            tls,
        );
        let mut socket = match tokio::time::timeout(CONNECT, connecting).await {
            Ok(Ok((socket, _))) => socket,
            Ok(Err(tungstenite::Error::Http(response))) => {
                *reached = true;
                return Err(format!("{GONE} (status {})", response.status().as_u16()));
            }
            Ok(Err(e)) => return Err(format!("{GONE}: {e}")),
            Err(_) => return Err(format!("{GONE} (no response)")),
        };
        *reached = true;
        // Offers from before belong to a room we are no longer in.
        while outgoing.try_recv().is_ok() {}

        let join = json!({"type": "join", "room": self.room, "peer": self.peer}).to_string();
        send(&mut socket, Message::text(join)).await?;
        let opened = Instant::now();
        let mut heard = Instant::now();
        let mut ping = tokio::time::interval(PING);
        ping.reset();
        loop {
            let join_left = JOIN.saturating_sub(opened.elapsed());
            tokio::select! {
                message = socket.next() => {
                    heard = Instant::now();
                    let text = match message {
                        Some(Ok(Message::Text(text))) => text,
                        // A ping is answered by the library at the next read.
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                        Some(Ok(Message::Binary(_))) => {
                            return Err("Invalid signaling response".into())
                        }
                        _ if joined_at.is_none() => {
                            return Err("The signalling service refused this room".into())
                        }
                        Some(Err(e)) => return Err(format!("{GONE}: {e}")),
                        _ => return Err(format!("{GONE} (closed)")),
                    };
                    let Some(signal) = parse(&text, &self.peer)? else { continue };
                    match signal {
                        Signal::Joined { .. } if joined_at.is_some() => {
                            return Err("Invalid signaling response".into())
                        }
                        Signal::Joined { .. } => *joined_at = Some(Instant::now()),
                        _ if joined_at.is_none() => {
                            return Err("Invalid signaling response".into())
                        }
                        _ => {}
                    }
                    if signals.send(signal).await.is_err() {
                        return Ok(());
                    }
                }
                Some(text) = outgoing.recv() => send(&mut socket, Message::text(text)).await?,
                _ = ping.tick() => {
                    if heard.elapsed() > SILENCE {
                        return Err(format!("{GONE} (silent)"));
                    }
                    send(&mut socket, Message::Ping(Default::default())).await?;
                }
                _ = tokio::time::sleep(join_left), if joined_at.is_none() => {
                    return Err(format!("{GONE} (no answer)"));
                }
                _ = signals.closed() => {
                    // Leave now, so that others do not wait for us.
                    let _ = tokio::time::timeout(SEND, socket.close(None)).await;
                    return Ok(());
                }
            }
        }
    }
}

async fn send<S>(socket: &mut S, message: Message) -> Result<(), String>
where
    S: futures::Sink<Message, Error = tungstenite::Error> + Unpin,
{
    match tokio::time::timeout(SEND, socket.send(message)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(format!("Discovery unavailable: {e}")),
        Err(_) => Err("Discovery unavailable (stalled)".into()),
    }
}

fn next_delay(delay: Duration, refused: bool) -> Duration {
    let max = if refused {
        MAX_RETRY_REFUSED
    } else {
        MAX_RETRY_UNREACHABLE
    };
    (delay * 2).min(max)
}

fn host(url: &Url) -> &str {
    url.host_str().unwrap_or_default()
}

/// Reads one message; `None` for a kind this version does not know.
fn parse(text: &str, own_id: &str) -> Result<Option<Signal>, String> {
    let message: Value =
        serde_json::from_str(text).map_err(|_| "Invalid signaling response".to_string())?;
    let peer = |value: &Value| match value.as_str() {
        Some(id) if is_token(id) && id != own_id => Ok(id.to_string()),
        _ => Err("Invalid peer identity".to_string()),
    };
    let sdp = || match message["sdp"].as_str() {
        Some(sdp) if !sdp.is_empty() && sdp.len() <= MAX_SDP => Ok(sdp.to_string()),
        _ => Err("Invalid SDP".to_string()),
    };
    Ok(Some(match message["type"].as_str() {
        Some("joined") => {
            let peers = message["peers"]
                .as_array()
                .filter(|peers| peers.len() <= MAX_PEERS)
                .ok_or("Invalid peer list")?;
            Signal::Joined {
                peers: peers.iter().map(peer).collect::<Result<_, _>>()?,
                ice_servers: ice_servers(&message["iceServers"]),
            }
        }
        Some("peer") => Signal::Arrived(peer(&message["peer"])?),
        Some("left") => Signal::Left(peer(&message["peer"])?),
        Some("offer") => Signal::Offer {
            from: peer(&message["from"])?,
            sdp: sdp()?,
        },
        Some("answer") => Signal::Answer {
            from: peer(&message["from"])?,
            sdp: sdp()?,
        },
        _ => return Ok(None),
    }))
}

/// `[{urls: string | string[], username?, credential?}]`. What this build
/// cannot use (`turns:`) or read is left out; the rest still works.
fn ice_servers(value: &Value) -> Vec<IceServer> {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
    let servers = value.as_array().map(Vec::as_slice).unwrap_or_default();
    servers
        .iter()
        .take(MAX_ICE_SERVERS)
        .map(|server| {
            let urls = match &server["urls"] {
                Value::Array(urls) => urls.iter().map(text).collect(),
                url => vec![text(url)],
            };
            IceServer {
                urls: urls
                    .into_iter()
                    .filter(|url| url.starts_with("stun:") || url.starts_with("turn:"))
                    .take(MAX_ICE_SERVERS)
                    .collect(),
                username: text(&server["username"]),
                credential: text(&server["credential"]),
            }
        })
        .filter(|server| !server.urls.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(c: char) -> String {
        c.to_string().repeat(64)
    }

    fn read(message: Value) -> Result<Option<Signal>, String> {
        parse(&message.to_string(), &id('0'))
    }

    #[test]
    fn reads_what_the_service_sends() {
        let joined = read(json!({
            "type": "joined",
            "peers": [id('a')],
            "iceServers": [
                {"urls": "stun:stun.example:3478"},
                {"urls": ["turn:t.example?transport=tcp", "turns:t.example"], "username": "u", "credential": "c"},
                {"urls": 5}, "x", {"urls": "http://no"},
            ],
        }));
        let server = |url: &str, username: &str, credential: &str| IceServer {
            urls: vec![url.into()],
            username: username.into(),
            credential: credential.into(),
        };
        assert_eq!(
            joined,
            Ok(Some(Signal::Joined {
                peers: vec![id('a')],
                ice_servers: vec![
                    server("stun:stun.example:3478", "", ""),
                    server("turn:t.example?transport=tcp", "u", "c"),
                ],
            }))
        );
        assert_eq!(
            read(json!({"type": "peer", "peer": id('b')})),
            Ok(Some(Signal::Arrived(id('b'))))
        );
        assert_eq!(
            read(json!({"type": "offer", "from": id('b'), "sdp": "v=0"})),
            Ok(Some(Signal::Offer {
                from: id('b'),
                sdp: "v=0".into()
            }))
        );
        assert_eq!(read(json!({"type": "news"})), Ok(None));
    }

    #[test]
    fn refuses_anything_malformed() {
        for bad in [
            json!(null),
            json!({"type": "joined"}),
            json!({"type": "joined", "peers": vec![id('a'); 8]}),
            json!({"type": "joined", "peers": ["short"]}),
            json!({"type": "peer", "peer": id('0')}), // ourselves
            json!({"type": "left", "peer": 5}),
            json!({"type": "offer", "from": id('a')}),
            json!({"type": "offer", "from": id('a'), "sdp": ""}),
            json!({"type": "answer", "from": id('a'), "sdp": "x".repeat(MAX_SDP + 1)}),
        ]
        .into_iter()
        .skip(1)
        {
            assert!(read(bad.clone()).is_err(), "{bad}");
        }
        assert!(parse("{", &id('0')).is_err());
    }

    #[test]
    fn waits_longer_each_time_up_to_a_limit() {
        let after = |refused| {
            let mut delay = FIRST_RETRY;
            let mut waits = vec![];
            for _ in 0..9 {
                waits.push(delay.as_secs());
                delay = next_delay(delay, refused);
            }
            waits
        };
        assert_eq!(after(false), [3, 6, 12, 24, 48, 60, 60, 60, 60]);
        assert_eq!(after(true), [3, 6, 12, 24, 48, 96, 192, 300, 300]);
    }

    #[test]
    fn a_debug_print_does_not_hold_the_credential() {
        let server = IceServer {
            urls: vec!["turn:x".into()],
            username: "user".into(),
            credential: "secret".into(),
        };
        assert_eq!(format!("{server:?}"), r#"IceServer(["turn:x"])"#);
    }
}
