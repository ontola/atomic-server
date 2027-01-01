//! One WebRTC connection to one peer: explicit, non-trickle offer and answer
//! (the SDP holds every ICE candidate) and one ordered, reliable data channel.
//! The browser's twin is `browser/lib/src/webrtc-peer.ts`.
//!
//! This is transport, not authority: the handshake over the channel decides
//! who may read or write what.

use super::framing::SEND_BUFFER;
use rtc::ice::{mdns::MulticastDnsMode, url::Url};
use std::net::{SocketAddr, UdpSocket};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch, Mutex};
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelInit};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
    RTCIceCandidateType, RTCIceGatheringState, RTCIceServer, RTCPeerConnectionIceEvent,
    RTCPeerConnectionState, RTCSessionDescription, RTCStatsReportEntry, SettingEngineBuilder,
    StatsSelector,
};

const LABEL: &str = "atomic-sync";
const PROTOCOL: &str = "atomic-sync-v2-framed-v1";

/// Asking the servers from every address of this device ends when the last one
/// answers, and from some of them none ever does: a phone has addresses that
/// lead nowhere. Both sides wait for this, one after the other, so go with what
/// there is by then.
const GATHERING: Duration = Duration::from_secs(4);

/// The same once there is an address from outside this network. Not shorter:
/// a TURN address takes more round trips, and none is sent later.
const GATHERING_AFTER_OUTSIDE: Duration = Duration::from_secs(2);

/// How long a closing channel may take to tell the peer.
const GOODBYE: Duration = Duration::from_millis(300);

/// A description names every candidate of a device: a few per interface.
/// Each is an address we send to, so a stranger's list is bounded.
const MAX_CANDIDATES: usize = 100;

pub(super) const NO_ROUTE: &str =
    "Could not open a direct connection (no route between the two devices)";

/// A STUN or TURN server.
#[derive(Clone, PartialEq, Eq)]
pub struct IceServer {
    pub urls: Vec<String>,
    pub username: String,
    pub credential: String,
}

impl std::fmt::Debug for IceServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "IceServer({:?})", self.urls)
    }
}

/// The driver of the connection calls these, and waits for them.
struct Events {
    gathered: watch::Sender<bool>,
    outside: watch::Sender<bool>,
    failed: watch::Sender<bool>,
    channels: mpsc::UnboundedSender<Arc<dyn DataChannel>>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Events {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            self.gathered.send_replace(true);
        }
    }

    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        if event.candidate.typ != RTCIceCandidateType::Host {
            self.outside.send_replace(true);
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        if matches!(
            state,
            RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
        ) {
            self.failed.send_replace(true);
        }
    }

    async fn on_data_channel(&self, channel: Arc<dyn DataChannel>) {
        let _ = self.channels.send(channel);
    }
}

pub(super) struct Connection {
    peer: Option<Arc<dyn PeerConnection>>,
    gathered: watch::Receiver<bool>,
    outside: watch::Receiver<bool>,
    failed: watch::Receiver<bool>,
    channels: Mutex<mpsc::UnboundedReceiver<Arc<dyn DataChannel>>>,
}

impl Connection {
    pub async fn new(ice_servers: &[IceServer]) -> Result<Self, String> {
        let (gathered_tx, gathered) = watch::channel(false);
        let (outside_tx, outside) = watch::channel(false);
        let (failed_tx, failed) = watch::channel(false);
        let (channels_tx, channels) = mpsc::unbounded_channel();
        let ice_servers = ice_servers.iter().filter_map(usable).collect();
        let peer = PeerConnectionBuilder::new()
            .with_configuration(
                RTCConfigurationBuilder::new()
                    .with_ice_servers(ice_servers)
                    .build(),
            )
            .with_setting_engine(
                SettingEngineBuilder::new()
                    // For the same reason a browser on this network is always a
                    // "peer reflexive" address: do not hold out for a better one.
                    .with_prflx_acceptance_min_wait(Some(Duration::ZERO))
                    // Browsers hide their addresses behind `.local` names. They
                    // reach us on ours, which tells us theirs, so there is no
                    // need to look the names up: that takes a multicast
                    // socket, which iOS and Android only give with a permit.
                    .with_multicast_dns_mode(MulticastDnsMode::Disabled)
                    // Without this an interface list that comes out empty
                    // offers the address 0.0.0.0.
                    .with_ip_filter(|ip| !ip.is_unspecified())
                    .build(),
            )
            .with_handler(Arc::new(Events {
                gathered: gathered_tx,
                outside: outside_tx,
                failed: failed_tx,
                channels: channels_tx,
            }))
            .with_udp_addrs(bind_addresses())
            .with_data_channel_send_buffer_limit(SEND_BUFFER)
            .build()
            .await
            .map_err(|e| format!("Could not start WebRTC: {e}"))?;
        Ok(Self {
            peer: Some(Arc::new(peer)),
            gathered,
            outside,
            failed,
            channels: Mutex::new(channels),
        })
    }

    fn peer(&self) -> Result<&Arc<dyn PeerConnection>, String> {
        self.peer
            .as_ref()
            .ok_or_else(|| "WebRTC connection closed".into())
    }

    /// Opens the channel and returns it with the offer to send.
    pub async fn offer(&self) -> Result<(Arc<dyn DataChannel>, String), String> {
        let peer = self.peer()?;
        let channel = peer
            .create_data_channel(
                LABEL,
                Some(RTCDataChannelInit {
                    ordered: true,
                    protocol: PROTOCOL.into(),
                    ..Default::default()
                }),
            )
            .await
            .map_err(|e| e.to_string())?;
        let offer = peer.create_offer(None).await.map_err(|e| e.to_string())?;
        Ok((channel, self.describe(offer).await?))
    }

    /// Takes the peer's offer and returns the answer to send.
    pub async fn answer(&self, offer: &str) -> Result<String, String> {
        let peer = self.peer()?;
        check_description(offer)?;
        let offer = RTCSessionDescription::offer(offer.into()).map_err(|e| e.to_string())?;
        peer.set_remote_description(offer)
            .await
            .map_err(|e| e.to_string())?;
        let answer = peer.create_answer(None).await.map_err(|e| e.to_string())?;
        self.describe(answer).await
    }

    pub async fn accept_answer(&self, answer: &str) -> Result<(), String> {
        check_description(answer)?;
        let answer = RTCSessionDescription::answer(answer.into()).map_err(|e| e.to_string())?;
        self.peer()?
            .set_remote_description(answer)
            .await
            .map_err(|e| e.to_string())
    }

    async fn describe(&self, description: RTCSessionDescription) -> Result<String, String> {
        let peer = self.peer()?;
        peer.set_local_description(description)
            .await
            .map_err(|e| e.to_string())?;
        let (mut gathered, mut outside) = (self.gathered.clone(), self.outside.clone());
        let enough = async {
            // The sender lives as long as the connection.
            let _ = outside.wait_for(|found| *found).await;
            tokio::time::sleep(GATHERING_AFTER_OUTSIDE).await;
        };
        tokio::select! {
            _ = gathered.wait_for(|done| *done) => {}
            _ = enough => {}
            _ = tokio::time::sleep(GATHERING) => {}
        }
        Ok(peer
            .local_description()
            .await
            .ok_or("Missing WebRTC local description")?
            .sdp)
    }

    /// The next channel the peer opens, checked to be ours. More than one is
    /// a protocol error, so the caller keeps listening after the first.
    pub async fn incoming_channel(&self) -> Result<Arc<dyn DataChannel>, String> {
        let channel = self
            .channels
            .lock()
            .await
            .recv()
            .await
            .ok_or("WebRTC connection closed")?;
        let expected = async {
            Ok::<_, webrtc::error::Error>(
                channel.label().await? == LABEL
                    && channel.protocol().await? == PROTOCOL
                    && channel.ordered().await?
                    && channel.max_retransmits().await?.is_none()
                    && channel.max_packet_life_time().await?.is_none(),
            )
        };
        match expected.await {
            Ok(true) => Ok(channel),
            _ => Err("Unexpected WebRTC data channel".into()),
        }
    }

    /// Resolves when the connection is lost for good.
    pub async fn failed(&self) -> String {
        let _ = self.failed.clone().wait_for(|failed| *failed).await;
        NO_ROUTE.into()
    }

    /// Whether the traffic goes through a relay; `None` while that is unknown.
    pub async fn is_relayed(&self) -> Option<bool> {
        let report = self
            .peer()
            .ok()?
            .get_stats(Instant::now(), StatsSelector::None)
            .await;
        let pair = report.candidate_pairs().find(|pair| pair.nominated)?;
        let relayed = |id: &str| match report.get(id) {
            Some(
                RTCStatsReportEntry::LocalCandidate(candidate)
                | RTCStatsReportEntry::RemoteCandidate(candidate),
            ) => candidate.candidate_type == RTCIceCandidateType::Relay,
            _ => false,
        };
        Some(relayed(&pair.local_candidate_id) || relayed(&pair.remote_candidate_id))
    }

    /// Ends the connection. Dropping it does the same in the background.
    pub async fn close(mut self, channel: Option<&Arc<dyn DataChannel>>) {
        if let Some(channel) = channel {
            // Tells the peer now; it would otherwise wait for a timeout.
            if channel.close().await.is_ok() {
                tokio::time::sleep(GOODBYE).await;
            }
        }
        if let Some(peer) = self.peer.take() {
            let _ = peer.close().await;
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        // The driver of a connection that is only dropped keeps its sockets.
        if let (Some(peer), Ok(runtime)) = (self.peer.take(), tokio::runtime::Handle::try_current())
        {
            runtime.spawn(async move {
                let _ = peer.close().await;
            });
        }
    }
}

/// Resolves once `channel` can carry messages.
pub(super) async fn opened(channel: &Arc<dyn DataChannel>) -> Result<(), String> {
    match channel.poll().await {
        Some(DataChannelEvent::OnOpen) => Ok(()),
        _ => Err("WebRTC data channel closed".into()),
    }
}

/// `server` with the addresses the library accepts. It refuses to start over a
/// single one it does not, and the list comes from the signalling service.
fn usable(server: &IceServer) -> Option<RTCIceServer> {
    let has_login = !server.username.is_empty() && !server.credential.is_empty();
    let accepted =
        |url: &&String| Url::parse_url(url).is_ok() && (has_login || !url.starts_with("turn"));
    let urls: Vec<String> = server.urls.iter().filter(accepted).cloned().collect();
    (!urls.is_empty()).then(|| RTCIceServer {
        urls,
        username: server.username.clone(),
        credential: server.credential.clone(),
    })
}

fn check_description(sdp: &str) -> Result<(), String> {
    let candidates = sdp.matches("a=candidate:").count();
    if candidates > MAX_CANDIDATES {
        return Err("WebRTC description names too many addresses".into());
    }
    Ok(())
}

/// Every interface (the library expands the two wildcards), and the address
/// the system would use to go out: a phone may refuse to list its interfaces.
fn bind_addresses() -> Vec<SocketAddr> {
    let mut addresses = vec![
        SocketAddr::from(([0, 0, 0, 0], 0)),
        SocketAddr::from(([0u16; 8], 0)),
    ];
    // Connecting a UDP socket only picks a route, it sends nothing. The
    // targets are documentation addresses.
    for (any, target) in [("0.0.0.0:0", "192.0.2.1:9"), ("[::]:0", "[2001:db8::1]:9")] {
        let local = UdpSocket::bind(any).and_then(|socket| {
            socket.connect(target)?;
            socket.local_addr()
        });
        if let Ok(local) = local {
            if !local.ip().is_unspecified() && !local.ip().is_loopback() {
                addresses.push(SocketAddr::new(local.ip(), 0));
            }
        }
    }
    addresses
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_description_with_a_list_of_targets_is_refused() {
        assert!(check_description(&"a=candidate:x\r\n".repeat(100)).is_ok());
        assert!(check_description(&"a=candidate:x\r\n".repeat(101)).is_err());
    }

    /// The offer has the real addresses of this device, never a wildcard, and
    /// servers that make no sense do not stand in the way.
    #[tokio::test]
    async fn an_offer_names_real_addresses() {
        let server = |url: &str| IceServer {
            urls: vec![url.into()],
            username: String::new(),
            credential: String::new(),
        };
        let connection = Connection::new(&[
            server("stun:"),
            server("turn:x"),
            server("??"),
            server("stun:a b:99999"),
        ])
        .await
        .unwrap();
        let (_channel, sdp) = connection.offer().await.unwrap();
        assert!(sdp.contains("a=candidate:"), "{sdp}");
        assert!(sdp.contains("typ host"), "{sdp}");
        for line in sdp.lines().filter(|l| l.starts_with("a=candidate:")) {
            assert!(
                !line.contains(" 0.0.0.0 ") && !line.contains(" :: "),
                "{line}"
            );
            assert!(!line.contains(".local"), "{line}");
        }
        connection.close(None).await;
    }

    /// One server answers and one never does, as on a phone where some address
    /// leads nowhere.
    #[tokio::test]
    async fn a_server_that_is_silent_does_not_hold_up_the_offer() {
        let answers = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let silent = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let server = |socket: &tokio::net::UdpSocket| IceServer {
            urls: vec![format!("stun:{}", socket.local_addr().unwrap())],
            username: String::new(),
            credential: String::new(),
        };
        let servers = [server(&answers), server(&silent)];
        tokio::spawn(async move {
            let mut request = [0; 1500];
            while let Ok((_, from)) = answers.recv_from(&mut request).await {
                // Binding success with MAPPED-ADDRESS 198.51.100.7:4000, XORed.
                let mut reply = vec![1, 1, 0, 12];
                reply.extend(&request[4..20]);
                reply.extend([0, 0x20, 0, 8, 0, 1]);
                let port = 4000u16.to_be_bytes();
                let mapped = [port[0], port[1], 198, 51, 100, 7];
                let magic = [0x21, 0x12, 0x21, 0x12, 0xa4, 0x42];
                reply.extend(mapped.iter().zip(magic).map(|(a, b)| a ^ b));
                let _ = answers.send_to(&reply, from).await;
            }
        });
        let took = |servers: Vec<IceServer>| async move {
            let connection = Connection::new(&servers).await.unwrap();
            let began = Instant::now();
            let (_channel, sdp) = connection.offer().await.unwrap();
            connection.close(None).await;
            (began.elapsed(), sdp)
        };
        let (time, sdp) = took(servers.to_vec()).await;
        assert!(sdp.contains("198.51.100.7 4000 typ srflx"), "{sdp}");
        assert!(time < Duration::from_millis(3500), "{time:?}");
        let (time, sdp) = took(vec![servers[1].clone()]).await;
        assert!(sdp.contains("typ host"), "{sdp}");
        assert!(time < Duration::from_secs(6), "{time:?}");
    }

    /// Whatever a stranger writes in a description: an error or a connection
    /// that leads nowhere, never a panic.
    #[tokio::test]
    async fn hostile_descriptions_are_errors() {
        let offerer = Connection::new(&[]).await.unwrap();
        let (_channel, good) = offerer.offer().await.unwrap();
        let mut bad = vec![
            String::new(),
            "x".into(),
            "v=0\r\n".into(),
            "a=candidate:\r\n".repeat(50),
            good.replace("m=application", "m=video"),
            good.replace("a=setup:actpass", "a=setup:nope"),
            good.replace("a=fingerprint:sha-256 ", "a=fingerprint:"),
            good.replace("UDP", "\u{0}\u{ffff}"),
        ];
        // Every line left out once, and the text cut at many places.
        let lines: Vec<&str> = good.lines().collect();
        for skip in 0..lines.len() {
            let kept: Vec<&str> = lines
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != skip)
                .map(|(_, line)| *line)
                .collect();
            bad.push(kept.join("\r\n") + "\r\n");
        }
        bad.extend((0..good.len()).step_by(37).map(|cut| good[..cut].into()));
        for sdp in bad {
            let connection = Connection::new(&[]).await.unwrap();
            let task = tokio::spawn(async move {
                let _ = connection.answer(&sdp).await;
                connection.close(None).await;
            });
            task.await.expect("no panic");
        }
        offerer.close(None).await;
    }
}
