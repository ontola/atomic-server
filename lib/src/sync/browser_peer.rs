//! Drive-scoped peer ingress for the browser's local node. Transport authentication
//! is mandatory; cache ingest must never be used for untrusted peer frames.
use super::{
    engine, first_transfer,
    peer_rounds::Rounds,
    protocol,
    wanted_blobs::{self, Arrived},
};
use crate::{
    agents::ForAgent, errors::AtomicResult, loro::AtomicLoroDoc, Db, Resource, Storelike, Subject,
};
use web_time::Instant;

pub struct BrowserPeerSession {
    drive: String,
    expected_peer: Option<String>,
    /// Who is signed in on this device.
    own_agent: Option<String>,
    proof_subject: String,
    agent: ForAgent,
    closed: bool,
    pending_blobs: std::collections::HashSet<[u8; 32]>,
    /// What the peer said it holds of the drive, in its last `SYNC`.
    peer_holds: std::collections::HashSet<String>,
    /// The last pushes that answered a `SYNC` of the person's other device
    /// about a drive they may only read, see [`Self::drop_repeated_pushes`].
    offered: Option<Offer>,
    /// The peer said in its `AUTH_OK` that it accepts [`CAP_OWN_PROFILE`].
    takes_profile: bool,
    /// The versions of the profile that were last sent, and those that the
    /// peer confirmed, see [`Self::own_profile_frames`].
    profile_sent: Versions,
    profile_confirmed: Versions,
    /// Which agent key logs went over this session, and the key of the peer.
    logs: super::agent_logs::SessionLogs,
    /// When to send the next `SYNC`, see [`Self::reconcile_due`].
    rounds: Rounds,
}

type Versions = std::collections::HashMap<String, i32>;

/// In the `AUTH_OK` of a peer session: accepts the resource of the agent both
/// devices are signed in with, as a `SYNC_PUSH` under that agent's own id. It
/// is in no drive, so the sync of a drive never carries it.
pub const CAP_OWN_PROFILE: &str = "own-profile";

/// Pushes that answered a `SYNC`.
struct Offer {
    answer: blake3::Hash,
    /// How many pushes the peer did not confirm with a `SYNC_OK`, those of
    /// earlier answers included: their confirmations can still be under way.
    unconfirmed: usize,
    /// How often the same answer was due since.
    repeats: u32,
}

/// What a state or update from the peer would do here.
enum Candidate {
    /// Make or change this resource.
    Take(Box<Resource>),
    /// This device keeps the subject in another drive: the two replicas
    /// disagree about it, so it is left out and the rest still syncs.
    OtherDrive,
    /// Nothing: this device does not have the subject, and what came holds
    /// only changes to a state it lacks, or none. The next reconcile brings
    /// the whole resource.
    NoBase,
}

#[derive(Default, serde::Serialize)]
pub struct BrowserPeerOutput {
    pub frames: Vec<Vec<u8>>,
    pub changed: Vec<String>,
    pub ephemeral: Option<Vec<u8>>,
}

impl BrowserPeerSession {
    pub fn new(
        drive: String,
        expected_peer: Option<String>,
        challenge: String,
    ) -> AtomicResult<Self> {
        if !crate::identifiers::is_resource_id(&drive)
            || drive.contains(['#', '?'])
            || challenge.len() < 32
        {
            return Err(
                "Peer sessions require a canonical drive DID and a fresh channel-bound challenge"
                    .into(),
            );
        }
        Ok(Self {
            proof_subject: format!("{drive}#{challenge}"),
            drive,
            expected_peer,
            own_agent: None,
            agent: ForAgent::Public,
            closed: false,
            pending_blobs: Default::default(),
            peer_holds: Default::default(),
            offered: None,
            takes_profile: false,
            logs: Default::default(),
            profile_sent: Default::default(),
            profile_confirmed: Default::default(),
            rounds: Rounds::new(),
        })
    }

    /// Names who is signed in on this device. A peer that proves to be the
    /// same agent is another device of the same person, and may bring the first
    /// copy of a drive that this person can only read.
    pub fn with_own_agent(mut self, own_agent: Option<String>) -> Self {
        self.own_agent = own_agent;
        self
    }

    /// Whether the peer proved to be `agent`.
    pub(crate) fn is_with(&self, agent: &str) -> bool {
        let canonical = crate::identifiers::canonicalize_scheme;
        !matches!(self.agent, ForAgent::Public)
            && canonical(agent) == canonical(&self.agent.to_string())
    }

    fn is_own_device(&self) -> bool {
        self.own_agent.as_ref().is_some_and(|own| self.is_with(own))
    }

    async fn may_write(&self, db: &Db, drive: &Resource) -> bool {
        crate::hierarchy::check_write(db, drive, &self.agent)
            .await
            .is_ok()
    }

    /// The person's other device takes the first copy of a drive they may only
    /// read, and after that only signed commits. What it left out it lacks in
    /// every `SYNC`, so the same answer is not sent again once the peer
    /// confirmed all of it. What it did not confirm may have been lost on the
    /// way, or be too large to ever cross: that goes again, less and less often.
    fn drop_repeated_pushes(&mut self, frames: &mut Vec<Vec<u8>>) {
        let is_push = |frame: &Vec<u8>| frame.first() == Some(&protocol::tag::SYNC_PUSH);
        let mut hasher = blake3::Hasher::new();
        let mut unconfirmed = 0;
        for frame in frames.iter().filter(|frame| is_push(frame)) {
            hasher.update(frame);
            unconfirmed += 1;
        }
        let answer = hasher.finalize();
        match &mut self.offered {
            Some(offer) if offer.answer == answer => {
                offer.repeats += 1;
                // After about 4, 8, 16... seconds, as a `SYNC` comes every two.
                let again = offer.repeats >= 2 && offer.repeats.is_power_of_two();
                if offer.unconfirmed > 0 && again {
                    offer.unconfirmed += unconfirmed;
                } else {
                    frames.retain(|frame| !is_push(frame));
                }
            }
            offered => {
                // With nothing missing, everything arrived.
                let before = offered.as_ref().filter(|_| unconfirmed > 0);
                *offered = Some(Offer {
                    answer,
                    unconfirmed: unconfirmed + before.map_or(0, |offer| offer.unconfirmed),
                    repeats: 0,
                })
            }
        }
    }

    /// What the answer to a `SYNC` of the person's other device says, about a
    /// drive they may only read. That device takes a `SYNC_DIFF` that pushes
    /// nothing as proof that its first copy is whole.
    fn say_what_is_missing(&self, db: &Db, frames: &mut Vec<Vec<u8>>) {
        for frame in frames.iter_mut() {
            // Nothing to send, in other words.
            if frame.first() == Some(&protocol::tag::SYNC_OK) {
                let none = Default::default();
                *frame = protocol::encode_sync_diff(
                    &self.drive,
                    &[],
                    &[],
                    &[],
                    &none,
                    &Default::default(),
                );
            }
        }
        // This device does not have the whole drive either.
        if first_transfer::is_unfinished(db, &self.drive) {
            frames.retain(|frame| {
                frame.first() != Some(&protocol::tag::SYNC_DIFF)
                    || protocol::decode_sync_diff(&frame[1..]).is_none_or(|d| !d.push.is_empty())
            });
        }
    }

    /// The peer's `AUTH_OK` payload.
    pub(crate) fn accepted(&mut self, payload: &[u8]) {
        let caps = protocol::decode_auth_ok(payload);
        self.takes_profile = caps.iter().any(|cap| cap == CAP_OWN_PROFILE);
        self.logs.set_capabilities(&caps);
    }

    /// The `AGENT_LOG` to send before this device's own `AUTH`, when it needs
    /// one.
    pub fn log_before_auth(&mut self, db: &Db) -> Option<Vec<u8>> {
        self.logs.before_auth(db, self.own_agent.as_deref()?)
    }

    /// `frames` for the peer, after the key logs it needs to check them.
    pub(crate) fn with_logs(&mut self, db: &Db, frames: Vec<Vec<u8>>) -> Vec<Vec<u8>> {
        self.logs.with_logs(db, &self.drive, frames)
    }

    /// The key log of `agent` was extended here. What the peer has to hear
    /// about that, or an error when it was the peer's own and it can no longer
    /// use this session.
    pub(crate) fn log_extended(
        &mut self,
        db: &Db,
        agent: &crate::agent_log::Key,
    ) -> AtomicResult<Option<Vec<u8>>> {
        self.check_key(db)?;
        Ok(self.logs.extended(db, agent))
    }

    pub(crate) fn check_key(&self, db: &Db) -> AtomicResult<()> {
        if self.logs.is_valid(db) {
            return Ok(());
        }
        Err("The peer signed in with a key that was replaced since".into())
    }

    /// The agent that this device and the peer are both signed in with.
    fn shared_agent(&self) -> Option<String> {
        let own = self.own_agent.as_deref().filter(|_| self.is_own_device())?;
        Some(crate::identifiers::canonicalize_scheme(own))
    }

    /// The person's own profile (their name) for their other device, until that
    /// confirmed what is here. Only for that device: the resource also lists
    /// the person's drives.
    fn own_profile_frames(&mut self, db: &Db) -> Vec<Vec<u8>> {
        let Some(agent) = self.shared_agent().filter(|_| self.takes_profile) else {
            return vec![];
        };
        let Some(versions) = crate::db::version_vectors::read(&*db.kv, agent.as_bytes()) else {
            return vec![];
        };
        let confirmed = |peer| self.profile_confirmed.get(peer).copied().unwrap_or(0);
        if versions.iter().all(|(peer, n)| *n <= confirmed(peer)) {
            return vec![];
        }
        let Some(bytes) = db.get_loro_snapshot_bytes(&agent) else {
            return vec![];
        };
        self.profile_sent = versions;
        protocol::encode_sync_push_chunks_with_envelopes(
            &agent,
            &[(agent.as_str(), bytes.as_slice())],
            &crate::envelopes::for_subjects(db, [agent.as_str()]),
        )
    }

    /// Takes the profile of `agent`, the one that both devices proved to be.
    async fn import_own_profile(
        &self,
        db: &Db,
        agent: &str,
        push: &protocol::DecodedSyncPush,
    ) -> AtomicResult<Vec<String>> {
        let canonical = crate::identifiers::canonicalize_scheme;
        if push.entries.iter().any(|e| canonical(&e.subject) != agent) {
            return Err("A profile push holds something else".into());
        }
        // Confirmed either way, so that it does not come again and again.
        if let Err(e) = engine::import_sync_push(push, db, &self.agent, false).await {
            tracing::warn!("[browser_peer] did not take the profile of {agent}: {e}");
            return Ok(vec![]);
        }
        Ok(vec![agent.to_string()])
    }

    /// Whether the peer can place a change to `subject`: it has that already.
    pub(crate) fn peer_holds(&self, subject: &str) -> bool {
        self.peer_holds
            .contains(&crate::identifiers::canonicalize_scheme(subject))
    }

    /// The whole of `subject` was sent to the peer, on this ordered channel.
    pub(crate) fn sent_whole(&mut self, subject: &str) {
        self.peer_holds
            .insert(crate::identifiers::canonicalize_scheme(subject));
    }

    /// These requests go to this peer, so it may answer them.
    fn expect_blobs(&mut self, requests: &[Vec<u8>]) {
        self.pending_blobs.extend(
            requests
                .iter()
                .filter(|frame| frame.first() == Some(&protocol::tag::BLOB_REQUEST))
                .filter_map(|frame| protocol::decode_blob_request(&frame[1..])),
        );
    }

    /// Whether [file] holds the bytes of [hash], as a whole or as a chunk, and
    /// the peer may read it.
    async fn readable_with(&self, db: &Db, file: &Resource, hash: &[u8; 32]) -> bool {
        (file.blob_hash().as_ref() == Some(hash) || file.chunk_hashes().contains(hash))
            && crate::hierarchy::check_read(db, file, &self.agent)
                .await
                .is_ok()
    }

    /// Whether the peer may have the blob [hash]: only as the bytes, or some
    /// of the bytes, of a File in this drive that it may read.
    async fn may_send(&self, db: &Db, hash: &[u8; 32]) -> AtomicResult<bool> {
        for file in db.resources_naming_blob(&hex::encode(hash)).await? {
            if self.is_under_drive(db, &file) && self.readable_with(db, &file, hash).await {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// [`Self::in_drive`], but a `drive` stamp alone is only enough when this
    /// device does not have the drive itself. The stamp of what is in a folder
    /// stays behind when that moves to another drive.
    fn is_under_drive(&self, db: &Db, resource: &Resource) -> bool {
        let drive = crate::identifiers::canonicalize_scheme(&self.drive);
        crate::identifiers::canonicalize_scheme(&resource.get_subject().pure_id()) == drive
            || matches!(
                engine::parents_in_drive(db, resource, &drive, |_| None),
                engine::Chain::InDrive
            )
            || (db
                .get_resource_shallow(&self.drive.as_str().into())
                .is_err()
                && self.in_drive(db, resource))
    }

    fn in_drive(&self, db: &Db, resource: &Resource) -> bool {
        let drive = crate::identifiers::canonicalize_scheme(&self.drive);
        crate::identifiers::canonicalize_scheme(&resource.get_subject().pure_id()) == drive
            || resource.get(crate::urls::DRIVE_PROP).is_ok_and(|value| {
                crate::identifiers::canonicalize_scheme(&value.to_string()) == drive
            })
            || matches!(
                engine::parents_in_drive(db, resource, &drive, |_| None),
                engine::Chain::InDrive
            )
    }

    /// The resource [bytes] would make of [subject], checked to stay in this
    /// drive. In a push what its drive depends on may be in another entry, so
    /// there [`engine::import_sync_push`] decides.
    async fn candidate(
        &self,
        db: &Db,
        subject: &str,
        bytes: &[u8],
        in_push: bool,
    ) -> AtomicResult<Candidate> {
        if subject.contains(['#', '?']) {
            return Err("Noncanonical peer subject".into());
        }
        let parsed = Subject::from(subject);
        if parsed.pure_id() != crate::identifiers::canonicalize_scheme(subject) {
            return Err("Noncanonical peer subject".into());
        }
        let subject = parsed.pure_id();
        let existing = db.get_resource(&subject.as_str().into()).await.ok();
        if let Some(existing) = &existing {
            if !self.in_drive(db, existing) {
                tracing::warn!(
                    "[browser_peer] skipping {subject}: kept in another drive than {}",
                    self.drive
                );
                return Ok(Candidate::OtherDrive);
            }
        }
        let doc = match db.get_loro_snapshot_bytes(&subject) {
            Some(snapshot) => AtomicLoroDoc::from_snapshot(&snapshot)?,
            None => AtomicLoroDoc::new(),
        };
        doc.import_update(bytes)?;
        if existing.is_none() && doc.get_all_properties().is_empty() {
            return Ok(Candidate::NoBase);
        }
        let mut resource = Resource::new(subject);
        resource.apply_state_doc(doc)?;
        let left_to_import = in_push
            && existing.is_none()
            && matches!(
                engine::parents_in_drive(
                    db,
                    &resource,
                    &crate::identifiers::canonicalize_scheme(&self.drive),
                    |_| None
                ),
                engine::Chain::Missing(_)
            );
        if !left_to_import && !self.in_drive(db, &resource) {
            return Err("Peer frame moves data outside its drive".into());
        }
        Ok(Candidate::Take(Box::new(resource)))
    }

    pub async fn can_send(&self, db: &Db, subject: &str) -> bool {
        if self.closed || matches!(self.agent, ForAgent::Public) || !self.logs.is_valid(db) {
            return false;
        }
        let Ok(resource) = db.get_resource(&subject.into()).await else {
            return false;
        };
        self.in_drive(db, &resource)
            && crate::hierarchy::check_read(db, &resource, &self.agent)
                .await
                .is_ok()
    }

    /// Whether this side should send its `SYNC` now. Ask about every two
    /// seconds. `false` while both sides are level and nothing was written here
    /// since, by any tab or connection that uses `db`. A peer that lost its
    /// access is always due, so that the host finds out and ends the link.
    pub async fn reconcile_due(&mut self, db: &Db) -> bool {
        let writes = db.write_log().generation();
        self.rounds.due(writes, Instant::now()) || !self.can_send(db, &self.drive).await
    }

    /// Who an `AUTH` payload proves the peer to be on this channel. Says
    /// nothing about what that agent may do, and leaves the session as it was.
    /// Also answers the key it did that with.
    pub(crate) async fn verify_auth(
        &self,
        db: &Db,
        payload: &[u8],
        offered_log: Option<Vec<u8>>,
    ) -> AtomicResult<(ForAgent, String)> {
        let auth: crate::authentication::AuthValues = serde_json::from_slice(payload)?;
        if auth.requested_subject != self.proof_subject {
            return Err("Wrong drive or channel challenge".into());
        }
        let canonical = crate::identifiers::canonicalize_scheme;
        if self
            .expected_peer
            .as_ref()
            .is_some_and(|expected| canonical(expected) != canonical(&auth.agent_subject))
        {
            return Err("Unexpected peer identity".into());
        }
        let key = auth.public_key.clone();
        let agent = crate::authentication::get_agent_after_offer(auth, db, false, offered_log);
        Ok((agent.await?, key))
    }

    pub async fn handle(&mut self, db: &Db, frame: &[u8]) -> AtomicResult<BrowserPeerOutput> {
        if self.closed {
            return Err("Peer session closed".into());
        }
        let result = match self.check_key(db) {
            Ok(()) => self.handle_inner(db, frame).await,
            Err(e) => Err(e),
        };
        let Ok(mut out) = result else {
            self.closed = true;
            return result;
        };
        out.frames = self.with_logs(db, out.frames);
        if frame.first() == Some(&protocol::tag::SYNC) {
            let mut logs = self.logs.all_extended(db);
            if engine::agent_may_read_drive(db, &self.drive, &self.agent).await {
                logs.extend(self.logs.of_drive(db, &self.drive));
            }
            out.frames.splice(0..0, logs);
        }
        Ok(out)
    }

    async fn handle_inner(&mut self, db: &Db, frame: &[u8]) -> AtomicResult<BrowserPeerOutput> {
        let (&tag, payload) = frame.split_first().ok_or("Empty peer frame")?;
        let cap = if tag == protocol::tag::AGENT_LOG {
            crate::agent_log::MAX_LOG_LEN + 8192
        } else if matches!(self.agent, ForAgent::Public) {
            8192
        } else {
            16 * 1024 * 1024
        };
        if frame.len() > cap {
            return Err("Peer frame exceeds session budget".into());
        }
        let mut out = BrowserPeerOutput::default();
        if tag == protocol::tag::AGENT_LOG {
            // This person's other device brings the first copy of a drive, also
            // of one that they can only read.
            let from = match self.is_own_device() {
                true => &ForAgent::Sudo,
                false => &self.agent,
            };
            if !self.logs.receive(db, payload, from, false).await {
                return Err("Peer AUTH required".into());
            }
            return Ok(out);
        }
        if tag == protocol::tag::AUTH {
            if !matches!(self.agent, ForAgent::Public) {
                return Err("Peer already authenticated".into());
            }
            let offered = self.logs.take_offer();
            let (agent, key) = self.verify_auth(db, payload, offered).await?;
            self.logs.sign_in(&agent, &key);
            self.agent = agent;
            if let Ok(drive) = db.get_resource(&self.drive.as_str().into()).await {
                crate::hierarchy::check_read(db, &drive, &self.agent).await?;
            } else if self.expected_peer.is_none() {
                return Err("An unknown drive requires an explicitly selected peer".into());
            }
            let caps = [protocol::CAPABILITIES, &[CAP_OWN_PROFILE]].concat();
            let caps = engine::capabilities(db, &caps);
            out.frames.push(protocol::encode_auth_ok_with_caps(&caps));
            return Ok(out);
        }
        if tag == protocol::tag::AUTH_OK {
            self.accepted(payload);
            if let Some(own) = &self.own_agent {
                out.frames.extend(self.logs.after_auth(db, own));
            }
            return Ok(out);
        }
        if matches!(self.agent, ForAgent::Public) {
            return Err("Peer AUTH required".into());
        }
        match tag {
            protocol::tag::DRIVE_SCHEMA => {
                super::schema::receive(db, payload);
            }
            protocol::tag::SYNC => {
                let sync = protocol::decode_sync(payload).ok_or("Invalid SYNC")?;
                if sync.drive != self.drive {
                    return Err("Wrong sync drive".into());
                }
                self.rounds.peer_asked(Instant::now());
                let sparse = sync.vvs.iter().flatten().map(|(subject, _)| subject);
                self.peer_holds = sync
                    .resources
                    .iter()
                    .filter(|(_, counters)| counters.iter().any(|counter| *counter > 0))
                    .map(|(subject, _)| subject)
                    .chain(sparse)
                    .map(|subject| crate::identifiers::canonicalize_scheme(subject))
                    .collect();
                // Unknown local drive has nothing to serve yet. The selected
                // peer's independent SYNC response will bootstrap it.
                if let Ok(root) = db.get_resource(&self.drive.as_str().into()).await {
                    out.frames = engine::handle_frame(frame, db, &mut self.agent).await;
                    if self.is_own_device() && !self.may_write(db, &root).await {
                        self.say_what_is_missing(db, &mut out.frames);
                        self.drop_repeated_pushes(&mut out.frames);
                    }
                    // The answer carries what the peer lacked.
                    for frame in &out.frames {
                        if frame.first() == Some(&protocol::tag::SYNC_DIFF) {
                            let diff = protocol::decode_sync_diff(&frame[1..]);
                            for subject in diff.iter().flat_map(|diff| &diff.push) {
                                self.sent_whole(subject);
                            }
                        }
                    }
                    // A mesh neighbor may have the graph before the blob.
                    // Ask every authorized edge again while bytes are missing.
                    let asked = |f: &Vec<u8>| f.first() == Some(&protocol::tag::BLOB_REQUEST);
                    if !out.frames.iter().any(asked) {
                        let requests =
                            wanted_blobs::request_missing_files(db, &self.drive, Some(&self.agent))
                                .await;
                        out.frames.extend(requests);
                    }
                    self.expect_blobs(&out.frames);
                }
                // First, so that the name is there when the drive shows up.
                out.frames.splice(0..0, self.own_profile_frames(db));
            }
            protocol::tag::SYNC_PUSH => {
                let push = protocol::decode_sync_push(payload).ok_or("Invalid SYNC_PUSH")?;
                if let Some(agent) = self.shared_agent() {
                    if crate::identifiers::canonicalize_scheme(&push.drive) == agent {
                        out.changed = self.import_own_profile(db, &agent, &push).await?;
                        out.frames.push(protocol::encode_sync_ok(&agent));
                        return Ok(out);
                    }
                }
                if push.drive != self.drive {
                    return Err("Wrong push drive".into());
                }
                let drive: Subject = self.drive.as_str().into();
                let held = db.get_resource(&drive).await.ok();
                let own_device = self.is_own_device();
                // Held, but the person may not change it.
                let read_only = match &held {
                    Some(root) => !self.may_write(db, root).await,
                    None => false,
                };
                // The rest of a first copy, that comes in chunks. After that
                // the drive changes by commits, which carry the signature of
                // someone who may write it.
                let first_copy = own_device && first_transfer::is_cut_off(db, &self.drive);
                if read_only && !first_copy {
                    // Left out, as ending the link over it would hold up the
                    // rest of the drive. Only their other device hears that it
                    // arrived; anyone else keeps it, for when they may write.
                    if own_device {
                        out.frames.push(protocol::encode_sync_ok(&self.drive));
                    } else {
                        tracing::info!(
                            "[browser_peer] left out what {} sent: it may not write {}",
                            self.agent,
                            self.drive
                        );
                    }
                    return Ok(out);
                }
                // Preflight the entire batch before the shared importer writes.
                let mut skipped = std::collections::HashSet::new();
                for entry in &push.entries {
                    // Other mesh edges may still be sending a delta when a
                    // signed deletion lands. The shared importer ignores it;
                    // do not reconstruct that delta without its deleted base.
                    if super::tombstones::refuses(db, &entry.subject, &entry.loro_bytes) {
                        continue;
                    }
                    let candidate = match self
                        .candidate(db, &entry.subject, &entry.loro_bytes, true)
                        .await?
                    {
                        Candidate::Take(resource) => resource,
                        Candidate::OtherDrive | Candidate::NoBase => {
                            skipped.insert(entry.subject.clone());
                            continue;
                        }
                    };
                    if entry.subject == self.drive && held.is_none() {
                        // By the rights that the drive itself states.
                        if own_device {
                            crate::hierarchy::check_read(db, &candidate, &self.agent).await?;
                        } else {
                            crate::hierarchy::check_write(db, &candidate, &self.agent).await?;
                        }
                    }
                }
                let mut push = push;
                if !skipped.is_empty() {
                    push.entries.retain(|e| !skipped.contains(&e.subject));
                    push.envelopes.retain(|e| !skipped.contains(&e.subject));
                    if push.entries.is_empty() {
                        out.frames.push(protocol::encode_sync_ok(&self.drive));
                        return Ok(out);
                    }
                }
                let importer = if read_only && first_copy {
                    &ForAgent::Sudo
                } else {
                    &self.agent
                };
                let (_, requests) = engine::import_sync_push(&push, db, importer, false)
                    .await
                    .map_err(|e| e.to_string())?;
                if own_device {
                    if let Ok(root) = db.get_resource(&drive).await {
                        // Pushes are accepted from who may write it. The mark
                        // goes once a `SYNC` shows that nothing is missing: not
                        // with the last push, as another may have been lost.
                        if !self.may_write(db, &root).await {
                            first_transfer::started(db, &self.drive)?;
                        }
                    }
                }
                self.expect_blobs(&requests);
                out.frames.extend(requests);
                out.changed = push
                    .entries
                    .iter()
                    .map(|entry| entry.subject.clone())
                    .collect();
                out.frames.push(protocol::encode_sync_ok(&self.drive));
            }
            protocol::tag::SYNC_DIFF => {
                let diff = protocol::decode_sync_diff(payload).ok_or("Invalid SYNC_DIFF")?;
                if diff.drive != self.drive {
                    return Err("Wrong diff drive".into());
                }
                // What the peer may not write is not taken, now or next time.
                let refused = match db.get_resource(&self.drive.as_str().into()).await {
                    Ok(root) => {
                        !self.may_write(db, &root).await
                            && !first_transfer::is_cut_off(db, &self.drive)
                    }
                    Err(_) => false,
                };
                let level = diff.pull.is_empty()
                    && (refused || diff.push.is_empty() && diff.remove.is_empty());
                self.rounds
                    .answered(level, db.write_log().generation(), Instant::now());
                if diff.push.is_empty()
                    && self.is_own_device()
                    && first_transfer::is_cut_off(db, &self.drive)
                {
                    let root = db.get_resource(&self.drive.as_str().into()).await?;
                    if !self.may_write(db, &root).await {
                        first_transfer::completed(db, &self.drive, "", true)?;
                    }
                }
                // Apply signed parents before considering cascaded tombstones.
                for subject in &diff.remove {
                    if let Some(envelope) = diff.remove_commits.get(subject) {
                        super::ws_apply::passed_on(
                            self.agent.clone(),
                            self.apply_commit(db, envelope, &mut out),
                        )
                        .await?;
                    }
                }
                for subject in &diff.remove {
                    // Without a signature it deletes nothing here.
                    if super::tombstones::is_tombstoned(db, subject) {
                        out.changed.push(subject.clone());
                    }
                }
                let mut entries = Vec::new();
                for subject in &diff.pull {
                    // Another mesh edge can delete a resource after its version
                    // vector was advertised. The next reconcile sends the
                    // signed tombstone; a stale pull must not close this edge.
                    if super::tombstones::is_tombstoned(db, subject) {
                        continue;
                    }
                    let resource = db.get_resource(&subject.as_str().into()).await?;
                    if !self.in_drive(db, &resource) {
                        tracing::warn!(
                            "[browser_peer] not sending {subject}: kept in another drive than {}",
                            self.drive
                        );
                        continue;
                    }
                    crate::hierarchy::check_read(db, &resource, &self.agent).await?;
                    if let Some(bytes) = db.get_loro_snapshot_bytes(subject) {
                        entries.push((subject.clone(), bytes));
                    }
                }
                for (subject, _) in &entries {
                    self.sent_whole(subject);
                }
                if !entries.is_empty() {
                    let refs: Vec<_> = entries
                        .iter()
                        .map(|(s, b)| (s.as_str(), b.as_slice()))
                        .collect();
                    let envelopes =
                        crate::envelopes::for_subjects(db, entries.iter().map(|(s, _)| s.as_str()));
                    out.frames
                        .extend(protocol::encode_sync_push_chunks_with_envelopes(
                            &self.drive,
                            &refs,
                            &envelopes,
                        ));
                }
            }
            protocol::tag::COMMIT => {
                let commit = protocol::decode_commit(payload).ok_or("Invalid COMMIT")?;
                if !self.apply_commit(db, commit.commit_json, &mut out).await? {
                    return Ok(out);
                }
                out.frames.push(protocol::encode_commit_ok(
                    commit.request_id,
                    commit.commit_json,
                ));
            }
            protocol::tag::BLOB_REQUEST => {
                let hash = protocol::decode_blob_request(payload).ok_or("Invalid blob request")?;
                if !self.may_send(db, &hash).await? {
                    return Err("Blob is not readable in this drive".into());
                }
                // A partial replica may not have the bytes yet. The requester
                // retries other edges without tearing down healthy connections.
                if let Some(bytes) = db.get_blob(&hash).await? {
                    self.rounds.peer_lacks();
                    out.frames
                        .push(protocol::encode_blob_response(&hash, &bytes));
                }
            }
            protocol::tag::BLOB_RESPONSE => {
                let response =
                    protocol::decode_blob_response(payload).ok_or("Invalid blob response")?;
                if blake3::hash(&response.bytes).as_bytes() != &response.hash {
                    return Err("Corrupt blob response".into());
                }
                let requested = self.pending_blobs.remove(&response.hash);
                // Concurrent edges can answer the same content-addressed request.
                if db.has_blob(&response.hash).await? {
                    return Ok(out);
                }
                if !requested {
                    return Err("Unsolicited blob response".into());
                }
                if !db.sync_policy().admit_drive_write(&self.drive) {
                    return Err("Drive not admitted for sync".into());
                }
                match wanted_blobs::blob_arrived(db, &response.hash, &response.bytes).await {
                    Arrived::Stored(requests) => {
                        self.expect_blobs(&requests);
                        out.frames = requests;
                    }
                    Arrived::Failed(error) => return Err(error),
                    // This edge was asked, but so long ago that the node forgot.
                    Arrived::NotAsked => db.put_blob(&response.hash, &response.bytes).await?,
                    Arrived::Known | Arrived::Corrupt | Arrived::NotAdmitted(_) => {}
                }
            }
            protocol::tag::EPHEMERAL => {
                let message = protocol::decode_ephemeral(payload).ok_or("Invalid EPHEMERAL")?;
                if message.agent != self.agent.to_string() {
                    return Err("Spoofed ephemeral identity".into());
                }
                let resource = db.get_resource(&message.drive.as_str().into()).await?;
                if !self.in_drive(db, &resource) {
                    return Err("Wrong ephemeral drive".into());
                }
                crate::hierarchy::check_read(db, &resource, &self.agent).await?;
                // DOC edits require write access; cursors/presence require read.
                if message.kind == protocol::ephemeral_kind::DOC {
                    crate::hierarchy::check_write(db, &resource, &self.agent).await?;
                }
                out.ephemeral = Some(frame.to_vec());
            }
            protocol::tag::SYNC_OK => {
                let about = payload.get(2..).unwrap_or_default();
                if about == self.drive.as_bytes() {
                    if let Some(offer) = &mut self.offered {
                        offer.unconfirmed = offer.unconfirmed.saturating_sub(1);
                    }
                } else if self
                    .shared_agent()
                    .is_some_and(|agent| agent.as_bytes() == about)
                {
                    self.profile_confirmed = std::mem::take(&mut self.profile_sent);
                }
            }
            protocol::tag::COMMIT_OK => {}
            _ => return Err("Unsupported browser peer frame".into()),
        }
        Ok(out)
    }

    /// Whether the commit is settled here. Not when it changes something this
    /// device does not have, or when its signer may not write that.
    async fn apply_commit(
        &self,
        db: &Db,
        json: &str,
        out: &mut BrowserPeerOutput,
    ) -> AtomicResult<bool> {
        let value: serde_json::Value = serde_json::from_str(json)?;
        let subject = value[crate::urls::SUBJECT]
            .as_str()
            .ok_or("Missing commit subject")?;
        if value[crate::urls::DESTROY].as_bool() == Some(true) {
            // A live COMMIT and a concurrent reconcile can carry the same
            // signed tombstone. Its previously validated signature is a
            // receipt; do not try to read the now-deleted resource again.
            if let Some(previous) = super::tombstones::destroy_envelope(db, subject) {
                let previous: serde_json::Value = serde_json::from_str(&previous)?;
                if previous[crate::urls::SIGNATURE].is_string()
                    && previous[crate::urls::SIGNATURE] == value[crate::urls::SIGNATURE]
                {
                    out.changed.push(subject.into());
                    return Ok(true);
                }
            }
            let Ok(resource) = db.get_resource(&subject.into()).await else {
                return Ok(false);
            };
            if !self.in_drive(db, &resource) {
                return Err("Wrong deletion drive".into());
            }
        } else {
            let bytes = crate::agents::decode_base64(
                value[crate::urls::LORO_UPDATE]
                    .as_str()
                    .ok_or("Missing Loro update")?,
            )?;
            if let Candidate::NoBase = self.candidate(db, subject, &bytes, false).await? {
                return Ok(false);
            }
        }
        let is_destroy = value[crate::urls::DESTROY].as_bool() == Some(true);
        match engine::ingest_commit_json(db, json, &engine::CommitIngestOpts::peer()).await {
            // Reconcile re-sends a signed tombstone for a subject that was
            // destroyed and then re-created. The core refuses that replay,
            // which is right, but failing the session makes the link redial
            // and get the same stale destroy again, forever. The resource is
            // alive and unchanged here, so the replay is a settled no-op.
            Err(err)
                if is_destroy && err.code == crate::sync::protocol::error_code::DESTROY_SETTLED =>
            {
                Ok(true)
            }
            // Signed by someone who may not do this here. It changes nothing,
            // and is no reason to end the link for the rest of the drive.
            Err(err) if err.code == protocol::error_code::UNAUTHORIZED_WRITE => {
                tracing::info!("[browser_peer] left out a commit on {subject}: {err}");
                Ok(false)
            }
            // Nor is a commit signed with a key that the signer has replaced. If
            // it is a deletion, the next reconcile passes it on.
            Err(err) if super::agent_logs::has_replaced_key(db, json).await => {
                tracing::info!("[browser_peer] left out a commit on {subject}: {err}");
                Ok(false)
            }
            result => {
                result?;
                out.changed.push(subject.into());
                Ok(true)
            }
        }
    }
}

#[cfg(all(test, feature = "db"))]
mod tests {
    use super::*;
    use crate::db::trees::Tree;
    async fn fixture() -> (Db, crate::agents::Agent, String, BrowserPeerSession) {
        let db = Db::init_temp(&format!(
            "browser-peer-{}-{}",
            {
                static NEXT: std::sync::atomic::AtomicUsize =
                    std::sync::atomic::AtomicUsize::new(0);
                NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            },
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
        .await
        .unwrap();
        let (agent, drive) = db.setup("Alice").await.unwrap();
        let session = BrowserPeerSession::new(drive.clone(), None, "a".repeat(64)).unwrap();
        (db, agent, drive, session)
    }
    async fn authenticate(db: &Db, agent: &crate::agents::Agent, session: &mut BrowserPeerSession) {
        let auth = protocol::encode_auth(agent, &session.proof_subject).unwrap();
        let output = session.handle(db, &auth).await.unwrap();
        assert_eq!(output.frames[0][0], protocol::tag::AUTH_OK);
    }
    #[tokio::test]
    async fn refuses_pre_auth_and_closes_session() {
        let (db, agent, _, mut session) = fixture().await;
        assert!(session
            .handle(&db, &[protocol::tag::SYNC_OK])
            .await
            .is_err());
        let auth = protocol::encode_auth(&agent, &session.proof_subject).unwrap();
        assert!(session.handle(&db, &auth).await.is_err());
    }
    #[tokio::test]
    async fn refuses_replayed_channel_proof() {
        let (db, agent, drive, mut session) = fixture().await;
        let wrong = protocol::encode_auth(&agent, &format!("{drive}#{}", "b".repeat(64))).unwrap();
        assert!(session.handle(&db, &wrong).await.is_err());
    }
    #[tokio::test]
    async fn refuses_unexpected_identity() {
        let (db, agent, _, mut session) = fixture().await;
        session.expected_peer = Some("did:ad:agent:someone-else".into());
        let auth = protocol::encode_auth(&agent, &session.proof_subject).unwrap();
        assert!(session.handle(&db, &auth).await.is_err());
    }
    #[tokio::test]
    async fn skips_a_subject_kept_in_another_drive_without_writing() {
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let foreign = db.create_drive("Other").await.unwrap();
        let before = db
            .kv
            .get(Tree::LoroSnapshots, foreign.as_bytes())
            .unwrap()
            .unwrap();
        // The peer claims the other drive's resource for this drive.
        let doc = AtomicLoroDoc::from_snapshot(&before).unwrap();
        doc.set_property(crate::urls::NAME, &crate::Value::String("Taken".into()))
            .unwrap();
        let bytes = doc.export_snapshot();
        let frames =
            protocol::encode_sync_push_chunks(&drive, &[(foreign.as_str(), bytes.as_slice())]);
        // Left out, and the rest of the drive keeps syncing.
        let output = session.handle(&db, &frames[0]).await.unwrap();
        assert_eq!(output.frames.last().unwrap()[0], protocol::tag::SYNC_OK);
        assert_eq!(
            db.kv
                .get(Tree::LoroSnapshots, foreign.as_bytes())
                .unwrap()
                .unwrap(),
            before
        );
        assert!(!session.closed);
    }
    /// Items in the drive with another stamp, as older clients made them and as
    /// moving a folder leaves them, are sent and taken, whatever order they are in and without ending the
    /// session. One that belongs to another drive is still not.
    #[tokio::test]
    async fn exchanges_items_with_another_stamp() {
        let (source, alice, drive, mut sending) = fixture().await;
        authenticate(&source, &alice, &mut sending).await;
        let mut asked = engine::stamped_with_ontology(&source, &drive)
            .await
            .to_vec();
        // And what is in a folder that was moved here from another drive.
        let other = source.create_drive("Other").await.unwrap();
        let make = |parent: String| {
            let source = &source;
            async move {
                let class = crate::urls::FOLDER;
                let made = source.create_resource(class, &parent, "Item", None).await;
                made.unwrap()
            }
        };
        let moved = make(other).await;
        asked.extend([moved.clone(), make(moved.clone()).await]);
        let mut folder = source.get_resource(&moved.into()).await.unwrap();
        folder
            .set_unsafe(
                crate::urls::PARENT.into(),
                crate::Value::AtomicUrl(drive.as_str().into()),
            )
            .unwrap();
        folder.save_locally(&source).await.unwrap();
        asked.push(drive.clone());
        asked.reverse();
        asked.rotate_left(1);
        for subject in &asked {
            assert!(sending.can_send(&source, subject).await, "{subject}");
        }
        let none = Default::default();
        let diff = protocol::encode_sync_diff(&drive, &asked, &[], &[], &none, &Default::default());
        let sent = sending.handle(&source, &diff).await.unwrap().frames;
        assert_eq!(sent.len(), 1);

        let sink = Db::init_temp("browser_peer_folder_stamp").await.unwrap();
        let peer = Some(alice.subject.to_string());
        let mut session = BrowserPeerSession::new(drive.clone(), peer, "c".repeat(64)).unwrap();
        authenticate(&sink, &alice, &mut session).await;
        // Sent again: what is stored now is taken as well.
        for _ in 0..2 {
            session.handle(&sink, &sent[0]).await.unwrap();
        }
        for subject in asked {
            assert!(session.can_send(&sink, &subject).await, "{subject}");
        }

        let stray = "atomic:stray";
        let doc = AtomicLoroDoc::new();
        for (property, value) in [
            (crate::urls::PARENT, "atomic:not-here"),
            (crate::urls::DRIVE_PROP, "atomic:another-drive"),
        ] {
            doc.set_property(property, &crate::Value::AtomicUrl(value.into()))
                .unwrap();
        }
        let push = protocol::encode_sync_push(&drive, &[(stray, &doc.export_snapshot())], true);
        session.handle(&sink, &push).await.unwrap();
        assert!(sink.get_resource(&stray.into()).await.is_err());
    }
    #[tokio::test]
    async fn accepts_authenticated_same_drive_snapshot() {
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let bytes = db
            .kv
            .get(Tree::LoroSnapshots, drive.as_bytes())
            .unwrap()
            .unwrap();
        let frames =
            protocol::encode_sync_push_chunks(&drive, &[(drive.as_str(), bytes.as_slice())]);
        let result = session.handle(&db, &frames[0]).await.unwrap();
        assert_eq!(result.changed, vec![drive]);
        assert_eq!(result.frames[0][0], protocol::tag::SYNC_OK);
    }
    #[tokio::test]
    async fn reader_cannot_push_snapshots() {
        let (db, owner, drive, mut session) = fixture().await;
        let reader = crate::agents::Agent::new(Some("Reader")).unwrap();
        let mut resource = db.get_resource(&drive.as_str().into()).await.unwrap();
        resource
            .set_unsafe(
                crate::urls::READ.into(),
                crate::Value::ResourceArray(vec![
                    owner.subject.to_string().into(),
                    reader.subject.to_string().into(),
                ]),
            )
            .unwrap();
        db.add_resource(&resource).await.unwrap();
        authenticate(&db, &reader, &mut session).await;
        let bytes = db
            .kv
            .get(Tree::LoroSnapshots, drive.as_bytes())
            .unwrap()
            .unwrap();
        let doc = AtomicLoroDoc::from_snapshot(&bytes).unwrap();
        doc.set_property(crate::urls::NAME, &crate::Value::String("Theirs".into()))
            .unwrap();
        let changed = doc.export_snapshot();
        let frame =
            protocol::encode_sync_push_chunks(&drive, &[(drive.as_str(), changed.as_slice())])
                .remove(0);
        let output = session.handle(&db, &frame).await.unwrap();
        assert!(output.changed.is_empty() && output.frames.is_empty());
        assert_eq!(
            db.kv
                .get(Tree::LoroSnapshots, drive.as_bytes())
                .unwrap()
                .unwrap(),
            bytes
        );
    }

    /// A session on a device without anything, with `agent` authenticated.
    async fn bootstrapping(agent: &crate::agents::Agent, drive: &str) -> (Db, BrowserPeerSession) {
        let (db, _, _, _) = fixture().await;
        let peer = Some(agent.subject.to_string());
        let mut session = BrowserPeerSession::new(drive.into(), peer, "d".repeat(64)).unwrap();
        authenticate(&db, agent, &mut session).await;
        (db, session)
    }

    /// What a released app sends right after it accepted an invite: changes to
    /// a drive this device does not have yet.
    #[tokio::test]
    async fn a_change_to_a_drive_that_is_not_here_yet_is_left_out() {
        let (source, alice, drive, mut sending) = fixture().await;
        authenticate(&source, &alice, &mut sending).await;
        let whole = source.get_loro_snapshot_bytes(&drive).unwrap();
        let doc = AtomicLoroDoc::from_snapshot(&whole).unwrap();
        let before = doc.oplog_vv();
        doc.set_property(crate::urls::NAME, &crate::Value::String("Later".into()))
            .unwrap();
        let change = doc.export_updates_since(&before);
        let nothing = AtomicLoroDoc::new().export_all_updates();

        let (db, mut session) = bootstrapping(&alice, &drive).await;
        for bytes in [&nothing, &change] {
            let push = protocol::encode_sync_push(&drive, &[(drive.as_str(), bytes)], true);
            let output = session.handle(&db, &push).await.unwrap();
            assert!(output.changed.is_empty());
            assert!(db.get_loro_snapshot_bytes(&drive).is_none());
            assert!(db.get_resource_shallow(&drive.as_str().into()).is_err());
        }
        let commit = serde_json::json!({
            crate::urls::SUBJECT: drive,
            crate::urls::SIGNER: alice.subject.to_string(),
            crate::urls::LORO_UPDATE: crate::agents::encode_base64(&change),
            crate::urls::SIGNATURE: "never looked at",
            crate::urls::CREATED_AT: 1,
        });
        let commit = protocol::encode_commit(1, &commit.to_string());
        let output = session.handle(&db, &commit).await.unwrap();
        assert!(output.changed.is_empty() && output.frames.is_empty());

        // The whole drive then arrives over the same session.
        let push = protocol::encode_sync_push(&drive, &[(drive.as_str(), &whole)], true);
        let output = session.handle(&db, &push).await.unwrap();
        assert_eq!(output.changed, vec![drive.clone()]);
        assert!(db.get_loro_snapshot_bytes(&drive).is_some());
    }

    /// A drive with `items` folders that `reader` may only read, on a device
    /// of `reader`, with the session that serves their other device.
    async fn read_only_drive(
        reader: &crate::agents::Agent,
        items: usize,
    ) -> (Db, String, BrowserPeerSession) {
        let (db, owner, drive, session) = fixture().await;
        let mut root = db.get_resource(&drive.as_str().into()).await.unwrap();
        let read = [&owner, reader].map(|agent| agent.subject.to_string().into());
        root.set_unsafe(
            crate::urls::READ.into(),
            crate::Value::ResourceArray(read.into()),
        )
        .unwrap();
        db.add_resource(&root).await.unwrap();
        for i in 0..items {
            db.create_resource(crate::urls::FOLDER, &drive, &format!("Item {i}"), None)
                .await
                .unwrap();
        }
        let mut session = session.with_own_agent(Some(reader.subject.to_string()));
        authenticate(&db, reader, &mut session).await;
        (db, drive, session)
    }

    /// A reader's app can have something in the drive that its owner refuses. It
    /// offers that at every round, and the rest must keep going.
    #[tokio::test]
    async fn what_a_reader_may_not_write_is_left_out_and_the_link_stays() {
        let reader = crate::agents::Agent::new(Some("Reader")).unwrap();
        let (db, drive, session) = read_only_drive(&reader, 1).await;
        let mut session = session.with_own_agent(None);
        // The reader's device: the same drive, and a document of their own.
        let (theirs, _, _, _) = fixture().await;
        let whole = db.get_loro_snapshot_bytes(&drive).unwrap();
        let push = protocol::encode_sync_push(&drive, &[(drive.as_str(), &whole)], true);
        let push = protocol::decode_sync_push(&push[1..]).unwrap();
        engine::import_sync_push(&push, &theirs, &ForAgent::Sudo, false)
            .await
            .unwrap();
        theirs.set_default_agent(reader.clone());
        let doc = theirs
            .create_resource(crate::urls::FOLDER, &drive, "By the reader", None)
            .await
            .unwrap();
        let bytes = theirs.get_loro_snapshot_bytes(&doc).unwrap();

        let none = Default::default();
        let subjects = [doc.clone()];
        let offer =
            protocol::encode_sync_diff(&drive, &[], &subjects, &[], &none, &Default::default());
        let push = protocol::encode_sync_push(&drive, &[(doc.as_str(), &bytes)], true);
        let destroy = serde_json::json!({
            crate::urls::SUBJECT: doc,
            crate::urls::SIGNER: reader.subject.to_string(),
            crate::urls::DESTROY: true,
        });
        let destroy = protocol::encode_commit(1, &destroy.to_string());
        session.rounds = Rounds::settled_for_test(db.write_log().generation());
        assert!(session.reconcile_due(&db).await);
        for frame in [&push, &offer, &push, &destroy] {
            let output = session.handle(&db, frame).await.unwrap();
            assert!(output.changed.is_empty() && output.frames.is_empty());
        }
        assert!(!db.has_resource_locally(&doc));
        assert!(session.can_send(&db, &drive).await);
        assert!(!session.reconcile_due(&db).await, "nothing left to ask");
    }

    /// The same for a commit: a real one, on something the owner has.
    #[tokio::test]
    async fn a_readers_deletion_is_left_out_and_the_link_stays() {
        let reader = crate::agents::Agent::new(Some("Reader")).unwrap();
        let (db, drive, mut session) = read_only_drive(&reader, 0).await;
        let item = db
            .create_resource(crate::urls::FOLDER, &drive, "Kept", None)
            .await
            .unwrap();
        let resource = db.get_resource(&item.as_str().into()).await.unwrap();
        let mut builder = crate::commit::CommitBuilder::new(item.as_str().into());
        builder.destroy(true);
        let commit = builder.sign(&reader, &db, &resource).await.unwrap();
        let json = crate::client::commit_to_wire_json(&commit, &db)
            .await
            .unwrap();
        let output = session
            .handle(&db, &protocol::encode_commit(1, &json))
            .await
            .unwrap();
        assert!(output.changed.is_empty() && output.frames.is_empty());
        assert!(db.has_resource_locally(&item));
        assert!(session.can_send(&db, &drive).await);
    }

    /// What this device says it has of the drive.
    async fn sync_frame(db: &Db, drive: &str, agent: &ForAgent) -> Vec<u8> {
        let mut vvs = std::collections::HashMap::new();
        if db.get_resource(&drive.into()).await.is_ok() {
            for (subject, vv) in engine::drive_items_for(db, drive, agent).await.unwrap() {
                vvs.insert(subject, vv.into_iter().collect());
            }
        }
        protocol::encode_sync_sparse(drive, "", &vvs)
    }

    fn pushes(output: &BrowserPeerOutput) -> Vec<Vec<u8>> {
        let is_push = |frame: &&Vec<u8>| frame[0] == protocol::tag::SYNC_PUSH;
        output.frames.iter().filter(is_push).cloned().collect()
    }

    /// One `SYNC` of the receiving device, and what comes back for it. The
    /// channel loses the push `lost`. Returns how many pushes were sent.
    async fn round(
        (source, sending): (&Db, &mut BrowserPeerSession),
        (db, receiving): (&Db, &mut BrowserPeerSession),
        agent: &ForAgent,
        lost: Option<usize>,
    ) -> usize {
        let ask = sync_frame(db, &sending.drive, agent).await;
        let mut pushed = 0;
        for frame in sending.handle(source, &ask).await.unwrap().frames {
            if frame[0] == protocol::tag::SYNC_PUSH {
                pushed += 1;
                if lost == Some(pushed - 1) {
                    continue;
                }
            }
            for answer in receiving.handle(db, &frame).await.unwrap().frames {
                sending.handle(source, &answer).await.unwrap();
            }
        }
        pushed
    }

    /// The transport leaves out a frame when too much is waiting. The last push
    /// then arrives without everything before it.
    #[tokio::test]
    async fn a_first_copy_of_which_a_push_was_lost_is_finished_later() {
        let reader = crate::agents::Agent::new(Some("Reader")).unwrap();
        let me = ForAgent::from(&reader);
        let own = Some(reader.subject.to_string());
        let (source, drive, mut sending) = read_only_drive(&reader, 230).await;
        let (db, session) = bootstrapping(&reader, &drive).await;
        let mut receiving = session.with_own_agent(own);
        let root = source.get_loro_snapshot_bytes(&drive).unwrap();
        let first = protocol::encode_sync_push(&drive, &[(drive.as_str(), &root)], false);
        receiving.handle(&db, &first).await.unwrap();

        let (a, b) = ((&source, &mut sending), (&db, &mut receiving));
        assert!(round(a, b, &me, Some(0)).await > 2);
        assert!(first_transfer::is_cut_off(&db, &drive), "a part is missing");

        // The same single push is lost time and again: it is tried again, but
        // not in every round.
        let mut tries = 0;
        for _ in 0..40 {
            let (a, b) = ((&source, &mut sending), (&db, &mut receiving));
            tries += round(a, b, &me, Some(0)).await;
        }
        assert!((3..10).contains(&tries), "{tries} tries");
        assert!(first_transfer::is_cut_off(&db, &drive));

        for _ in 0..40 {
            let (a, b) = ((&source, &mut sending), (&db, &mut receiving));
            round(a, b, &me, None).await;
        }
        assert!(!first_transfer::is_unfinished(&db, &drive));
        let count = |db: Db| {
            let (drive, me) = (drive.clone(), me.clone());
            async move { engine::drive_items_for(&db, &drive, &me).await.unwrap() }
        };
        assert_eq!(count(db).await.len(), count(source).await.len());
    }

    /// A device that has only a part itself cannot say that nothing is missing.
    #[tokio::test]
    async fn half_a_copy_does_not_finish_another() {
        let reader = crate::agents::Agent::new(Some("Reader")).unwrap();
        let me = ForAgent::from(&reader);
        let (source, drive, mut sending) = read_only_drive(&reader, 2).await;
        let (db, session) = bootstrapping(&reader, &drive).await;
        let mut receiving = session.with_own_agent(Some(reader.subject.to_string()));
        first_transfer::started(&source, &drive).unwrap();
        for _ in 0..3 {
            round((&source, &mut sending), (&db, &mut receiving), &me, None).await;
            assert!(first_transfer::is_cut_off(&db, &drive));
        }
        first_transfer::completed(&source, &drive, "", true).unwrap();
        round((&source, &mut sending), (&db, &mut receiving), &me, None).await;
        assert!(!first_transfer::is_unfinished(&db, &drive));
    }

    /// Only the device of the same agent may bring a profile, and only its own.
    #[tokio::test]
    async fn a_peer_cannot_change_somebody_elses_agent() {
        let mallory = crate::agents::Agent::new(Some("Mallory")).unwrap();
        let named = |agent: &crate::agents::Agent, name: &str| {
            let mut resource = agent.to_resource().unwrap();
            let name = crate::Value::String(name.into());
            resource.set_unsafe(crate::urls::NAME.into(), name).unwrap();
            resource
        };
        let forger = Db::init_temp("browser_peer_forger").await.unwrap();
        for same_agent in [false, true] {
            let (db, owner, _, session) = fixture().await;
            let me = owner.subject.to_string();
            let mut session = session.with_own_agent(Some(me.clone()));
            let peer = if same_agent { &owner } else { &mallory };
            if !same_agent {
                // Allowed in, with every right on the drive.
                let drive = session.drive.as_str().into();
                let mut root = db.get_resource(&drive).await.unwrap();
                for right in [crate::urls::READ, crate::urls::WRITE] {
                    let both = [&owner, &mallory].map(|a| a.subject.to_string().into());
                    root.set_unsafe(right.into(), crate::Value::ResourceArray(both.into()))
                        .unwrap();
                }
                db.add_resource(&root).await.unwrap();
            }
            authenticate(&db, peer, &mut session).await;
            let victim = if same_agent { &mallory } else { &owner };
            forger.add_resource(&named(victim, "Forged")).await.unwrap();
            let subject = crate::identifiers::canonicalize_scheme(&victim.subject.to_string());
            let bytes = forger.get_loro_snapshot_bytes(&subject).unwrap();
            let entry = [(subject.as_str(), bytes.as_slice())];
            // Under that agent's own id, or hidden in one that may be sent.
            let own = crate::identifiers::canonicalize_scheme(&me);
            let about = if same_agent { &own } else { &subject };
            let push = protocol::encode_sync_push(about, &entry, true);
            assert!(session.handle(&db, &push).await.is_err());
            let held = db.get_resource(&subject.as_str().into()).await.unwrap();
            assert_ne!(
                held.get(crate::urls::NAME).map(|n| n.to_string()).ok(),
                Some("Forged".to_string())
            );
        }
    }

    /// A drive that somebody shared to read comes over to the person's other
    /// device, also when the first copy was cut off. After that a push changes
    /// nothing there, and does not end the link or come again and again.
    #[tokio::test]
    async fn an_own_device_brings_a_drive_the_person_may_only_read() {
        let reader = crate::agents::Agent::new(Some("Reader")).unwrap();
        let me = ForAgent::from(&reader);
        let (source, drive, mut sending) = read_only_drive(&reader, 230).await;
        let (db, session) = bootstrapping(&reader, &drive).await;
        let mut session = session.with_own_agent(Some(reader.subject.to_string()));

        let ask = sync_frame(&db, &drive, &me).await;
        let sent = pushes(&sending.handle(&source, &ask).await.unwrap());
        assert!(sent.len() > 2, "comes in chunks");
        // The drive itself can be in any of them; here it comes first.
        let root = source.get_loro_snapshot_bytes(&drive).unwrap();
        let first = protocol::encode_sync_push(&drive, &[(drive.as_str(), &root)], false);
        session.handle(&db, &first).await.unwrap();
        assert!(first_transfer::is_cut_off(&db, &drive));

        // Cut off here. A new link brings the rest.
        let peer = Some(reader.subject.to_string());
        let new_session = |db: Db, drive: String| {
            let (peer, reader) = (peer.clone(), &reader);
            async move {
                let mut session = BrowserPeerSession::new(drive, peer.clone(), "e".repeat(64))
                    .unwrap()
                    .with_own_agent(peer);
                authenticate(&db, reader, &mut session).await;
                session
            }
        };
        let mut session = new_session(db.clone(), drive.clone()).await;
        let mut sending = new_session(source.clone(), drive.clone()).await;
        let ask = sync_frame(&db, &drive, &me).await;
        for frame in pushes(&sending.handle(&source, &ask).await.unwrap()) {
            session.handle(&db, &frame).await.unwrap();
        }
        round((&source, &mut sending), (&db, &mut session), &me, None).await;
        assert!(!first_transfer::is_unfinished(&db, &drive));
        let items = |db: Db| {
            let (drive, me) = (drive.clone(), me.clone());
            async move {
                engine::drive_items_for(&db, &drive, &me)
                    .await
                    .unwrap()
                    .len()
            }
        };
        assert!(items(db.clone()).await > 230);
        assert_eq!(items(db.clone()).await, items(source.clone()).await);

        // Not cut off, in the order the chunks have.
        let (whole, receiving) = bootstrapping(&reader, &drive).await;
        let mut receiving = receiving.with_own_agent(Some(reader.subject.to_string()));
        for frame in &sent {
            receiving.handle(&whole, frame).await.unwrap();
        }
        round((&source, &mut sending), (&whole, &mut receiving), &me, None).await;
        assert!(!first_transfer::is_unfinished(&whole, &drive));
        assert_eq!(items(whole).await, items(source.clone()).await);

        // Nothing but a commit of someone who may write it changes it now.
        let page = source
            .create_resource(crate::urls::FOLDER, &drive, "Later", None)
            .await
            .unwrap();
        let ask = sync_frame(&db, &drive, &me).await;
        let later = pushes(&sending.handle(&source, &ask).await.unwrap());
        assert_eq!(later.len(), 1);
        let output = session.handle(&db, &later[0]).await.unwrap();
        assert!(output.changed.is_empty());
        assert_eq!(output.frames[0][0], protocol::tag::SYNC_OK);
        assert!(!db.has_resource_locally(&page));
        assert!(session.can_send(&db, &drive).await);
        assert!(pushes(&sending.handle(&source, &ask).await.unwrap()).is_empty());
    }

    /// Being the same agent is what counts: not somebody else who may read the
    /// drive, nor the own agent when the drive does not let it in.
    #[tokio::test]
    async fn a_first_copy_that_may_only_be_read_comes_from_an_own_device_alone() {
        let reader = crate::agents::Agent::new(Some("Reader")).unwrap();
        let (source, drive, _) = read_only_drive(&reader, 0).await;
        let whole = source.get_loro_snapshot_bytes(&drive).unwrap();
        let push = protocol::encode_sync_push(&drive, &[(drive.as_str(), &whole)], true);

        let me = crate::agents::Agent::new(Some("Me")).unwrap();
        for (peer, own) in [(&reader, Some(&me)), (&reader, None), (&me, Some(&me))] {
            let (db, session) = bootstrapping(peer, &drive).await;
            let mut session = session.with_own_agent(own.map(|a| a.subject.to_string()));
            assert!(session.handle(&db, &push).await.is_err());
            assert!(db.get_loro_snapshot_bytes(&drive).is_none());
        }
    }

    /// The whole of an unknown drive still needs a peer who may write it.
    #[tokio::test]
    async fn an_unknown_drive_is_refused_from_someone_who_may_not_write_it() {
        let (source, _, drive, _) = fixture().await;
        let whole = source.get_loro_snapshot_bytes(&drive).unwrap();
        let other = crate::agents::Agent::new(Some("Other")).unwrap();
        let (db, mut session) = bootstrapping(&other, &drive).await;
        let push = protocol::encode_sync_push(&drive, &[(drive.as_str(), &whole)], true);
        assert!(session.handle(&db, &push).await.is_err());
        assert!(db.get_loro_snapshot_bytes(&drive).is_none());
    }

    #[tokio::test]
    async fn forged_commit_is_rejected_without_changing_state() {
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let bytes = db
            .kv
            .get(Tree::LoroSnapshots, drive.as_bytes())
            .unwrap()
            .unwrap();
        let json = serde_json::json!({
            crate::urls::SUBJECT: drive,
            crate::urls::SIGNER: agent.subject.to_string(),
            crate::urls::LORO_UPDATE: crate::agents::encode_base64(&bytes),
            crate::urls::SIGNATURE: "invalid-signature",
            crate::urls::CREATED_AT: 1,
        })
        .to_string();
        let frame = protocol::encode_commit(1, &json);
        assert!(session.handle(&db, &frame).await.is_err());
        assert_eq!(
            db.kv
                .get(Tree::LoroSnapshots, drive.as_bytes())
                .unwrap()
                .unwrap(),
            bytes
        );
    }

    #[tokio::test]
    async fn outgoing_access_is_rechecked_after_revocation() {
        let (db, owner, drive, mut session) = fixture().await;
        let reader = crate::agents::Agent::new(Some("Reader")).unwrap();
        let mut resource = db.get_resource(&drive.as_str().into()).await.unwrap();
        resource
            .set_unsafe(
                crate::urls::READ.into(),
                crate::Value::ResourceArray(vec![reader.subject.to_string().into()]),
            )
            .unwrap();
        db.add_resource(&resource).await.unwrap();
        authenticate(&db, &reader, &mut session).await;
        assert!(session.can_send(&db, &drive).await);
        resource
            .set_unsafe(
                crate::urls::READ.into(),
                crate::Value::ResourceArray(vec![owner.subject.to_string().into()]),
            )
            .unwrap();
        db.add_resource(&resource).await.unwrap();
        assert!(!session.can_send(&db, &drive).await);
    }
    #[tokio::test]
    async fn delayed_mesh_snapshot_does_not_resurrect_a_tombstone() {
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let subject = "did:ad:deleted-mesh-child";
        super::super::tombstones::record_tombstone(&db, subject);
        let bytes = db
            .kv
            .get(Tree::LoroSnapshots, drive.as_bytes())
            .unwrap()
            .unwrap();
        let frames = protocol::encode_sync_push_chunks(&drive, &[(subject, bytes.as_slice())]);
        session.handle(&db, &frames[0]).await.unwrap();
        assert!(db
            .kv
            .get(Tree::LoroSnapshots, subject.as_bytes())
            .unwrap()
            .is_none());
        assert!(session.can_send(&db, &drive).await);
    }

    #[tokio::test]
    async fn an_unsigned_removal_deletes_nothing_and_keeps_the_session() {
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let page = db
            .create_resource(crate::urls::FOLDER, &drive, "Keep me", None)
            .await
            .unwrap();
        let frame = protocol::encode_sync_diff(
            &drive,
            &[],
            &[],
            std::slice::from_ref(&page),
            &Default::default(),
            &Default::default(),
        );
        let output = session.handle(&db, &frame).await.unwrap();
        assert!(output.changed.is_empty());
        assert!(db.has_resource_locally(&page));
        assert!(session.can_send(&db, &drive).await);
    }

    #[tokio::test]
    async fn delayed_mesh_pull_skips_deleted_resources_but_rejects_unknown_ones() {
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let deleted = "did:ad:deleted-before-pull".to_string();
        super::super::tombstones::record_tombstone(&db, &deleted);
        let frame = protocol::encode_sync_diff(
            &drive,
            &[deleted, drive.clone()],
            &[],
            &[],
            &Default::default(),
            &Default::default(),
        );
        let output = session.handle(&db, &frame).await.unwrap();
        let push = protocol::decode_sync_push(&output.frames[0][1..]).unwrap();
        assert_eq!(push.entries.len(), 1);
        assert_eq!(push.entries[0].subject, drive);
        assert!(session.can_send(&db, &drive).await);

        let unknown = protocol::encode_sync_diff(
            &drive,
            &["did:ad:never-existed".into()],
            &[],
            &[],
            &Default::default(),
            &Default::default(),
        );
        assert!(session.handle(&db, &unknown).await.is_err());
    }

    #[tokio::test]
    async fn replayed_destroy_of_a_recreated_subject_does_not_fail_the_session() {
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let subject = crate::Subject::from_raw(&drive, None);
        let resource = db.get_resource(&subject).await.unwrap();
        let mut builder = crate::commit::CommitBuilder::new(subject.clone());
        builder.destroy(true);
        let json = builder
            .sign(&agent, &db, &resource)
            .await
            .unwrap()
            .into_resource(&db)
            .await
            .unwrap()
            .to_json_ad(None)
            .unwrap();
        let frame = protocol::encode_commit(1, &json);

        let first = session.handle(&db, &frame).await.unwrap();
        assert_eq!(first.changed, vec![drive.clone()]);
        assert!(db.get_resource(&subject).await.is_err());

        // The private drive has a deterministic subject, so a repeat genesis
        // brings back the very same subject after its destroy.
        db.ensure_private_drive().await.unwrap();
        assert!(db.get_resource(&subject).await.is_ok());

        let replay = session.handle(&db, &frame).await.unwrap();
        assert!(replay.changed.is_empty());
        assert!(db.get_resource(&subject).await.is_ok());
    }

    #[tokio::test]
    async fn independent_edges_can_complete_the_same_blob_request() {
        let (db, agent, drive, mut first) = fixture().await;
        let mut second = BrowserPeerSession::new(drive, None, "b".repeat(64)).unwrap();
        authenticate(&db, &agent, &mut first).await;
        authenticate(&db, &agent, &mut second).await;
        let bytes = b"mesh blob";
        let hash = *blake3::hash(bytes).as_bytes();
        first.pending_blobs.insert(hash);
        second.pending_blobs.insert(hash);
        let frame = protocol::encode_blob_response(&hash, bytes);
        assert!(first.handle(&db, &frame).await.unwrap().frames.is_empty());
        assert!(second.handle(&db, &frame).await.unwrap().frames.is_empty());
        assert_eq!(db.get_blob(&hash).await.unwrap().unwrap(), bytes);
    }

    /// A File in `drive` that is stored in these chunks. They are not put here.
    async fn file_in_chunks(db: &Db, drive: &str, chunks: &[Vec<u8>]) {
        use crate::{identifiers::blob_subject, urls, Value};
        let blob = |bytes: &[u8]| blob_subject(blake3::hash(bytes).to_hex().as_str());
        let refs = chunks.iter().map(|chunk| blob(chunk).into()).collect();
        let props = vec![
            (urls::BLOB, Value::AtomicUrl(blob(&chunks.concat()).into())),
            (urls::CHUNKS, Value::ResourceArray(refs)),
        ];
        db.create_resource(urls::FILE, drive, "large", Some(props))
            .await
            .unwrap();
    }

    fn requested(frames: &[Vec<u8>]) -> Vec<[u8; 32]> {
        frames
            .iter()
            .filter(|frame| frame[0] == protocol::tag::BLOB_REQUEST)
            .map(|frame| protocol::decode_blob_request(&frame[1..]).unwrap())
            .collect()
    }

    #[tokio::test]
    async fn a_file_in_chunks_is_asked_for_and_given_chunk_by_chunk() {
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let chunks: Vec<Vec<u8>> = (0..9u8).map(|n| vec![n; 10]).collect();
        file_in_chunks(&db, &drive, &chunks).await;
        let of = |hash: &[u8; 32]| {
            let is = |chunk: &&Vec<u8>| blake3::hash(chunk).as_bytes() == hash;
            chunks.iter().find(is).unwrap()
        };

        let sync = protocol::encode_sync_probe(&drive, "");
        let mut asked = requested(&session.handle(&db, &sync).await.unwrap().frames);
        let mut answers = 0;
        while let Some(hash) = asked.pop() {
            let answer = protocol::encode_blob_response(&hash, of(&hash));
            let more = session.handle(&db, &answer).await.unwrap();
            asked.extend(requested(&more.frames));
            answers += 1;
        }
        assert_eq!(answers, 9);

        for chunk in &chunks {
            let hash = *blake3::hash(chunk).as_bytes();
            let request = protocol::encode_blob_request(&hash);
            let answer = session.handle(&db, &request).await.unwrap().frames;
            assert_eq!(answer, [protocol::encode_blob_response(&hash, chunk)]);
        }
    }

    #[tokio::test]
    async fn a_chunk_of_a_file_in_another_drive_is_refused() {
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let other = db.create_drive("Other").await.unwrap();
        let (mine, theirs) = (b"in this drive".to_vec(), b"in another".to_vec());
        file_in_chunks(&db, &drive, std::slice::from_ref(&mine)).await;
        file_in_chunks(&db, &other, std::slice::from_ref(&theirs)).await;
        let mut request = Vec::new();
        for bytes in [&mine, &theirs] {
            let hash = *blake3::hash(bytes).as_bytes();
            db.put_blob(&hash, bytes).await.unwrap();
            request.push(protocol::encode_blob_request(&hash));
        }
        assert_eq!(
            session.handle(&db, &request[0]).await.unwrap().frames.len(),
            1
        );
        assert!(session.handle(&db, &request[1]).await.is_err());
    }

    /// The hash is in a file of this drive that the peer may not read, and in
    /// one of another drive that everybody may.
    #[tokio::test]
    async fn a_chunk_of_a_file_this_peer_may_not_read_is_refused() {
        use crate::{urls, Value};
        let (db, _, drive, mut session) = fixture().await;
        let chunk = b"shared".to_vec();
        let hash = *blake3::hash(&chunk).as_bytes();
        db.put_blob(&hash, &chunk).await.unwrap();
        let other = db.create_drive("Public").await.unwrap();
        let mut public = db.get_resource(&other.as_str().into()).await.unwrap();
        let everybody = Value::ResourceArray(vec![urls::PUBLIC_AGENT.into()]);
        public.set_unsafe(urls::READ.into(), everybody).unwrap();
        public.save_locally(&db).await.unwrap();
        for drive in [&drive, &other] {
            file_in_chunks(&db, drive, std::slice::from_ref(&chunk)).await;
        }

        session.agent = ForAgent::AgentSubject("did:ad:agent:somebody".into());
        assert!(!session.may_send(&db, &hash).await.unwrap());
        // In a session about that drive it is theirs to have.
        session.drive = other;
        assert!(session.may_send(&db, &hash).await.unwrap());
    }

    #[tokio::test]
    async fn a_file_that_moved_away_with_its_folder_is_refused() {
        use crate::{urls, Value};
        let (db, agent, drive, mut session) = fixture().await;
        authenticate(&db, &agent, &mut session).await;
        let other = db.create_drive("Other").await.unwrap();
        let folder = db
            .create_resource(urls::FOLDER, &drive, "Folder", None)
            .await
            .unwrap();
        let chunk = b"in the folder".to_vec();
        let hash = *blake3::hash(&chunk).as_bytes();
        file_in_chunks(&db, &folder, std::slice::from_ref(&chunk)).await;
        assert!(session.may_send(&db, &hash).await.unwrap());

        let mut moved = db.get_resource(&folder.as_str().into()).await.unwrap();
        for property in [urls::PARENT, urls::DRIVE_PROP] {
            let to = Value::AtomicUrl(other.as_str().into());
            moved.set_unsafe(property.into(), to).unwrap();
        }
        moved.save_locally(&db).await.unwrap();
        let name = hex::encode(hash);
        let file = db.resources_naming_blob(&name).await.unwrap().remove(0);
        assert!(session.in_drive(&db, &file), "its stamp is still behind");
        assert!(!session.may_send(&db, &hash).await.unwrap());
    }
}
