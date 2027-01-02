//! One end of a WebRTC peer link, for a native node such as the desktop app or a
//! phone app. [`super::webrtc`] opens the connections and moves the frames.
//!
//! The browser drives its side of a link from TypeScript (`BrowserPeerSync`):
//! it opens an ordered data channel, exchanges a channel-bound `CHALLENGE`,
//! answers it with a signed `AUTH`, then reconciles with `SYNC` (every two
//! seconds until both sides are level) and forwards its own commits. Everything the browser does with
//! *received* frames is [`BrowserPeerSession`]. This type is the other half
//! for a host that has an agent key and an `atomic_lib` database but no
//! TypeScript: frames in, frames out, the host only moves bytes (the data
//! channel and the signalling are the host's).
//!
//! There is no second sync implementation here. Inbound frames go through the
//! same [`BrowserPeerSession`] the browser's WASM node uses, so drive scope,
//! rights and signed-commit checks are identical. What this adds is the
//! initiating half of the handshake, the `SYNC` the browser builds in
//! `computeDriveSyncState`, and forwarding of local writes.
//!
//! Discovery is not authorization: nothing the data channel carries is
//! trusted before the peer's `AUTH` verifies against this drive's ACLs.
//!
//! The protocol, as the browser speaks it (`browser/lib/src/browser-peer-sync.ts`):
//!
//! 1. both sides send `CHALLENGE` = `{binding}:{64 hex}`, `binding` being the
//!    SHA-256 over both DTLS certificate fingerprints (computed by the host
//!    from the SDPs, see `docs/src/browser-peer-sync.md`);
//! 2. each answers the other's challenge with `AUTH` over `{drive}#{challenge}`;
//! 3. each acknowledges a verified `AUTH` with `AUTH_OK`;
//! 4. once it has verified the peer's `AUTH` and received its `AUTH_OK`, a side
//!    is *ready*: the host then sends a [`WebRtcPeerLink::reconcile_frame`]
//!    whenever [`WebRtcPeerLink::reconcile_due`], and the frames of [`WebRtcPeerLink::next_live_frames`].

use super::browser_peer::BrowserPeerSession;
use super::{engine, protocol, ws_apply};
use crate::agents::{Agent, ForAgent};
use crate::db::EphemeralEvent;
use crate::errors::AtomicResult;
use crate::invite_token::InviteToken;
use crate::{Db, DbEvent, Storelike};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex, Notify};

/// A peer's CHALLENGE is `{64 hex}:{64 hex}`; the browser refuses more.
const MAX_CHALLENGE_FRAME: usize = 256;

/// An `AUTH`, with or without an invite in it. The session has the same cap.
const MAX_AUTH_PAYLOAD: usize = 8191;

/// Where an `AUTH` carries an invite.
const INVITE_FIELD: &str = "browserInvite";

/// What handling one inbound frame produced.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PeerLinkOutput {
    /// Frames to send back over the channel, in order.
    pub frames: Vec<Vec<u8>>,
    /// Subjects that changed locally because of the frame.
    pub changed: Vec<String>,
    /// A presence frame for the UI, when the peer sent one.
    pub ephemeral: Option<Vec<u8>>,
    /// Both directions are authenticated; reconcile and live frames may flow.
    pub ready: bool,
}

struct LinkState {
    session: BrowserPeerSession,
    challenged: bool,
    accepted: bool,
    /// The peer accepts `DRIVE_SCHEMA`; cleared once this link sent it.
    send_schema: bool,
    authenticated: bool,
    /// Our `AUTH`, until the peer proved who it is: the invite goes along when
    /// that is who made it.
    held_auth: Option<Vec<u8>>,
}

impl LinkState {
    fn ready(&self) -> bool {
        self.challenged && self.accepted && self.authenticated
    }
}

/// One authenticated-or-authenticating conversation with one remote peer about
/// one drive. Methods take `&self` so a host can await [`Self::next_live_frames`]
/// while feeding [`Self::handle`].
pub struct WebRtcPeerLink {
    db: Db,
    agent: Agent,
    drive: String,
    binding: String,
    /// The challenge this side sent; the peer has to bring its own.
    challenge: String,
    /// Names this link as the source of what it imports, so the live loop
    /// does not echo it back.
    source: String,
    state: Mutex<LinkState>,
    events: Mutex<broadcast::Receiver<DbEvent>>,
    /// Whose key log was extended on this node.
    agent_logs: Mutex<broadcast::Receiver<crate::agent_log::Key>>,
    /// Presence announced on this node (by the app, or relayed from the server
    /// or another kind of link), waiting to go out to this peer.
    ephemeral: Mutex<broadcast::Receiver<EphemeralEvent>>,
    /// Wakes a pending [`Self::next_live_frames`] when the host closes the link.
    closed: Notify,
    /// Sent to the peer that made it, to be let into the drive.
    invitation: Option<String>,
    /// The invite was sent, over this link or another one of the same room.
    /// With the drive here, once is enough: again would undo it when the owner
    /// took the right back.
    shown: Arc<AtomicBool>,
}

impl WebRtcPeerLink {
    /// Start a link. Returns the link and the `CHALLENGE` frame to send first.
    ///
    /// `binding` is the 64 hex characters that tie this link to the two DTLS
    /// certificates. `expected_peer` pins the remote agent (an invitation's
    /// issuer); needed to bootstrap a drive this node does not hold yet, and
    /// unused otherwise, as the browser does.
    pub fn new(
        db: Db,
        drive: &str,
        binding: &str,
        expected_peer: Option<String>,
    ) -> AtomicResult<(Self, Vec<u8>)> {
        if binding.len() != 64 || !binding.bytes().all(is_lower_hex) {
            return Err("Channel binding must be 64 lowercase hex characters".into());
        }
        // The browser keys rooms and proofs on the canonical spelling.
        let drive = crate::identifiers::canonicalize_scheme(drive);
        let agent = db.get_default_agent()?;
        if agent.private_key.is_none() {
            return Err("Peer links need an agent with its private key".into());
        }
        let challenge = format!("{binding}:{}", protocol::new_challenge_nonce());
        let session = BrowserPeerSession::new(drive.clone(), expected_peer, challenge.clone())?
            .with_own_agent(Some(agent.subject.to_string()));
        let events = Mutex::new(db.subscribe_events());
        let agent_logs = Mutex::new(db.subscribe_agent_logs());
        let ephemeral = Mutex::new(db.subscribe_ephemeral());
        let source = format!("webrtc:{}", &challenge[64..80]);
        Ok((
            Self {
                db,
                agent,
                drive,
                binding: binding.to_string(),
                challenge: challenge.clone(),
                source,
                state: Mutex::new(LinkState {
                    session,
                    challenged: false,
                    accepted: false,
                    send_schema: false,
                    authenticated: false,
                    held_auth: None,
                }),
                events,
                agent_logs,
                ephemeral,
                closed: Notify::new(),
                invitation: None,
                shown: Default::default(),
            },
            protocol::encode_challenge(&challenge),
        ))
    }

    /// Asks to be let in with this invite. It is only sent to a peer that
    /// proves to be the one that made it: whoever holds an invite can use it.
    /// `shown` is shared by the links of a room, see [`Self::shown`].
    pub fn with_invitation(mut self, invitation: Option<String>, shown: Arc<AtomicBool>) -> Self {
        self.invitation = invitation;
        self.shown = shown;
        self
    }

    /// End the link: nothing more is forwarded, and a pending
    /// [`Self::next_live_frames`] returns an error. Call it before dropping
    /// the link, so no task is left waiting on the store.
    pub async fn close(&self) {
        // `notify_one` keeps the permit when nobody waits yet.
        self.closed.notify_one();
        let mut state = self.state.lock().await;
        state.challenged = false;
    }

    /// The canonical drive subject this link syncs.
    pub fn drive(&self) -> &str {
        &self.drive
    }

    /// Handle one frame received from the peer. An error ends the link: close
    /// the channel and let the host redial with backoff.
    pub async fn handle(&self, frame: &[u8]) -> AtomicResult<PeerLinkOutput> {
        let mut state = self.state.lock().await;
        let tag = *frame.first().ok_or("Empty peer frame")?;
        let mut out = PeerLinkOutput::default();
        match tag {
            protocol::tag::CHALLENGE => {
                if state.challenged || frame.len() > MAX_CHALLENGE_FRAME {
                    return Err("Invalid peer challenge".into());
                }
                let remote = protocol::decode_challenge(&frame[1..]).ok_or("Invalid challenge")?;
                let (binding, nonce) = remote.split_once(':').ok_or("Invalid challenge")?;
                if binding != self.binding {
                    return Err("WebRTC channel binding mismatch".into());
                }
                if nonce.len() != 64 || !nonce.bytes().all(is_lower_hex) || remote == self.challenge
                {
                    return Err("Invalid peer challenge".into());
                }
                state.challenged = true;
                let auth = protocol::encode_auth(&self.agent, &format!("{}#{remote}", self.drive))?;
                match &self.invitation {
                    None => {
                        out.frames.extend(state.session.log_before_auth(&self.db));
                        out.frames.push(auth)
                    }
                    Some(_) => state.held_auth = Some(auth),
                }
            }
            protocol::tag::AUTH_OK => {
                if !state.challenged || state.accepted {
                    return Err("Unexpected authentication acknowledgement".into());
                }
                state.accepted = true;
                let accepted = state.session.handle(&self.db, frame).await?;
                out.frames.extend(accepted.frames);
                state.send_schema = protocol::decode_auth_ok(&frame[1..])
                    .iter()
                    .any(|cap| cap == protocol::CAP_DRIVE_SCHEMA);
            }
            _ => {
                let joined = tag == protocol::tag::AUTH
                    && !state.authenticated
                    && self.accept_invite(&state.session, &frame[1..]).await?;
                let result = ws_apply::import_scope(
                    Some(self.source.clone()),
                    state.session.handle(&self.db, frame),
                )
                .await?;
                self.db.flush()?;
                if tag == protocol::tag::AUTH {
                    state.authenticated = true;
                    if let Some(auth) = state.held_auth.take() {
                        let auth = self.invite_along(&state, auth)?;
                        out.frames.extend(state.session.log_before_auth(&self.db));
                        out.frames.push(auth);
                    }
                }
                out.frames.extend(result.frames);
                out.changed = result.changed;
                if joined {
                    // The drive's access list grew: what shows it reads again.
                    out.changed.push(self.drive.clone());
                }
                // The frame was admitted by the session (right agent, right
                // drive, readable). Hand it to everything on this node that
                // listens, the presence hub first, and keep returning it for
                // callers that route it themselves.
                if let Some(frame) = &result.ephemeral {
                    if let Some(decoded) = frame.get(1..).and_then(protocol::decode_ephemeral) {
                        self.db.publish_ephemeral(EphemeralEvent {
                            kind: decoded.kind,
                            drive: decoded.drive,
                            agent: decoded.agent,
                            payload: decoded.payload,
                            from_peer: self.source.clone(),
                        });
                    }
                }
                out.ephemeral = result.ephemeral;
            }
        }
        out.ready = state.ready();
        if out.ready && std::mem::take(&mut state.send_schema) {
            out.frames
                .extend(super::schema::drive_schema_frames(&self.db, &self.drive).await);
        }
        Ok(out)
    }

    /// `auth` with the invite in it, when the peer is who made that.
    fn invite_along(&self, state: &LinkState, auth: Vec<u8>) -> AtomicResult<Vec<u8>> {
        let made_it = |invitation: &&String| {
            InviteToken::decode(invitation)
                .is_ok_and(|token| state.session.is_with(&token.signer.to_string()))
        };
        let Some(invitation) = self.invitation.as_ref().filter(made_it) else {
            return Ok(auth);
        };
        let held = self.db.get_loro_snapshot_bytes(&self.drive).is_some();
        if self.shown.swap(true, Ordering::Relaxed) && held {
            return Ok(auth);
        }
        let mut proof: serde_json::Value = serde_json::from_slice(&auth[1..])?;
        proof[INVITE_FIELD] = invitation.as_str().into();
        let mut auth = vec![protocol::tag::AUTH];
        serde_json::to_writer(&mut auth, &proof)?;
        Ok(auth)
    }

    /// Honours the invite a newcomer sends along with its `AUTH`, as the
    /// browser's `authorizeBrowserInvite` does: grants the access in a commit
    /// signed by this node's agent, so that the session's own rights check
    /// then lets the peer in. `false` when the `AUTH` carries no invite.
    async fn accept_invite(
        &self,
        session: &BrowserPeerSession,
        payload: &[u8],
    ) -> AtomicResult<bool> {
        if payload.len() > MAX_AUTH_PAYLOAD {
            return Err("Peer authentication is too large".into());
        }
        let proof: serde_json::Value = serde_json::from_slice(payload)?;
        let token = match &proof[INVITE_FIELD] {
            serde_json::Value::Null => return Ok(false),
            token => token.as_str().ok_or("Invalid browser invite")?,
        };
        // Prove who asks before anything is granted to them.
        let ForAgent::AgentSubject(invitee) = session.verify_auth(&self.db, payload, None).await?.0
        else {
            return Err("An invite needs a signed-in peer".into());
        };
        let target = InviteToken::decode(token)?.target;
        if crate::identifiers::canonicalize_scheme(target.as_str()) != self.drive {
            return Err("This invite is for another drive".into());
        }
        super::invite_grant::redeem_here(token, &self.db, &invitee.to_string()).await?;
        Ok(true)
    }

    /// Whether it is time for a [`Self::reconcile_frame`]. Ask about every two
    /// seconds. `false` while the two sides are level.
    pub async fn reconcile_due(&self) -> bool {
        self.state
            .lock()
            .await
            .session
            .reconcile_due(&self.db)
            .await
    }

    /// The `SYNC` frame that tells the peer what this node holds of the drive,
    /// built as the browser's `computeDriveSyncState` does. Send it right
    /// after the link is ready and then about every two seconds, when
    /// [`Self::reconcile_due`] says so: it is the catch-up path for everything
    /// the live frames miss. `None` before ready.
    ///
    /// It carries no drive hash, so the peer always compares the vectors, which
    /// are in the frame anyway. The hash that goes with this form of the frame
    /// lists counters by position, without saying whose they are: two devices
    /// that each made one edit apart hash the same when their new Loro peers
    /// sort into the same place, and would be told they are level for good.
    pub async fn reconcile_frame(&self) -> AtomicResult<Option<Vec<u8>>> {
        let state = self.state.lock().await;
        if !state.ready() {
            return Ok(None);
        }
        let drive = crate::Subject::from_raw(&self.drive, self.db.get_base_domain().as_deref());
        let subjects = engine::collect_drive_subjects(&self.db, &drive).await;
        let vvs = engine::build_drive_vvs(&self.db, &subjects);
        // The browser stops a link whose peer lost read access.
        if !vvs.is_empty() && !state.session.can_send(&self.db, &self.drive).await {
            return Err("Peer access removed".into());
        }
        Ok(Some(engine::encode_catch_up(&self.drive, &vvs)))
    }

    /// Waits for a local write, or presence announced on this node, that the
    /// peer may read and returns the frames that carry it. A write by a client
    /// of this node's own server, such as the window of the desktop app, is a
    /// local one ([`engine::is_own_client`]). Writes that arrived
    /// from a peer (this link or another) are not forwarded: the next reconcile
    /// carries them, as in the browser. Presence has no reconcile, so it is
    /// relayed instead, except back to where it came from and except between
    /// two WebRTC links (three nodes in a ring would otherwise pass one update
    /// around forever). Errors only when the store's event channel is gone.
    pub async fn next_live_frames(&self) -> AtomicResult<Vec<Vec<u8>>> {
        let mut events = self.events.lock().await;
        let mut ephemeral = self.ephemeral.lock().await;
        let mut agent_logs = self.agent_logs.lock().await;
        loop {
            let frames = tokio::select! {
                _ = self.closed.notified() => return Err("Peer link closed".into()),
                received = events.recv() => match received {
                    // Missed events are the reconcile's job.
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => {
                        return Err("Store event channel closed".into())
                    }
                    Ok(event) => {
                        let frames = self.frames_for(&event).await;
                        self.state.lock().await.session.with_logs(&self.db, frames)
                    }
                },
                received = agent_logs.recv() => match received {
                    Ok(agent) => {
                        let mut state = self.state.lock().await;
                        state
                            .session
                            .log_extended(&self.db, &agent)?
                            .into_iter()
                            .collect()
                    }
                    // What was missed goes along with the next answer.
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        self.state.lock().await.session.check_key(&self.db)?;
                        continue;
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        return Err("Store event channel closed".into())
                    }
                },
                received = ephemeral.recv() => match received {
                    // A stale cursor is not worth catching up on; the
                    // heartbeat re-sends presence within seconds.
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => {
                        return Err("Store event channel closed".into())
                    }
                    Ok(event) => self.presence_frames_for(&event).await,
                },
            };
            if !frames.is_empty() {
                return Ok(frames);
            }
        }
    }

    async fn presence_frames_for(&self, event: &EphemeralEvent) -> Vec<Vec<u8>> {
        if event.kind != protocol::ephemeral_kind::PRESENCE
            || event.from_peer == self.source
            || event.from_peer.starts_with("webrtc:")
            // The peer refuses a frame whose agent is not the one that
            // authenticated this link, and drops the link for it. Other
            // agents' presence reaches it through its own server connection.
            || event.agent != self.agent.subject
            || crate::identifiers::canonicalize_scheme(&event.drive) != self.drive
        {
            return vec![];
        }
        let state = self.state.lock().await;
        if !state.ready() || !state.session.can_send(&self.db, &self.drive).await {
            return vec![];
        }
        vec![protocol::encode_ephemeral(
            event.kind,
            &event.drive,
            &event.agent,
            &event.payload,
        )]
    }

    async fn frames_for(&self, event: &DbEvent) -> Vec<Vec<u8>> {
        let mut state = self.state.lock().await;
        // A peer without the drive itself cannot check a write in it, and ends
        // the link over one. It gets the drive from the reconcile first.
        if !state.ready() || !state.session.peer_holds(&self.drive) {
            return vec![];
        }
        match event {
            DbEvent::Changed {
                subject,
                delta,
                source_id,
                is_new,
                ..
            } if is_local(source_id) => {
                let subject = subject.pure_id().to_string();
                if !state.session.can_send(&self.db, &subject).await {
                    return vec![];
                }
                // A delta is enough for a resource the peer already holds;
                // any other travels whole.
                let bytes = match delta {
                    Some(delta)
                        if !delta.is_empty() && !is_new && state.session.peer_holds(&subject) =>
                    {
                        delta.clone()
                    }
                    _ => match self.db.get_loro_snapshot_bytes(&subject) {
                        Some(bytes) if !bytes.is_empty() => {
                            state.session.sent_whole(&subject);
                            bytes
                        }
                        _ => return vec![],
                    },
                };
                let envelopes = crate::envelopes::for_subjects(&self.db, [subject.as_str()]);
                protocol::encode_sync_push_chunks_with_envelopes(
                    &self.drive,
                    &[(subject.as_str(), bytes.as_slice())],
                    &envelopes,
                )
            }
            // A deletion crosses as the signed commit that caused it. The
            // resource is gone, so the drive's remaining read grant decides.
            DbEvent::Destroyed {
                subject,
                drive: Some(drive),
                source_id,
                commit_json: Some(json),
                ..
            } if is_local(source_id) => {
                let drive = crate::identifiers::canonicalize_scheme(&drive.pure_id());
                // One the peer does not have yet: the reconcile tells it.
                if drive == self.drive
                    && state.session.peer_holds(&subject.pure_id())
                    && state.session.can_send(&self.db, &self.drive).await
                {
                    vec![protocol::encode_commit(0, json)]
                } else {
                    vec![]
                }
            }
            _ => vec![],
        }
    }
}

/// Whether a write was made on this node, not received from a peer.
fn is_local(source: &Option<String>) -> bool {
    source.as_deref().is_none_or(engine::is_own_client)
}

fn is_lower_hex(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn node(agent: Option<&Agent>) -> (Db, Agent, String) {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let db = Db::init_temp(&format!(
            "webrtc-link-{}-{}",
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
        .await
        .unwrap();
        match agent {
            Some(agent) => {
                db.set_default_agent(agent.clone());
                (db, agent.clone(), String::new())
            }
            None => {
                let (agent, drive) = db.setup("Alice").await.unwrap();
                (db, agent, drive)
            }
        }
    }

    /// Deliver every frame in `frames` to `to`, collecting its replies.
    async fn deliver(to: &WebRtcPeerLink, frames: Vec<Vec<u8>>) -> Vec<Vec<u8>> {
        let mut replies = vec![];
        for frame in frames {
            replies.extend(to.handle(&frame).await.unwrap().frames);
        }
        replies
    }

    /// The handshake as two devices run it: both challenge, both answer, both
    /// acknowledge. Also pins the SYNC the second device builds.
    #[tokio::test]
    async fn two_nodes_of_one_agent_become_ready() {
        let (db_a, agent, drive) = node(None).await;
        let (db_b, _, _) = node(Some(&agent)).await;
        let binding = "ab".repeat(32);
        let (a, challenge_a) = WebRtcPeerLink::new(db_a, &drive, &binding, None).unwrap();
        let (b, challenge_b) =
            WebRtcPeerLink::new(db_b, &drive, &binding, Some(agent.subject.to_string())).unwrap();

        // Each answers the other's challenge with an AUTH.
        let auth_from_b = deliver(&b, vec![challenge_a]).await;
        let auth_from_a = deliver(&a, vec![challenge_b]).await;
        assert_eq!(auth_from_a[0][0], protocol::tag::AUTH);
        // An AUTH is verified by the receiving session and acknowledged.
        let ok_from_a = deliver(&a, auth_from_b).await;
        let ok_from_b = deliver(&b, auth_from_a).await;
        assert_eq!(ok_from_a[0][0], protocol::tag::AUTH_OK);
        assert!(
            a.reconcile_frame().await.unwrap().is_none(),
            "not ready yet"
        );
        deliver(&a, ok_from_b).await;
        deliver(&b, ok_from_a).await;

        let sync = a.reconcile_frame().await.unwrap().expect("ready");
        assert_eq!(sync[0], protocol::tag::SYNC);
        assert_eq!(protocol::decode_sync(&sync[1..]).unwrap().drive, a.drive());
        // The empty node asks too, and says it holds nothing.
        let empty = b.reconcile_frame().await.unwrap().expect("ready");
        assert!(protocol::decode_sync(&empty[1..])
            .unwrap()
            .resources
            .is_empty());
    }

    /// Run both links to a settled state, as the two data channels would:
    /// handshake, then SYNC both ways until no frame is left in flight.
    async fn settle(a: &WebRtcPeerLink, b: &WebRtcPeerLink, first: (Vec<u8>, Vec<u8>)) {
        let mut to_a = vec![first.1];
        let mut to_b = vec![first.0];
        for round in 0..12 {
            if round == 4 {
                // Ready by now: the periodic reconcile of each side.
                to_b.extend(a.reconcile_frame().await.unwrap());
                to_a.extend(b.reconcile_frame().await.unwrap());
            }
            let (mut next_a, mut next_b) = (vec![], vec![]);
            for frame in std::mem::take(&mut to_a) {
                next_b.extend(a.handle(&frame).await.unwrap().frames);
            }
            for frame in std::mem::take(&mut to_b) {
                next_a.extend(b.handle(&frame).await.unwrap().frames);
            }
            to_a = next_a;
            to_b = next_b;
        }
    }

    /// A drive that exists on one device only arrives on the other.
    #[tokio::test]
    async fn an_empty_node_receives_the_drive_through_the_link() {
        let (db_a, agent, drive) = node(None).await;
        let (db_b, _, _) = node(Some(&agent)).await;
        let binding = "ab".repeat(32);
        let (a, challenge_a) = WebRtcPeerLink::new(db_a, &drive, &binding, None).unwrap();
        let (b, challenge_b) = WebRtcPeerLink::new(
            db_b.clone(),
            &drive,
            &binding,
            Some(agent.subject.to_string()),
        )
        .unwrap();
        assert!(db_b.get_resource(&drive.as_str().into()).await.is_err());
        settle(&a, &b, (challenge_a, challenge_b)).await;
        assert!(db_b.get_resource(&drive.as_str().into()).await.is_ok());
    }

    /// Two devices that each edit once while apart hold different vectors that
    /// can still hash the same (see `reconcile_frame`); they must exchange the
    /// edits regardless.
    #[tokio::test]
    async fn edits_made_apart_are_exchanged_when_the_drive_hashes_collide() {
        let (db_a, agent, drive) = node(None).await;
        let (db_b, _, _) = node(Some(&agent)).await;
        let edit = |db: Db, property: &'static str, value: String| {
            let subject = crate::Subject::from(drive.as_str());
            async move {
                let mut resource = db.get_resource(&subject).await.unwrap();
                resource
                    .set_unsafe(property.into(), crate::Value::String(value))
                    .unwrap();
                resource.save_locally(&db).await.unwrap();
            }
        };
        let vvs = |db: &Db| engine::build_drive_vvs(db, &[drive.clone()].into());
        let mut collided = false;
        for round in 0..100 {
            let binding = "ab".repeat(32);
            let peer = Some(agent.subject.to_string());
            let (a, challenge_a) =
                WebRtcPeerLink::new(db_a.clone(), &drive, &binding, peer.clone()).unwrap();
            let (b, challenge_b) =
                WebRtcPeerLink::new(db_b.clone(), &drive, &binding, peer).unwrap();
            settle(&a, &b, (challenge_a, challenge_b)).await;
            assert_eq!(vvs(&db_a), vvs(&db_b), "level after round {round}");
            if collided {
                return;
            }
            edit(db_a.clone(), crate::urls::NAME, format!("A {round}")).await;
            edit(db_b.clone(), crate::urls::DESCRIPTION, format!("B {round}")).await;
            collided =
                engine::compute_drive_hash(&vvs(&db_a)) == engine::compute_drive_hash(&vvs(&db_b));
        }
        panic!("the hashes never collided");
    }

    /// After the link is up, a local edit reaches the peer as a live frame,
    /// without waiting for the next reconcile.
    #[tokio::test]
    async fn a_local_edit_is_forwarded_live_and_applies_on_the_peer() {
        let (db_a, agent, drive) = node(None).await;
        let (db_b, _, _) = node(Some(&agent)).await;
        let binding = "ab".repeat(32);
        let (a, challenge_a) = WebRtcPeerLink::new(db_a.clone(), &drive, &binding, None).unwrap();
        let (b, challenge_b) = WebRtcPeerLink::new(
            db_b.clone(),
            &drive,
            &binding,
            Some(agent.subject.to_string()),
        )
        .unwrap();
        settle(&a, &b, (challenge_a, challenge_b)).await;

        let live = tokio::spawn({
            let a = std::sync::Arc::new(a);
            let waiting = a.clone();
            async move { (a, waiting.next_live_frames().await) }
        });
        tokio::task::yield_now().await;
        let mut resource = db_a.get_resource(&drive.as_str().into()).await.unwrap();
        resource
            .set_unsafe(
                crate::urls::NAME.into(),
                crate::Value::String("Renamed live".into()),
            )
            .unwrap();
        db_a.add_resource(&resource).await.unwrap();
        let (_a, frames) = tokio::time::timeout(std::time::Duration::from_secs(5), live)
            .await
            .expect("a live frame arrives")
            .unwrap();
        let frames = frames.unwrap();
        assert_eq!(frames[0][0], protocol::tag::SYNC_PUSH);
        for frame in frames {
            b.handle(&frame).await.unwrap();
        }
        let renamed = db_b.get_resource(&drive.as_str().into()).await.unwrap();
        assert_eq!(
            renamed.get(crate::urls::NAME).unwrap().to_string(),
            "Renamed live"
        );
    }

    /// Two ready links of one agent over one drive.
    async fn ready_pair() -> (
        std::sync::Arc<WebRtcPeerLink>,
        WebRtcPeerLink,
        Db,
        Db,
        Agent,
    ) {
        let (db_a, agent, drive) = node(None).await;
        let (db_b, _, _) = node(Some(&agent)).await;
        let binding = "ab".repeat(32);
        let (a, challenge_a) = WebRtcPeerLink::new(db_a.clone(), &drive, &binding, None).unwrap();
        let (b, challenge_b) = WebRtcPeerLink::new(
            db_b.clone(),
            &drive,
            &binding,
            Some(agent.subject.to_string()),
        )
        .unwrap();
        settle(&a, &b, (challenge_a, challenge_b)).await;
        (std::sync::Arc::new(a), b, db_a, db_b, agent)
    }

    fn presence_event(link: &WebRtcPeerLink, agent: &Agent, from_peer: &str) -> EphemeralEvent {
        EphemeralEvent {
            kind: protocol::ephemeral_kind::PRESENCE,
            drive: link.drive().to_string(),
            agent: agent.subject.to_string(),
            payload: vec![1, 2, 3],
            from_peer: from_peer.to_string(),
        }
    }

    /// Presence announced on this node goes to the peer as an EPHEMERAL frame
    /// the peer accepts and publishes on its own node. Presence that came from
    /// this link, or from another WebRTC link, is not sent on.
    #[tokio::test]
    async fn local_presence_is_sent_and_published_by_the_peer() {
        let (a, b, db_a, db_b, agent) = ready_pair().await;
        let mut seen_by_b = db_b.subscribe_ephemeral();
        let waiting = tokio::spawn({
            let a = a.clone();
            async move { a.next_live_frames().await }
        });
        tokio::task::yield_now().await;
        // Neither of these is for the peer; the third is.
        db_a.publish_ephemeral(presence_event(&a, &agent, &a.source));
        db_a.publish_ephemeral(presence_event(&a, &agent, "webrtc:other"));
        db_a.publish_ephemeral(presence_event(&a, &agent, "local"));
        let frames = tokio::time::timeout(std::time::Duration::from_secs(5), waiting)
            .await
            .expect("a frame arrives")
            .unwrap()
            .unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0][0], protocol::tag::EPHEMERAL);
        let out = b.handle(&frames[0]).await.unwrap();
        assert_eq!(out.ephemeral.as_deref(), Some(frames[0].as_slice()));
        let published = seen_by_b.try_recv().unwrap();
        assert_eq!(published.kind, protocol::ephemeral_kind::PRESENCE);
        assert_eq!(published.payload, vec![1, 2, 3]);
        assert_eq!(published.from_peer, b.source);
    }

    #[tokio::test]
    async fn presence_of_another_agent_is_not_sent() {
        let (a, _b, db_a, _, _) = ready_pair().await;
        let waiting = tokio::spawn({
            let a = a.clone();
            async move { a.next_live_frames().await }
        });
        tokio::task::yield_now().await;
        let other = Agent::new(Some("Other")).unwrap();
        db_a.publish_ephemeral(presence_event(&a, &other, "ws"));
        let result = tokio::time::timeout(std::time::Duration::from_millis(300), waiting).await;
        assert!(result.is_err(), "nothing to send");
    }

    #[tokio::test]
    async fn closing_wakes_a_waiting_live_loop() {
        let (db, _, drive) = node(None).await;
        let (link, _) = WebRtcPeerLink::new(db, &drive, &"ab".repeat(32), None).unwrap();
        let link = std::sync::Arc::new(link);
        let waiting = tokio::spawn({
            let link = link.clone();
            async move { link.next_live_frames().await }
        });
        tokio::task::yield_now().await;
        link.close().await;
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), waiting)
            .await
            .expect("woken")
            .unwrap();
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn refuses_a_challenge_for_another_channel() {
        let (db, _, drive) = node(None).await;
        let (link, _) = WebRtcPeerLink::new(db, &drive, &"ab".repeat(32), None).unwrap();
        let other = protocol::encode_challenge(&format!("{}:{}", "cd".repeat(32), "ef".repeat(32)));
        assert!(link.handle(&other).await.is_err());
    }

    #[tokio::test]
    async fn refuses_its_own_challenge() {
        let (db, _, drive) = node(None).await;
        let (link, own) = WebRtcPeerLink::new(db, &drive, &"ab".repeat(32), None).unwrap();
        assert!(link.handle(&own).await.is_err());
        // The link signs nothing after it, so there is nothing to acknowledge.
        assert!(link.handle(&protocol::encode_auth_ok()).await.is_err());
    }

    #[tokio::test]
    async fn refuses_a_bad_binding_and_an_ack_before_the_challenge() {
        let (db, _, drive) = node(None).await;
        assert!(WebRtcPeerLink::new(db.clone(), &drive, "short", None).is_err());
        let (link, _) = WebRtcPeerLink::new(db, &drive, &"ab".repeat(32), None).unwrap();
        assert!(link.handle(&protocol::encode_auth_ok()).await.is_err());
    }

    /// The window of the desktop app writes through the server in the same
    /// process, which names the connection as the source.
    #[tokio::test]
    async fn an_edit_by_a_client_of_this_nodes_server_is_forwarded_live() {
        let (a, _b, db_a, _, _) = ready_pair().await;
        let mut resource = db_a.get_resource(&a.drive().into()).await.unwrap();
        for (source, forwarded) in [("webrtc:other", false), ("ws-1", true)] {
            let name = crate::Value::String(source.into());
            resource.set_unsafe(crate::urls::NAME.into(), name).unwrap();
            ws_apply::import_scope(Some(source.into()), db_a.add_resource(&resource))
                .await
                .unwrap();
            let wait = std::time::Duration::from_millis(300);
            let sent = tokio::time::timeout(wait, a.next_live_frames()).await;
            assert_eq!(sent.is_ok(), forwarded, "{source}");
        }
    }

    /// Alice's device holds a drive only she may read; Bob has nothing.
    struct Invited {
        alice_db: Db,
        alice: Agent,
        drive: String,
        bob_db: Db,
        bob: Agent,
    }

    async fn invited() -> Invited {
        let (alice_db, alice, drive) = node(None).await;
        let mut resource = alice_db.get_resource(&drive.as_str().into()).await.unwrap();
        resource
            .set(
                crate::urls::READ.into(),
                vec![alice.subject.to_string()].into(),
                &alice_db,
            )
            .await
            .unwrap();
        resource.save_locally(&alice_db).await.unwrap();
        let (bob_db, bob, _) = node(None).await;
        Invited {
            alice_db,
            alice,
            drive: crate::identifiers::canonicalize_scheme(&drive),
            bob_db,
            bob,
        }
    }

    impl Invited {
        fn token(&self, signer: &Agent, drive: &str) -> String {
            InviteToken::new_for_peers(drive, true, crate::utils::now() + 60_000, signer)
                .unwrap()
                .encode()
                .unwrap()
        }

        /// Bob dials Alice with `token` in his AUTH, as an invited browser
        /// does. `tamper` edits the AUTH before it is sent.
        async fn dial(
            &self,
            token: Option<&str>,
            tamper: impl Fn(&mut serde_json::Value),
        ) -> AtomicResult<(WebRtcPeerLink, WebRtcPeerLink, PeerLinkOutput)> {
            let binding = "ab".repeat(32);
            let (a, challenge_a) =
                WebRtcPeerLink::new(self.alice_db.clone(), &self.drive, &binding, None)?;
            let (b, challenge_b) = WebRtcPeerLink::new(
                self.bob_db.clone(),
                &self.drive,
                &binding,
                Some(self.alice.subject.to_string()),
            )?;
            let auth_from_a = a.handle(&challenge_b).await?.frames;
            let auth_from_b = b.handle(&challenge_a).await?.frames.remove(0);
            let mut auth: serde_json::Value = serde_json::from_slice(&auth_from_b[1..])?;
            if let Some(token) = token {
                auth["browserInvite"] = token.into();
            }
            tamper(&mut auth);
            let mut frame = vec![protocol::tag::AUTH];
            frame.extend(serde_json::to_vec(&auth)?);

            let accepted = a.handle(&frame).await?;
            for ok in deliver(&b, auth_from_a).await {
                a.handle(&ok).await?;
            }
            deliver(&b, accepted.frames.clone()).await;
            Ok((a, b, accepted))
        }

        async fn rights(&self, property: &str) -> String {
            self.alice_db
                .get_resource(&self.drive.as_str().into())
                .await
                .unwrap()
                .get(property)
                .map(|v| v.to_string())
                .unwrap_or_default()
        }
    }

    #[tokio::test]
    async fn an_invited_agent_is_let_in_and_receives_the_drive() {
        let s = invited().await;
        let token = s.token(&s.alice, &s.drive);
        let (a, b, accepted) = s.dial(Some(&token), |_| {}).await.unwrap();

        assert_eq!(accepted.changed, vec![s.drive.clone()]);
        for right in [crate::urls::READ, crate::urls::WRITE] {
            assert!(s.rights(right).await.contains(&s.bob.subject.to_string()));
        }
        // Alice offers what she has, Bob asks for it, Alice sends it.
        let sync = b.reconcile_frame().await.unwrap().unwrap();
        let answers = deliver(&a, vec![sync]).await;
        deliver(&b, answers).await;
        assert!(s
            .bob_db
            .get_resource(&s.drive.as_str().into())
            .await
            .is_ok());
    }

    /// Accepting the invite writes the drive, and so do edits made before the
    /// guest has its copy. None of that may reach a guest without the drive as
    /// a change to it: a released browser ends the link over one.
    #[tokio::test]
    async fn an_invited_empty_node_first_gets_the_drive_whole() {
        let s = invited().await;
        // A guest who has access already: accepting changes nothing, and the
        // change says so with an empty document.
        for round in 0..2 {
            let token = s.token(&s.alice, &s.drive);
            let (a, b, _) = s.dial(Some(&token), |_| {}).await.unwrap();
            let folder = s
                .alice_db
                .create_resource(crate::urls::FOLDER, &s.drive, "Early", None)
                .await
                .unwrap();
            let live = |a| async move {
                let wait = std::time::Duration::from_millis(300);
                let frames = WebRtcPeerLink::next_live_frames(a);
                tokio::time::timeout(wait, frames).await
            };
            if round == 0 {
                assert!(live(&a).await.is_err(), "nothing before the drive");
            }

            // Both ways, as the two sides do every two seconds.
            for _ in 0..2 {
                let from_a = a.reconcile_frame().await.unwrap().unwrap();
                let from_b = b.reconcile_frame().await.unwrap().unwrap();
                let to_a = deliver(&b, vec![from_a]).await;
                let to_b = deliver(&a, vec![from_b]).await;
                let to_a = [to_a, deliver(&b, to_b).await].concat();
                let to_b = deliver(&a, to_a).await;
                deliver(&b, to_b).await;
            }
            for subject in [&s.drive, &folder] {
                let subject = subject.as_str().into();
                assert!(s.bob_db.get_resource(&subject).await.is_ok());
            }

            // From here on edits go live, as changes.
            let mut resource = s
                .alice_db
                .get_resource(&s.drive.as_str().into())
                .await
                .unwrap();
            let name = crate::Value::String(format!("Round {round}"));
            resource
                .set_unsafe(crate::urls::NAME.into(), name.clone())
                .unwrap();
            resource.save_locally(&s.alice_db).await.unwrap();
            while let Ok(frames) = live(&a).await {
                deliver(&b, frames.unwrap()).await;
            }
            let arrived = s.bob_db.get_resource(&s.drive.as_str().into()).await;
            assert_eq!(
                arrived.unwrap().get(crate::urls::NAME).unwrap().to_string(),
                name.to_string()
            );
        }
    }

    /// Whoever holds an invite can use it, and in the room of a drive that is
    /// here anyone who may read it can answer.
    #[tokio::test]
    async fn an_invite_is_shown_only_to_who_made_it() {
        let s = invited().await;
        let binding = "ab".repeat(32);
        for (signer, shown) in [(&s.alice, true), (&s.bob, false)] {
            let token = s.token(signer, &s.drive);
            let link = |db: &Db| WebRtcPeerLink::new(db.clone(), &s.drive, &binding, None).unwrap();
            let (alice, challenge) = link(&s.alice_db);
            // Another device that holds the drive.
            let (other, theirs) = link(&s.alice_db);
            let flag = Arc::new(AtomicBool::new(false));
            let other = other.with_invitation(Some(token.clone()), flag.clone());
            assert!(deliver(&other, vec![challenge]).await.is_empty(), "waits");
            let proof = deliver(&alice, vec![theirs]).await;
            let answer = deliver(&other, proof).await;
            assert_eq!(answer[0][0], protocol::tag::AUTH);
            let auth: serde_json::Value = serde_json::from_slice(&answer[0][1..]).unwrap();
            assert_eq!(auth[INVITE_FIELD].is_string(), shown);
            assert_eq!(flag.load(Ordering::Relaxed), shown);
            // A second device of the same person, while the first link is open.
            let (second, theirs) = link(&s.alice_db);
            let (another, challenge) = link(&s.alice_db);
            let second = second.with_invitation(Some(token), flag);
            deliver(&second, vec![challenge]).await;
            let proof = deliver(&another, vec![theirs]).await;
            let answer = deliver(&second, proof).await;
            let auth: serde_json::Value = serde_json::from_slice(&answer[0][1..]).unwrap();
            assert!(auth[INVITE_FIELD].is_null(), "shown once");
        }
    }

    #[tokio::test]
    async fn nobody_gets_in_without_an_invite_this_device_made_for_this_drive() {
        let s = invited().await;
        let good = s.token(&s.alice, &s.drive);
        let other_drive = s.token(&s.alice, &s.bob_drive().await);
        let own = s.token(&s.bob, &s.drive);
        let limited = InviteToken::new(
            s.drive.clone(),
            true,
            crate::utils::now() + 60_000,
            &s.alice,
            Some(1),
        )
        .unwrap()
        .encode()
        .unwrap();
        let expired = InviteToken::new_for_peers(&s.drive, true, crate::utils::now() - 1, &s.alice)
            .unwrap()
            .encode()
            .unwrap();
        for token in [
            None,
            Some(&other_drive),
            Some(&own),
            Some(&limited),
            Some(&expired),
        ] {
            assert!(s.dial(token.map(|t| t.as_str()), |_| {}).await.is_err());
        }
        // A good invite does not help someone who cannot prove who they are.
        let stolen_name = |auth: &mut serde_json::Value| {
            auth["https://atomicdata.dev/properties/auth/signature"] = "AAAA".into();
        };
        assert!(s.dial(Some(&good), stolen_name).await.is_err());
        for right in [crate::urls::READ, crate::urls::WRITE] {
            assert!(!s.rights(right).await.contains(&s.bob.subject.to_string()));
        }
    }

    #[tokio::test]
    async fn an_invite_is_worth_nothing_once_its_maker_may_no_longer_edit() {
        let s = invited().await;
        let token = s.token(&s.alice, &s.drive);
        let mut drive = s
            .alice_db
            .get_resource(&s.drive.as_str().into())
            .await
            .unwrap();
        let carol = Agent::new(None).unwrap().subject.to_string();
        drive
            .set(crate::urls::WRITE.into(), vec![carol].into(), &s.alice_db)
            .await
            .unwrap();
        drive.save_locally(&s.alice_db).await.unwrap();
        // She can still read it, so only the invite is what fails.
        let alice = s.alice.subject.to_string();
        assert!(s.rights(crate::urls::READ).await.contains(&alice));

        let err = s.dial(Some(&token), |_| {}).await.err().unwrap();
        assert!(err.to_string().contains("can no longer share"), "{err}");
        for right in [crate::urls::READ, crate::urls::WRITE] {
            assert!(!s.rights(right).await.contains(&s.bob.subject.to_string()));
        }
    }

    impl Invited {
        async fn bob_drive(&self) -> String {
            self.alice_db
                .create_resource(crate::urls::DRIVE, &self.drive, "Another", None)
                .await
                .unwrap()
        }
    }
}
