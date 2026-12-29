//! One peer: from offer or answer, through the handshake, to syncing. What
//! crosses the channel is decided by [`WebRtcPeerLink`]; this moves its frames.

use super::connection::{opened, Connection, IceServer, NO_ROUTE};
use super::framing::{Framed, Received};
use super::identity::channel_binding;
#[cfg(test)]
use super::tests;
use crate::sync::{protocol, webrtc_link::WebRtcPeerLink};
use crate::{Db, Storelike};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task;
use webrtc::data_channel::DataChannel;

/// From the first description to an open channel, the other side included.
const PAIRING: Duration = Duration::from_secs(60);
const AUTHENTICATION: Duration = Duration::from_secs(15);
/// As the browser: how often to see whether a reconcile is due, which repairs
/// whatever the live frames missed.
const RECONCILE: Duration = Duration::from_secs(2);

/// What every peer of one room shares.
pub(super) struct Shared {
    pub db: Db,
    pub drive: String,
    /// The agent the room was opened for.
    pub agent: String,
    /// The agent to take the drive from while this device does not hold it.
    pub expected_peer: Option<String>,
    /// Shown to that agent, to be let in.
    pub invitation: Option<String>,
    /// Also when the drive is here but the agent may not write it.
    pub asks_to_edit: bool,
    /// That was done. Once is enough: again would undo it when the owner took
    /// the right back.
    pub asked: AtomicBool,
}

impl Shared {
    /// A link ends the moment another agent signs in, or this one signs out.
    fn check_agent(&self) -> Result<(), String> {
        match self.db.get_default_agent() {
            Ok(agent) if agent.subject == self.agent => Ok(()),
            _ => Err("Signed out".into()),
        }
    }
}

pub(super) enum Role {
    /// We offer; the answer comes later.
    Offer(oneshot::Receiver<String>),
    /// We answer this offer.
    Answer(String),
}

#[derive(Debug)]
pub(super) enum Progress {
    /// Our description, for the other side.
    Describe(String),
    /// Authenticated both ways.
    Ready,
    Relayed(bool),
}

pub(super) type Report = (task::Id, Progress);

/// Runs until the peer is gone or `stop` changes. Nothing is left behind.
pub(super) async fn run(
    shared: Arc<Shared>,
    ice_servers: Vec<IceServer>,
    role: Role,
    reports: mpsc::UnboundedSender<Report>,
    mut stop: watch::Receiver<()>,
) -> Result<(), String> {
    let connection = Connection::new(&ice_servers).await?;
    let mut channel = None;
    let result = tokio::select! {
        result = sync(&shared, &connection, role, &reports, &mut channel) => result,
        _ = stop.changed() => Ok(()),
    };
    connection.close(channel.as_ref()).await;
    result
}

async fn sync(
    shared: &Shared,
    connection: &Connection,
    role: Role,
    reports: &mpsc::UnboundedSender<Report>,
    open_channel: &mut Option<Arc<dyn DataChannel>>,
) -> Result<(), String> {
    let report = |progress| {
        let _ = reports.send((task::id(), progress));
    };
    let pairing = tokio::time::timeout(PAIRING, pair(connection, role, &report));
    let (channel, binding) = tokio::select! {
        paired = pairing => paired.map_err(|_| NO_ROUTE)??,
        error = connection.failed() => return Err(error),
    };
    *open_channel = Some(channel.clone());

    // An invitation's issuer only counts until the drive is here; from then
    // on the drive's own rights do.
    let held = holds(&shared.db, &shared.drive);
    let expected_peer = shared.expected_peer.clone().filter(|_| !held);
    let shows_invitation = match held {
        false => expected_peer.is_some(),
        true => {
            shared.asks_to_edit
                && !shared.asked.load(Ordering::Relaxed)
                && !may_write(&shared.db, &shared.drive).await
        }
    };
    let invitation = shared.invitation.clone().filter(|_| shows_invitation);
    let (link, challenge) =
        WebRtcPeerLink::new(shared.db.clone(), &shared.drive, &binding, expected_peer)
            .map_err(|e| e.to_string())?;
    let link = link.with_invitation(invitation);
    let framed = Framed::new(channel);
    let (queue, frames) = mpsc::unbounded_channel();
    let (ready_tx, ready) = watch::channel(false);
    let result = tokio::select! {
        result = framed.read_into(queue) => {
            result.and(Err("Peer disconnected; reconnecting".into()))
        }
        result = answer_frames(shared, &link, &framed, challenge, frames, ready_tx) => result,
        result = send_changes(shared, connection, &link, &framed, ready, &report) => result,
        result = connection.incoming_channel() => {
            result.and(Err("Unexpected WebRTC data channel".into()))
        }
        error = connection.failed() => Err(error),
    };
    if link.showed_invitation().await {
        shared.asked.store(true, Ordering::Relaxed);
    }
    link.close().await;
    result
}

/// Whether this device has the drive itself, not only a mention of it.
pub fn holds(db: &Db, drive: &str) -> bool {
    db.get_loro_snapshot_bytes(drive)
        .is_some_and(|snapshot| !snapshot.is_empty())
}

/// Whether the drive's own rights let the signed-in agent change it. The
/// store itself lets that agent do anything on this device.
pub async fn may_write(db: &Db, drive: &str) -> bool {
    let (Ok(agent), Ok(drive)) = (db.get_default_agent(), db.get_resource(&drive.into()).await)
    else {
        return false;
    };
    let plain = db.with_own_agent(None);
    crate::hierarchy::check_write(&plain, &drive, &agent.into())
        .await
        .is_ok()
}

/// Trades descriptions and opens the channel. Returns it with the binding.
async fn pair(
    connection: &Connection,
    role: Role,
    report: &impl Fn(Progress),
) -> Result<(Arc<dyn DataChannel>, String), String> {
    let (channel, local, remote) = match role {
        Role::Offer(answer) => {
            let (channel, offer) = connection.offer().await?;
            report(Progress::Describe(offer.clone()));
            let answer = answer.await.map_err(|_| "Discovery unavailable")?;
            connection.accept_answer(&answer).await?;
            (channel, offer, answer)
        }
        Role::Answer(offer) => {
            let answer = connection.answer(&offer).await?;
            report(Progress::Describe(answer.clone()));
            (connection.incoming_channel().await?, answer, offer)
        }
    };
    opened(&channel).await?;
    let binding = channel_binding(&local, &remote).map_err(|e| e.to_string())?;
    Ok((channel, binding))
}

/// The handshake, and an answer to every frame after it.
async fn answer_frames(
    shared: &Shared,
    link: &WebRtcPeerLink,
    framed: &Framed,
    challenge: Vec<u8>,
    mut frames: mpsc::UnboundedReceiver<Received>,
    ready: watch::Sender<bool>,
) -> Result<(), String> {
    framed.send(&challenge).await?;
    let late = tokio::time::sleep(AUTHENTICATION);
    tokio::pin!(late);
    loop {
        let received = tokio::select! {
            received = frames.recv() => received,
            _ = &mut late, if !*ready.borrow() => {
                return Err("Peer authentication timed out".into())
            }
        };
        let Some(received) = received else {
            // The reader ended, and says why.
            return std::future::pending().await;
        };
        shared.check_agent()?;
        let output = link
            .handle(&received.frame)
            .await
            .map_err(|e| e.to_string())?;
        let tag = |frame: &Vec<u8>| frame.first() == Some(&protocol::tag::AUTH_OK);
        if output.frames.iter().any(tag) {
            framed.peer_authenticated();
        }
        send_all(shared, framed, &output.frames).await?;
        if output.ready && !*ready.borrow() {
            ready.send_replace(true);
        }
    }
}

/// Everything we start ourselves, once the link is ready: the reconcile, and
/// local writes as they happen.
async fn send_changes(
    shared: &Shared,
    connection: &Connection,
    link: &WebRtcPeerLink,
    framed: &Framed,
    mut ready: watch::Receiver<bool>,
    report: &impl Fn(Progress),
) -> Result<(), String> {
    if ready.wait_for(|ready| *ready).await.is_err() {
        // The other half ended, and says why.
        return std::future::pending().await;
    }
    report(Progress::Ready);
    let reconcile = async {
        let mut path_known = false;
        let mut tick = tokio::time::interval(RECONCILE);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            shared.check_agent()?;
            if !path_known {
                if let Some(relayed) = connection.is_relayed().await {
                    path_known = true;
                    report(Progress::Relayed(relayed));
                }
            }
            if !link.reconcile_due().await {
                continue;
            }
            if let Some(frame) = link.reconcile_frame().await.map_err(|e| e.to_string())? {
                #[cfg(test)]
                tests::note_sync(&shared.drive);
                framed.send(&frame).await?;
            }
        }
    };
    let live = async {
        loop {
            let frames = link.next_live_frames().await.map_err(|e| e.to_string())?;
            shared.check_agent()?;
            send_all(shared, framed, &frames).await?;
        }
    };
    tokio::select! {
        result = reconcile => result,
        result = live => result,
    }
}

async fn send_all(shared: &Shared, framed: &Framed, frames: &[Vec<u8>]) -> Result<(), String> {
    for frame in frames {
        if frame.len() > super::framing::MAX_FRAME {
            // One resource this big would otherwise end the link every time,
            // and with it the sync of the rest of the drive.
            tracing::warn!(
                "[webrtc] {}: left out a frame of {} bytes, more than a peer accepts",
                shared.drive,
                frame.len()
            );
            continue;
        }
        framed.send(frame).await?;
    }
    Ok(())
}
