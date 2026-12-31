//! One drive's room: a connection to each other member, up to seven. The
//! browser's twin is `BrowserPeerSync` (`browser/lib/src/browser-peer-sync.ts`).
//!
//! The member with the smaller id makes the offer, so two never offer to each
//! other at once. A lost connection is retried by itself, with a doubling
//! delay. Frames are never passed on from one peer to another; the reconcile
//! of each connection carries what is stored.

use super::connection::IceServer;
use super::identity::{random_token, DEVICE_PREFIX};
use super::peer::{self, Progress, Report, Role, Shared};
use super::signaling::{self, Signal, MAX_PEERS};
use super::{DriveStatus, StatusMap};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::task::{self, JoinSet};
use url::Url;

const FIRST_RETRY: Duration = Duration::from_secs(3);
const MAX_RETRY: Duration = Duration::from_secs(60);
/// Only a connection that stood this long starts over with the first delay.
/// One that authenticates and dies within seconds keeps backing off.
const STABLE: Duration = Duration::from_secs(30);

/// How long ended connections may take to say goodbye when the room closes.
const CLOSING: Duration = Duration::from_secs(5);

pub(super) struct Mesh {
    pub shared: Arc<Shared>,
    pub url: Url,
    pub room: String,
    /// Used instead of the servers the signalling service hands out.
    pub ice_servers: Option<Vec<IceServer>>,
    pub status: Arc<StatusMap>,
    pub retry_now: Arc<Notify>,
}

struct Peer {
    task: task::Id,
    /// Dropped to end the task.
    _stop: watch::Sender<()>,
    /// Taken when the answer to our offer arrives.
    answer: Option<oneshot::Sender<String>>,
    offered: bool,
    /// Since when, if it is authenticated.
    ready: Option<Instant>,
    relayed: bool,
}

struct Retry {
    delay: Duration,
    /// Not dialled before this; `None` when it may be.
    at: Option<tokio::time::Instant>,
}

/// The state of a room while it is open.
struct Members {
    own_id: String,
    shared: Arc<Shared>,
    /// In the room now, as the signalling service says.
    present: HashSet<String>,
    peers: HashMap<String, Peer>,
    retries: HashMap<String, Retry>,
    tasks: JoinSet<Result<(), String>>,
    reports: mpsc::UnboundedSender<Report>,
    outgoing: mpsc::Sender<String>,
    ice_servers: Vec<IceServer>,
    joined: bool,
    last_error: Option<String>,
}

impl Mesh {
    /// Runs until the sender of `stop` is dropped; no task is left then.
    pub async fn run(self, mut stop: watch::Receiver<()>) {
        let own_id = random_token();
        let (reports, mut progress) = mpsc::unbounded_channel();
        let (outgoing, outgoing_rx) = mpsc::channel(32);
        let (signals_tx, mut signals) = mpsc::channel(32);
        let signalling = tokio::spawn(
            signaling::Room {
                url: self.url,
                room: self.room,
                peer: own_id.clone(),
                retry_now: self.retry_now.clone(),
            }
            .stay(signals_tx, outgoing_rx),
        );
        let mut members = Members {
            own_id,
            shared: self.shared.clone(),
            present: HashSet::new(),
            peers: HashMap::new(),
            retries: HashMap::new(),
            tasks: JoinSet::new(),
            reports,
            outgoing,
            ice_servers: self.ice_servers.clone().unwrap_or_default(),
            joined: false,
            last_error: None,
        };
        let drive = self.shared.drive.clone();
        loop {
            self.status.set(members.status());
            let next_retry = members.next_retry();
            tokio::select! {
                _ = stop.changed() => break,
                Some(signal) = signals.recv() => {
                    if let (Signal::Joined { ice_servers, .. }, None) = (&signal, &self.ice_servers) {
                        members.ice_servers = ice_servers.clone();
                    }
                    members.on_signal(signal);
                }
                Some((task, progress)) = progress.recv() => members.on_progress(task, progress),
                Some(ended) = members.tasks.join_next_with_id() => match ended {
                    Ok((task, Ok(()))) => members.on_ended(task, "Peer disconnected; reconnecting"),
                    Ok((task, Err(error))) => members.on_ended(task, &error),
                    Err(crash) => {
                        tracing::error!("[webrtc] {drive}: a peer connection crashed: {crash}");
                        members.on_ended(crash.id(), "The connection crashed");
                    }
                },
                _ = tokio::time::sleep_until(next_retry.unwrap_or_else(tokio::time::Instant::now)),
                    if next_retry.is_some() => members.dial_due(),
                // The network may be back.
                _ = self.retry_now.notified() => members.dial_waiting(),
            }
        }
        drop(signals);
        members.peers.clear();
        let mut tasks = members.tasks;
        let _ = tokio::time::timeout(CLOSING, async {
            while tasks.join_next().await.is_some() {}
        })
        .await;
        tasks.shutdown().await;
        let mut signalling = signalling;
        if tokio::time::timeout(CLOSING, &mut signalling)
            .await
            .is_err()
        {
            signalling.abort();
            let _ = signalling.await;
        }
        self.status.remove(&drive);
    }
}

impl Members {
    fn status(&self) -> DriveStatus {
        // Tabs of one browser have ids with the same start and one database.
        let mut devices: HashMap<&str, bool> = HashMap::new();
        for (id, peer) in &self.peers {
            if peer.ready.is_some() {
                let relayed = devices.entry(&id[..DEVICE_PREFIX]).or_insert(true);
                *relayed &= peer.relayed;
            }
        }
        DriveStatus {
            drive: self.shared.drive.clone(),
            discoverable: self.joined,
            connected: devices.len(),
            relayed: devices.values().filter(|relayed| **relayed).count(),
            last_error: self.last_error.clone(),
        }
    }

    fn on_signal(&mut self, signal: Signal) {
        match signal {
            Signal::Joined { peers, .. } => {
                self.joined = true;
                self.last_error = None;
                self.present = peers.iter().cloned().collect();
                self.retries.retain(|id, _| self.present.contains(id));
                for id in peers {
                    self.dial(&id);
                }
            }
            Signal::Arrived(id) => {
                if self.present.len() < MAX_PEERS || self.present.contains(&id) {
                    self.present.insert(id.clone());
                    self.dial(&id);
                }
            }
            Signal::Left(id) => {
                self.present.remove(&id);
                self.retries.remove(&id);
                // A live channel can outlast its signalling socket.
                if self.peers.get(&id).is_some_and(|peer| peer.ready.is_none()) {
                    self.peers.remove(&id);
                }
            }
            Signal::Offer { from, sdp } => {
                if self.present.contains(&from) && from < self.own_id {
                    self.connect(&from, Some(sdp));
                }
            }
            Signal::Answer { from, sdp } => {
                let peer = self.peers.get_mut(&from);
                if let Some(answer) = peer.and_then(|peer| peer.answer.take()) {
                    let _ = answer.send(sdp);
                }
            }
            Signal::Down(error) => {
                self.joined = false;
                self.last_error = Some(error);
                // Their answers cannot arrive any more. Dialled again on joining.
                self.peers.retain(|_, peer| peer.answer.is_none());
            }
        }
    }

    fn find(&self, task: task::Id) -> Option<String> {
        let mut peers = self.peers.iter();
        peers.find_map(|(id, peer)| (peer.task == task).then(|| id.clone()))
    }

    fn on_progress(&mut self, task: task::Id, progress: Progress) {
        // A connection that was replaced may still have something to say.
        let Some(id) = self.find(task) else { return };
        let Some(peer) = self.peers.get_mut(&id) else {
            return;
        };
        match progress {
            Progress::Ready => {
                peer.ready = Some(Instant::now());
                self.last_error = None;
            }
            Progress::Relayed(relayed) => peer.relayed = relayed,
            Progress::Describe(sdp) => {
                let message = if peer.offered {
                    signaling::offer(&id, &sdp)
                } else {
                    signaling::answer(&id, &sdp)
                };
                if !self.joined || self.outgoing.try_send(message).is_err() {
                    self.peers.remove(&id);
                }
            }
        }
    }

    fn on_ended(&mut self, task: task::Id, error: &str) {
        let Some(id) = self.find(task) else { return };
        let Some(peer) = self.peers.remove(&id) else {
            return;
        };
        tracing::debug!(
            "[webrtc] {}: peer {} ended: {error}",
            self.shared.drive,
            &id[..8]
        );
        self.last_error = Some(error.to_string());
        // The side that offers tries again.
        if !self.present.contains(&id) || id < self.own_id {
            return;
        }
        let stable = peer.ready.is_some_and(|since| since.elapsed() >= STABLE);
        let delay = match self.retries.get(&id) {
            Some(retry) if !stable => retry.delay,
            _ => FIRST_RETRY,
        };
        self.retries.insert(
            id,
            Retry {
                delay: (delay * 2).min(MAX_RETRY),
                at: Some(tokio::time::Instant::now() + delay),
            },
        );
    }

    fn next_retry(&self) -> Option<tokio::time::Instant> {
        self.retries.values().filter_map(|retry| retry.at).min()
    }

    fn dial_due(&mut self) {
        let now = tokio::time::Instant::now();
        self.dial_retries(|at| at <= now);
    }

    fn dial_waiting(&mut self) {
        self.dial_retries(|_| true);
    }

    fn dial_retries(&mut self, due: impl Fn(tokio::time::Instant) -> bool) {
        let mut ids = vec![];
        for (id, retry) in &mut self.retries {
            if retry.at.is_some_and(&due) {
                retry.at = None;
                ids.push(id.clone());
            }
        }
        for id in ids {
            self.dial(&id);
        }
    }

    fn dial(&mut self, id: &str) {
        let waiting = self.retries.get(id).is_some_and(|retry| retry.at.is_some());
        if self.joined
            && *id > *self.own_id
            && !waiting
            && !self.peers.contains_key(id)
            && self.present.contains(id)
        {
            self.connect(id, None);
        }
    }

    /// Starts a connection: on the peer's `offer`, or else with one of ours.
    fn connect(&mut self, id: &str, offer: Option<String>) {
        self.peers.remove(id);
        if self.peers.len() >= MAX_PEERS {
            // Live channels to members that left the room make place.
            let gone = |other: &&String| !self.present.contains(*other);
            let Some(other) = self.peers.keys().find(gone).cloned() else {
                return;
            };
            self.peers.remove(&other);
        }
        // A stranger may offer faster than connections close.
        if self.tasks.len() >= 2 * MAX_PEERS {
            return;
        }
        let offered = offer.is_none();
        let (role, answer) = match offer {
            Some(offer) => (Role::Answer(offer), None),
            None => {
                let (tx, rx) = oneshot::channel();
                (Role::Offer(rx), Some(tx))
            }
        };
        let (stop, stopped) = watch::channel(());
        let task = self.tasks.spawn(peer::run(
            self.shared.clone(),
            self.ice_servers.clone(),
            role,
            self.reports.clone(),
            stopped,
        ));
        self.peers.insert(
            id.to_string(),
            Peer {
                task: task.id(),
                _stop: stop,
                answer,
                offered,
                ready: None,
                relayed: false,
            },
        );
    }
}
