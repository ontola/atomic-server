//! What a third-party app needs around a store, per handle: devices (peers),
//! drives, the signed-in agent and sharing. The same logic the atomic.place
//! app runs on the default store (`simple/*`), but on the [`AtomicStore`] it is
//! called on, so a node from `AtomicStore::open` can use it.
//!
//! Peers are the exception to "per handle": Iroh is one endpoint per process.
//! The first handle that calls [`AtomicStore::start_peer`] is the store the
//! peer serves; every other handle is refused (see `simple::peers`).

use super::error::AtomicError;
use super::resources::AtomicStore;
use super::simple::{peers::start_peer_for, sync};
use atomic_lib::{urls, Storelike};
use flutter_rust_bridge::frb;

/// A device this store has paired with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnownPeerInfo {
    /// The Iroh node id (64 hex characters).
    pub node_id: String,
    /// The name the person gave it, or the device announced; may be empty.
    pub name: String,
    /// Unix milliseconds of the last successful sync, if there was one.
    pub last_synced: Option<i64>,
    /// Resources the last sync sent to / received from it.
    pub last_sent: Option<u32>,
    pub last_received: Option<u32>,
}

/// A device connected right now that is not paired.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LivePeerInfo {
    pub node_id: String,
    /// What it announced, empty when nothing.
    pub name: String,
}

/// What one sync with one device did.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct PeerSyncOutcome {
    /// Resources received.
    pub imported: u32,
    /// Resources sent.
    pub pushed: u32,
    /// Both sides already had everything.
    pub in_sync: bool,
    /// The name the device announced.
    pub peer_name: Option<String>,
}

/// What syncing with all known and connected devices did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeersSyncOutcome {
    /// Resources received, over all devices.
    pub imported: u32,
    /// Devices that answered.
    pub answered: u32,
    /// One line per device that did not: `<short id>: <why>`.
    pub failures: Vec<String>,
}

/// A drive of the signed-in agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriveSummary {
    pub subject: String,
    pub name: String,
    /// The drive's own icon, when it has one.
    pub emoji: Option<String>,
    /// A server refused this agent the drive.
    pub unreadable: bool,
    /// The drive this handle works in.
    pub active: bool,
}

/// What opening an invite did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcceptedInvite {
    /// The drive (or resource) the invite was for.
    pub drive: String,
    /// The invite let this agent edit it, not only read.
    pub write: bool,
    /// Resources received by the first sync from the inviter's device.
    pub imported: u32,
    /// The first sync did not finish; the drive fills in on the next sync.
    pub sync_pending: bool,
}

/// The profile of the signed-in agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileInfo {
    pub subject: String,
    pub name: String,
    pub description: String,
    pub emoji: Option<String>,
    pub image_url: Option<String>,
}

pub(super) fn other(e: impl ToString) -> AtomicError {
    AtomicError {
        kind: super::error::ErrorKind::Other,
        message: e.to_string(),
    }
}

impl AtomicStore {
    // ── Peers ──

    /// Start the Iroh peer (once per process) and return this device's node
    /// id. The peer serves this handle's store when it is the first to start
    /// one; later handles on other stores get an `Other` error. Search for the
    /// account's other devices starts with it.
    pub async fn start_peer(&self) -> Result<String, AtomicError> {
        start_peer_for(self.db.clone()).await.map_err(AtomicError::network)
    }

    /// The paired devices.
    #[frb(sync)]
    pub fn known_peers(&self) -> Vec<KnownPeerInfo> {
        atomic_lib::sync::peer::get_known_peers(&self.db)
            .into_iter()
            .map(|p| KnownPeerInfo {
                node_id: p.node_id,
                name: p.name,
                last_synced: p.last_synced,
                last_sent: p.last_sent,
                last_received: p.last_received,
            })
            .collect()
    }

    /// Remember a paired device. A non-empty `name` renames a known one.
    #[frb(sync)]
    pub fn add_known_peer(&self, node_id: String, name: String) {
        atomic_lib::sync::peer::add_known_peer(&self.db, &node_id, &name);
    }

    /// The person pairs with this device themselves (a code they scanned or
    /// entered): if it came in through an invite for this handle's drive, it
    /// counts from now on as a device they chose. Not for a rename or a sync.
    #[frb(sync)]
    pub fn choose_peer(&self, node_id: String) {
        if let Some(drive) = self.drive() {
            atomic_lib::sync::peer::choose_peer(&self.db, &node_id, &drive);
        }
    }

    /// Forget a paired device.
    #[frb(sync)]
    pub fn remove_known_peer(&self, node_id: String) {
        atomic_lib::sync::peer::remove_known_peer(&self.db, &node_id);
    }

    /// Devices connected right now that are not paired.
    #[frb(sync)]
    pub fn live_unpaired_peers(&self) -> Vec<LivePeerInfo> {
        atomic_lib::sync::peer::live_unsaved_peers(&self.db)
            .into_iter()
            .map(|(node_id, name)| LivePeerInfo {
                node_id,
                name: name.unwrap_or_default(),
            })
            .collect()
    }

    /// The name this device shows other devices.
    #[frb(sync)]
    pub fn device_name(&self) -> String {
        atomic_lib::sync::peer::get_device_name(&self.db)
    }

    /// Change the name this device shows other devices.
    #[frb(sync)]
    pub fn set_device_name(&self, name: String) {
        atomic_lib::sync::peer::set_device_name(&self.db, &name);
    }

    /// Sync this handle's drive with one device, in both directions.
    pub async fn sync_with_peer(&self, node_id: String) -> Result<PeerSyncOutcome, AtomicError> {
        let drive = self.drive().ok_or_else(|| AtomicError::invalid("No drive to sync"))?;
        if atomic_lib::sync::peer::endpoint().is_none() {
            return Err(AtomicError::invalid("Peer not started. Call start_peer first."));
        }
        sync::sync_one(&self.db, &drive, &node_id).await.map_err(AtomicError::network)
    }

    /// Sync this handle's drive with its paired and connected replicas.
    /// Each attempt is bounded in time. Starts the peer when needed.
    pub async fn sync_with_peers(&self) -> Result<PeersSyncOutcome, AtomicError> {
        let drive = self.drive().ok_or_else(|| AtomicError::invalid("No drive to sync"))?;
        self.start_peer().await?;
        atomic_lib::sync::dial_gate::reset_unreachable_peers();
        let ids = sync::live_and_paired_ids(&self.db, &drive);
        Ok(sync::sync_peers(&self.db, &drive, &ids).await)
    }

    // ── Drives ──

    /// The agent's drives in the order a drive list shows them: the one in
    /// use, the most recently used, the rest by name. Without those taken off
    /// the list.
    pub async fn list_drives_info(&self) -> Result<Vec<DriveSummary>, AtomicError> {
        let drives = atomic_lib::host::lists::list_shown_drives(&self.db, &self.recents)
            .await
            .map_err(other)?;
        let current = self.drive();
        let mut rows = Vec::with_capacity(drives.len());
        for d in drives {
            let mut emoji = None;
            if let Some(resource) =
                atomic_lib::host::rows::row_resource(&self.db, &d.subject.as_str().into()).await
            {
                let row = atomic_lib::host::rows::with_icon(
                    &self.db,
                    serde_json::json!({}),
                    &resource,
                );
                emoji = row["emoji"].as_str().map(str::to_string);
            }
            rows.push(DriveSummary {
                unreadable: self.sync.is_drive_denied(&self.db, &d.subject),
                active: current.as_deref() == Some(d.subject.as_str()),
                subject: d.subject,
                name: d.name,
                emoji,
            });
        }
        Ok(rows)
    }

    /// Work in `drive` from now on, and remember it: the next
    /// [`AtomicStore::open`] of this file starts there.
    pub fn switch_drive(&self, drive: String) -> Result<(), AtomicError> {
        self.db.set_active_drive(&drive).map_err(other)?;
        self.set_drive(drive);
        Ok(())
    }

    // ── Identity ──

    /// Stop signing: the agent is forgotten by this handle and no drive is open
    /// (the data stays in the store; keep the secret to sign in again). Closes
    /// the server session.
    pub async fn sign_out(&self) {
        self.forget_agent();
    }

    /// The profile of the signing agent: what the store holds, else what the
    /// connected server has.
    pub async fn profile(&self) -> Result<ProfileInfo, AtomicError> {
        let json = atomic_lib::host::own_profile::own_profile(&self.db, &self.profiles)
            .await
            .map_err(other)?;
        let text = |key: &str| json[key].as_str().map(str::to_string);
        Ok(ProfileInfo {
            subject: text("subject").unwrap_or_default(),
            name: text("name").unwrap_or_default(),
            description: text("description").unwrap_or_default(),
            emoji: text("emoji"),
            image_url: text("imageUrl"),
        })
    }

    /// Save the signing agent's name and description (empty removes the
    /// description) as a signed commit, synced like any edit.
    pub async fn set_profile(&self, name: String, description: String) -> Result<(), AtomicError> {
        atomic_lib::host::own_profile::set_own_profile(
            &self.node(),
            self.pusher().as_ref(),
            &name,
            &description,
            None,
        )
        .await
        .map_err(other)
    }

    // ── Sharing ──

    /// A signed invite for `target` (a drive or any resource): whoever opens
    /// the link `<server>/app/invite?token=<token>` and accepts gets read, or
    /// with `write` read and write, access. Stateless, like `generateInviteToken`
    /// of `@tomic/lib` (nothing is stored here); the server that hosts `target`
    /// checks the signature and that this agent may share it.
    ///
    /// `expires_at` is Unix milliseconds (default: 30 days from now);
    /// `max_usages` limits how many agents may accept (default: unlimited).
    #[frb(sync)]
    pub fn create_invite_token(
        &self,
        target: String,
        write: bool,
        expires_at: Option<i64>,
        max_usages: Option<i64>,
        server_origin: Option<String>,
    ) -> Result<String, AtomicError> {
        if matches!(max_usages, Some(n) if n < 1) {
            return Err(AtomicError::invalid(
                "The usage limit of an invite must be a whole number of at least 1.",
            ));
        }
        let agent = self.db.get_default_agent().map_err(other)?;
        let expires = expires_at
            .unwrap_or_else(|| atomic_lib::utils::now() + 30 * 24 * 60 * 60 * 1000);
        atomic_lib::invite_token::InviteToken::new_for_server(
            target,
            write,
            expires,
            &agent,
            max_usages,
            server_origin.as_deref(),
        )
        .and_then(|token| {
            if max_usages.is_some() && token.redemption_origin()?.is_none() {
                return Err("Choose the issuing server for a limited-use invitation.".into());
            }
            token.encode()
        })
        .map_err(other)
    }

    /// Open an invite that needs no server. `token` is the token of a link
    /// made by `create_invite_token`. The device that made it is found through
    /// the target drive's pkarr record (the Iroh node ids of the devices that
    /// hold it), dialled, and asked to grant this agent the right; it does so
    /// only for a token it signed itself and may still share. Then the drive is
    /// synced from that device. Errors are sentences for the person.
    pub async fn accept_invite(&self, token: String) -> Result<AcceptedInvite, AtomicError> {
        self.accept_invite_via(token, vec![]).await
    }

    /// [`Self::accept_invite`], trying `nodes` first: Iroh node ids of the
    /// inviter's devices, as an invite link can carry them (`&node=`). Such an
    /// invite also works when the inviter's device never announced the drive,
    /// or the directory cannot be reached.
    ///
    /// An invite that meets over WebRTC, as browsers and the app make for a
    /// drive without a server, goes through browser sync, which must be on.
    /// Such an invite fails after about half a minute without the inviter.
    pub async fn accept_invite_via(
        &self,
        token: String,
        nodes: Vec<String>,
    ) -> Result<AcceptedInvite, AtomicError> {
        use atomic_lib::sync::invite;
        let parsed = atomic_lib::invite_token::InviteToken::decode(token.trim())
            .map_err(|_| AtomicError::invalid("This is not a valid invite. Check the link and try again."))?;
        parsed
            .check_expiry(atomic_lib::utils::now())
            .map_err(|_| AtomicError::invalid(invite::EXPIRED))?;
        let target = parsed.target.to_string();

        parsed
            .verify_signature(
                parsed
                    .signer_public_key()
                    .ok_or_else(|| AtomicError::invalid("This invite has no verifiable issuer."))?,
            )
            .map_err(|_| AtomicError::invalid("Invalid invitation signature."))?;
        if let Some(authority) = parsed.redemption_origin().map_err(other)? {
            let configured = self.sync.origin().ok_or_else(|| {
                AtomicError::invalid(format!("Connect to {authority} to open this invitation."))
            })?;
            let agent = self.db.get_default_agent().map_err(other)?;
            // This is the only authority for this token. A refusal is final.
            atomic_lib::client::helpers::accept_invite_at_server(&configured, token.trim(), &agent)
                .await
                .map_err(other)?;
            let sync_pending = self.sync.origin().as_deref() != Some(&configured)
                || self.sync.follow_drive(&self.db, &target).await.is_err();
            let is_drive = self
                .db
                .get_resource_shallow(&target.as_str().into())
                .ok()
                .and_then(|r| r.get(atomic_lib::urls::IS_A).ok()?.to_subjects(None).ok())
                .is_some_and(|classes| classes.iter().any(|c| c == atomic_lib::urls::DRIVE));
            let _ = self.list_shared(&target).await;
            if is_drive {
                let _ = self.db.list_drive_in_home(&target).await;
                let _ = self.switch_drive(target.clone());
            }
            return Ok(AcceptedInvite {
                drive: target,
                write: parsed.write,
                imported: 0,
                sync_pending,
            });
        }
        parsed.check_peer_redemption().map_err(other)?;
        #[cfg(not(target_arch = "wasm32"))]
        if parsed.transport.as_deref() == Some("webrtc") {
            super::browser_sync::get_invited_drive(&self.db, &parsed).await?;
            self.db.list_drive_in_home(&target).await.map_err(other)?;
            let me = self.db.get_default_agent().map_err(other)?;
            if me.subject != parsed.signer {
                let _ = self.list_shared(&target).await;
            }
            self.switch_drive(target.clone())?;
            // The person may already have more rights than this link gives.
            // Asked without the store's default agent: that is the person
            // here, and it has root access to every drive.
            let agent = atomic_lib::agents::ForAgent::from(me);
            let drive = self.db.get_resource(&target.as_str().into()).await.map_err(other)?;
            let plain = self.db.with_own_agent(None);
            let write = parsed.write
                || atomic_lib::hierarchy::check_write(&plain, &drive, &agent)
                    .await
                    .is_ok();
            return Ok(AcceptedInvite {
                drive: target,
                write,
                imported: 1,
                sync_pending: false,
            });
        }
        let mine = self.start_peer().await?;
        let endpoint = atomic_lib::sync::peer::endpoint()
            .ok_or_else(|| AtomicError::network("Peer not started."))?;

        // Devices that hold the drive: the ones the link names, the ones that
        // announced it, and the ones this device already syncs it with.
        let mut nodes: Vec<String> = nodes
            .iter()
            .map(|id| atomic_lib::sync::peer::normalize_node_id(id))
            .filter(|id| !id.is_empty() && *id != mine)
            .collect();
        // With a device to try, a slow directory must not hold the invite up.
        let wait = match nodes.is_empty() {
            true => super::simple::PKARR_RESOLVE_TIMEOUT,
            false => std::time::Duration::from_secs(5),
        };
        let lookup = super::simple::directory::resolve_record(
            &target,
            super::simple::directory::DEFAULT_TTL,
            true,
        );
        let announced = match tokio::time::timeout(wait, lookup).await {
            Ok(Ok(record)) => super::simple::directory::others(&record, Some(&mine)),
            _ => Vec::new(),
        };
        for id in announced
            .into_iter()
            .chain(sync::live_and_paired_ids(&self.db, &target))
        {
            if !nodes.contains(&id) {
                nodes.push(id);
            }
        }

        let (granted, node_id) =
            invite::redeem_at_any(&endpoint, &self.db, &nodes, token.trim())
                .await
                .map_err(|e| AtomicError::network(e.message))?;

        // The drive is ours now: keep it in the list and work in it.
        atomic_lib::sync::peer::add_known_peer_for_drive(&self.db, &node_id, "", &granted.drive);
        let _ = self.db.list_drive_in_home(&granted.drive).await;
        let (imported, sync_pending) = match atomic_lib::sync::peer::sync_drive_with_peer_outcome(
            &node_id,
            &granted.drive,
            &self.db,
        )
        .await
        {
            Ok(outcome) => {
                let _ = self.list_shared(&granted.drive).await;
                (outcome.count as u32, false)
            }
            Err(e) => {
                tracing::warn!("first sync after an invite failed: {e}");
                (0, true)
            }
        };
        self.switch_drive(granted.drive.clone())?;
        Ok(AcceptedInvite {
            drive: granted.drive,
            write: granted.write,
            imported,
            sync_pending,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::simple::peers::{is_peer_store, peer_serves};

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "atomic-bridge-node-{name}-{}-{}",
            std::process::id(),
            crate::api::simple::state::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn open_with_agent(name: &str) -> (AtomicStore, std::path::PathBuf) {
        let dir = temp_dir(name);
        let store = AtomicStore::open(dir.to_string_lossy().into_owned(), None, None, None)
            .await
            .unwrap();
        store.setup(name.into()).await.unwrap();
        (store, dir)
    }

    #[tokio::test]
    async fn known_peers_are_per_store_and_can_be_renamed_and_removed() {
        let (a, dir_a) = open_with_agent("alice").await;
        let (b, dir_b) = open_with_agent("bob").await;
        let id = "ab".repeat(32);
        a.add_known_peer(id.clone(), "Laptop".into());
        assert_eq!(a.known_peers().len(), 1);
        assert_eq!(a.known_peers()[0].name, "Laptop");
        assert_eq!(a.known_peers()[0].last_synced, None);
        assert!(b.known_peers().is_empty(), "another store has its own list");
        let drive = a.drive().unwrap();
        // A pairing that does not say which drives is unknown, so it is tried.
        assert!(sync::live_and_paired_ids(&a.db, &drive).contains(&id));
        atomic_lib::sync::peer::add_known_peer_for_drive(&a.db, &id, "", &drive);
        assert!(sync::live_and_paired_ids(&a.db, &drive).contains(&id));
        assert!(!sync::live_and_paired_ids(&b.db, &drive).contains(&id));
        a.add_known_peer(id.clone(), "Desk".into());
        assert_eq!(a.known_peers().len(), 1);
        assert_eq!(a.known_peers()[0].name, "Desk");
        a.add_known_peer(id.clone(), String::new());
        assert_eq!(a.known_peers()[0].name, "Desk", "an empty name keeps the old one");
        a.remove_known_peer(id);
        assert!(a.known_peers().is_empty());
        a.set_device_name("Kitchen tablet".into());
        assert_eq!(a.device_name(), "Kitchen tablet");
        std::fs::remove_dir_all(dir_a).ok();
        std::fs::remove_dir_all(dir_b).ok();
    }

    /// Only [`AtomicStore::choose_peer`] does this: a rename and a sync go
    /// through the calls that must leave it.
    #[tokio::test]
    async fn choosing_a_device_ends_what_it_had_through_an_invite() {
        let (store, dir) = open_with_agent("invited-peer").await;
        let id = "d1".repeat(32);
        let drive = store.drive().unwrap();
        let known = serde_json::json!([
            { "node_id": id, "name": "", "drives": [drive], "invited_to": [drive] }
        ]);
        store
            .db
            .kv
            .insert(
                atomic_lib::db::trees::Tree::PluginMeta,
                b"_iroh_known_peers_v2",
                &serde_json::to_vec(&known).unwrap(),
            )
            .unwrap();
        let invited =
            || atomic_lib::sync::peer::get_known_peers(&store.db)[0].invited_to.clone();
        store.add_known_peer(id.clone(), "Renamed".into());
        assert_eq!(invited(), [drive]);
        store.choose_peer(id);
        assert!(invited().is_empty());
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn scoped_peer_candidates_preserve_all_replicas_and_exclude_other_drives() {
        use atomic_lib::sync::peer::add_known_peer_for_drive;

        let (store, dir) = open_with_agent("scoped-peers").await;
        let a = "atomic:scope-a";
        let b = "atomic:scope-b";
        let shared = "a1".repeat(32);
        let other_a = "a2".repeat(32);
        let only_b = "b1".repeat(32);
        let legacy = "c1".repeat(32);
        store.add_known_peer(legacy.clone(), "Legacy".into());
        add_known_peer_for_drive(&store.db, &shared, "", a);
        add_known_peer_for_drive(&store.db, &shared, "", b);
        add_known_peer_for_drive(&store.db, &other_a, "", "did:ad:scope-a");
        add_known_peer_for_drive(&store.db, &only_b, "", b);
        assert_eq!(
            sync::live_and_paired_ids(&store.db, a),
            [legacy.clone(), shared.clone(), other_a]
        );
        assert_eq!(
            sync::live_and_paired_ids(&store.db, b),
            [legacy.clone(), shared, only_b]
        );
        assert_eq!(
            sync::live_and_paired_ids(&store.db, "atomic:unknown"),
            [legacy]
        );
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn the_peer_serves_the_first_store_only() {
        assert!(peer_serves(None, 1).is_ok());
        assert!(peer_serves(Some(1), 1).is_ok());
        assert!(peer_serves(Some(1), 2).is_err());
    }

    /// A write on the store the peer serves reaches the other devices, also
    /// when that is an app's own store and not the default.
    #[test]
    fn writes_go_to_peers_from_the_store_the_peer_serves() {
        assert!(is_peer_store(Some(7), 7, false));
        assert!(!is_peer_store(Some(7), 8, true));
        assert!(is_peer_store(None, 8, true));
        assert!(!is_peer_store(None, 8, false));
    }

    #[tokio::test]
    async fn drives_list_with_names_and_switching_is_remembered() {
        let (store, dir) = open_with_agent("drives").await;
        let first = store.drive().unwrap();
        let second = store.new_drive("Second".into()).await.unwrap();
        assert_eq!(store.drive().as_deref(), Some(second.as_str()));

        let drives = store.list_drives_info().await.unwrap();
        let find = |s: &str| drives.iter().find(|d| d.subject == s).unwrap();
        assert_eq!(find(&second).name, "Second");
        assert!(find(&second).active);
        assert!(!find(&first).active);

        store.switch_drive(first.clone()).unwrap();
        assert_eq!(store.drive().as_deref(), Some(first.as_str()));
        let drives = store.list_drives_info().await.unwrap();
        assert!(drives.iter().find(|d| d.subject == first).unwrap().active);
        assert!(store.db.get_active_drive() == Some(first));
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn the_profile_is_saved_and_signing_out_forgets_the_agent() {
        let (store, dir) = open_with_agent("profile").await;
        store
            .set_profile("Pelican".into(), "Likes fish".into())
            .await
            .unwrap();
        let profile = store.profile().await.unwrap();
        assert_eq!(profile.name, "Pelican");
        assert_eq!(profile.description, "Likes fish");
        assert_eq!(Some(profile.subject), store.agent_subject());
        assert!(store.set_profile(" ".into(), String::new()).await.is_err());

        store.sign_out().await;
        assert_eq!(store.agent_subject(), None);
        std::fs::remove_dir_all(dir).ok();
    }

    /// Two people on one device: signing out leaves nothing open for the next
    /// one, and signing in again finds everything back. Nothing is shared.
    #[tokio::test]
    async fn accounts_on_one_device_stay_apart() {
        let dir = temp_dir("accounts");
        let open = |secret: Option<String>| {
            AtomicStore::open(dir.to_string_lossy().into_owned(), secret, None, None)
        };
        let store = open(None).await.unwrap();
        let alice = store.setup("Alice".into()).await.unwrap();
        // The drive Alice works in is not the one her secret names.
        let house = store.new_drive("House".into()).await.unwrap();

        store.sign_out().await;
        assert_eq!(store.drive(), None);
        // Neither the peer search nor the auto-connect loop has a drive now.
        assert_eq!(store.db.get_active_drive(), None);
        assert!(store.db.private_drive_subject().is_err());

        // A restart while signed out starts clean too.
        let store = open(None).await.unwrap();
        assert_eq!(store.drive(), None);
        let bob = store.setup("Bob".into()).await.unwrap();
        assert_eq!(store.drive(), Some(bob.drive.clone()));
        let drives = store.list_drives_info().await.unwrap();
        assert_eq!(drives.len(), 1, "Bob sees only his own drive: {drives:?}");

        // Switching is signing out first: nothing of Bob goes to Alice.
        store.sign_out().await;
        let back = store.sign_in(alice.agent_secret.clone()).await.unwrap();
        assert!(back.brought_along.is_empty());
        assert_eq!(back.previous_secret, None);
        assert_eq!(store.drive(), Some(house.clone()), "where Alice left off");
        let subjects: Vec<_> = store
            .list_drives_info()
            .await
            .unwrap()
            .into_iter()
            .map(|d| d.subject)
            .collect();
        assert!(subjects.contains(&alice.drive) && subjects.contains(&house));
        assert!(!subjects.contains(&bob.drive));

        // A restart as Alice stays there.
        let store = open(Some(alice.agent_secret)).await.unwrap();
        assert_eq!(store.drive(), Some(house));
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn the_issuing_servers_refusal_is_final() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (store, dir) = open_with_agent("invite_http_refusal").await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let origin = format!("http://atomic.localhost:{port}");
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            loop {
                let byte = socket.read_u8().await.unwrap();
                request.push(byte);
                if request.ends_with(b"\r\n\r\n") {
                    break;
                }
                assert!(request.len() < 16384);
            }
            assert!(request.starts_with(b"POST /invites?token="));
            socket
                .write_all(
                    b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await
                .unwrap();
        });
        let token = store
            .create_invite_token(
                store.drive().unwrap(),
                false,
                None,
                None,
                Some(origin.clone()),
            )
            .unwrap();
        store.sync.set_origin("https://other.example");
        assert!(store
            .accept_invite(token.clone())
            .await
            .unwrap_err()
            .message
            .contains("Connect to"));
        store.sync.set_origin(&origin);
        assert!(store
            .accept_invite(token)
            .await
            .unwrap_err()
            .message
            .contains("HTTP 403"));
        task.await.unwrap();
        drop(store);
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn an_invite_token_is_what_the_server_verifies() {
        let (store, dir) = open_with_agent("inviter").await;
        let drive = store.drive().unwrap();
        let token = store
            .create_invite_token(
                drive.clone(),
                true,
                Some(4_102_444_800_000),
                Some(3),
                Some("https://team.example".into()),
            )
            .unwrap();
        let bytes = base64_decode_standard(&token);
        let json: serde_json::Map<String, serde_json::Value> =
            serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json[urls::TARGET], drive.as_str());
        assert_eq!(json[urls::WRITE_BOOL], true);
        assert_eq!(json[urls::USAGES_LEFT], 3);
        let agent = store.db.get_default_agent().unwrap();
        assert_eq!(json[urls::SIGNER], agent.subject.to_string().as_str());

        // The shared lib decodes it and verifies the signature.
        let decoded = atomic_lib::invite_token::InviteToken::decode(&token).unwrap();
        assert_eq!(decoded.max_usages, Some(3));
        decoded.verify_signature(&agent.public_key).unwrap();

        assert!(store
            .create_invite_token(drive.clone(), false, None, Some(0), None)
            .is_err());
        // Default expiry is in the future, and unlimited tokens carry no limit.
        let open = store
            .create_invite_token(drive, false, None, None, None)
            .unwrap();
        let json: serde_json::Value =
            serde_json::from_slice(&base64_decode_standard(&open)).unwrap();
        assert!(json[urls::EXPIRES_AT].as_i64().unwrap() > atomic_lib::utils::now());
        assert!(json.get(urls::USAGES_LEFT).is_none());
        std::fs::remove_dir_all(dir).ok();
    }

    fn base64_decode_standard(text: &str) -> Vec<u8> {
        assert!(text.len() % 4 == 0, "padded like btoa");
        assert!(!text.contains('-') && !text.contains('_'));
        atomic_lib::agents::decode_base64(text).unwrap()
    }

    #[tokio::test]
    async fn rights_set_on_a_resource_are_what_the_store_checks() {
        // Sharing a resource is a normal write of its `read`/`write` lists
        // (what `useShareRights` does in the web app); the lib then answers
        // `check_read` / `check_write` from them.
        let (owner, dir) = open_with_agent("owner").await;
        let guest = atomic_lib::agents::Agent::new(Some("guest")).unwrap();
        let drive = owner.drive().unwrap();
        let drive_resource = owner.db.get_resource(&drive.as_str().into()).await.unwrap();
        let guest_agent = atomic_lib::agents::ForAgent::AgentSubject(guest.subject.clone());
        assert!(atomic_lib::hierarchy::check_read(owner.db.as_ref(), &drive_resource, &guest_agent)
            .await
            .is_err());

        let mut builder = atomic_lib::commit::CommitBuilder::new(drive.as_str().into());
        builder.set(
            urls::READ.into(),
            atomic_lib::Value::ResourceArray(vec![
                owner.agent_subject().unwrap().into(),
                guest.subject.to_string().into(),
            ]),
        );
        let agent = owner.db.get_default_agent().unwrap();
        let commit = builder.sign(&agent, owner.db.as_ref(), &drive_resource).await.unwrap();
        owner
            .node()
            .apply_local_commit(commit, &atomic_lib::host::own_commit_opts())
            .await
            .unwrap();
        let drive_resource = owner.db.get_resource(&drive.as_str().into()).await.unwrap();
        assert!(atomic_lib::hierarchy::check_read(owner.db.as_ref(), &drive_resource, &guest_agent)
            .await
            .is_ok());
        assert!(atomic_lib::hierarchy::check_write(owner.db.as_ref(), &drive_resource, &guest_agent)
            .await
            .is_err());
        std::fs::remove_dir_all(dir).ok();
    }
}
