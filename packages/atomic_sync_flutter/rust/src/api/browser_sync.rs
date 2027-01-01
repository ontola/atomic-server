//! Direct sync with web browsers over WebRTC (`atomic_lib::sync::webrtc`), per
//! store file. Off until [`AtomicStore::start_browser_sync`].
//!
//! Native only: a browser has its own WebRTC, and there starting fails.

use super::error::AtomicError;
use super::resources::AtomicStore;
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;

/// A STUN or TURN server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserSyncIceServer {
    pub urls: Vec<String>,
    /// Empty for STUN.
    pub username: String,
    pub credential: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserSyncOptions {
    /// The site whose `/webrtc-signal` introduces devices to each other, for
    /// drives that name no signalling service themselves: `https://…`, or
    /// `http://` on this machine. Or that service itself: `wss://…`.
    pub portal: String,
    /// Most drives to find devices for at the same time (default 24).
    pub max_drives: Option<u32>,
    /// STUN and TURN servers to use instead of those the portal names.
    pub ice_servers: Option<Vec<BrowserSyncIceServer>>,
}

/// How browser sync is doing for one drive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserSyncStatus {
    pub drive: String,
    /// Other devices can find this one.
    pub discoverable: bool,
    /// Devices connected now. The tabs of one browser are one device.
    pub connected: u32,
    /// How many of those are only reached through a relay (TURN).
    pub relayed: u32,
    /// Why the last attempt failed; null once one succeeded.
    pub last_error: Option<String>,
}

impl AtomicStore {
    /// Start syncing this store's drives directly with browsers, and with
    /// other apps that do the same. From now on `options.portal` is told a hash
    /// of each drive and this device's network address. Follows a change of
    /// agent by itself. Already running with these options: looks again now.
    pub async fn start_browser_sync(&self, options: BrowserSyncOptions) -> Result<(), AtomicError> {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = options;
            Err(AtomicError::invalid("Browser sync needs the native build"))
        }
        #[cfg(not(target_arch = "wasm32"))]
        native::start(&self.db, options).await
    }

    /// Close every connection of browser sync. When this returns nothing of it
    /// runs any more.
    pub async fn stop_browser_sync(&self) {
        #[cfg(not(target_arch = "wasm32"))]
        native::stop(&self.db).await
    }

    /// Look at the drives now, and retry what waits to be retried: the network
    /// is back, say.
    #[frb(sync)]
    pub fn rescan_browser_sync(&self) {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(sync) = native::running(&self.db) {
            sync.rescan();
        }
    }

    /// One status per drive that has a room, none while stopped.
    #[frb(sync)]
    pub fn browser_sync_statuses(&self) -> Vec<BrowserSyncStatus> {
        #[cfg(target_arch = "wasm32")]
        return Vec::new();
        #[cfg(not(target_arch = "wasm32"))]
        native::statuses(&self.db)
    }

    /// [`Self::browser_sync_statuses`] now and after every change, also
    /// across a stop and a start.
    pub async fn watch_browser_sync(&self, sink: StreamSink<Vec<BrowserSyncStatus>>) {
        #[cfg(target_arch = "wasm32")]
        let _ = sink;
        #[cfg(not(target_arch = "wasm32"))]
        tokio::spawn(native::watch(self.db.clone(), move |now| sink.add(now).is_ok()));
    }
}

/// A drive of this store got another server or none, which decides whether it
/// is synced with browsers directly. No event tells.
pub(crate) fn server_changed(db: &atomic_lib::Db) {
    #[cfg(target_arch = "wasm32")]
    let _ = db;
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(sync) = native::running(db) {
        sync.rescan();
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use native::{devices_without_id, get_invited_drive, linked_devices, linked_drives, linked_to};

#[cfg(not(target_arch = "wasm32"))]
mod native {
    use super::super::node::other;
    use super::*;
    use crate::api::simple::{peer_search, peers::store_key, sync::same_drive};
    use atomic_lib::sync::outbox::Outbox;
    use atomic_lib::invite_token::InviteToken;
    use atomic_lib::sync::webrtc::{
        automatic_room, holds, may_write, signaling_url, DriveStatus, IceServer, Options, PeerRoom, WebRtcSync,
    };
    use atomic_lib::{Db, Storelike};
    use std::collections::HashMap;
    use std::sync::{Arc, LazyLock};
    use std::time::{Duration, Instant};
    use tokio::sync::watch;

    type Running = HashMap<usize, (BrowserSyncOptions, Arc<WebRtcSync>)>;

    /// By store file, like everything else that handles on one file share.
    static RUNNING: LazyLock<watch::Sender<Running>> = LazyLock::new(Default::default);

    /// A start waits for the stop before it: two at once would meet each other.
    static CHANGING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    pub(super) fn running(db: &Db) -> Option<Arc<WebRtcSync>> {
        let running = RUNNING.borrow();
        running.get(&store_key(db)).map(|(_, sync)| sync.clone())
    }

    /// The portal and the signalling service of `options`: one of the two.
    fn meeting_place(options: &BrowserSyncOptions) -> (Option<String>, Option<String>) {
        let address = Some(options.portal.clone());
        match options.portal.starts_with("ws") {
            true => (None, address),
            false => (address, None),
        }
    }

    /// How long nobody may be connected before the inviter counts as offline.
    const FIND: Duration = Duration::from_secs(30);
    /// How long the first copy may take in all.
    const COPY: Duration = Duration::from_secs(180);

    /// Get the drive of a checked peer invite from the device of the person who
    /// made it. Returns once the drive is here; the rest of it follows, now and
    /// after a restart, like that of any drive on the person's list. Nothing is
    /// kept when it fails: the link can be opened again. The invite may also be
    /// one to edit a drive that is here already, but only to read: then that
    /// person's device is asked for the right, and this waits for it.
    pub(crate) async fn get_invited_drive(db: &Db, invite: &InviteToken) -> Result<(), AtomicError> {
        let drive = invite.target.to_string();
        let agent = db.get_default_agent().map_err(other)?.subject;
        let held = holds(db, &drive);
        let asks_to_edit =
            held && invite.write && invite.signer != agent && !may_write(db, &drive).await;
        if held && !asks_to_edit {
            return Ok(());
        }
        let room = PeerRoom {
            room: automatic_room(&drive),
            signaling_url: String::new(),
            expected_peer: Some(invite.signer.to_string()),
            invitation: Some(invite.encode().map_err(other)?),
            asks_to_edit,
            drive: drive.clone(),
        };
        let began = Instant::now();
        let mut alone_since = began;
        let mut joined: Option<Arc<WebRtcSync>> = None;
        while !holds(db, &drive) || (asks_to_edit && !may_write(db, &drive).await) {
            if db.get_default_agent().map(|now| now.subject).ok().as_ref() != Some(&agent) {
                return Err(AtomicError::invalid("Another account is signed in now"));
            }
            // An app stops the sync in the background and starts another later.
            let now = RUNNING.borrow().get(&store_key(db)).cloned();
            if let Some((options, sync)) = now {
                if !joined.as_ref().is_some_and(|earlier| Arc::ptr_eq(earlier, &sync)) {
                    let (portal, service) = meeting_place(&options);
                    let url = signaling_url(service.as_deref(), portal.as_deref());
                    let signaling_url = url.map(String::from).unwrap_or_default();
                    sync.join(PeerRoom { signaling_url, ..room.clone() }).map_err(other)?;
                    joined = Some(sync);
                }
            } else if joined.is_none() {
                return Err(AtomicError::invalid(
                    "This app cannot open this invite. Open the link in a browser.",
                ));
            }
            // Whoever is connected may not be the one who can give the right.
            if linked_to(db, &drive) > 0 && !asks_to_edit {
                alone_since = Instant::now();
            }
            if alone_since.elapsed() > FIND || began.elapsed() > COPY {
                let all = statuses(db);
                let status = all.iter().find(|s| same_drive(&s.drive, &drive));
                let why = match status {
                    Some(s) if s.discoverable && s.connected == 0 && s.last_error.is_none() => {
                        atomic_lib::sync::invite::OFFLINE
                    }
                    Some(s) if s.discoverable && asks_to_edit => NO_RIGHT_YET,
                    Some(s) if s.discoverable => NOT_ARRIVED,
                    _ => NO_CONNECTION,
                };
                if let Some(sync) = joined {
                    sync.leave(&drive);
                }
                return Err(AtomicError::invalid(why));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        // Used, so it is not kept: the drive meets its devices as before.
        if let Some(sync) = joined.filter(|_| asks_to_edit) {
            sync.leave(&drive);
        }
        Ok(())
    }

    pub(super) const NOT_ARRIVED: &str = "The drive did not arrive. Check that the person who \
        invited you has the app open, or ask them for a new invite.";
    pub(super) const NO_RIGHT_YET: &str = "You can still only read this drive. Check that the \
        person who invited you has the app open, or ask them for a new invite.";
    pub(super) const NO_CONNECTION: &str =
        "Couldn’t connect. Check your internet connection and try again.";

    pub(super) async fn start(db: &Db, options: BrowserSyncOptions) -> Result<(), AtomicError> {
        let (portal, service) = meeting_place(&options);
        if signaling_url(service.as_deref(), portal.as_deref()).is_none() {
            return Err(AtomicError::invalid(format!(
                "Browser sync needs an https:// or wss:// address, not {:?}",
                options.portal
            )));
        }
        let _changing = CHANGING.lock().await;
        let same = |(earlier, _): &(BrowserSyncOptions, _)| *earlier == options;
        if RUNNING.borrow().get(&store_key(db)).is_some_and(same) {
            if let Some(sync) = running(db) {
                sync.rescan();
            }
            return Ok(());
        }
        end(db).await;
        let account = db.clone();
        let mut started = Options {
            // Its server brings it to every device already.
            skip_drive: Some(Arc::new(move |drive| {
                matches!(Outbox::drive_server(&account, drive), Ok(Some(_)))
            })),
            portal,
            signaling_url: service,
            ice_servers: options.ice_servers.clone().map(|servers| {
                let server = |s: BrowserSyncIceServer| IceServer {
                    urls: s.urls,
                    username: s.username,
                    credential: s.credential,
                };
                servers.into_iter().map(server).collect()
            }),
            ..Default::default()
        };
        if let Some(max) = options.max_drives {
            started.max_rooms = max as usize;
        }
        // The private drive may arrive this way, and drives wait for it.
        peer_search::watch_private_drive(db.clone());
        let sync = Arc::new(WebRtcSync::start(db.clone(), started));
        RUNNING.send_modify(|all| {
            all.insert(store_key(db), (options, sync));
        });
        Ok(())
    }

    pub(super) async fn stop(db: &Db) {
        let _changing = CHANGING.lock().await;
        end(db).await;
    }

    async fn end(db: &Db) {
        let Some(sync) = running(db) else { return };
        RUNNING.send_modify(|all| {
            all.remove(&store_key(db));
        });
        sync.stop().await;
    }

    pub(super) fn statuses(db: &Db) -> Vec<BrowserSyncStatus> {
        let Some(sync) = running(db) else {
            return Vec::new();
        };
        let status = |s: DriveStatus| BrowserSyncStatus {
            drive: s.drive,
            discoverable: s.discoverable,
            connected: s.connected as u32,
            relayed: s.relayed as u32,
            last_error: s.last_error,
        };
        sync.statuses().into_values().map(status).collect()
    }

    /// Calls `tell` until it says that nobody listens any more.
    pub(super) async fn watch(db: Arc<Db>, tell: impl Fn(Vec<BrowserSyncStatus>) -> bool) {
        let mut started = RUNNING.subscribe();
        loop {
            started.mark_unchanged();
            let mut changes = running(&db).map(|sync| sync.subscribe());
            loop {
                if let Some(changes) = &mut changes {
                    changes.mark_unchanged();
                }
                if !tell(statuses(&db)) {
                    return;
                }
                let changed = async {
                    let news = match &mut changes {
                        Some(changes) => changes.changed().await.is_ok(),
                        None => false,
                    };
                    if !news {
                        // Not running, or it ended: only a start is news.
                        std::future::pending::<()>().await;
                    }
                };
                tokio::select! {
                    _ = changed => {}
                    _ = started.changed() => break,
                }
            }
        }
    }

    /// The drives of `db` that a device is connected for.
    pub(crate) fn linked_drives(db: &Db) -> Vec<String> {
        let linked = statuses(db).into_iter().filter(|s| s.connected > 0);
        linked.map(|s| s.drive).collect()
    }

    /// How many devices are connected for `drive`.
    pub(crate) fn linked_to(db: &Db, drive: &str) -> usize {
        let all = statuses(db);
        let this = all.iter().find(|s| same_drive(&s.drive, drive));
        this.map_or(0, |s| s.connected as usize)
    }

    /// How many devices are connected, at least: who is in the room of one
    /// drive may be in that of another too, and does not say so.
    pub(crate) fn linked_devices() -> usize {
        let running = RUNNING.borrow();
        let statuses = running.values().flat_map(|(_, sync)| sync.statuses().into_values());
        statuses.map(|s| s.connected).max().unwrap_or(0)
    }

    /// The connected devices that cannot all be Iroh peers as well, as rows of
    /// a node id and a name, which are both unknown.
    pub(crate) fn devices_without_id() -> impl Iterator<Item = (String, Option<String>)> {
        let others = linked_devices().saturating_sub(atomic_lib::sync::peer::live_peer_count());
        std::iter::repeat_n((String::new(), None), others)
    }
}

#[cfg(test)]
#[path = "browser_sync_tests.rs"]
mod tests;
