//! Peer sync with web browsers over WebRTC, for any native node.
//!
//! A browser cannot be dialled like another node ([`super::peer`]), so the
//! members of a drive meet in a room at a signalling service, connect to each
//! other directly, and sync over a data channel. The service introduces them
//! and sees no data. [`WebRtcSync`] keeps the rooms of the drives on this
//! device; what may cross a connection is decided by
//! [`super::webrtc_link::WebRtcPeerLink`], which checks every frame against
//! the drive's rights. Being in the room proves nothing.
//!
//! A device that was just signed in holds none of its agent's drives yet. It
//! goes to the room of the private drive, and once that is here to those of
//! the drives it lists, but takes a first copy only from a device that proves
//! it has the key of the same agent.
//!
//! ```no_run
//! # async fn example(db: atomic_lib::Db) {
//! use atomic_lib::sync::webrtc::{Options, WebRtcSync};
//!
//! let sync = WebRtcSync::start(
//!     db,
//!     Options {
//!         portal: Some("https://atomic.place".into()),
//!         ..Default::default()
//!     },
//! );
//! let mut status = sync.subscribe();
//! while status.changed().await.is_ok() {
//!     for drive in status.borrow_and_update().values() {
//!         println!("{}: {} connected", drive.drive, drive.connected);
//!     }
//! }
//! sync.stop().await;
//! # }
//! ```
//!
//! What a peer changes here arrives as [`crate::DbEvent`], like every other
//! change that is not this device's own.

mod connection;
mod framing;
mod identity;
mod mesh;
mod peer;
mod signaling;
#[cfg(test)]
mod tests;

pub use connection::IceServer;
pub use identity::{automatic_room, random_token, signaling_url};
pub use peer::{holds, may_write};

use crate::errors::AtomicResult;
use crate::storelike::Storelike;
use crate::{urls, Db, DbEvent, Subject};
use mesh::Mesh;
use peer::Shared;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, watch, Notify};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use url::Url;

/// How often to see whether another agent signed in.
const AGENT_CHECK: Duration = Duration::from_secs(2);
/// Changes in the store cause at most one look at the drives per this long.
const SCAN_SPACING: Duration = Duration::from_secs(5);

/// Whether to leave a drive out, by its canonical subject.
pub type SkipDrive = Arc<dyn Fn(&str) -> bool + Send + Sync>;

#[derive(Clone)]
pub struct Options {
    /// The site whose `/webrtc-signal` serves drives that name no signalling
    /// service themselves. Without it only drives that name one are synced.
    pub portal: Option<String>,
    /// A signalling service to use instead of the portal's, such as one the
    /// person chose. A drive that names one still uses that.
    pub signaling_url: Option<String>,
    /// Most rooms to be in. The signalling service allows 32 per address,
    /// shared by all devices behind one router. The active drive goes first,
    /// then the private drive, then those already open. Drives that are listed
    /// but not on this device go last.
    pub max_rooms: usize,
    /// Drives that need no peers, say because a Cloud Server carries them to
    /// every member. Asked at every scan, so it has to answer at once.
    pub skip_drive: Option<SkipDrive>,
    /// STUN and TURN servers to use instead of those the service hands out.
    pub ice_servers: Option<Vec<IceServer>>,
    /// How often to look for drives that came or went without an event.
    pub rescan_every: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            portal: None,
            signaling_url: None,
            max_rooms: 24,
            skip_drive: None,
            ice_servers: None,
            rescan_every: Duration::from_secs(120),
        }
    }
}

/// How one drive is doing.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct DriveStatus {
    /// The canonical drive subject.
    pub drive: String,
    /// In its room at the signalling service, so peers can find this device.
    pub discoverable: bool,
    /// Devices connected and authenticated; the tabs of a browser are one.
    pub connected: usize,
    /// How many of those are only reached through a relay (TURN).
    pub relayed: usize,
    /// Why the last attempt failed; cleared when one succeeds.
    pub last_error: Option<String>,
}

/// A room to join by name instead of by drive, from a peer link.
#[derive(Clone)]
pub struct PeerRoom {
    pub drive: String,
    /// 64 hex characters. A secret: who has it can find the members.
    pub room: String,
    pub signaling_url: String,
    /// The agent to take the drive from while this device does not hold it.
    /// Without this an unknown drive is refused.
    pub expected_peer: Option<String>,
    /// The invite that `expected_peer` made. Its device gives this agent access
    /// for it. Unused once the drive is here, except with `asks_to_edit`.
    pub invitation: Option<String>,
    /// Use the invitation, once, for a drive that is here and that this agent
    /// may only read. For when the person opens the invite, not for a room
    /// that is joined again: the owner may have taken the right back.
    pub asks_to_edit: bool,
}

impl std::fmt::Debug for PeerRoom {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "PeerRoom({})", self.drive)
    }
}

/// The statuses, by drive.
pub type Statuses = BTreeMap<String, DriveStatus>;

struct StatusMap(watch::Sender<Statuses>);

impl StatusMap {
    fn set(&self, status: DriveStatus) {
        self.0.send_if_modified(|all| {
            let changed = all.get(&status.drive) != Some(&status);
            if changed {
                all.insert(status.drive.clone(), status);
            }
            changed
        });
    }

    fn remove(&self, drive: &str) {
        self.0.send_if_modified(|all| all.remove(drive).is_some());
    }
}

enum Command {
    Rescan,
    Join(PeerRoom, Url),
    Leave(String),
}

/// Running peer sync. Dropping it ends the sync too, without waiting.
pub struct WebRtcSync {
    commands: mpsc::UnboundedSender<Command>,
    stop: std::sync::Mutex<Option<watch::Sender<()>>>,
    task: tokio::sync::Mutex<Option<JoinHandle<()>>>,
    statuses: watch::Receiver<Statuses>,
}

impl WebRtcSync {
    /// Starts syncing the drives of `db`'s agent with their peers. Follows a
    /// change of agent by itself. Needs a tokio runtime with I/O and time.
    /// Nothing is contacted before this.
    pub fn start(db: Db, options: Options) -> Self {
        let (commands, commands_rx) = mpsc::unbounded_channel();
        let (stop, stopped) = watch::channel(());
        let (statuses_tx, statuses) = watch::channel(Statuses::new());
        let service = Service {
            db,
            options,
            status: Arc::new(StatusMap(statuses_tx)),
            agent: None,
            rooms: HashMap::new(),
            joined: HashMap::new(),
        };
        Self {
            commands,
            stop: std::sync::Mutex::new(Some(stop)),
            task: tokio::sync::Mutex::new(Some(tokio::spawn(service.run(commands_rx, stopped)))),
            statuses,
        }
    }

    /// Leaves every room and closes every connection. When this returns
    /// nothing of it runs any more.
    pub async fn stop(&self) {
        self.stop.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(task) = self.task.lock().await.take() {
            let _ = task.await;
        }
    }

    /// Looks at the drives now, and retries whatever waits to be retried. For
    /// when the app comes to the front or the network is back.
    pub fn rescan(&self) {
        let _ = self.commands.send(Command::Rescan);
    }

    /// Meets the peers of a drive in this room instead of in the drive's own,
    /// until [`Self::leave`], [`Self::stop`] or another agent. Not stored.
    pub fn join(&self, room: PeerRoom) -> AtomicResult<()> {
        let drive = identity::peer_drive(&room.drive).ok_or("This drive cannot meet peers")?;
        let url = identity::acceptable_signaling_url(&room.signaling_url)
            .ok_or("Peer discovery requires a secure WebSocket address")?;
        if !identity::is_token(&room.room) {
            return Err("Invalid peer room".into());
        }
        let _ = self
            .commands
            .send(Command::Join(PeerRoom { drive, ..room }, url));
        Ok(())
    }

    /// Undoes [`Self::join`]; the drive goes back to its own room.
    pub fn leave(&self, drive: &str) {
        let drive = crate::identifiers::canonicalize_scheme(drive);
        let _ = self.commands.send(Command::Leave(drive));
    }

    /// How each drive with a room is doing now.
    pub fn statuses(&self) -> Statuses {
        self.statuses.borrow().clone()
    }

    /// Follows [`Self::statuses`].
    pub fn subscribe(&self) -> watch::Receiver<Statuses> {
        self.statuses.clone()
    }
}

/// What a room is made of. Another plan for the drive means another room.
#[derive(Clone, PartialEq)]
struct Plan {
    url: Url,
    room: String,
    expected_peer: Option<String>,
    invitation: Option<String>,
    asks_to_edit: bool,
}

struct OpenRoom {
    plan: Plan,
    /// Dropped to close the room.
    stop: watch::Sender<()>,
    task: JoinHandle<()>,
    retry_now: Arc<Notify>,
}

impl OpenRoom {
    async fn close(self) {
        drop(self.stop);
        let _ = self.task.await;
    }
}

struct Service {
    db: Db,
    options: Options,
    status: Arc<StatusMap>,
    agent: Option<String>,
    rooms: HashMap<String, OpenRoom>,
    /// Rooms joined by name, by drive.
    joined: HashMap<String, Plan>,
}

impl Service {
    async fn run(
        mut self,
        mut commands: mpsc::UnboundedReceiver<Command>,
        mut stop: watch::Receiver<()>,
    ) {
        let mut events = self.db.subscribe_events();
        let mut agent_check = tokio::time::interval(AGENT_CHECK);
        agent_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_scan = Instant::now();
        let mut next_scan = last_scan;
        loop {
            tokio::select! {
                _ = stop.changed() => break,
                Some(command) = commands.recv() => {
                    // First, so that a change of agent does not undo it.
                    self.check_agent().await;
                    match command {
                        Command::Join(room, url) => {
                            let plan = Plan {
                                url,
                                room: room.room,
                                expected_peer: room.expected_peer,
                                invitation: room.invitation,
                                asks_to_edit: room.asks_to_edit,
                            };
                            self.joined.insert(room.drive, plan);
                        }
                        Command::Leave(drive) => {
                            self.joined.remove(&drive);
                        }
                        Command::Rescan => {
                            for room in self.rooms.values() {
                                room.retry_now.notify_waiters();
                            }
                        }
                    }
                    next_scan = Instant::now();
                }
                event = events.recv() => {
                    if self.concerns_drives(event) {
                        next_scan = next_scan.min(last_scan + SCAN_SPACING);
                    }
                }
                _ = agent_check.tick() => {
                    if self.check_agent().await {
                        next_scan = Instant::now();
                    }
                }
                _ = tokio::time::sleep_until(next_scan) => {
                    self.scan().await;
                    last_scan = Instant::now();
                    next_scan = last_scan + self.options.rescan_every;
                }
            }
        }
        self.close_all().await;
    }

    async fn close_all(&mut self) {
        let closing = self.rooms.drain().map(|(_, room)| room.close());
        futures::future::join_all(closing).await;
    }

    /// Whether the agent changed. If so every room of the old one is closed.
    async fn check_agent(&mut self) -> bool {
        let agent = self.db.get_default_agent().ok();
        // Without its key an agent cannot prove itself to a peer.
        let agent = agent
            .filter(|agent| agent.private_key.is_some())
            .map(|agent| agent.subject.to_string());
        if agent == self.agent {
            return false;
        }
        self.close_all().await;
        self.joined.clear();
        self.agent = agent;
        true
    }

    /// Whether the event may change which drives there are, or where a drive
    /// meets its peers.
    fn concerns_drives(&self, event: Result<DbEvent, broadcast::error::RecvError>) -> bool {
        match event {
            Ok(DbEvent::Changed {
                subject, is_new, ..
            }) => {
                let subject = subject.pure_id();
                is_new
                    || self.rooms.contains_key(&subject)
                    || self.agent.as_ref() == Some(&subject)
                    || self.db.private_drive_subject().is_ok_and(|d| d == subject)
            }
            Ok(DbEvent::Destroyed { subject, .. }) => self.rooms.contains_key(&subject.pure_id()),
            Ok(DbEvent::QueryMembershipChanged { .. }) => false,
            Err(_) => true,
        }
    }

    /// Opens and closes rooms until they match the drives on this device.
    async fn scan(&mut self) {
        self.check_agent().await;
        let Some(agent) = self.agent.clone() else {
            return;
        };
        let wanted = self.wanted().await;
        let stale: Vec<String> = self
            .rooms
            .iter()
            .filter(|(drive, room)| {
                room.task.is_finished()
                    || !wanted
                        .iter()
                        .any(|(wanted, plan)| wanted == *drive && *plan == room.plan)
            })
            .map(|(drive, _)| drive.clone())
            .collect();
        let closing = stale
            .iter()
            .filter_map(|drive| self.rooms.remove(drive))
            .map(OpenRoom::close);
        futures::future::join_all(closing).await;

        for (drive, plan) in wanted {
            if self.rooms.contains_key(&drive) {
                continue;
            }
            let (stop, stopped) = watch::channel(());
            let retry_now = Arc::new(Notify::new());
            let mesh = Mesh {
                shared: Arc::new(Shared {
                    db: self.db.clone(),
                    drive: drive.clone(),
                    agent: agent.clone(),
                    expected_peer: plan.expected_peer.clone(),
                    invitation: plan.invitation.clone(),
                    asks_to_edit: plan.asks_to_edit,
                    asked: Default::default(),
                }),
                url: plan.url.clone(),
                room: plan.room.clone(),
                ice_servers: self.options.ice_servers.clone(),
                status: self.status.clone(),
                retry_now: retry_now.clone(),
            };
            let room = OpenRoom {
                plan,
                stop,
                task: tokio::spawn(mesh.run(stopped)),
                retry_now,
            };
            self.rooms.insert(drive, room);
        }
    }

    /// The rooms to be in, most important first and no more than allowed.
    async fn wanted(&self) -> Vec<(String, Plan)> {
        let mut wanted: Vec<(String, Plan)> = self
            .joined
            .iter()
            .map(|(drive, plan)| (drive.clone(), plan.clone()))
            .collect();
        let mut seen: HashSet<String> = self.joined.keys().cloned().collect();
        let mut drives: Vec<String> = match self.db.list_drives().await {
            Ok(drives) => drives
                .iter()
                .filter_map(|drive| identity::peer_drive(&drive.subject))
                .filter(|drive| seen.insert(drive.clone()))
                .collect(),
            Err(e) => {
                tracing::warn!("[webrtc] could not list the drives: {e}");
                // Keep what is open rather than drop it over a read error.
                let open = self.rooms.iter();
                return open.map(|(d, r)| (d.clone(), r.plan.clone())).collect();
            }
        };
        let canonical = |drive: String| crate::identifiers::canonicalize_scheme(&drive);
        let active = self.db.get_active_drive().map(canonical);
        let private = self.db.private_drive_subject().ok().map(canonical);
        // Listed only once it is here, and this is how it gets here.
        let missing = private.as_deref().and_then(identity::peer_drive);
        drives.extend(missing.filter(|drive| seen.insert(drive.clone())));
        drives.sort_by_cached_key(|drive| {
            if active.as_ref() == Some(drive) {
                return 0;
            }
            if private.as_ref() == Some(drive) {
                return 1;
            }
            let open = self.rooms.contains_key(drive);
            match (holds(&self.db, drive), open) {
                (true, true) => 2,
                (true, false) => 3,
                (false, true) => 4,
                (false, false) => 5,
            }
        });
        for drive in drives {
            if let Some(plan) = self.automatic(&drive) {
                wanted.push((drive, plan));
            }
        }
        if wanted.len() > self.options.max_rooms {
            tracing::info!(
                "[webrtc] {} drives could meet peers, only the first {} do",
                wanted.len(),
                self.options.max_rooms
            );
            wanted.truncate(self.options.max_rooms);
        }
        wanted
    }

    /// The drive's own room, or `None` when it needs or has none.
    fn automatic(&self, drive: &str) -> Option<Plan> {
        if self
            .options
            .skip_drive
            .as_ref()
            .is_some_and(|skip| skip(drive))
        {
            return None;
        }
        let resource = self.db.get_resource_shallow(&Subject::from(drive)).ok();
        let named = resource
            .as_ref()
            .and_then(|drive| drive.get(urls::SIGNALING_URL).ok())
            .map(|v| v.to_string());
        let chosen = self.options.signaling_url.as_deref();
        let url = named
            .as_deref()
            .and_then(identity::acceptable_signaling_url)
            .or_else(|| identity::signaling_url(chosen, self.options.portal.as_deref()))?;
        Some(Plan {
            url,
            room: identity::automatic_room(drive),
            // A drive that is only listed here may come from this agent's own
            // devices, never from whoever happens to be in the room. Unused
            // once the drive is here, and set then too: a plan that changed
            // would close the room halfway the first copy.
            expected_peer: self.agent.clone(),
            invitation: None,
            asks_to_edit: false,
        })
    }
}
