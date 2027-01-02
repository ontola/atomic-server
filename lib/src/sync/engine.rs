//! Transport-agnostic sync engine.
//!
//! Handles drive synchronization using Loro CRDT version vectors.
//! The engine processes v2 binary frames and produces response frames.
//! The transport (WebSocket, Iroh QUIC, etc.) is responsible for
//! sending/receiving the raw bytes.
//!
//! Wire format for `SYNC`, `SYNC_DIFF`, `SYNC_PUSH`, and the resource
//! `UPDATE` frames this engine emits is documented in
//! `docs/src/websockets.md` (canonical spec). Frame encoders/decoders live
//! in [`super::protocol`]; matching TypeScript helpers in
//! `browser/lib/src/ws-v2.ts`.

use crate::db::trees::Tree;
use crate::hierarchy::ParentDrive;
use crate::loro::AtomicLoroDoc;
use crate::{Db, Storelike};
use std::borrow::Cow;

use super::{agent_logs::SessionLogs, protocol};

/// What an `AUTH` frame's `requestedSubject` has to name for this session.
///
/// The signature covers `"{requestedSubject} {timestamp}"`, so the subject
/// is what stops a proof signed for one place from opening another. Every
/// transport binds it differently: the browser signs the server origin, the
/// Iroh initiator signs the drive it is about to sync (bound after AUTH by
/// the accept loop in `peer.rs`), the auth-back signs the remote node key.
/// A transport that knows what the subject must be passes it here and a
/// mismatch is refused with `AUTH_FAILED`; one that binds later (or has
/// nothing to bind to) passes `Unbound`.
#[derive(Debug, Clone, Copy)]
pub enum AuthBinding<'a> {
    /// Accept whatever subject the proof names. The caller binds it itself
    /// (Iroh) or the subject carries no meaning for this session.
    Unbound,
    /// The proof must name this origin (`scheme://host[:port]`), or a
    /// subject under it. What a WebSocket responder passes: the browser
    /// signs `new URL(ws.url).origin`, so a proof captured from a request to
    /// another server, or an HTTP auth header for some resource URL, is not
    /// a WebSocket session here.
    Origin(&'a str),
    /// Like [`AuthBinding::Origin`], but any of several origins is accepted.
    /// A server is commonly reachable under more than one name (its
    /// configured URL, the host a proxy or a test harness dials it on), and
    /// the client signs the one it used. The WebSocket responder passes the
    /// origin the upgrade request arrived on together with its configured
    /// server URL, which is the same tolerance the HTTP auth headers have
    /// always had (they compare against the request URL).
    Origins(&'a [&'a str]),
    /// A replication proof for one of these origins, and no other proof (see
    /// [`crate::authentication::replication_subject`]). The caller must hold
    /// the session to the drive that [`replication_proof_drive`] returns.
    Replication(&'a [&'a str]),
}

/// The connection-bound challenge an `AUTH` proof may answer; see
/// [`protocol::tag::CHALLENGE`]. The responder that issued a nonce passes it
/// here so a proof carrying one in its `requestedSubject` fragment is held
/// to it.
#[derive(Debug, Clone, Copy)]
pub enum AuthChallenge<'a> {
    /// No challenge was issued on this connection (peer streams). A
    /// fragment on the requested subject is left alone: nothing to compare
    /// it with, and on a peer stream the subject is a drive, not an origin.
    None,
    /// A nonce was issued. A proof that carries one must carry this one; a
    /// proof without one is still accepted on its timestamp (a client that
    /// predates `CHALLENGE`).
    Issued(&'a str),
    /// A nonce was issued and every proof must answer it. Not wired to a
    /// server option yet; the strict mode a deployment turns on once every
    /// client it serves speaks `auth-nonce`.
    Required(&'a str),
}

/// `scheme://host[:port]` of a URL, lower-cased, or `None` for anything that
/// is not an absolute http(s) URL (a DID, `internal:/`, garbage).
fn url_origin(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    Some(match parsed.port() {
        Some(p) => format!("{}://{}:{}", parsed.scheme(), host, p),
        None => format!("{}://{}", parsed.scheme(), host),
    })
}

/// The drive that the replication proof in this `AUTH` payload names, before
/// anything of it is verified. `None` for any other proof.
pub fn replication_proof_drive(payload: &[u8]) -> Option<String> {
    let auth: crate::authentication::AuthValues = serde_json::from_slice(payload).ok()?;
    let (drive, _) = crate::authentication::parse_replication_subject(&auth.requested_subject)?;
    Some(drive.to_string())
}

/// Verify an `AUTH` frame payload (the JSON after the tag byte), and on
/// success assign the proven identity to `agent`. Returns the frames to send
/// back: `AUTH_OK` (carrying this build's capabilities) or one `ERROR` with
/// `AUTH_FAILED`. One implementation for every transport; see
/// [`AuthBinding`] for the one thing that differs between them.
pub async fn handle_auth_frame(
    payload: &[u8],
    store: &Db,
    agent: &mut crate::agents::ForAgent,
    binding: AuthBinding<'_>,
    challenge: AuthChallenge<'_>,
) -> Vec<Vec<u8>> {
    let mut logs = SessionLogs::default();
    handle_auth_frame_with_log(payload, store, agent, binding, challenge, &mut logs).await
}

/// [`handle_auth_frame`] in a session that takes key logs: uses the one that the
/// other side offered, and remembers with which key it signed in.
pub async fn handle_auth_frame_with_log(
    payload: &[u8],
    store: &Db,
    agent: &mut crate::agents::ForAgent,
    binding: AuthBinding<'_>,
    challenge: AuthChallenge<'_>,
    logs: &mut SessionLogs,
) -> Vec<Vec<u8>> {
    let refuse = |msg: String| {
        vec![protocol::encode_error(
            0,
            protocol::error_code::AUTH_FAILED,
            &msg,
        )]
    };

    let Ok(json) = std::str::from_utf8(payload) else {
        return refuse("Invalid UTF-8 in auth".into());
    };
    let auth = match serde_json::from_str::<crate::authentication::AuthValues>(json) {
        Ok(a) => a,
        Err(e) => return refuse(format!("Invalid auth JSON: {e}")),
    };

    // A nonce rides in the fragment of the requested subject so the signed
    // string (`"{requestedSubject} {timestamp}"`) did not have to change
    // shape for HTTP, which never sees it. Fragments are stripped before the
    // origin comparison below, so the binding check is unaffected.
    let (_, carried_nonce) = protocol::split_challenge_fragment(&auth.requested_subject);
    match (challenge, carried_nonce) {
        (AuthChallenge::None, _) => {}
        (AuthChallenge::Issued(_), None) => {}
        (AuthChallenge::Required(_), None) => {
            return refuse(
                "Auth failed: this server requires the CHALLENGE nonce in requestedSubject".into(),
            );
        }
        (AuthChallenge::Issued(issued) | AuthChallenge::Required(issued), Some(carried)) => {
            if carried != issued {
                return refuse(
                    "Auth failed: requestedSubject nonce does not answer this connection's CHALLENGE"
                        .into(),
                );
            }
        }
    }

    let expected: Vec<&str> = match binding {
        AuthBinding::Unbound => Vec::new(),
        AuthBinding::Origin(one) => vec![one],
        AuthBinding::Origins(many) | AuthBinding::Replication(many) => many.to_vec(),
    };
    let replication = matches!(binding, AuthBinding::Replication(_));
    // Only absolute http(s) URLs can bind. A responder that knows none of
    // its origins (no base domain configured) falls back to the unbound
    // behaviour; that is the localhost / test default, not a public host.
    let expected_origins: Vec<String> = expected.iter().filter_map(|o| url_origin(o)).collect();
    if replication || !expected_origins.is_empty() {
        let signed_origin = if replication {
            crate::authentication::parse_replication_subject(&auth.requested_subject)
                .and_then(|(_, origin)| url_origin(origin))
        } else {
            url_origin(&auth.requested_subject)
        };
        let named_this_server = signed_origin
            .as_deref()
            .is_some_and(|signed| expected_origins.iter().any(|e| e == signed));
        if !named_this_server {
            return refuse(format!(
                "Auth failed: requestedSubject {} does not name this server ({})",
                auth.requested_subject,
                expected_origins.join(" or ")
            ));
        }
    }

    let key = auth.public_key.clone();
    let offered = logs.take_offer();
    let verified =
        crate::authentication::get_agent_after_offer(auth, store, replication, offered).await;
    match verified {
        Ok(a) => {
            logs.sign_in(&a, &key);
            *agent = a;
            let caps = capabilities(store, protocol::CAPABILITIES);
            vec![protocol::encode_auth_ok_with_caps(&caps)]
        }
        Err(e) => refuse(format!("Auth failed: {e}")),
    }
}

/// `caps` as a node with this store lists them: with
/// [`protocol::CAP_AGENT_LOG`] when it accepts key logs.
pub fn capabilities<'a>(store: &Db, caps: &[&'a str]) -> Vec<&'a str> {
    let agent_log = store.accepts_agent_logs();
    let agent_log = agent_log.then_some(protocol::CAP_AGENT_LOG);
    caps.iter().copied().chain(agent_log).collect()
}

/// Which identifier spelling a connection understands, from the capabilities
/// the other side listed (`HELLO` for a client or an Iroh dialer, `AUTH_OK`
/// for the responder). Every subject the engine puts on the wire goes
/// through [`WireScheme::subject`]; a peer that listed nothing predates the
/// rename and gets `did:ad:`, which it can parse. Signed material (commit
/// JSON, envelopes) is never rewritten: it verifies as stored.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct WireScheme {
    canonical: bool,
    /// The peer listed [`protocol::CAP_ENVELOPE_REFS`].
    envelope_refs: bool,
    /// And [`protocol::CAP_ENVELOPE_SNAPSHOT_REFS`], which this build can
    /// act on.
    snapshot_refs: bool,
    /// See [`WireScheme::with_unsigned_removals`].
    unsigned_removals: bool,
}

impl WireScheme {
    /// The peer listed [`crate::identifiers::CAP_CANONICAL_SCHEME`].
    pub const CANONICAL: Self = Self {
        canonical: true,
        envelope_refs: false,
        snapshot_refs: false,
        unsigned_removals: false,
    };
    /// The peer predates the rename.
    pub const LEGACY: Self = Self {
        canonical: false,
        envelope_refs: false,
        snapshot_refs: false,
        unsigned_removals: false,
    };

    pub fn from_caps(caps: &[impl AsRef<str>]) -> Self {
        let lists = |name: &str| caps.iter().any(|c| c.as_ref() == name);
        Self {
            canonical: lists(crate::identifiers::CAP_CANONICAL_SCHEME),
            envelope_refs: lists(protocol::CAP_ENVELOPE_REFS),
            snapshot_refs: cfg!(target_pointer_width = "64")
                && lists(protocol::CAP_ENVELOPE_SNAPSHOT_REFS),
            unsigned_removals: false,
        }
    }

    /// For a server's answers to its clients: `SYNC_DIFF.remove` also names what
    /// is gone here without a signed deletion, such as chat messages that were
    /// packed into a page, so a browser drops its cached copy. Without this only
    /// subjects with their signed deletion are named: up to 0.42.3 a device
    /// deletes its own copy of anything another device names.
    pub const fn with_unsigned_removals(mut self) -> Self {
        self.unsigned_removals = true;
        self
    }

    pub fn is_canonical(self) -> bool {
        self.canonical
    }

    /// The spelling of `raw` this peer should receive.
    pub fn subject(self, raw: &str) -> String {
        if self.canonical {
            crate::identifiers::canonicalize_scheme(raw)
        } else {
            crate::identifiers::to_legacy_scheme(raw)
        }
    }

    pub fn subjects(self, raw: &[String]) -> Vec<String> {
        raw.iter().map(|s| self.subject(s)).collect()
    }
}

/// Side effects a transport must honour after [`handle_frame_full`].
///
/// Reply frames always go back on the wire. `subscribe` / `unsubscribe` are
/// how a hub registers the connection for commit fan-out — the engine owns
/// the `SUB`/`UNSUB` tags (parse + `check_read`) but has no actor mailbox,
/// so the server's WebSocket handler is the one that `do_send`s to the
/// commit monitor. Iroh live mode uses these commands to update the drives
/// followed on a particular link.
#[derive(Debug, Default, Clone)]
pub struct HandleOutput {
    pub frames: Vec<Vec<u8>>,
    pub subscribe: Option<String>,
    pub unsubscribe: Option<String>,
}

/// Process a single v2 binary frame. Returns response frames to send back.
/// This is the transport-agnostic entry point — used by WebSocket, Iroh, etc.
///
/// Transports that can register subscriptions should call
/// [`handle_frame_full`] instead so a validated `SUB`/`UNSUB` is not dropped.
pub async fn handle_frame(
    frame: &[u8],
    store: &Db,
    agent: &mut crate::agents::ForAgent,
) -> Vec<Vec<u8>> {
    handle_frame_full(frame, store, agent).await.frames
}

/// [`handle_frame`] for a connection whose identifier scheme is known.
pub async fn handle_frame_for_caps(
    frame: &[u8],
    store: &Db,
    agent: &mut crate::agents::ForAgent,
    wire: WireScheme,
) -> Vec<Vec<u8>> {
    handle_frame_full_for_caps(frame, store, agent, wire)
        .await
        .frames
}

/// The answer to one fetched subject: an `UPDATE` carrying the full snapshot,
/// or an `ERROR` when it is missing, unreadable or has no state. Shared by
/// `GET` (one subject) and `GET_MANY` (one entry per subject).
async fn answer_get(
    store: &Db,
    agent: &crate::agents::ForAgent,
    request_id: u16,
    raw_subject: &str,
    wire: WireScheme,
) -> Vec<u8> {
    let subject = crate::Subject::from_raw(raw_subject, store.get_base_domain().as_deref());

    match store.get_resource_extended(&subject, false, agent).await {
        Ok(r) => {
            let resource = r.to_single();
            let snapshot = resource.materialized_state().unwrap_or_else(|| {
                resource
                    .build_state_doc()
                    .map(|doc| doc.export_snapshot())
                    .unwrap_or_default()
            });

            if snapshot.is_empty() {
                protocol::encode_error(request_id, protocol::error_code::UNKNOWN, "No state")
            } else {
                // Resolve `internal:/…` to this node's origin —
                // `internal:` is a node-local concept and must not
                // cross the wire; the recipient keys its resource
                // cache on whatever subject we emit. A no-op for
                // normal (External/DID) subjects, so it's safe on
                // every transport, not just the server's origin.
                let origin = store
                    .get_base_domain()
                    .unwrap_or_else(|| "http://localhost".to_string());
                let subject_resolved = wire.subject(&resource.get_subject().resolve(&origin));
                // Include `lastCommit` so the recipient can stamp
                // `_lastCommit` and not mis-detect genesis on save.
                let last_commit = resource
                    .get(crate::urls::LAST_COMMIT)
                    .ok()
                    .map(|v| wire.subject(&v.to_string()))
                    .filter(|s| !s.is_empty());
                let mut flags = protocol::flags::SNAPSHOT;
                if last_commit.is_some() {
                    flags |= protocol::flags::HAS_COMMIT_ID;
                }
                protocol::encode_update(
                    flags,
                    request_id,
                    &subject_resolved,
                    last_commit.as_deref(),
                    &snapshot,
                )
            }
        }
        Err(e) => protocol::encode_error(request_id, protocol::error_code::UNKNOWN, &e.to_string()),
    }
}

/// The entries of one `GET_MANY_RESULT`: one answer per subject, in request
/// order, so the client can pair an `ERROR` (which names no subject) with what
/// it asked. Fetches run a few at a time (`buffered` keeps the order), because
/// the batch is only worth its frame if it is not slower than the single GETs
/// it replaces. Once the answers so far hold `budget` bytes, no further subject
/// is fetched: every remaining entry is an `ERROR` saying so, which keeps the
/// entry count equal to the subject count.
async fn answer_get_many(
    store: &Db,
    agent: &crate::agents::ForAgent,
    request_id: u16,
    subjects: &[&str],
    wire: WireScheme,
    budget: usize,
) -> Vec<Vec<u8>> {
    let mut answers: Vec<Vec<u8>> = Vec::with_capacity(subjects.len());
    let mut spent = 0usize;
    // A few at a time, in order. Not a `buffered` stream: boxing one needs a
    // `Send` future, which the store's futures are not on wasm32.
    for chunk in subjects.chunks(protocol::GET_MANY_CONCURRENCY) {
        if spent >= budget {
            break;
        }
        let fetched = futures::future::join_all(
            chunk
                .iter()
                .map(|subject| answer_get(store, agent, request_id, subject, wire)),
        )
        .await;
        for answer in fetched {
            if spent >= budget {
                break;
            }
            spent += answer.len() + 4;
            answers.push(answer);
        }
    }
    let message = format!(
        "GET_MANY size limit of {budget} bytes reached after {} of {} subjects; \
         ask for the remaining subjects again in a new request",
        answers.len(),
        subjects.len()
    );
    while answers.len() < subjects.len() {
        answers.push(protocol::encode_error(
            request_id,
            protocol::error_code::RESULT_TOO_LARGE,
            &message,
        ));
    }
    answers
}

/// Like [`handle_frame`], plus the `SUB`/`UNSUB` session commands a hub
/// applies to its commit monitor.
pub async fn handle_frame_full(
    frame: &[u8],
    store: &Db,
    agent: &mut crate::agents::ForAgent,
) -> HandleOutput {
    handle_frame_full_for_caps(frame, store, agent, WireScheme::CANONICAL).await
}

/// [`handle_frame_full`] for a connection whose identifier scheme is known:
/// the subjects in every answer follow `wire`.
pub async fn handle_frame_full_for_caps(
    frame: &[u8],
    store: &Db,
    agent: &mut crate::agents::ForAgent,
    wire: WireScheme,
) -> HandleOutput {
    let Some((&tag, payload)) = frame.split_first() else {
        return HandleOutput::default();
    };
    handle_request(Request::decode(tag, payload), store, agent, wire).await
}

/// The same decoded request can be inspected by the transport before dispatch.
/// In particular, reading a push's drive must not copy every snapshot twice.
pub(super) enum Request<'a> {
    Get(protocol::DecodedGet<'a>),
    GetMany(protocol::DecodedGetMany<'a>),
    Commit(protocol::DecodedCommit<'a>),
    Sync(protocol::DecodedSync),
    Push(protocol::DecodedSyncPush),
    GetBlob([u8; 32]),
    BlobResponse(protocol::DecodedBlobResponse),
    Raw(u8, &'a [u8]),
    Invalid(&'static str),
}

impl<'a> Request<'a> {
    pub(super) fn decode(tag: u8, payload: &'a [u8]) -> Self {
        use protocol::tag;
        match tag {
            tag::GET => protocol::decode_get(payload).map(Self::Get).ok_or("GET"),
            tag::GET_MANY => protocol::decode_get_many(payload)
                .map(Self::GetMany)
                .ok_or("GET_MANY"),
            tag::COMMIT => protocol::decode_commit(payload)
                .map(Self::Commit)
                .ok_or("COMMIT"),
            tag::SYNC => protocol::decode_sync(payload).map(Self::Sync).ok_or("SYNC"),
            tag::SYNC_PUSH => protocol::decode_sync_push(payload)
                .map(Self::Push)
                .ok_or("SYNC_PUSH"),
            tag::BLOB_REQUEST => protocol::decode_blob_request(payload)
                .map(Self::GetBlob)
                .ok_or("BLOB_REQUEST"),
            tag::BLOB_RESPONSE => protocol::decode_blob_response(payload)
                .map(Self::BlobResponse)
                .ok_or("BLOB_RESPONSE"),
            _ => return Self::Raw(tag, payload),
        }
        .unwrap_or_else(Self::Invalid)
    }
}

pub(super) async fn handle_request(
    request: Request<'_>,
    store: &Db,
    agent: &mut crate::agents::ForAgent,
    wire: WireScheme,
) -> HandleOutput {
    use protocol::tag;
    let level_drive = match &request {
        Request::Sync(sync) => Some(sync.drive.to_string()),
        _ => None,
    };
    let mut frames = match request {
        Request::Invalid(name) => vec![protocol::encode_error(
            0,
            protocol::error_code::UNKNOWN,
            &format!("Invalid {name} frame"),
        )],
        Request::Raw(tag::SUB, payload) => return handle_sub(payload, store, agent, wire).await,
        Request::Raw(tag::UNSUB, payload) => return handle_unsub(payload),
        Request::Raw(tag::AUTH, payload) => {
            handle_auth_frame(
                payload,
                store,
                agent,
                AuthBinding::Unbound,
                AuthChallenge::None,
            )
            .await
        }
        Request::Raw(tag, _) => {
            tracing::debug!("Unhandled frame tag: 0x{:02x}", tag);
            vec![]
        }
        Request::Get(decoded) => {
            vec![answer_get(store, agent, decoded.request_id, decoded.subject, wire).await]
        }
        Request::GetMany(decoded) => {
            if decoded.subjects.len() > protocol::MAX_GET_MANY_SUBJECTS {
                return HandleOutput {
                    frames: vec![protocol::encode_error(
                        decoded.request_id,
                        protocol::error_code::RESULT_TOO_LARGE,
                        &format!(
                            "GET_MANY names {} subjects; at most {} are allowed per request",
                            decoded.subjects.len(),
                            protocol::MAX_GET_MANY_SUBJECTS
                        ),
                    )],
                    ..Default::default()
                };
            }
            let agent: &crate::agents::ForAgent = agent;
            let answers = answer_get_many(
                store,
                agent,
                decoded.request_id,
                &decoded.subjects,
                wire,
                protocol::GET_MANY_RESULT_BUDGET_BYTES,
            )
            .await;
            vec![protocol::encode_get_many_result(
                decoded.request_id,
                &answers,
            )]
        }
        Request::Commit(decoded) => {
            // A signed commit is the unit of authority on every transport: it
            // carries its own signature and the signer's rights are checked
            // here, so a peer relaying it can only ever apply a change its
            // signer was already entitled to make — no escalation from "I
            // dialed you." This is what lets a serverless peer apply a `COMMIT`
            // exactly like atomic-server's HTTP path does; the connection's own
            // AUTH identity is not the gate (the commit's signature is).
            //
            // Differs from the server's WS `COMMIT` arm in two deliberate ways:
            // no `source_id` echo-suppression (peer transports don't fan out
            // through the commit monitor), and `validate_loro_causality` is
            // OFF because concurrent writes between peers are expected (see the
            // field's own docs in `commit.rs`).
            let result = apply_peer_commit(store, decoded.commit_json).await;
            vec![CommitAck::FULL.frame(decoded.request_id, &result, 0)]
        }
        // Hash-first probe: compare the drive hash over what this
        // session may read, without either side exchanging the
        // O(drive) version vector. In sync → SYNC_OK; otherwise
        // SYNC_RESEND asks the client to reconcile. Hashed over the
        // readable subjects both so it can match the client's and so an
        // anonymous socket learns nothing about a drive it cannot read.
        Request::Sync(sync) if sync.probe => {
            // A first upload has no readable root here yet. Invite its
            // full reconcile only when the same admission gate used by
            // SYNC_PUSH allows bootstrapping it. Existing private drives
            // still go through the read check below; no inventory or
            // resource is created by this probe.
            let drive = crate::Subject::from_raw(&sync.drive, store.get_base_domain().as_deref());
            let started = web_time::Instant::now();
            let probe_stats = |outcome: &str, subjects: usize, cached: bool| {
                tracing::info!(
                    target: "sync_stats",
                    kind = "probe",
                    drive = %sync.drive,
                    outcome,
                    cached,
                    subjects,
                    elapsed_ms = started.elapsed().as_millis() as u64,
                );
            };
            // Only SYNC_PUSH may enroll this drive. A probe merely
            // invites the full reconcile needed for an initial upload.
            if store.get_resource(&drive).await.is_err_and(|error| {
                error.error_type == crate::errors::AtomicErrorType::NotFoundError
            }) && may_admit_unknown_drive(store, &sync.drive, agent)
            {
                probe_stats("unknown_drive", 0, false);
                return HandleOutput {
                    frames: vec![protocol::encode_sync_resend(&wire.subject(&sync.drive))],
                    ..Default::default()
                };
            }
            match probe_drive_hash(store, &sync.drive, agent, wire, sync.hash_version).await {
                Ok(answer) if answer.hash == sync.drive_hash => {
                    let outcome = if answer.cached {
                        "cache_hit"
                    } else {
                        "computed_match"
                    };
                    probe_stats(outcome, answer.subjects, answer.cached);
                    vec![protocol::encode_sync_ok(&wire.subject(&sync.drive))]
                }
                Ok(answer) => {
                    probe_stats("mismatch", answer.subjects, answer.cached);
                    vec![protocol::encode_sync_resend(&wire.subject(&sync.drive))]
                }
                Err(reason) => {
                    probe_stats("refused", 0, false);
                    vec![protocol::encode_error(
                        0,
                        protocol::error_code::UNAUTHORIZED_READ,
                        &format!("SYNC refused for {}: {reason}", sync.drive),
                    )]
                }
            }
        }
        Request::Sync(sync) => {
            // `subjects`, when present, limits the reconcile to that set:
            // build version vectors for just those instead of walking the
            // drive. The bundled browser client no longer sends it (it
            // came from the removed RBSR descent); kept for other clients.
            let filter = sync
                .subjects
                .as_ref()
                .map(|s| s.iter().cloned().collect::<std::collections::HashSet<_>>());
            match sync.vvs.as_ref() {
                // Sparse encoding (`sparse-sync`): the client's vectors
                // arrive as they are, no peer table to expand.
                Some(vvs) => {
                    handle_sync_vv_reconcile(
                        &sync.drive,
                        &sync.drive_hash,
                        sync.hash_version,
                        || {
                            let mut client_vvs: std::collections::HashMap<
                                String,
                                std::collections::HashMap<String, i32>,
                            > = std::collections::HashMap::new();

                            for (subject, vv) in vvs {
                                let entry = client_vvs
                                    .entry(crate::Subject::from_raw(subject, None).pure_id())
                                    .or_default();

                                for (peer, &counter) in vv {
                                    if counter != 0 {
                                        let current = entry.entry(peer.clone()).or_default();
                                        *current = (*current).max(counter);
                                    }
                                }
                            }

                            client_vvs
                        },
                        filter.as_ref(),
                        store,
                        agent,
                        wire,
                        // Dialed into us: the same gate `SYNC_PUSH` applies below.
                        false,
                    )
                    .await
                }
                None => {
                    handle_sync_vv_filtered(
                        &sync.drive,
                        &sync.drive_hash,
                        &sync.peers,
                        &sync.resources,
                        filter.as_ref(),
                        store,
                        agent,
                        wire,
                        // Dialed into us: the same gate `SYNC_PUSH` applies below.
                        false,
                    )
                    .await
                }
            }
        }
        Request::Push(push) => {
            // handle_frame serves connections dialed *into* us (accept side,
            // WS): no owned-drive relaxation — the sender must itself hold
            // write rights. The dial side calls import_sync_push directly
            // with trust_owned=true.
            match import_sync_push(&push, store, agent, false).await {
                Ok((_count, mut blob_requests)) => {
                    let mut responses = vec![protocol::encode_sync_ok(&wire.subject(&push.drive))];
                    responses.append(&mut blob_requests);
                    responses
                }
                // A refused import used to be answered with `SYNC_OK` all
                // the same, so a sender could never tell "landed" from
                // "dropped" (`replicate.rs` re-probed with a second SYNC
                // to find out). Say no when the answer is no.
                Err(rejected) => vec![rejected.to_error_frame()],
            }
        }
        Request::GetBlob(hash) => match store.get_blob(&hash).await {
            Ok(Some(bytes)) => vec![protocol::encode_blob_response(&hash, &bytes)],
            _ => vec![protocol::encode_error(
                0,
                protocol::error_code::UNKNOWN,
                "Blob not found",
            )],
        },
        Request::BlobResponse(resp) => {
            use super::wanted_blobs::{blob_arrived, Arrived};
            // F4 (planning/unified-sync.md): bytes nobody here asked for are
            // refused, and so are those of a drive that is no longer admitted.
            let refused = match blob_arrived(store, &resp.hash, &resp.bytes).await {
                Arrived::Stored(requests) => return frames_only(requests),
                Arrived::Known => return HandleOutput::default(),
                Arrived::Corrupt => {
                    tracing::warn!(
                        "BLOB_RESPONSE: bytes do not hash to {}, dropped",
                        hex::encode(resp.hash)
                    );
                    return HandleOutput::default();
                }
                Arrived::Failed(error) => {
                    tracing::warn!("BLOB_RESPONSE: storage failed: {error}");
                    "Blob storage failed"
                }
                Arrived::NotAdmitted(drive) => {
                    tracing::warn!(
                        "BLOB_RESPONSE: drive {drive} not admitted by sync policy, dropping blob"
                    );
                    "Drive not admitted for sync"
                }
                Arrived::NotAsked => {
                    tracing::warn!(
                        "BLOB_RESPONSE: no matching pending BLOB_REQUEST, dropping blob"
                    );
                    "Unsolicited blob response"
                }
            };
            vec![protocol::encode_error(
                0,
                protocol::error_code::UNKNOWN,
                refused,
            )]
        }
    };
    if let Some(drive) = level_drive {
        // The same history on both sides says nothing about the bytes of
        // files. Asked after the `SYNC_OK`, like after that of a push.
        if frames.last().and_then(|f| f.first()) == Some(&tag::SYNC_OK) {
            let missing =
                super::wanted_blobs::request_missing_files(store, &drive, Some(agent)).await;
            frames.extend(missing);
        }
    }
    frames_only(frames)
}

fn frames_only(frames: Vec<Vec<u8>>) -> HandleOutput {
    HandleOutput {
        frames,
        ..Default::default()
    }
}

/// Whether bytes of the File `subject` are not here.
async fn lacks_file(store: &Db, subject: &str) -> bool {
    match store.get_resource_shallow(&subject.into()) {
        Ok(file) => super::wanted_blobs::lacks_bytes(store, &file).await,
        Err(_) => false,
    }
}

/// `SUB <subject>`: parse, `check_read`, and tell the transport to register.
/// The wire refusal matches `refuse_subscription` in the server so a client
/// cannot tell the engine path from the monitor's defence-in-depth re-check.
///
/// A drive whose root the agent cannot read is granted when it can read
/// something in it: the hub then checks each change before sending it.
async fn handle_sub(
    payload: &[u8],
    store: &Db,
    agent: &crate::agents::ForAgent,
    wire: WireScheme,
) -> HandleOutput {
    let Ok(subject_str) = std::str::from_utf8(payload) else {
        return HandleOutput {
            frames: vec![protocol::encode_error(
                0,
                protocol::error_code::UNKNOWN,
                "Invalid SUB frame",
            )],
            ..HandleOutput::default()
        };
    };

    let subject = crate::Subject::from_raw(subject_str, store.get_base_domain().as_deref());

    if !subject.is_local() {
        tracing::warn!("can't subscribe to external resource: {subject}");
        return HandleOutput::default();
    }

    if let Err(reason) = readable_subject(store, subject_str, agent).await {
        // Asked in the version current clients probe with, so that the probe
        // that follows finds this walk in the cache.
        let partly = match store.get_resource_shallow(&subject) {
            Ok(resource) if is_drive(&resource) => {
                probe_drive_hash(store, subject_str, agent, wire, 2)
                    .await
                    .is_ok()
            }
            _ => false,
        };
        if partly {
            return HandleOutput {
                subscribe: Some(subject_str.to_string()),
                ..HandleOutput::default()
            };
        }
        return HandleOutput {
            frames: vec![protocol::encode_error(
                0,
                protocol::error_code::UNAUTHORIZED_READ,
                &format!("SUB refused for {subject}: {reason}"),
            )],
            ..HandleOutput::default()
        };
    }

    HandleOutput {
        frames: vec![],
        subscribe: Some(subject_str.to_string()),
        unsubscribe: None,
    }
}

/// Whether `resource` is a drive, going by its class.
pub fn is_drive(resource: &crate::Resource) -> bool {
    resource
        .get(crate::urls::IS_A)
        .ok()
        .and_then(|classes| classes.to_subjects(None).ok())
        .is_some_and(|classes| classes.iter().any(|c| c == crate::urls::DRIVE))
}

/// The reason in every refused read. The same for what is not here and what
/// may not be read: which of the two it is, is itself not for the agent.
const NOT_READABLE: &str = "not readable";

/// The resource a subscription names, when `agent` may read it. The `Err` is
/// the reason put on the wire after "<what> refused for <subject>: ". An
/// absent subject and an unreadable one give the same reason, so a refusal
/// does not tell an agent without read rights which of the two it hit.
pub async fn readable_subject(
    store: &Db,
    raw: &str,
    agent: &crate::agents::ForAgent,
) -> Result<crate::Resource, String> {
    let subject = crate::Subject::from_raw(raw, store.get_base_domain().as_deref());
    if !subject.is_local() {
        return Err("not a resource of this server".to_string());
    }
    let resource = store
        .get_resource(&subject)
        .await
        .map_err(|_| NOT_READABLE.to_string())?;
    crate::hierarchy::check_read(store, &resource, agent)
        .await
        .map_err(|_| NOT_READABLE.to_string())?;
    Ok(resource)
}

/// `UNSUB <subject>`: no rights check — cancelling a subscription you never
/// held is a no-op, and the monitor looks up by the raw key `SUB` registered.
fn handle_unsub(payload: &[u8]) -> HandleOutput {
    match std::str::from_utf8(payload) {
        Ok(subject) => HandleOutput {
            frames: vec![],
            subscribe: None,
            unsubscribe: Some(subject.to_string()),
        },
        Err(_) => HandleOutput::default(),
    }
}

/// The `host[:port]` of an http(s) URL, lowercased by the URL parser. The port
/// is only present when it is not the scheme's default. Userinfo, path, query
/// and fragment never take part.
fn subject_host(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?;
    Some(match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    })
}

/// Whether `origin` (a base domain or request origin, scheme optional) has the
/// host `host`, as produced by [`subject_host`].
fn subject_host_matches(origin: &str, host: &str) -> bool {
    let with_scheme = if origin.contains("://") {
        origin.to_string()
    } else {
        format!("http://{origin}")
    };
    subject_host(&with_scheme).is_some_and(|origin_host| origin_host == host)
}

/// How the `source_id` of a client of this node's own server starts. The rest
/// is a number; a peer's id never starts like this.
pub const CLIENT_SOURCE_PREFIX: &str = "ws-";

/// Whether a write with this `source_id` was made by a client of this node's
/// own server, instead of received from another node.
pub fn is_own_client(source_id: &str) -> bool {
    source_id.starts_with(CLIENT_SOURCE_PREFIX)
}

/// Policy knobs distinguishing a hub ingesting a client's commit from a peer
/// replica ingesting another peer's commit. The validation *core* (signature,
/// schema, timestamp, signer rights) is identical in both roles.
pub struct CommitIngestOpts {
    /// Transport/source identity for echo suppression by the hub's commit
    /// monitor. Peers have no commit-monitor fanout, so `None` there.
    pub source_id: Option<String>,
    /// Hub semantics: reject commits whose Loro ops are concurrent with stored
    /// state (client doc wasn't seeded from this node). Off between peers,
    /// where concurrent writes are expected.
    pub validate_loro_causality: bool,
    /// Hub semantics: reject commits for subjects this node cannot own. Off
    /// for peer replicas — hosting subjects the node does not own is what
    /// replication is.
    pub enforce_subject_ownership: bool,
    /// Hub semantics: check values against class `constraints`. Off for peer
    /// replicas, which must keep what another node already accepted.
    pub validate_constraints: bool,
    /// Origin used to resolve `internal:/` subjects in the response JSON-AD.
    /// `None` falls back to the store's base domain.
    pub response_origin: Option<String>,
}

impl CommitIngestOpts {
    /// Hub semantics: this node owns the subject and is the authority (HTTP
    /// `/commit`, the WebSocket `COMMIT` frame). Every check on.
    pub fn hub(source_id: Option<String>, response_origin: Option<String>) -> Self {
        Self {
            source_id,
            validate_loro_causality: true,
            enforce_subject_ownership: true,
            validate_constraints: true,
            response_origin,
        }
    }

    /// Peer semantics: a signed commit from another full node over a peer
    /// transport. Signature, schema and rights still run; ownership and Loro
    /// causality do not (a replica hosts subjects it does not own, and
    /// concurrent writes are expected). No `source_id` of its own: the
    /// change is attributed to the peer whose [`ws_apply::import_scope`]
    /// the caller runs this in, so the live push loop skips exactly that
    /// peer and nothing else.
    ///
    /// [`ws_apply::import_scope`]: super::ws_apply::import_scope
    pub fn peer() -> Self {
        Self {
            source_id: None,
            validate_loro_causality: false,
            enforce_subject_ownership: false,
            validate_constraints: false,
            response_origin: None,
        }
    }
}

/// Which `COMMIT_OK` shape a session was negotiated to receive. Every
/// transport answers a `COMMIT` through [`CommitAck::frame`], so the
/// encodings live in one place: the full commit resource (legacy, and what
/// peers get), the slim commit id (`commit-ok-slim`), or the slim id plus the
/// node's write-load hint (`commit-ok-slim` and `commit-pace`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CommitAck {
    pub slim: bool,
    pub paced: bool,
}

impl CommitAck {
    /// The legacy full-commit ack; every format a client did not ask for.
    pub const FULL: Self = Self {
        slim: false,
        paced: false,
    };

    /// Pick the ack from a client's `HELLO` capabilities. The load hint only
    /// rides on the slim form.
    pub fn negotiated(caps: &[String]) -> Self {
        let has = |cap: &str| caps.iter().any(|c| c == cap);
        let slim = has(protocol::CAP_COMMIT_OK_SLIM);
        Self {
            slim,
            paced: slim && has(protocol::CAP_COMMIT_PACE),
        }
    }

    /// The `COMMIT_OK` or `ERROR` frame answering request `request_id`.
    /// `pace_ms` is only sent in the paced form.
    pub fn frame<E: ToString + protocol::RefusalCode>(
        self,
        request_id: u16,
        result: &Result<String, E>,
        pace_ms: u32,
    ) -> Vec<u8> {
        match result {
            Ok(commit_json) => {
                // A slim client only wants the id it must chain the next
                // commit on; it already holds the commit it just signed.
                let slim_id = self.slim.then(|| {
                    serde_json::from_str::<serde_json::Value>(commit_json)
                        .ok()
                        .and_then(|v| v.get("@id")?.as_str().map(str::to_owned))
                });
                match slim_id.flatten() {
                    Some(id) if self.paced => {
                        protocol::encode_commit_ok_paced(request_id, &id, pace_ms)
                    }
                    Some(id) => protocol::encode_commit_ok_slim(request_id, &id),
                    None => protocol::encode_commit_ok(request_id, commit_json),
                }
            }
            Err(e) => protocol::encode_error(request_id, e.refusal_code(), &e.to_string()),
        }
    }
}

/// Parse a JSON-AD commit and verify its signature, returning the signer it
/// proves. This is the identity check alone: no schema, timestamp, rights,
/// ownership or Loro checks run, and nothing is stored.
///
/// Until the Ed25519 signature over the body checks out, the `signer` field
/// is just a string anyone can put there, so nothing keyed on the signer
/// (the per-agent write budget, for one) may trust it before this returns
/// `Ok`. A hub calls this before spending any budget on a `/commit` request;
/// [`ingest_commit`] verifies again when it applies the commit, which keeps
/// that path self-contained at the cost of one cheap re-check.
pub async fn verify_commit_signer(
    store: &impl crate::Storelike,
    commit_json: &str,
) -> crate::errors::AtomicResult<crate::Subject> {
    let commit = crate::commit::Commit::from_json_ad(commit_json)?;
    commit.validate_signature(store).await?;
    Ok(commit.signer)
}

/// Ingest a signed JSON-AD `COMMIT`, returning the server-created commit
/// resource as JSON-AD. This is the single implementation shared by the
/// server's HTTP/WS commit application and peer-transport `COMMIT` frames
/// (see [`CommitIngestOpts`] for what differs between the two roles).
///
/// Signature, schema, and signer-rights validation always run — the commit is
/// a self-authorizing certificate, so those checks (not a connection's AUTH
/// identity) are the authority. What varies is domain-ownership enforcement,
/// Loro-causality enforcement and source-id-based echo suppression, all
/// controlled by `opts` (a peer transport runs this inside
/// [`super::ws_apply::import_scope`] so the change is attributed to the peer).
pub async fn ingest_commit_json(
    store: &Db,
    commit_json: &str,
    opts: &CommitIngestOpts,
) -> crate::errors::AtomicResult<String> {
    let response = ingest_commit(store, commit_json, opts).await?;
    let base_domain = store.get_base_domain();
    let origin = opts.response_origin.as_deref().or(base_domain.as_deref());
    let json = response.commit_resource.to_json_ad(origin)?;
    Ok(json)
}

/// [`ingest_commit_json`] minus the final JSON-AD serialization: the same
/// validation and application, returning the full [`CommitResponse`] so an
/// in-process caller (`crate::runtime::AtomicNode`) can use the changed
/// resource and atoms without re-parsing its own output.
pub async fn ingest_commit(
    store: &Db,
    commit_json: &str,
    opts: &CommitIngestOpts,
) -> crate::errors::AtomicResult<crate::commit::CommitResponse> {
    let incoming: serde_json::Map<String, serde_json::Value> = serde_json::from_str(commit_json)
        .map_err(|e| crate::AtomicError::parse_error(&format!("Invalid JSON: {e}"), None, None))?;

    // Reject commits with deprecated set/push/remove fields — use loroUpdate instead.
    // Checked on the parsed commit's keys, not by substring-matching
    // the raw body: a commit whose subject *is* one of these Property
    // resources, or whose values merely mention them, must not be refused.
    if [crate::urls::SET, crate::urls::PUSH, crate::urls::REMOVE]
        .iter()
        .any(|legacy| incoming.contains_key(*legacy))
    {
        return Err(
            "Commits with `set`, `push`, or `remove` fields are no longer accepted. Use `loroUpdate` instead."
                .into(),
        );
    }

    let incoming_commit = crate::commit::Commit::from_json_map(&incoming)?;

    tracing::debug!(
        subject = %incoming_commit.subject,
        signer = %incoming_commit.signer,
        loro_bytes = incoming_commit.loro_update.as_ref().map(|b| b.len()),
        destroy = ?incoming_commit.destroy,
        "Incoming commit"
    );

    if opts.enforce_subject_ownership {
        let subject = incoming_commit.subject.as_str();
        let is_internal = incoming_commit.subject.is_internal();
        let is_did = incoming_commit.subject.is_did();

        // An http(s) subject is ours when its host[:port] is the host of this
        // store's base domain, or of the origin the request came in on. The
        // scheme is not compared: behind a TLS-terminating proxy the base
        // domain is `http://host` while clients name the resource
        // `https://host/…`, same server.
        let owned_by_host = subject_host(subject).is_some_and(|subject_host| {
            store
                .get_base_domain()
                .iter()
                .chain(opts.response_origin.iter())
                .any(|origin| subject_host_matches(origin, &subject_host))
        });

        if !is_internal && !is_did && !owned_by_host {
            // The refusal text is matched verbatim by clients and tests, so
            // the subject goes to the log instead: without it a client stuck
            // retrying one queued commit cannot be told apart from a bug.
            tracing::warn!(
                subject,
                base_domain = ?store.get_base_domain(),
                response_origin = ?opts.response_origin,
                "refused commit for a subject this store does not own"
            );
            return Err(
                "Subject of commit should be sent to other domain - this store can not own this resource."
                    .into(),
            );
        }
    }

    let signer = incoming_commit.signer.clone();
    let signer_pure = signer.pure_id();

    // The signer's Agent resource is materialized once the commit has been
    // ACCEPTED, never before: `apply_commit` is where the signature and the
    // signer's rights are checked, and an unauthenticated `/commit` naming
    // any `did:ad:agent:` signer must not leave a durable resource behind.
    // A commit that creates the agent itself needs no help; it is excluded.
    let is_self_creating_agent =
        incoming_commit.subject.is_agent_did() && incoming_commit.subject == signer;
    let needs_agent_resource = signer.is_agent_did()
        && !is_self_creating_agent
        && store.get_resource(&signer).await.is_err();

    let commit_opts = crate::commit::CommitOpts {
        validate_schema: true,
        validate_constraints: opts.validate_constraints,
        validate_signature: true,
        // Rejects commits stamped in the future. This is NOT an age bound —
        // a bulk reconcile legitimately re-sends old destroy envelopes to a
        // replica that was offline. Replay of a destroy against a recreated
        // subject is refused in `Commit::apply_opts` (a destroy commit that
        // is already stored here, or one older than the current genesis).
        validate_timestamp: true,
        validate_rights: true,
        // https://github.com/atomicdata-dev/atomic-server/issues/412
        // Reject commits whose Loro ops are concurrent with stored state
        // (i.e. the client's doc wasn't seeded from the server). Without this,
        // LWW silently drops the client's write. For P2P sync use a path that
        // leaves this off — concurrent writes are expected there.
        validate_loro_causality: opts.validate_loro_causality,
        validate_for_agent: Some(signer.to_string()),
        update_index: true,
        // A commit applied inside a peer's import scope is attributed to that
        // peer, so the live push loop does not send it straight back. Not a
        // process-wide mute: a concurrent import on another connection, or a
        // local edit, is broadcast as usual (security audit C16).
        source_id: opts
            .source_id
            .clone()
            .or_else(super::ws_apply::current_import_source),
    };

    let response = store.apply_commit(incoming_commit, &commit_opts).await?;

    if needs_agent_resource {
        let mut new_agent = crate::Resource::new_instance(crate::urls::AGENT, store).await?;
        new_agent.set_subject(signer_pure.clone());
        if let Some(pk) = signer.agent_public_key() {
            new_agent
                .set_string(crate::urls::PUBLIC_KEY.into(), pk, store)
                .await?;
        }
        new_agent.save_locally(store).await?;
        tracing::info!("Auto-created agent resource for {}", signer_pure);
    }

    Ok(response)
}

/// Apply a JSON-AD `COMMIT` received over a peer transport, returning the
/// server-created commit resource as JSON-AD (the `COMMIT_OK` payload).
///
/// This is the transport-agnostic sibling of the server's HTTP/WS commit
/// application. It validates signature, schema, and the signer's rights — the
/// commit is a self-authorizing certificate, so those checks (not the
/// connection's AUTH identity) are the authority. `validate_loro_causality` is
/// off (concurrent peer writes are expected). No linear `previousCommit`
/// chain: peers merge via Loro. No `source_id`: peer transports don't fan
/// out through the commit monitor, so there's no echo to suppress.
///
/// Deliberately skips the server's domain-ownership gate (`apply_commit_json`
/// in `server/src/handlers/commit.rs` rejects a commit whose subject belongs
/// to another domain): a peer replica legitimately hosts subjects it doesn't
/// own — that's what replication is — so no such gate applies here.
async fn apply_peer_commit(store: &Db, commit_json: &str) -> crate::errors::AtomicResult<String> {
    ingest_commit_json(store, commit_json, &CommitIngestOpts::peer()).await
}

/// Every resource whose `property` is `value`, whoever may read it.
pub(super) fn reference_query(property: &str, value: crate::Subject) -> crate::storelike::Query {
    crate::storelike::Query {
        property: Some(property.into()),
        value: Some(crate::Value::AtomicUrl(value)),
        filters: Vec::new(),
        limit: None,
        start_val: None,
        end_val: None,
        offset: 0,
        sort_by: None,
        sort_desc: false,
        include_external: true,
        exclude_trashed: false,
        include_nested: false,
        // Sudo: sync needs to enumerate every subject the
        // drive actually contains. Per-agent ACL filtering
        // happens later in `handle_sync_vv` (`check_read` on
        // each subject before push/pull). Scoping the index
        // walk by `for_agent` here would also re-trigger the
        // count-drift fix path for unauthorized rows, which
        // is the wrong layer.
        for_agent: crate::agents::ForAgent::Sudo,
        aggregation: None,
        expression_filters: Vec::new(),
        drive: None,
        count_limit: None,
    }
}

/// Collects all resource subjects belonging to a drive: the drive, everything
/// hanging under it through `parent` (any depth), and, for an HTTP-URL drive,
/// every subject nested under the drive's URL path. Returns pure_id() strings
/// (no query params/drive hints) to match LoroSnapshot keys.
///
/// The walk follows the parent index for every kind of drive. HTTP-URL drives
/// used to be collected by URL prefix only, which misses the flat
/// `http://host/<ulid>` resources a pre-local-first (0.40) server created and
/// the v2→v3 migration keeps (as `internal:/<ulid>`): they belong to the drive
/// through `parent` alone. A migrated drive of ~47k resources synced 51.
pub async fn collect_drive_subjects(
    store: &Db,
    drive_subject: &crate::Subject,
) -> std::collections::HashSet<String> {
    let drive_subject = store.normalize_subject(drive_subject);
    let drive_str = drive_subject.pure_id();
    let mut result = std::collections::HashSet::new();
    result.insert(drive_str.clone());
    let mut queue = vec![drive_str.clone()];

    if !drive_subject.is_did() {
        // Subjects nested under the drive's URL path (`/drive/tag/x`) belong
        // to it even without a `parent`. A key range over `Tree::Resources`
        // (keyed by `pure_id`), not a scan of the whole store; the trailing
        // slash keeps a sibling drive whose id merely extends this one's out.
        let prefix = format!("{drive_str}/");
        for (key, _) in store
            .kv
            .scan_prefix(crate::db::trees::Tree::Resources, prefix.as_bytes())
            .flatten()
        {
            if let Ok(key) = String::from_utf8(key) {
                let pure = crate::Subject::from_raw(&key, None).pure_id();
                if result.insert(pure.clone()) {
                    queue.push(pure);
                }
            }
        }
    }

    // Someone who may read only part of a drive never gets its root, and may
    // hold a folder without the folder it sits in. The parents that would lead
    // there are not here, so go by the drive each resource is stamped with.
    let origin = store.get_base_domain();
    if store.get_resource_shallow(&drive_subject).is_err() {
        for subject in subjects_stamped_with(store, &drive_subject).await {
            if result.insert(subject.clone()) {
                queue.push(subject);
            }
        }
    }

    // BFS through the parent-index. Querying `property=parent value=current`
    // hits the same index used by `useChildren` / `/query` and returns only
    // the subjects that actually point at `current` — no full-store scan, no
    // commits touched (commits have no `parent` propval, so they're absent
    // from the index by construction). Cost is O(drive subjects), not
    // O(total `Tree::Resources` rows) — see the
    // `collect_drive_subjects_scales_with_target_drive_only` regression test
    // in `sync/tests.rs`. `result` doubles as the visited set, so a parent
    // cycle ends the walk instead of looping.
    while let Some(current) = queue.pop() {
        for value in parent_index_spellings(&current, origin.as_deref()) {
            let q = reference_query(crate::urls::PARENT, value);

            if let Ok(qr) = store.query(&q).await {
                for child in qr.subjects {
                    let child_str = store.normalize_subject(&child).pure_id();
                    if result.insert(child_str.clone()) {
                        queue.push(child_str);
                    }
                }
            }
        }
    }

    result
}

/// Every resource (`pure_id`) that names this drive as its drive, wherever its
/// parents lead.
pub(crate) async fn subjects_stamped_with(
    store: &Db,
    drive_subject: &crate::Subject,
) -> Vec<String> {
    let drive = store.normalize_subject(drive_subject).pure_id();
    let mut found = Vec::new();
    for value in parent_index_spellings(&drive, store.get_base_domain().as_deref()) {
        let query = reference_query(crate::urls::DRIVE_PROP, value);
        if let Ok(stamped) = store.query(&query).await {
            let subjects = stamped.subjects.iter();
            found.extend(subjects.map(|subject| store.normalize_subject(subject).pure_id()));
        }
    }
    found
}

/// Whether the parents of a stored resource lead to no drive at all: they end
/// at one without a parent, or at one that is not here.
pub(crate) fn is_outside_every_drive(store: &Db, subject: &str) -> bool {
    let mut key = subject.to_string();
    for _ in 0..crate::hierarchy::MAX_PARENT_DEPTH {
        let Ok(step) = store.get_resource_shallow(&key.as_str().into()) else {
            return true;
        };
        let own_drive = pure_value(store, &step, crate::urls::DRIVE_PROP);
        if is_drive(&step) || own_drive.as_ref() == Some(&key) {
            return false;
        }
        match pure_value(store, &step, crate::urls::PARENT) {
            Some(parent) => key = parent,
            None => return true,
        }
    }
    true
}

/// How far up the `parent` chain [`drive_owner_chain`] looks.
const DRIVE_OWNER_WALK_LIMIT: usize = 32;

/// `owner` and, for an HTTP-URL (non-DID) subject, its `parent` ancestors:
/// what a drive-wide fan-out tests with [`crate::Subject::is_within_drive`].
/// A DID resource names its drive in its `drive` stamp, so a DID `owner` is
/// returned alone. An HTTP-URL resource of a pre-local-first server has no
/// stamp and lives flat (`http://host/<ulid>`), not under its drive's path,
/// so only its `parent` chain says which drive it is in, the same chain
/// [`collect_drive_subjects`] walks down. Synchronous (shallow reads) so the
/// commit monitor's actor can call it. Stops at a cycle or after
/// `DRIVE_OWNER_WALK_LIMIT` steps.
pub fn drive_owner_chain(store: &Db, owner: &crate::Subject) -> Vec<crate::Subject> {
    let mut chain = vec![owner.clone()];
    if owner.is_did() {
        return chain;
    }
    let mut seen = std::collections::HashSet::from([store.normalize_subject(owner).pure_id()]);
    let mut current = owner.clone();
    for _ in 0..DRIVE_OWNER_WALK_LIMIT {
        let Ok(resource) = store.get_resource_shallow(&current) else {
            break;
        };
        let Ok(parent) = resource.get(crate::urls::PARENT) else {
            break;
        };
        let parent = store.normalize_subject(&crate::Subject::from(parent.to_string()));
        if !seen.insert(parent.pure_id()) {
            break;
        }
        chain.push(parent.clone());
        current = parent;
    }
    chain
}

/// The spellings a `parent` value pointing at `subject` (a `pure_id`) can be
/// indexed under. The index keys a reference by its stored text, unnormalized:
/// a resource of this server is stored as `internal:/x` (what the v2→v3
/// migration and normalized writes produce), but a value written as this
/// server's absolute URL (`http://host/x`) stays that, so both are looked up.
fn parent_index_spellings(subject: &str, origin: Option<&str>) -> Vec<crate::Subject> {
    let subject = crate::Subject::from_raw(subject, None);
    let mut spellings = Vec::with_capacity(2);
    if let (crate::Subject::Internal { .. }, Some(origin)) = (&subject, origin) {
        spellings.push(crate::Subject::from_raw(&subject.resolve(origin), None));
    }
    spellings.push(subject);
    spellings
}

/// Drive hash, version 2: independent of how many peers the drive has.
///
/// [`compute_drive_hash`] indexes every counter by the drive's sorted peer
/// list, so it (and the `SYNC` frame that goes with it) grow with resources
/// times peers. Every resource a client creates has a peer of its own, so on
/// a drive of R resources that is R x R numbers: 3000 resources hash a 30 MB
/// string and send a 48 MB frame. This form lists each resource's own
/// non-zero counters, `subject:peer=counter,peer=counter`, peers in byte
/// order, subjects in byte order, entries joined with `|`, then SHA-256 as
/// lower-case hex. The browser builds the same string
/// (`canonicalDriveHashV2`); a golden vector pins them together.
pub fn compute_drive_hash_v2(
    vvs: &std::collections::HashMap<String, std::collections::HashMap<String, i32>>,
) -> String {
    hash_sparse_rows(vvs.iter())
}

/// Borrow counters from the inventory. Feed the canonical fields straight
/// into SHA-256 without materializing another drive-sized string.
fn hash_sparse_rows<'a, S: Ord + AsRef<str>>(
    rows: impl Iterator<Item = (S, &'a std::collections::HashMap<String, i32>)>,
) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    let sorted: std::collections::BTreeMap<_, _> = rows.collect();
    for (i, (subject, vv)) in sorted.into_iter().enumerate() {
        if i > 0 {
            hasher.update(b"|");
        }
        hasher.update(subject.as_ref());
        hasher.update(b":");
        let mut peers: Vec<_> = vv.iter().filter(|(_, c)| **c != 0).collect();
        peers.sort_unstable_by_key(|(peer, _)| *peer);
        for (j, (peer, counter)) in peers.into_iter().enumerate() {
            if j > 0 {
                hasher.update(b",");
            }
            hasher.update(peer);
            hasher.update(b"=");
            hasher.update(counter.to_string());
        }
    }
    hex::encode(hasher.finalize())
}

pub(crate) type DriveVectors =
    std::collections::HashMap<String, std::collections::HashMap<String, i32>>;

type DenseRows = Vec<(String, Vec<i32>)>;

/// V1 indexes each row by the same sorted peer list. Build the matrix
/// once for both the hash and the frame, even when subjects need rewriting.
fn dense_rows(vvs: &DriveVectors) -> (Vec<String>, DenseRows) {
    use std::collections::{BTreeSet, HashMap};
    let peers: Vec<_> = vvs
        .values()
        .flat_map(|vv| vv.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .cloned()
        .collect();
    let index: HashMap<_, _> = peers.iter().enumerate().map(|(i, p)| (p, i)).collect();
    let rows = vvs
        .iter()
        .map(|(subject, vv)| {
            let mut counters = vec![0; peers.len()];
            for (peer, &counter) in vv {
                counters[index[peer]] = counter;
            }
            (subject.clone(), counters)
        })
        .collect();
    (peers, rows)
}

/// Encode a full v1 offer. Iroh translates subjects after hashing the
/// local rows. Other transports use the identifiers as supplied.
#[cfg_attr(target_arch = "wasm32", allow(dead_code))] // Only native transports send it.
pub(crate) fn encode_dense_sync(
    drive: &str,
    vvs: &DriveVectors,
    wire: Option<WireScheme>,
) -> Vec<u8> {
    let (peers, mut rows) = dense_rows(vvs);
    let hash = hash_rows(&mut rows);
    let mut drive = drive.to_owned();
    if let Some(wire) = wire {
        drive = wire.subject(&drive);
        for (subject, _) in &mut rows {
            *subject = wire.subject(subject);
        }
    }
    protocol::encode_sync(&drive, &hash, &peers, &rows.into_iter().collect())
}

/// Force a comparison even when hashes would match. Catch-up clients
/// need only the version vectors, so skip constructing the hash input.
pub fn encode_catch_up(drive: &str, vvs: &DriveVectors) -> Vec<u8> {
    let (peers, rows) = dense_rows(vvs);
    protocol::encode_sync(drive, "", &peers, &rows.into_iter().collect())
}

/// Compute SHA-256 drive hash matching the client's algorithm.
pub fn compute_drive_hash(vvs: &DriveVectors) -> String {
    let (_, mut rows) = dense_rows(vvs);
    hash_rows(&mut rows)
}

fn hash_rows(entries: &mut [(String, Vec<i32>)]) -> String {
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let hash_input: String = entries
        .iter()
        .map(|(s, c)| {
            let counters = c
                .iter()
                .map(|n| n.to_string())
                .collect::<Vec<_>>()
                .join(",");
            format!("{s}:{counters}")
        })
        .collect::<Vec<_>>()
        .join("|");

    // Canonical cross-implementation hash (planning/drive-reconciliation.md
    // Phase 1): SHA-256 of `hash_input`, unconditionally. The browser computes
    // the byte-identical string in JS and hashes it with `crypto.subtle`
    // SHA-256 — see `canonicalDriveHash` in `browser/lib/src/store.ts`. A
    // golden test vector on both sides pins them together. There is no
    // non-crypto fallback: the old `DefaultHasher` path (a non-`ring` build)
    // produced a value the client could never match, silently disabling the
    // reconcile fast path on every sync.
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(hash_input.as_bytes());
    hex::encode(hasher.finalize())
}

/// Build server-side version vector map for a drive.
pub fn build_drive_vvs(
    store: &Db,
    drive_subjects: &std::collections::HashSet<String>,
) -> std::collections::HashMap<String, std::collections::HashMap<String, i32>> {
    drive_vectors(store, drive_subjects).collect()
}

/// [`build_drive_vvs`] of what `agent` may read: per subject the rule that
/// decides what a responder pushes to it.
pub(crate) async fn build_readable_drive_vvs(
    store: &Db,
    drive: &str,
    drive_subjects: &std::collections::HashSet<String>,
    agent: &crate::agents::ForAgent,
) -> DriveVectors {
    let root_readable = agent_may_read_drive(store, drive, agent).await;
    let mut rows = drive_rows(store, drive_subjects);
    fill_access(store, &mut rows, agent, root_readable).await;
    rows.into_iter()
        .filter(|row| row.readable)
        .map(|row| (row.subject, row.vv))
        .collect()
}

// The sender needs a map. The receiver can build its sorted walk directly.
fn drive_vectors<'a>(
    store: &'a Db,
    subjects: &'a std::collections::HashSet<String>,
) -> impl Iterator<Item = (String, std::collections::HashMap<String, i32>)> + 'a {
    subjects.iter().filter_map(move |subject| {
        let vv = crate::db::version_vectors::read(&*store.kv, subject.as_bytes())?;
        Some((subject.clone(), vv))
    })
}

/// One drive inventory entry: a subject and its version vector (peer →
/// counter). A sorted list of these is what the probe hash is computed over
/// and what `RBSR_ITEMS` returns.
pub type DriveItem = (String, std::collections::BTreeMap<String, i32>);

/// The drive's inventory as `agent` may see it: every subject the agent cannot
/// `check_read` is left out. The drive root may be one of those. When nothing
/// is left it is an `Err`, the same as for a drive that is not here, and the
/// caller refuses with `UNAUTHORIZED_READ`. This is the gate the full `SYNC` path has always applied per
/// subject; the hash-first probe and the `RBSR_ITEMS` inventory frame
/// used to skip it, which let an anonymous socket enumerate every subject
/// and version vector of any drive it could name.
///
/// Filtering per agent also makes the probe hash *match*: a client only
/// ever hashes what it holds, which is what it may read, so a server hash
/// over the unfiltered set would never agree with it for a drive with any
/// private subject.
pub async fn drive_items_for(
    store: &Db,
    drive: &str,
    agent: &crate::agents::ForAgent,
) -> Result<Vec<DriveItem>, String> {
    let walk = drive_items_walk(store, drive, agent).await?;
    if walk.refused {
        return Err(NOT_READABLE.to_string());
    }
    Ok(walk
        .walked
        .into_iter()
        .filter(|w| w.readable)
        .map(|w| (w.subject, w.vv.into_iter().collect()))
        .collect())
}

/// One subject a drive walk found, with what a reconcile reads of it:
/// whether `agent` may read it and whether it points at a blob. Kept with the probe's
/// cache entry so the full `SYNC` that follows a probe miss need not walk again.
pub struct WalkedSubject {
    subject: String,
    vv: std::collections::HashMap<String, i32>,
    readable: bool,
    blob: bool,
}

// A probe fills in access and blob metadata immediately. A reconcile
// without a probe can defer those reads until the hashes differ.
fn drive_rows(store: &Db, subjects: &std::collections::HashSet<String>) -> Vec<WalkedSubject> {
    let mut rows: Vec<_> = drive_vectors(store, subjects)
        .map(|(subject, vv)| WalkedSubject {
            subject,
            vv,
            readable: false,
            blob: false,
        })
        .collect();
    rows.sort_unstable_by(|a, b| a.subject.cmp(&b.subject));
    rows
}

/// A drive inventory and what the probe cache needs to invalidate it.
struct DriveWalk {
    /// Every subject with a snapshot, sorted, readable or not.
    walked: Vec<WalkedSubject>,
    /// Every subject found under the drive, readable or not.
    subjects: std::collections::HashSet<String>,
    /// Subjects outside it that a read decision consults: the drive root's
    /// ancestors, and the `drive` stamp of each walked resource
    /// (`hierarchy::check_rights` asks that drive when a parent is missing).
    externals: std::collections::HashSet<String>,
    /// The agent can read neither the root nor anything under it.
    refused: bool,
}

/// Whether `agent` may be sent `resource` in a sync of its drive. For an agent
/// who reads the whole drive that is `check_read`. For one who does not, the
/// stricter [`crate::hierarchy::check_granted_read`], over a memo of `rights`:
/// most of the walk then ends in a refusal, which costs a climb to the root.
async fn may_sync(
    store: &Db,
    resource: &crate::Resource,
    agent: &crate::agents::ForAgent,
    root_readable: bool,
    rights: &std::sync::Mutex<crate::hierarchy::RightsCache>,
) -> bool {
    if root_readable {
        crate::hierarchy::check_read(store, resource, agent)
            .await
            .is_ok()
    } else {
        crate::hierarchy::check_granted_read(store, resource, agent, rights).await
    }
}

/// Fill in what `agent` may read of `rows`. Returns the drive stamps seen.
async fn fill_access(
    store: &Db,
    rows: &mut [WalkedSubject],
    agent: &crate::agents::ForAgent,
    root_readable: bool,
) -> std::collections::HashSet<String> {
    let mut stamps = std::collections::HashSet::new();
    let rights = Default::default();
    let origin = store.get_base_domain();
    for row in rows {
        let subject = crate::Subject::from_raw(&row.subject, origin.as_deref());
        // Rights and the blob are in the row itself; whoever reads only part
        // of the drive has most of the walk refused, so skip its documents.
        let resource = if root_readable {
            store.get_resource(&subject).await
        } else {
            store.get_resource_shallow(&subject)
        };
        if let Ok(r) = resource {
            if let Ok(stamp) = r.get(crate::urls::DRIVE_PROP) {
                stamps.insert(crate::Subject::from(stamp.to_string()).pure_id());
            }
            row.readable = may_sync(store, &r, agent, root_readable, &rights).await;
            row.blob = r.blob_hash().is_some();
        }
    }
    stamps
}

async fn drive_items_walk(
    store: &Db,
    drive: &str,
    agent: &crate::agents::ForAgent,
) -> Result<DriveWalk, String> {
    let drive_subject = crate::Subject::from_raw(drive, store.get_base_domain().as_deref());
    let drive_resource = store
        .get_resource(&drive_subject)
        .await
        .map_err(|_| NOT_READABLE.to_string())?;
    let root_readable = crate::hierarchy::check_read(store, &drive_resource, agent)
        .await
        .is_ok();

    let drive_subjects = collect_drive_subjects(store, &drive_subject).await;

    let mut externals = std::collections::HashSet::new();
    let mut ancestor = drive_resource;
    for _ in 0..32 {
        let Ok(parent) = ancestor.get(crate::urls::PARENT) else {
            break;
        };
        let parent = crate::Subject::from(parent.to_string());
        if !externals.insert(parent.pure_id()) {
            break;
        }
        match store.get_resource(&parent).await {
            Ok(r) => ancestor = r,
            Err(_) => break,
        }
    }

    let mut walked = drive_rows(store, &drive_subjects);
    externals.extend(fill_access(store, &mut walked, agent, root_readable).await);
    externals.retain(|e| !drive_subjects.contains(e));
    Ok(DriveWalk {
        refused: !root_readable && !walked.iter().any(|w| w.readable),
        walked,
        subjects: drive_subjects,
        externals,
    })
}

/// Hash the selected rows directly. Only inventory responses need ordered
/// peer maps. The hash functions already sort their inputs.
fn hash_walk<'a>(
    rows: impl Iterator<Item = &'a WalkedSubject>,
    wire: WireScheme,
    version: u8,
) -> String {
    let rows = rows.map(|w| (wire.subject(&w.subject), &w.vv));
    if version >= 2 {
        hash_sparse_rows(rows)
    } else {
        compute_drive_hash(&rows.map(|(s, vv)| (s, vv.clone())).collect())
    }
}

/// Sorted inventory in the peer's spelling. Convert before range filtering or
/// hashing: subject bytes and their ordering are part of both.
pub async fn drive_items_for_wire(
    store: &Db,
    drive: &str,
    agent: &crate::agents::ForAgent,
    wire: WireScheme,
) -> Result<Vec<DriveItem>, String> {
    let mut items = drive_items_for(store, drive, agent).await?;
    for (subject, _) in &mut items {
        *subject = wire.subject(subject);
    }
    items.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(items)
}

/// [`drive_sync_hash`] over the subjects `agent` may read — the hash the
/// probe compares against, so it agrees with what that client can hold.
pub async fn drive_sync_hash_for(
    store: &Db,
    drive: &str,
    agent: &crate::agents::ForAgent,
) -> Result<String, String> {
    drive_sync_hash_for_wire(store, drive, agent, WireScheme::CANONICAL).await
}

pub async fn drive_sync_hash_for_wire(
    store: &Db,
    drive: &str,
    agent: &crate::agents::ForAgent,
    wire: WireScheme,
) -> Result<String, String> {
    drive_sync_hash_for_wire_version(store, drive, agent, wire, 1).await
}

/// [`drive_sync_hash_for_wire`] in the hash version the client asked for
/// (`1`: [`compute_drive_hash`], `2`: [`compute_drive_hash_v2`]).
pub async fn drive_sync_hash_for_wire_version(
    store: &Db,
    drive: &str,
    agent: &crate::agents::ForAgent,
    wire: WireScheme,
    hash_version: u8,
) -> Result<String, String> {
    Ok(probe_drive_hash(store, drive, agent, wire, hash_version)
        .await?
        .hash)
}

/// The cache key of a probe, for DID drives only: the HTTP-URL walk also
/// takes subjects nested under the drive's URL path, membership the cache's
/// parent test can't mirror.
fn probe_key(
    store: &Db,
    drive: &str,
    agent: &crate::agents::ForAgent,
    wire: WireScheme,
    hash_version: u8,
) -> Option<crate::db::write_log::ProbeKey> {
    let drive_subject = crate::Subject::from_raw(drive, store.get_base_domain().as_deref());
    drive_subject
        .is_did()
        .then(|| crate::db::write_log::ProbeKey {
            drive: drive_subject.pure_id(),
            agent: agent.to_string(),
            wire,
            hash_version,
        })
}

fn parent_pure_id(store: &Db, subject: &str) -> Option<String> {
    let propvals = store.get_propvals(subject).ok()?;
    let parent = propvals.get(crate::urls::PARENT)?;
    Some(crate::Subject::from(parent.to_string()).pure_id())
}

/// A probe answer and what it cost to get, for the `sync_stats` log line.
struct ProbeAnswer {
    hash: String,
    /// Served from [`ProbeCache`] without walking the drive.
    cached: bool,
    /// Subjects found under the drive.
    subjects: usize,
}

async fn probe_drive_hash(
    store: &Db,
    drive: &str,
    agent: &crate::agents::ForAgent,
    wire: WireScheme,
    hash_version: u8,
) -> Result<ProbeAnswer, String> {
    // A probe over a drive that did not change is answered from the cache,
    // validated against the writes since (see `db::write_log`).
    let key = probe_key(store, drive, agent, wire, hash_version);
    // Read before computing: a write landing mid-walk then counts as newer.
    let generation = store.write_log().generation();
    if let Some(key) = &key {
        let cached = store
            .probe_cache()
            .lookup(store.write_log(), key, |s| parent_pure_id(store, s));
        if let Some((hash, subjects)) = cached {
            if hash.is_empty() {
                return Err(NOT_READABLE.to_string());
            }
            return Ok(ProbeAnswer {
                hash,
                cached: true,
                subjects,
            });
        }
    }

    let walk = drive_items_walk(store, drive, agent).await?;
    // A refusal is cached too, as an empty hash: it took the same walk.
    let refused = walk.refused;
    let hash = if refused {
        String::new()
    } else {
        hash_walk(
            walk.walked.iter().filter(|w| w.readable),
            wire,
            hash_version,
        )
    };
    let subjects = walk.subjects.len();
    if let Some(key) = key {
        store.probe_cache().store(
            key,
            generation,
            hash.clone(),
            walk.subjects,
            walk.externals,
            std::sync::Arc::new(walk.walked),
        );
    }
    if refused {
        return Err(NOT_READABLE.to_string());
    }
    Ok(ProbeAnswer {
        hash,
        cached: false,
        subjects,
    })
}

/// Compare client and server VVs, return binary SYNC_OK/SYNC_DIFF/SYNC_PUSH
/// frames over the whole drive. Thin wrapper over [`handle_sync_vv_filtered`].
pub async fn handle_sync_vv(
    drive: &str,
    drive_hash: &str,
    client_peers: &[String],
    client_resources: &std::collections::HashMap<String, Vec<i32>>,
    store: &Db,
    agent: &crate::agents::ForAgent,
) -> Vec<Vec<u8>> {
    handle_sync_vv_filtered(
        drive,
        drive_hash,
        client_peers,
        client_resources,
        None,
        store,
        agent,
        WireScheme::CANONICAL,
        false,
    )
    .await
}

/// Same as [`handle_sync_vv`], but when `subjects` is `Some(set)` only that set
/// is reconciled: a differing set the client chose (it used to come from the
/// RBSR descent, removed 2026-09). The server then builds VVs for only those
/// subjects (O(|set|) rather than O(drive)) and both loops skip anything
/// outside it, so the client sending version vectors for just the differing
/// subjects is processed exactly like the full path processes those subjects.
///
/// **Filtered-path limitation:** it relies purely on version-vector
/// divergence. The full path (`subjects == None`) additionally pulls a subject
/// whose VV *matches* but whose blob the server lacks (an HTTP-POST-metadata
/// backstop, below). That backstop does not run for subjects left out of the
/// set.
///
/// `pull` only names subjects the peer's `SYNC_PUSH` would be admitted for:
/// when `agent` may not write the drive ([`may_accept_drive_write`] with
/// `trust_owned`, the same check [`import_sync_push`] applies), `pull` stays
/// empty, so a read-only session is never asked to push what would be refused.
#[allow(clippy::too_many_arguments)]
pub async fn handle_sync_vv_filtered(
    drive: &str,
    drive_hash: &str,
    client_peers: &[String],
    client_resources: &std::collections::HashMap<String, Vec<i32>>,
    subjects: Option<&std::collections::HashSet<String>>,
    store: &Db,
    agent: &crate::agents::ForAgent,
    wire: WireScheme,
    trust_owned: bool,
) -> Vec<Vec<u8>> {
    handle_sync_vv_reconcile(
        drive,
        drive_hash,
        1,
        // Only built when the hashes differ: a matching drive never pays for
        // the dense-to-sparse walk.
        || {
            let mut client_vvs: std::collections::HashMap<
                String,
                std::collections::HashMap<String, i32>,
            > = std::collections::HashMap::new();

            for (subject, counters) in client_resources {
                let mut vv = std::collections::HashMap::new();

                for (i, &counter) in counters.iter().enumerate() {
                    if counter != 0 {
                        if let Some(peer_id) = client_peers.get(i) {
                            vv.insert(peer_id.clone(), counter);
                        }
                    }
                }

                let entry = client_vvs
                    .entry(crate::Subject::from_raw(subject, None).pure_id())
                    .or_default();
                for (peer, counter) in vv {
                    let current = entry.entry(peer).or_default();
                    *current = (*current).max(counter);
                }
            }

            client_vvs
        },
        subjects,
        store,
        agent,
        wire,
        trust_owned,
    )
    .await
}

/// The reconcile shared by both `SYNC` encodings. `client_vvs` yields the
/// client's version vectors keyed by canonical subject; it runs only when the
/// server hash differs from `drive_hash`, which is computed in `hash_version`.
#[allow(clippy::too_many_arguments)]
pub async fn handle_sync_vv_reconcile(
    drive: &str,
    drive_hash: &str,
    hash_version: u8,
    client_vvs: impl FnOnce()
        -> std::collections::HashMap<String, std::collections::HashMap<String, i32>>,
    subjects: Option<&std::collections::HashSet<String>>,
    store: &Db,
    agent: &crate::agents::ForAgent,
    wire: WireScheme,
    trust_owned: bool,
) -> Vec<Vec<u8>> {
    use std::collections::{HashMap, HashSet};
    let started = web_time::Instant::now();
    let origin = store.get_base_domain();
    let drive_subject = crate::Subject::from_raw(drive, origin.as_deref());
    let subjects = subjects.map(|set| {
        set.iter()
            .map(|s| crate::Subject::from_raw(s, None).pure_id())
            .collect::<HashSet<_>>()
    });
    // After a probe miss the full SYNC follows within moments: when nothing in
    // the drive was written since, the probe's walk is still the answer.
    let key = probe_key(store, drive, agent, wire, hash_version);
    let cached = match (&subjects, key) {
        (None, Some(key)) => store
            .probe_cache()
            .walked(store.write_log(), &key, |s| parent_pure_id(store, s)),
        _ => None,
    };
    let from_cache = cached.is_some();
    // Someone who reads only part of the drive. Nothing in the answer, the
    // hash comparison included, may then depend on the rest of it. (A peer we
    // dialed is judged per subject below, as before: it holds the drive for us.)
    let partial = !trust_owned
        && match store.get_resource_shallow(&drive_subject) {
            Ok(root) => crate::hierarchy::check_read(store, &root, agent)
                .await
                .is_err(),
            Err(_) => false,
        };
    // Whether the rows already say what is readable.
    let access_known = from_cache || partial;
    let walked = match cached {
        Some(walked) => walked,
        None => {
            // A filtered reconcile skips the parent walk altogether.
            let mut rows = match &subjects {
                Some(set) => drive_rows(store, set),
                None => drive_rows(store, &collect_drive_subjects(store, &drive_subject).await),
            };
            if partial {
                fill_access(store, &mut rows, agent, false).await;
            }
            std::sync::Arc::new(rows)
        }
    };
    if partial && subjects.is_none() && !walked.iter().any(|w| w.readable) {
        return vec![drive_not_held_error(drive, wire)];
    }

    // Nothing of the drive was found here. When the peer has nothing of it
    // either, the two empty sides hash (and diff) equal, and answering
    // `SYNC_OK` or an empty `SYNC_DIFF` would tell a device that holds only
    // the drive's id that this node has it and they are level (E4). Say that
    // it is not held here instead. A peer that does hold entries of it gets
    // the ordinary diff below, so a first upload still reconciles.
    let not_held_here =
        subjects.is_none() && walked.is_empty() && !drive_held_here(store, drive).await;

    if !drive_hash.is_empty()
        && hash_walk(
            walked.iter().filter(|w| w.readable || !access_known),
            wire,
            hash_version,
        ) == drive_hash
    {
        if not_held_here {
            return vec![drive_not_held_error(drive, wire)];
        }
        // The hashes agree, so the client holds as many entries as we do.
        tracing::info!(
            target: "sync_stats",
            kind = "reconcile",
            drive = %drive,
            outcome = "computed_match",
            cached = from_cache,
            subjects = walked.len(),
            client_entries = walked.len(),
            push = 0,
            pull = 0,
            remove = 0,
            elapsed_ms = started.elapsed().as_millis() as u64,
        );

        return vec![protocol::encode_sync_ok(&wire.subject(drive))];
    }

    let mut client_vvs = client_vvs();
    let client_entries = client_vvs.len();
    // Checked before the walk below, which empties `client_vvs`.
    if not_held_here && client_entries == 0 {
        return vec![drive_not_held_error(drive, wire)];
    }
    let mut pull = Vec::new();
    let mut pull_from = HashMap::new();
    // List entries and the corresponding map keys must have the same spelling.
    let mut request = |subject: &str, vv| {
        let key = wire.subject(subject);
        pull_from.insert(key.clone(), vv);
        pull.push(key);
    };
    let mut remove = Vec::new();
    let mut remove_commits = HashMap::new();
    // What the peer has and is gone here, while no signed deletion says so.
    let mut left_out = 0;
    // A destroyed subject has no resource left to `check_read` against, so
    // the signed destroy envelope is gated on read access to the drive being
    // synced. Computed once, lazily: most reconciles carry no tombstones.
    let mut may_read_drive: Option<bool> = None;
    let mut push_entries = Vec::new();
    let ahead = |a: &HashMap<String, i32>, b: &HashMap<String, i32>| {
        a.iter()
            .any(|(peer, &n)| n > b.get(peer).copied().unwrap_or(0))
    };

    for row in walked.iter() {
        let subject = &row.subject;
        // Consume even unreadable matches. Otherwise a private row could be
        // mistaken for a new subject that only the client holds.
        let client_vv = client_vvs.remove(subject);
        let (blob, resource) = if access_known {
            if !row.readable {
                continue;
            }
            (row.blob, None)
        } else {
            let Ok(r) = store
                .get_resource(&crate::Subject::from_raw(subject, origin.as_deref()))
                .await
            else {
                continue;
            };
            if crate::hierarchy::check_read(store, &r, agent)
                .await
                .is_err()
            {
                continue;
            }
            (r.blob_hash().is_some(), Some(r))
        };

        let Some(client_vv) = client_vv else {
            if let Some(snapshot) = store.get_loro_snapshot_bytes(subject) {
                push_entries.push((subject.clone(), full_history(snapshot)));
            }
            continue;
        };

        if ahead(&row.vv, &client_vv) {
            // The read check already opened the stored doc on a cold walk.
            // A cached walk keeps no documents, so open one only for a delta.
            let base = AtomicLoroDoc::vv_from_map(&client_vv);
            let delta = resource
                .as_ref()
                .and_then(|r| r.export_updates_since(&base))
                .or_else(|| {
                    let snapshot = store.get_loro_snapshot_bytes(subject)?;
                    let doc = AtomicLoroDoc::from_snapshot(&snapshot).ok()?;
                    Some(doc.export_updates_since(&base))
                });
            if let Some(delta) = delta.filter(|d| !d.is_empty()) {
                push_entries.push((subject.clone(), delta));
            }
        }

        // Metadata can arrive before the blob. Check storage only if we
        // aren't already asking the client for this subject.
        if ahead(&client_vv, &row.vv) || (blob && lacks_file(store, subject).await) {
            request(subject, row.vv.clone());
        }
    }

    // Client-only subjects follow the shared ones in sorted order.
    // To a partial reader, whether one of them is private, destroyed or was
    // never here is not said: a tombstone does not keep who could read what it
    // replaced. Nor is it asked for: who cannot read the root cannot write it.
    if partial {
        client_vvs.clear();
    }
    let mut remaining: Vec<_> = client_vvs.into_keys().collect();
    remaining.sort_unstable();
    for subject in remaining {
        if subjects.as_ref().is_some_and(|set| !set.contains(&subject)) {
            continue;
        }
        if super::tombstones::is_tombstoned(store, &subject) {
            // Marked as deleted and still stored: the mark is wrong or stale,
            // and the peer must not delete its copy because of it.
            if store
                .get_resource_shallow(&crate::Subject::from_raw(&subject, origin.as_deref()))
                .is_ok()
            {
                tracing::warn!("SYNC: {subject} is marked as deleted but still stored here");
                continue;
            }
            // A slot may have been made again on the peer, which only its
            // document says. Ask for it: the import takes it when it is newer
            // than the deletion. For the same reason an unsigned removal may
            // not take it from the peer; a signed one is compared there.
            let is_slot = crate::identifiers::is_slot_id(&subject);
            if is_slot {
                request(&subject, HashMap::new());
            }
            let key = wire.subject(&subject);
            if let Some(json) = super::tombstones::destroy_envelope(store, &subject) {
                let allowed = match may_read_drive {
                    Some(v) => v,
                    None => {
                        let v = agent_may_read_drive(store, drive, agent).await;
                        may_read_drive = Some(v);
                        v
                    }
                };
                if allowed {
                    remove_commits.insert(key.clone(), json);
                }
            }
            if (wire.unsigned_removals && !is_slot) || remove_commits.contains_key(&key) {
                remove.push(key);
            } else {
                left_out += 1;
            }
        } else if held_in_another_drive(store, &subject, drive).await {
            // The import would refuse a resource stamped with another drive.
            tracing::debug!(
                "SYNC: drive {} — not asking for {}: kept in another drive here",
                drive,
                subject
            );
        } else {
            request(&subject, HashMap::new());
        }
    }

    // Only ask for what `import_sync_push` would accept from this agent.
    // Without this, a read-only reader is told to push (a subject outside the
    // drive tree it happens to hold, or a file whose blob we lack) and its
    // push is then refused as a whole. A drive we have never stored is left
    // alone: `import_sync_push` bootstraps it.
    let mut not_accepted = false;
    if !pull.is_empty() {
        if let Ok(drive_resource) = store.get_resource(&drive_subject).await {
            if !may_accept_drive_write(store, &drive_resource, agent, trust_owned).await {
                not_accepted = true;
                tracing::debug!(
                    "SYNC: drive {} — agent {:?} may not write, not asking for {} subjects",
                    drive,
                    agent,
                    pull.len()
                );
                pull.clear();
                pull_from.clear();
            }
        }
    }

    if left_out > 0 {
        tracing::info!(
            "SYNC: drive {drive} — not naming {left_out} resources that are gone here without a \
             signed deletion"
        );
    }
    // An empty `SYNC_DIFF` reads as an exchange that failed. There is nothing
    // to exchange, so say that, unless the whole drive is gone here or the peer
    // has changes that it may not write.
    let nothing_to_move = pull.is_empty() && push_entries.is_empty() && remove.is_empty();
    if left_out > 0 && nothing_to_move && !not_accepted {
        return vec![if not_held_here {
            drive_not_held_error(drive, wire)
        } else {
            protocol::encode_sync_ok(&wire.subject(drive))
        }];
    }

    let push_subjects: Vec<_> = push_entries.iter().map(|(s, _)| wire.subject(s)).collect();

    tracing::info!(
        target: "sync_stats",
        kind = "reconcile",
        drive = %drive,
        outcome = "mismatch",
        cached = from_cache,
        subjects = walked.len(),
        client_entries,
        push = push_subjects.len(),
        pull = pull.len(),
        remove = remove.len(),
        elapsed_ms = started.elapsed().as_millis() as u64,
    );

    let mut frames = vec![protocol::encode_sync_diff(
        &wire.subject(drive),
        &pull,
        &push_subjects,
        &remove,
        &pull_from,
        &remove_commits,
    )];

    if !push_entries.is_empty() {
        frames.extend(sync_push_chunks_for_wire(store, drive, &push_entries, wire));
    }

    frames
}

/// What to push for a subject the peer does not hold: its whole history as
/// Loro updates rather than the stored snapshot, when that is much smaller.
///
/// A snapshot is the oplog *and* the state it produces, so a large value is on
/// the wire twice; the receiver can rebuild the state from the ops (every
/// receiver imports with `LoroDoc::import`, which takes either form, and the
/// delta pushes have always been updates). Rebuilding replays every op,
/// though, which a snapshot skips: a document typed one key at a time
/// (20 000 ops) imports in about 1 ms from its snapshot and 17 ms from its
/// updates, which were 40% smaller. So the updates go only where they save at
/// least [`HISTORY_BYTES_PER_OP`] bytes per op: large values set in few ops.
/// A shallow doc exports its shallow snapshot here (`export_updates_since`),
/// as it does for a delta.
pub(crate) fn full_history(snapshot: Vec<u8>) -> Vec<u8> {
    let Ok(doc) = AtomicLoroDoc::from_snapshot(&snapshot) else {
        return snapshot;
    };
    let updates = doc.export_updates_since(&Default::default());
    let saved = snapshot.len().saturating_sub(updates.len());
    if !updates.is_empty() && saved > 0 && saved >= doc.doc().len_ops() * HISTORY_BYTES_PER_OP {
        updates
    } else {
        snapshot
    }
}

/// See [`full_history`]: about the bytes a 1 MB/s link carries in the time a
/// browser replays one op.
const HISTORY_BYTES_PER_OP: usize = 64;

/// `SYNC_PUSH` frames for `entries`, subjects spelled for `wire`.
///
/// `encode_sync_push_chunks` splits by entry count + byte budget and marks
/// the final frame LAST. Each frame is independent on the wire; the receiver
/// loops reading SYNC_PUSH until it sees LAST. Each subject's retained
/// envelopes ride in its chunk so the receiver can attribute what it imports
/// (`envelopes::import_envelope`); the envelope JSON is signed and travels
/// as stored, only the key it is filed under follows the scheme. A peer that
/// listed [`protocol::CAP_ENVELOPE_REFS`] gets a reference in place of each
/// envelope its Loro history rebuilds (`envelopes::to_references`).
pub fn sync_push_chunks_for_wire(
    store: &Db,
    drive: &str,
    entries: &[(String, Vec<u8>)],
    wire: WireScheme,
) -> Vec<Vec<u8>> {
    let mut envelopes =
        crate::envelopes::for_subjects(store, entries.iter().map(|(s, _)| s.as_str()));
    if wire.envelope_refs {
        crate::envelopes::to_references(store, &mut envelopes, wire.snapshot_refs);
    }
    let envelopes_wire: std::collections::HashMap<String, Vec<String>> = envelopes
        .into_iter()
        .map(|(subject, list)| (wire.subject(&subject), list))
        .collect();
    let wire_entries: Vec<(String, &[u8])> = entries
        .iter()
        .map(|(s, b)| (wire.subject(s), b.as_slice()))
        .collect();
    let refs: Vec<(&str, &[u8])> = wire_entries.iter().map(|(s, b)| (s.as_str(), *b)).collect();
    protocol::encode_sync_push_chunks_with_envelopes(&wire.subject(drive), &refs, &envelopes_wire)
}

/// Whether an incoming write to `drive_resource` should be accepted.
///
/// The direct case: the peer that sent it can itself write the drive.
///
/// The relayed case (`trust_owned`): a peer we *chose to connect to* — a server
/// that stores our drive, another of our devices — authenticates as its OWN
/// agent, not ours, yet is faithfully relaying updates to a drive WE own. Gating
/// on the transport peer's identity would reject every such update (this is why
/// a phone stops receiving a browser's edits once its drive already exists on
/// the server). So for a device that somebody asked us to dial for the drive, we
/// also accept updates to drives our own agent may write — the drive owner acting as the authority over
/// their own replica. We never relax this for connections dialed *into* us: a
/// stranger who dials us does not get to write our drives just because we own
/// them.
pub(crate) async fn may_accept_drive_write(
    store: &Db,
    drive_resource: &crate::Resource,
    for_agent: &crate::agents::ForAgent,
    trust_owned: bool,
) -> bool {
    if crate::hierarchy::check_write(store, drive_resource, for_agent)
        .await
        .is_ok()
    {
        return true;
    }
    if trust_owned {
        if let Ok(own) = store.get_default_agent() {
            let own_agent = crate::agents::ForAgent::from(own);
            if crate::hierarchy::check_write(store, drive_resource, &own_agent)
                .await
                .is_ok()
            {
                return true;
            }
        }
    }
    false
}

/// Why a `SYNC_PUSH` could not be acknowledged. Admission failures precede
/// writes; persistence or durability failures may follow partial writes.
/// Distinct from "imported zero
/// entries" (every entry tombstoned or malformed), which is still a
/// successful import from the protocol's point of view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncPushRejected {
    /// The drive the push named.
    pub drive: String,
    /// Human-readable reason; goes on the wire in the `ERROR` frame.
    pub reason: String,
}

impl SyncPushRejected {
    /// The `ERROR` frame (`request_id = 0`, [`protocol::error_code::SYNC_REJECTED`])
    /// that answers the push instead of `SYNC_OK`.
    pub fn to_error_frame(&self) -> Vec<u8> {
        protocol::encode_error(0, protocol::error_code::SYNC_REJECTED, &self.to_string())
    }
}

impl std::fmt::Display for SyncPushRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "SYNC_PUSH rejected for drive {}: {}",
            self.drive, self.reason
        )
    }
}

/// Whether `agent` may read `drive`. `false` when the drive is not stored
/// here. Used to gate what a bulk reconcile hands out about a drive's
/// destroyed subjects (the signed destroy envelope names the signer and
/// when they acted), since the destroyed resource itself is gone.
pub async fn agent_may_read_drive(
    store: &Db,
    drive: &str,
    agent: &crate::agents::ForAgent,
) -> bool {
    let drive_subject = crate::Subject::from_raw(drive, store.get_base_domain().as_deref());
    match store.get_resource(&drive_subject).await {
        Ok(resource) => crate::hierarchy::check_read(store, &resource, agent)
            .await
            .is_ok(),
        Err(_) => false,
    }
}

/// Whether this node stores `drive`'s root resource.
async fn drive_held_here(store: &Db, drive: &str) -> bool {
    let drive_subject = crate::Subject::from_raw(drive, store.get_base_domain().as_deref());
    !store
        .get_resource(&drive_subject)
        .await
        .is_err_and(|error| error.error_type == crate::errors::AtomicErrorType::NotFoundError)
}

/// The answer to a full `SYNC` for a drive this node does not hold while the
/// peer holds nothing of it either. `UNAUTHORIZED_READ`, the code a probe for
/// a drive that is neither held nor admitted already gets ("not readable"),
/// so clients that predate this answer treat it as the refusal they know.
fn drive_not_held_error(drive: &str, wire: WireScheme) -> Vec<u8> {
    protocol::encode_error(
        0,
        protocol::error_code::UNAUTHORIZED_READ,
        &format!(
            "SYNC refused for {}: drive not held here",
            wire.subject(drive)
        ),
    )
}

/// [`admit_unknown_drive`] without its side effect: whether a write to a drive
/// this node has never stored would be admitted, without enrolling it.
fn may_admit_unknown_drive(
    store: &Db,
    drive_subject: &str,
    agent: &crate::agents::ForAgent,
) -> bool {
    if matches!(agent, crate::agents::ForAgent::Public)
        || !store.keeps_drive(drive_subject)
        || !super::first_transfer::may_bring(store, drive_subject, agent)
    {
        return false;
    }
    let policy = store.sync_policy();
    policy.admit_drive_write(drive_subject) || store.may_enroll_drive(drive_subject, agent)
}

/// Whether a write to a drive this node has **never stored** may proceed.
/// Enrolls the drive when the policy wants that.
///
/// Closes unified-sync OQ5: `ForAgent::Public` never creates a drive.
/// An authenticated agent on [`super::policy::OpenPolicy`] still may
/// (localhost first-sync). [`super::policy::OwnerPolicy`] admits only the
/// owner, and the members of its member drive if it has one, and enrolls. An
/// allowlist's bootstrap grace already shows up as `admit_drive_write == true`
/// and is left alone.
///
/// `chosen`: this device dialed the sender for the drive because somebody asked
/// for that, or after it checked who the sender is. Others may be refused by
/// [`super::first_transfer::only_from_own`].
pub(crate) fn admit_unknown_drive(
    store: &Db,
    drive_subject: &str,
    agent: &crate::agents::ForAgent,
    chosen: bool,
) -> bool {
    if matches!(agent, crate::agents::ForAgent::Public)
        || !store.keeps_drive(drive_subject)
        || !(chosen || super::first_transfer::may_bring(store, drive_subject, agent))
    {
        return false;
    }
    let policy = store.sync_policy();
    if policy.admit_drive_write(drive_subject) {
        return true;
    }
    if store.may_enroll_drive(drive_subject, agent) {
        tracing::info!("enrolling new drive {} for {:?}", drive_subject, agent);
        policy.enroll_drive(drive_subject);
        true
    } else {
        false
    }
}

/// Whether `subject` is stored here with a drive other than `drive`, so
/// `import_sync_push` would skip it. Uses the same rule as the import: the
/// drive of the parent chain, else the explicit drive stamp. A resource without
/// either (or one only re-parented) is left to be pulled.
async fn held_in_another_drive(store: &Db, subject: &str, drive: &str) -> bool {
    let base = store.get_base_domain();
    let normalize = |s: &str| crate::Subject::from_raw(s, base.as_deref()).pure_id();
    let Ok(resource) =
        store.get_resource_shallow(&crate::Subject::from_raw(subject, base.as_deref()))
    else {
        return false;
    };
    let none_staged = std::collections::HashMap::new();
    let stored = drive_of_stored(store, &resource, drive, &none_staged).await;
    normalize(&stored) != normalize(drive)
}

/// The drive of `parent`. Every staged resource has already been scoped to the
/// admitted drive, so the walk ends at one.
async fn staged_drive_walk(
    store: &Db,
    parent: &crate::Subject,
    admitted_drive: &str,
    by_subject: &std::collections::HashMap<&str, usize>,
) -> ParentDrive {
    let staged = |key: &str| {
        by_subject
            .contains_key(key)
            .then(|| admitted_drive.to_owned())
    };
    crate::hierarchy::drive_of_parent(store, parent, Some(&staged)).await
}

/// The drive a resource held here is in: the one its parents lead to, else its
/// own stamp, else its furthest known ancestor. The stamp comes second because
/// it is left as it was when a folder above the resource moved.
async fn drive_of_stored(
    store: &Db,
    resource: &crate::Resource,
    admitted_drive: &str,
    by_subject: &std::collections::HashMap<&str, usize>,
) -> String {
    let own = resource.get_subject();
    let stamp = resource.get_drive();
    let Ok(parent) = resource.get(crate::urls::PARENT) else {
        return stamp.as_ref().unwrap_or(own).to_string();
    };
    if stamp.as_ref() == Some(own) {
        return own.to_string();
    }
    let parent = crate::Subject::from(parent.to_string());
    match staged_drive_walk(store, &parent, admitted_drive, by_subject).await {
        ParentDrive::Found(drive) => drive,
        ParentDrive::Unknown { last } => stamp
            .map(|drive| drive.to_string())
            .or(last)
            .unwrap_or_else(|| own.to_string()),
    }
}

/// Where a `parent` chain leads.
pub(crate) enum Chain {
    /// To the drive that was asked about.
    InDrive,
    /// To another drive, to an item without a parent, or round in a loop.
    Elsewhere,
    /// Not known: this item (a `pure_id`) on the way is not held here.
    Missing(String),
}

/// Walk up from `key` to `drive` (both a `pure_id`). Every step is looked up in
/// `staged` and then in the store, and none may be a drive itself. The `drive`
/// stamp of a step never decides.
pub(crate) fn chain_to_drive<'a>(
    store: &Db,
    mut key: String,
    drive: &str,
    staged: &impl Fn(&str) -> Option<Cow<'a, crate::Resource>>,
) -> Chain {
    for _ in 0..crate::hierarchy::MAX_PARENT_DEPTH {
        if key == drive {
            return Chain::InDrive;
        }
        let step = match staged(&key) {
            Some(step) => step,
            None => match store.get_resource_shallow(&key.as_str().into()) {
                Ok(stored) => Cow::Owned(stored),
                Err(_) => return Chain::Missing(key),
            },
        };
        let own_drive = pure_value(store, &step, crate::urls::DRIVE_PROP);
        if is_drive(&step) || own_drive.as_ref() == Some(&key) {
            return Chain::Elsewhere;
        }
        match pure_value(store, &step, crate::urls::PARENT) {
            Some(parent) => key = parent,
            None => return Chain::Elsewhere,
        }
    }
    Chain::Elsewhere
}

/// The subject `property` of `resource` names, as a `pure_id`.
pub(crate) fn pure_value(store: &Db, resource: &crate::Resource, property: &str) -> Option<String> {
    let value = resource.get(property).ok()?.to_string();
    Some(store.normalize_subject(&value.into()).pure_id())
}

/// Whether a resource whose `drive` stamp is not `drive` is in it after all.
/// The stamp can be behind: a folder above the resource moved to this drive, or
/// an older client stamped it with its parent instead of its drive. So its
/// parents decide, when every one of them up to `drive` is known. A resource
/// stamped with itself is a drive of its own.
pub(crate) fn parents_in_drive<'a>(
    store: &Db,
    resource: &crate::Resource,
    drive: &str,
    staged: impl Fn(&str) -> Option<Cow<'a, crate::Resource>>,
) -> Chain {
    let own = store.normalize_subject(resource.get_subject()).pure_id();
    if resource.get_drive().is_some()
        && pure_value(store, resource, crate::urls::DRIVE_PROP).is_none_or(|stamp| stamp == own)
    {
        return Chain::Elsewhere;
    }
    match pure_value(store, resource, crate::urls::PARENT) {
        Some(parent) => chain_to_drive(store, parent, drive, &staged),
        None => Chain::Elsewhere,
    }
}

/// Merge and materialize once. A delayed entry keeps this result until its
/// parent is ready, and later deltas for the same subject wait behind it.
fn prepare_sync_entry(
    store: &Db,
    key: &str,
    entry: &protocol::SyncPushEntry,
    staged_snapshot: Option<&[u8]>,
) -> Option<(crate::Resource, Vec<u8>)> {
    let stored;
    let base = if let Some(snapshot) = staged_snapshot {
        Some(AtomicLoroDoc::from_snapshot(snapshot).ok()?)
    } else {
        stored = store.kv.get(Tree::LoroSnapshots, key.as_bytes()).ok()?;
        stored
            .as_deref()
            .and_then(|s| AtomicLoroDoc::from_snapshot(s).ok())
    };
    let doc = match base {
        Some(doc) => {
            // Causality guard (G4): ops waiting for a base we lack are kept
            // aside, not stored as if applied. A delta of only such ops
            // imports nothing and is not counted.
            let imported =
                super::ws_apply::import_with_parked(store, key, &doc, &entry.loro_bytes).ok()?;
            if imported.pending {
                super::ws_apply::park_update(store, key, &entry.loro_bytes).ok()?;
            }
            if !imported.changed && imported.pending {
                return None;
            }
            doc
        }
        None => {
            let doc = AtomicLoroDoc::new();
            if doc.import_update(&entry.loro_bytes).is_ok() {
                doc
            } else {
                AtomicLoroDoc::from_snapshot(&entry.loro_bytes).ok()?
            }
        }
    };
    let snapshot = doc.export_snapshot();
    let mut resource = crate::Resource::new(key.to_owned());
    resource
        .apply_state_doc_with_snapshot(doc, snapshot.clone())
        .ok()?;
    Some((resource, snapshot))
}

/// Whether state a peer sent without a commit may be stored under `subject`,
/// for the kinds of id that say themselves what may be stored there. It is the
/// rule a commit is held to:
///
/// - a Property or Lens id is the hash of fields of the resource, which must
///   be the fields it carries. A stored one keeps them.
/// - a commit id names a signed commit, which is only recorded by applying it.
/// - an Agent id holds a public key. One that names a key always resolves (as
///   its own root, see `Db::get_resource`), so only a malformed one is new.
///
/// Other kinds of id are not judged here.
pub(crate) fn check_pushed_identity(
    subject: &str,
    incoming: &crate::Resource,
    existing: Option<&crate::Resource>,
) -> crate::errors::AtomicResult<()> {
    use crate::commit::{is_content_addressed_id, verify_content_addressed_genesis};

    if is_content_addressed_id(subject) {
        let verify =
            |r: &crate::Resource| verify_content_addressed_genesis(subject, r.get_propvals());
        // A row stored before this rule can disagree with its id. Refusing it
        // now would stop its updates, which may include the correction.
        if existing.is_some_and(|r| verify(r).is_err()) {
            return Ok(());
        }
        return verify(incoming);
    }
    if existing.is_none() && crate::identifiers::is_commit_id(subject) {
        return Err("a commit is recorded by applying it, not by its state".into());
    }
    if existing.is_none() && crate::identifiers::is_agent_id(subject) {
        return Err("not the id of an agent".into());
    }
    Ok(())
}

/// Import resources from a SYNC_PUSH message into the local store.
///
/// `for_agent` is the identity the sending peer proved. `trust_owned` is true
/// when this peer was dialed for the drive because somebody asked (or for the
/// chunks of a drive we did not hold), which lets a relayed push to a drive we own through
/// even though the relaying peer is a different agent (see
/// [`may_accept_drive_write`]). When importing locally, pass `Sudo`.
///
/// `Ok((imported, blob_requests))` when the push was admitted — `imported`
/// may still be 0 if every entry was skipped. Admission failures happen before
/// any projection is written. A later persistence or final durability-barrier
/// failure can follow a committed batch, so the caller must propagate every
/// `Err` rather than acknowledging it with `SYNC_OK`.
pub async fn import_sync_push(
    push: &protocol::DecodedSyncPush,
    store: &Db,
    for_agent: &crate::agents::ForAgent,
    trust_owned: bool,
) -> Result<(usize, Vec<Vec<u8>>), SyncPushRejected> {
    use std::collections::{hash_map::Entry, BTreeMap, BTreeSet, HashMap, VecDeque};
    if push.entries.len() > protocol::SYNC_PUSH_MAX_ENTRIES {
        return Err(SyncPushRejected {
            drive: push.drive.clone(),
            reason: "Too many entries in one SYNC_PUSH".into(),
        });
    }
    let drive_subject = crate::Subject::from_raw(&push.drive, store.get_base_domain().as_deref());
    let policy = store.sync_policy();

    if let Ok(drive_resource) = store.get_resource(&drive_subject).await {
        if !may_accept_drive_write(store, &drive_resource, for_agent, trust_owned).await {
            tracing::warn!(
                "import_sync_push: agent {:?} has no write access to drive {} (trust_owned={})",
                for_agent,
                push.drive,
                trust_owned
            );
            return Err(SyncPushRejected {
                drive: push.drive.clone(),
                reason: format!("agent {for_agent} has no write right on the drive"),
            });
        }
        // Existing drive: allowlist/quota still apply. No bootstrap — that
        // path is only for a drive we have never stored.
        let decision = policy.admit_decision(&push.drive);
        if !decision.is_admitted() {
            tracing::warn!(
                "import_sync_push: drive {} not admitted by sync policy ({:?}, agent {:?})",
                push.drive,
                decision,
                for_agent
            );
            let reason = match decision {
                super::policy::AdmitDecision::OverQuota => {
                    format!(
                        "drive {} is over its storage quota on this node",
                        push.drive
                    )
                }
                _ => policy.not_enrolled_message(&push.drive),
            };
            return Err(SyncPushRejected {
                drive: push.drive.clone(),
                reason,
            });
        }
    } else if !admit_unknown_drive(store, &push.drive, for_agent, trust_owned) {
        tracing::warn!(
            "import_sync_push: refusing bootstrap of unknown drive {} for {:?}",
            push.drive,
            for_agent
        );
        let reason = if matches!(for_agent, crate::agents::ForAgent::Public) {
            "unauthenticated agent cannot create a drive".to_string()
        } else {
            policy.not_enrolled_message(&push.drive)
        };
        return Err(SyncPushRejected {
            drive: push.drive.clone(),
            reason,
        });
    }

    let base_domain = store.get_base_domain();
    let normalize = |s: &str| crate::Subject::from_raw(s, base_domain.as_deref()).pure_id();
    let admitted_drive = normalize(&push.drive);
    // A SYNC_PUSH is one atomic projection write. Lock every subject in a
    // stable order before reading any snapshot, then hold those locks until
    // the batch is committed: otherwise a local commit can land between two
    // entries and be overwritten by the stale snapshot this push started
    // from. Db takes import-identity locks afterwards, matching signed commit
    // ordering and avoiding lock inversion.
    let entry_keys: Vec<_> = push.entries.iter().map(|e| normalize(&e.subject)).collect();
    // Each queue also supplies one lock key, in canonical order.
    let mut groups: BTreeMap<&str, VecDeque<usize>> = BTreeMap::new();
    for (idx, key) in entry_keys.iter().enumerate() {
        groups.entry(key).or_default().push_back(idx);
    }
    let mut _subject_guards = Vec::with_capacity(groups.len());
    for key in groups.keys() {
        _subject_guards.push(store.subject_locks.lock(key).await);
    }

    let mut count = 0;
    // Skipped without a line of their own; counted in the one at the end.
    let (mut skipped_deleted, mut skipped_signed) = (0, 0);
    let (mut skipped_unusable, mut skipped_other_drive) = (0, 0);
    let mut files = BTreeSet::new();
    let mut existing_resources = HashMap::new();
    let mut staged: Vec<(crate::Resource, Option<Vec<u8>>)> = Vec::new();
    let mut staged_by_subject: HashMap<&str, usize> = HashMap::new();
    let mut ready: BTreeSet<usize> = groups.values().map(|group| group[0]).collect();
    let mut waiting: HashMap<String, Vec<usize>> = HashMap::new();
    let mut prepared = HashMap::new();
    let mut strict = false;
    'schedule: loop {
        let Some(idx) = ready.pop_first() else {
            if waiting.is_empty() {
                break;
            }
            // Only unresolved cycles remain. Apply the ordinary missing-parent
            // rule to each once, so an unsubstantiated claim cannot enter.
            strict = true;
            ready.extend(waiting.drain().flat_map(|(_, entries)| entries));
            continue;
        };
        let entry = &push.entries[idx];
        let snapshot_key = entry_keys[idx].as_str();
        'entry: {
            if super::tombstones::refuses(store, &entry.subject, &entry.loro_bytes) {
                skipped_deleted += 1;
                skipped_signed += usize::from(
                    super::tombstones::destroy_envelope(store, &entry.subject).is_some(),
                );
                break 'entry;
            }
            // Admission above was for `push.drive` as a whole. Each entry names
            // its own subject, so an existing resource must actually live in
            // that drive, or a peer admitted for one drive could overwrite any
            // resource on this node (its ACLs included) by listing it here. The
            // drive of the row held here decides, looked up BEFORE the
            // incoming delta is merged (mirrors `ws_apply::persist_update`).
            // A repeated entry continues the state already accepted by this
            // batch. Use the same row for the scope checks and the delta base.
            let prior = staged_by_subject.get(snapshot_key).map(|&i| &staged[i]);
            let existing_resource = if let Some((resource, _)) = prior {
                Some(resource)
            } else {
                let cached = match existing_resources.entry(snapshot_key) {
                    Entry::Occupied(row) => row.into_mut(),
                    Entry::Vacant(slot) => {
                        let subject =
                            crate::Subject::from_raw(snapshot_key, base_domain.as_deref());
                        slot.insert(store.get_resource(&subject).await.ok())
                    }
                };
                cached.as_ref()
            };
            if let Some(existing) = existing_resource {
                let stored_drive =
                    drive_of_stored(store, existing, &admitted_drive, &staged_by_subject).await;
                if normalize(&stored_drive) != admitted_drive {
                    tracing::warn!(
                    "import_sync_push: {} belongs to drive {}, not to {} this push was admitted for; skipped",
                    entry.subject,
                    stored_drive,
                    push.drive
                );
                    break 'entry;
                }
            }

            // Before anything of it is kept.
            if let Err(e) = store
                .refuse_app_state(for_agent, existing_resource, None, None)
                .await
            {
                tracing::warn!("import_sync_push: {} skipped: {e}", entry.subject);
                break 'entry;
            }

            let staged_snapshot = prior.and_then(|(_, snapshot)| snapshot.as_deref());
            let Some((resource, snapshot)) = prepared
                .remove(&idx)
                .or_else(|| prepare_sync_entry(store, snapshot_key, entry, staged_snapshot))
            else {
                skipped_unusable += 1;
                break 'entry;
            };
            // A staged row is subsequently authoritative for its children. Its
            // explicit drive stamp must agree with the drive we admitted. One
            // that was stored already may be behind (a folder above it moved
            // here); the check above went by the parents. The same can be true
            // of one that is new here, see [`parents_in_drive`].
            let drive_stamp = |r: &crate::Resource| {
                r.get(crate::urls::DRIVE_PROP)
                    .ok()
                    .map(|v| normalize(&v.to_string()))
            };
            let stamp = drive_stamp(&resource);
            if stamp.as_ref().is_some_and(|s| *s != admitted_drive)
                && stamp != existing_resource.and_then(drive_stamp)
            {
                let staged_row = |key: &str| {
                    let row = staged_by_subject.get(key);
                    row.map(|&i| Cow::Borrowed(&staged[i].0))
                };
                match parents_in_drive(store, &resource, &admitted_drive, staged_row) {
                    Chain::InDrive => {}
                    // It may still come later in this frame.
                    Chain::Missing(item)
                        if !strict
                            && item != snapshot_key
                            && groups.contains_key(item.as_str()) =>
                    {
                        prepared.insert(idx, (resource, snapshot));
                        waiting.entry(item).or_default().push(idx);
                        continue 'schedule;
                    }
                    _ => {
                        skipped_other_drive += 1;
                        break 'entry;
                    }
                }
            }

            // A new subject: it may only enter the drive this push was admitted
            // for. Its parent's stored drive decides when the parent is known
            // here; otherwise the resource must stamp itself into that drive or
            // be the drive root itself. (A peer gains nothing by stamping a NEW
            // resource into a drive it already has write on.)
            //
            // An existing subject passed the check above on its stored state,
            // but the merged state may name another parent: moving it must not
            // take it out of the admitted drive either.
            let new_resource = existing_resource.is_none();
            let reparented = existing_resource.is_some_and(|existing| {
                existing
                    .get(crate::urls::PARENT)
                    .ok()
                    .map(|v| v.to_string())
                    != resource
                        .get(crate::urls::PARENT)
                        .ok()
                        .map(|v| v.to_string())
            });
            if new_resource || reparented {
                let mut claimed = resource
                    .get(crate::urls::DRIVE_PROP)
                    .map(|v| v.to_string())
                    .unwrap_or_else(|_| resource.get_subject().to_string());
                if let Ok(parent_val) = resource.get(crate::urls::PARENT) {
                    let parent_subject = crate::Subject::from(parent_val.to_string());
                    let walked = staged_drive_walk(
                        store,
                        &parent_subject,
                        &admitted_drive,
                        &staged_by_subject,
                    )
                    .await;
                    if let Some(drive) = walked.or_last() {
                        claimed = drive;
                    } else if !strict {
                        // The parent is not here yet, but this frame still has an
                        // entry for it that is neither staged nor finally skipped.
                        let parent_key = normalize(&parent_subject.to_string());
                        if parent_key != snapshot_key && groups.contains_key(parent_key.as_str()) {
                            prepared.insert(idx, (resource, snapshot));
                            waiting.entry(parent_key).or_default().push(idx);
                            continue 'schedule;
                        }
                    }
                }
                if normalize(&claimed) != admitted_drive {
                    tracing::warn!(
                        "import_sync_push: {} {} resolves to drive {}, not to {} this push was admitted for; skipped",
                        if new_resource { "new resource" } else { "re-parented resource" },
                        entry.subject,
                        claimed,
                        push.drive
                    );
                    break 'entry;
                }
            }

            // Entries staged by this frame count as stored.
            let staged_parent = |key: &str| {
                staged_by_subject.get(normalize(key).as_str()).map(|index| {
                    staged[*index]
                        .0
                        .get(crate::urls::PARENT)
                        .ok()
                        .map(|v| v.to_string())
                })
            };
            // Parent chains are finite and bounded, also for state that
            // arrives without a commit.
            if new_resource || reparented {
                if let Ok(parent_val) = resource.get(crate::urls::PARENT) {
                    if let Err(e) = crate::hierarchy::check_parent_chain(
                        store,
                        resource.get_subject(),
                        &crate::Subject::from(parent_val.to_string()),
                        Some(&staged_parent),
                    )
                    .await
                    {
                        tracing::warn!("import_sync_push: {} skipped: {e}", entry.subject);
                        break 'entry;
                    }
                }
            }

            let mut allowed = check_pushed_identity(snapshot_key, &resource, existing_resource);
            // Our own pull (`Sudo`) is taken as it is: this clock may be behind.
            if crate::identifiers::is_slot_id(snapshot_key)
                && !matches!(for_agent, crate::agents::ForAgent::Sudo)
            {
                let limit = crate::utils::now() + crate::commit::ACCEPTABLE_TIME_DIFFERENCE;
                allowed = allowed.and_then(|()| {
                    crate::slot::check_new_marks(&resource, existing_resource, limit)
                });
            }
            if let Err(e) = allowed {
                tracing::warn!("import_sync_push: {} skipped: {e}", entry.subject);
                break 'entry;
            }

            if let Err(e) = store
                .refuse_app_state(
                    for_agent,
                    existing_resource,
                    Some(&resource),
                    Some(&staged_parent),
                )
                .await
            {
                tracing::warn!("import_sync_push: {} skipped: {e}", entry.subject);
                break 'entry;
            }

            // All scope checks have passed. Inspect the resource before moving
            // it into the batch: cloning it would round-trip its Loro document.
            if resource.blob_hash().is_some() {
                files.insert(snapshot_key);
            }
            let row = (resource, Some(snapshot));
            if let Some(index) = staged_by_subject.get(snapshot_key).copied() {
                staged[index] = row;
            } else {
                staged_by_subject.insert(snapshot_key, staged.len());
                staged.push(row);
            }
            count += 1;
        }

        let group = groups.get_mut(snapshot_key).expect("scheduled subject");
        group.pop_front();
        if let Some(next) = group.front() {
            ready.insert(*next);
        } else {
            groups.remove(snapshot_key);
        }
        // Wake only entries waiting for this subject, once it is usable or
        // every candidate for it has been rejected.
        if staged_by_subject.contains_key(snapshot_key) || !groups.contains_key(snapshot_key) {
            if let Some(children) = waiting.remove(snapshot_key) {
                ready.extend(children);
            }
        }
    }

    let post_commit = store
        .persist_replicated_resources_prepared(staged, false, Some(&push.drive))
        .await
        .map_err(|error| SyncPushRejected {
            drive: push.drive.clone(),
            reason: format!("Failed to persist SYNC_PUSH batch: {error}"),
        })?;
    drop(_subject_guards);
    store.finish_replicated_resources(post_commit).await;
    let _ = super::ws_apply::forget_found(store, &push.drive);

    let mut blob_requests = Vec::new();
    for file in files {
        if let Ok(file) = store.get_resource_shallow(&file.into()) {
            blob_requests
                .extend(super::wanted_blobs::request_file(store, &file, &push.drive).await);
        }
    }

    // Envelopes ride with the entries they sign. Only a subject imported
    // above may receive one (same admission as its entry), and each is
    // verified before it is kept; a bad one is dropped, never the push.
    let mut reference_doc = crate::envelopes::ReferenceDoc::default();
    for envelope in &push.envelopes {
        if !staged_by_subject.contains_key(normalize(&envelope.subject).as_str()) {
            continue;
        }
        if let Err(e) = crate::envelopes::import_envelope_with(
            store,
            &envelope.subject,
            &envelope.json,
            &mut reference_doc,
        )
        .await
        {
            tracing::warn!(
                "import_sync_push: envelope for {} rejected: {e}",
                &envelope.subject[..envelope.subject.len().min(30)]
            );
        }
    }

    // A LAST chunk is the completed transfer's durability boundary. Make the preceding
    // projection and its accepted envelopes durable before the caller sends
    // SYNC_OK; this also covers an empty terminator chunk.
    if push.last {
        store.flush().map_err(|error| SyncPushRejected {
            drive: push.drive.clone(),
            reason: format!("Failed to durably flush SYNC_PUSH: {error}"),
        })?;
    }

    tracing::info!(
        "import_sync_push: imported {count} of {} resources for drive {} (skipped: \
         {skipped_deleted} deleted here ({skipped_signed} with a signed deletion), {skipped_unusable} unreadable or waiting for an \
         earlier change, {skipped_other_drive} stamped with another drive)",
        push.entries.len(),
        push.drive
    );
    Ok((count, blob_requests))
}

/// Serve a remote-supplied `pull` list from local Loro snapshots — gated per
/// subject on `check_read` for the identity the remote proved.
/// This is the initiator-side mirror of the acceptor's `handle_sync_vv`,
/// which has always done this check before pushing: the `pull` half of a
/// `SYNC_DIFF` is chosen by the remote peer, so serving it from a raw
/// `Tree::LoroSnapshots` read would let a dialed peer name any subject in the
/// drive and receive it regardless of read rights. Dialing a peer never
/// established that peer's rights. Fail closed: a subject that doesn't
/// materialize into a resource can't be rights-checked, so it isn't served.
///
///
/// A node the owner paired with gets no extra reach: it is served what the
/// agent it authenticated as may read. Authenticating as the owner's own
/// agent passes `check_read` directly, so pairing adds nothing to widen.
pub async fn collect_readable_snapshots(
    store: &Db,
    agent: &crate::agents::ForAgent,
    subjects: &[String],
) -> Vec<(String, Vec<u8>)> {
    // Subjects with a pending outbox entry are NOT skipped here, unlike the
    // browser's handleSyncDiff. This collector also serves a same-agent
    // replica that may hold none of the drive yet (a second device's first
    // sync), and that replica is allowed the raw state by the Principle 3
    // exception in planning/serverless-p2p.md; withholding it left the
    // device waiting on a live-link drain that may never come. The signed
    // delta follows from the outbox and applies on top idempotently.
    let mut entries = Vec::new();
    let mut refused = 0usize;
    // This node's own agent resource travels on every connect, whoever
    // connects. It is the one subject served regardless of rights.
    let own_agent = store
        .get_default_agent()
        .ok()
        .map(|a| a.subject.to_string());
    for subject in subjects {
        let subj = crate::Subject::from_raw(subject, store.get_base_domain().as_deref());
        match store.get_resource(&subj).await {
            Ok(resource) => {
                let readable = own_agent.as_deref() == Some(subj.pure_id().as_str())
                    || crate::hierarchy::check_read(store, &resource, agent)
                        .await
                        .is_ok();

                if !readable {
                    refused += 1;
                    continue;
                }
            }
            Err(_) => continue,
        }
        if let Some(snapshot) = store.get_loro_snapshot_bytes(&subj.pure_id()) {
            entries.push((subject.clone(), snapshot));
        }
    }
    if refused > 0 {
        tracing::warn!(
            "[sync] {refused} of {} resources not served to peer: no read access for {agent:?}",
            subjects.len()
        );
    }
    entries
}

/// An ontology in `drive`, and two classes with a tag below each: one class in
/// the ontology, one moved from there to the drive. The classes and tags are
/// stamped with the ontology, as older clients did.
#[cfg(test)]
pub(crate) async fn stamped_with_ontology(store: &Db, drive: &str) -> [String; 5] {
    use crate::urls;
    let make = |class, parent: String| async move {
        store
            .create_resource(class, &parent, "Item", None)
            .await
            .unwrap()
    };
    let ontology = make(urls::ONTOLOGY, drive.to_string()).await;
    let class = make(urls::CLASS, ontology.clone()).await;
    let tag = make(urls::TAG, class.clone()).await;
    let moved = make(urls::CLASS, drive.to_string()).await;
    let moved_tag = make(urls::TAG, moved.clone()).await;
    for subject in [&class, &tag, &moved, &moved_tag] {
        restamp(store, subject, &ontology).await;
    }
    [ontology, class, tag, moved, moved_tag]
}

/// Write `drive` on a stored resource as it is, without a commit.
#[cfg(test)]
pub(crate) async fn restamp(store: &Db, subject: &str, drive: &str) {
    let mut resource = store.get_resource(&subject.into()).await.unwrap();
    resource
        .set_unsafe(
            crate::urls::DRIVE_PROP.into(),
            crate::Value::AtomicUrl(drive.into()),
        )
        .unwrap();
    store
        .add_resource_opts(&resource, false, true, true)
        .await
        .unwrap();
}

#[cfg(test)]
mod bootstrap_and_sub_tests {
    use super::*;
    use crate::agents::ForAgent;
    use crate::sync::policy::OwnerPolicy;
    use crate::sync::protocol::{self, error_code, tag};
    use std::sync::Arc;

    #[tokio::test]
    async fn sync_probe_bootstraps_an_admitted_missing_drive_only() {
        use crate::sync::policy::AllowlistPolicy;
        let db = Db::init_temp("probe_bootstrap").await.unwrap();
        let (alice, private_drive) = db.setup("Alice").await.unwrap();
        let missing = "atomic:admitted-new-drive";
        let unlisted = "atomic:unlisted-new-drive";
        let policy = Arc::new(AllowlistPolicy::new());
        policy.set_grace(std::time::Duration::ZERO);
        policy.set_drive_policies([(missing, Some(1024)), (private_drive.as_str(), None)]);
        db.set_sync_policy(policy.clone());
        let mut owner = ForAgent::from(alice);
        for frame in [
            protocol::encode_sync_probe(missing, "local"),
            protocol::encode_sync_probe_v2(missing, "local"),
        ] {
            let answer = handle_frame(&frame, &db, &mut owner).await;
            assert_eq!(
                answer[0][0],
                tag::SYNC_RESEND,
                "an admitted missing drive must be offered a full reconcile"
            );
        }
        assert_eq!(
            handle_frame(
                &protocol::encode_sync_probe(unlisted, "local"),
                &db,
                &mut owner
            )
            .await[0][0],
            tag::ERROR
        );
        let mut public = ForAgent::Public;
        for drive in [missing, private_drive.as_str()] {
            assert_eq!(
                handle_frame(
                    &protocol::encode_sync_probe(drive, "local"),
                    &db,
                    &mut public
                )
                .await[0][0],
                tag::ERROR
            );
        }
        policy.record_drive_usage([(missing, 2048)]);
        assert_eq!(
            handle_frame(
                &protocol::encode_sync_probe(missing, "local"),
                &db,
                &mut owner
            )
            .await[0][0],
            tag::ERROR
        );
        assert!(
            db.get_resource(&missing.into()).await.is_err(),
            "a probe does not create a resource"
        );
    }

    /// E4 (sync audit, 9 Dec): a node that does not hold a drive hashed it as
    /// empty, so a peer that sent no entries for it got `SYNC_OK` ("in sync")
    /// and showed an empty drive as synced. The probe also enrolled the drive
    /// on an owner node although it creates nothing.
    #[tokio::test]
    async fn a_drive_not_held_here_is_never_answered_in_sync() {
        use crate::sync::policy::SyncPolicy;
        use std::collections::HashMap;
        let db = Db::init_temp("drive_not_held").await.unwrap();
        let (alice, _own_drive) = db.setup("Alice").await.unwrap();
        let policy = Arc::new(OwnerPolicy::new(alice.subject.to_string()));
        db.set_sync_policy(policy.clone());
        let mut owner = ForAgent::from(alice);
        let missing = "did:ad:drive-this-node-never-held";
        let empty: HashMap<String, HashMap<String, i32>> = HashMap::new();
        let empty_hash_v1 = compute_drive_hash(&empty);
        let empty_hash_v2 = compute_drive_hash_v2(&empty);

        // The probe still invites the full reconcile a first upload needs...
        let answer = handle_frame(
            &protocol::encode_sync_probe_v2(missing, &empty_hash_v2),
            &db,
            &mut owner,
        )
        .await;
        assert_eq!(answer[0][0], tag::SYNC_RESEND);
        // ...but a probe enrolls nothing.
        assert!(
            !policy.admit_drive_write(missing),
            "a probe must not enroll the drive"
        );

        for frame in [
            protocol::encode_sync_sparse(missing, &empty_hash_v2, &empty),
            protocol::encode_sync(missing, &empty_hash_v1, &[], &HashMap::new()),
            protocol::encode_sync(missing, "", &[], &HashMap::new()),
        ] {
            let answer = handle_frame(&frame, &db, &mut owner).await;
            assert_eq!(answer.len(), 1, "one answer");
            assert_ne!(answer[0][0], tag::SYNC_OK, "not held here is not in sync");
            assert_eq!(answer[0][0], tag::ERROR, "not held here is an error");
            let error = protocol::decode_error(&answer[0][1..]).unwrap();
            assert_eq!(error.code, error_code::UNAUTHORIZED_READ);
            assert!(error.message.contains("not held"), "{}", error.message);
        }
        assert!(db.get_resource(&missing.into()).await.is_err());
    }

    /// The other side of E4: a drive that IS held here, even one with only
    /// its root, still reconciles to `SYNC_OK` when both sides match.
    #[tokio::test]
    async fn a_held_drive_with_matching_state_is_in_sync() {
        use std::collections::HashMap;
        let db = Db::init_temp("drive_held_in_sync").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let mut owner = ForAgent::from(alice);
        let items = drive_items_for(&db, &drive, &owner).await.unwrap();
        let vvs: HashMap<String, HashMap<String, i32>> = items
            .into_iter()
            .map(|(subject, vv)| (subject, vv.into_iter().collect()))
            .collect();
        assert!(!vvs.is_empty());
        let hash = compute_drive_hash_v2(&vvs);
        let answer = handle_frame(
            &protocol::encode_sync_sparse(&drive, &hash, &vvs),
            &db,
            &mut owner,
        )
        .await;
        assert_eq!(answer[0][0], tag::SYNC_OK);
    }

    fn empty_push(drive: &str) -> protocol::DecodedSyncPush {
        let frame = protocol::encode_sync_push(drive, &[], true);
        protocol::decode_sync_push(&frame[1..]).unwrap()
    }

    /// A drive with a large folder (one signed creation), a second folder
    /// that was renamed twice, and a third whose last commit signed a Loro
    /// snapshot, as creations did before they signed an update. Every
    /// envelope kept.
    async fn drive_with_history(name: &str) -> (Db, crate::agents::Agent, String, Vec<String>) {
        use base64::Engine;
        use rand::RngCore;
        let db = Db::init_temp(name).await.unwrap();
        db.set_envelope_retention(crate::envelopes::EnvelopeRetention::All);
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let mut raw = vec![0u8; 30_000];
        rand::thread_rng().fill_bytes(&mut raw);
        let text = base64::engine::general_purpose::STANDARD.encode(raw);
        let large = db
            .create_resource(
                crate::urls::FOLDER,
                &drive,
                "large",
                Some(vec![(
                    crate::urls::DESCRIPTION,
                    crate::Value::Markdown(text),
                )]),
            )
            .await
            .unwrap();
        let edited = db
            .create_resource(crate::urls::FOLDER, &drive, "edited", None)
            .await
            .unwrap();
        for name in ["second", "third"] {
            let mut resource = db.get_resource(&edited.as_str().into()).await.unwrap();
            resource
                .set(
                    crate::urls::NAME.into(),
                    crate::Value::String(name.into()),
                    &db,
                )
                .await
                .unwrap();
            resource.save_locally(&db).await.unwrap();
        }
        assert_eq!(crate::envelopes::envelopes(&db, &edited).len(), 3);

        let legacy = db
            .create_resource(crate::urls::FOLDER, &drive, "legacy", None)
            .await
            .unwrap();
        let resource = db.get_resource(&legacy.as_str().into()).await.unwrap();
        let doc =
            AtomicLoroDoc::from_snapshot(&db.get_loro_snapshot_bytes(&legacy).unwrap()).unwrap();
        doc.set_property(crate::urls::NAME, &crate::Value::String("old".into()))
            .unwrap();
        doc.commit_with_message("c-legacy-snapshot");
        let mut builder = crate::commit::CommitBuilder::new(legacy.as_str().into());
        builder.set_loro_update(doc.export_snapshot());
        let commit = builder.sign(&alice, &db, &resource).await.unwrap();
        let opts = crate::commit::CommitOpts::no_validations_no_index();
        db.apply_commit(commit, &opts).await.unwrap();
        let signed: Vec<bool> = kept(&db, &legacy)
            .iter()
            .map(|j| signs_snapshot(j))
            .collect();
        assert_eq!(signed, [false, true], "a creation signs an update");

        (db, alice, drive.clone(), vec![drive, large, edited, legacy])
    }

    /// Whether the commit `json` signed a Loro snapshot rather than an update.
    fn signs_snapshot(json: &str) -> bool {
        let value: serde_json::Value = serde_json::from_str(json).unwrap();
        let update = value[crate::urls::LORO_UPDATE].as_str().unwrap();
        let update =
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, update).unwrap();
        AtomicLoroDoc::update_span(&update).unwrap().snapshot
    }

    /// A cold pull of `drive` as a peer that listed `caps` gets it.
    async fn cold_pull(
        db: &Db,
        alice: &crate::agents::Agent,
        drive: &str,
        caps: &[&str],
    ) -> Vec<protocol::DecodedSyncPush> {
        handle_sync_vv_filtered(
            drive,
            "",
            &[],
            &Default::default(),
            None,
            db,
            &ForAgent::from(alice),
            WireScheme::from_caps(caps),
            false,
        )
        .await
        .iter()
        .filter(|frame| frame[0] == tag::SYNC_PUSH)
        .map(|frame| protocol::decode_sync_push(&frame[1..]).unwrap())
        .collect()
    }

    fn envelope_bytes(pushes: &[protocol::DecodedSyncPush]) -> usize {
        pushes
            .iter()
            .flat_map(|push| &push.envelopes)
            .map(|envelope| envelope.json.len())
            .sum()
    }

    async fn sink_of(
        name: &str,
        pushes: &[protocol::DecodedSyncPush],
        alice: &crate::agents::Agent,
    ) -> Db {
        let sink = Db::init_temp(name).await.unwrap();
        sink.set_envelope_retention(crate::envelopes::EnvelopeRetention::All);
        for push in pushes {
            import_sync_push(push, &sink, &ForAgent::from(alice), false)
                .await
                .unwrap();
        }
        sink
    }

    fn kept(db: &Db, subject: &str) -> Vec<String> {
        crate::envelopes::envelopes(db, subject)
            .into_iter()
            .map(|envelope| envelope.json)
            .collect()
    }

    const REFS: &[&str] = &[
        "canonical-scheme",
        protocol::CAP_ENVELOPE_REFS,
        protocol::CAP_ENVELOPE_SNAPSHOT_REFS,
    ];

    /// A browser lists `envelope-refs` alone: its 32-bit build cannot rebuild
    /// a snapshot this one signed, so such a commit (from before creations
    /// signed an update) travels whole. Every other one, creations included,
    /// is a reference.
    #[tokio::test]
    async fn a_signed_snapshot_is_a_reference_only_for_a_64_bit_peer() {
        let (source, alice, drive, subjects) = drive_with_history("envelope_refs_updates").await;
        let caps = &["canonical-scheme", protocol::CAP_ENVELOPE_REFS];
        let pushes = cold_pull(&source, &alice, &drive, caps).await;
        let (mut whole, mut references) = (0, 0);
        for envelope in pushes.iter().flat_map(|push| &push.envelopes) {
            let value: serde_json::Value = serde_json::from_str(&envelope.json).unwrap();
            match value.get("loroUpdateSpan") {
                Some(span) => {
                    assert_eq!(span["snapshot"], false, "{span}");
                    references += 1;
                }
                None => {
                    assert!(signs_snapshot(&envelope.json));
                    whole += 1;
                }
            }
        }
        let all: usize = subjects.iter().map(|s| kept(&source, s).len()).sum();
        assert_eq!((whole, references), (1, all - 1));
        let sink = sink_of("envelope_refs_updates_sink", &pushes, &alice).await;
        for subject in &subjects {
            assert_eq!(kept(&sink, subject), kept(&source, subject), "{subject}");
        }
    }

    /// A peer that listed `envelope-refs` gets each envelope without its
    /// `loroUpdate`, and ends up with the same signed envelopes.
    #[tokio::test]
    async fn a_cold_pull_with_envelope_refs_rebuilds_and_verifies_every_envelope() {
        let (source, alice, drive, subjects) = drive_with_history("envelope_refs_source").await;
        let whole = cold_pull(&source, &alice, &drive, &["canonical-scheme"]).await;
        let refs = cold_pull(&source, &alice, &drive, REFS).await;
        for envelope in refs.iter().flat_map(|push| &push.envelopes) {
            assert!(
                envelope.json.contains("loroUpdateSpan")
                    && !envelope.json.contains(crate::urls::LORO_UPDATE),
                "sent whole: {:.300}",
                envelope.json
            );
        }
        assert!(
            envelope_bytes(&refs) * 10 < envelope_bytes(&whole),
            "{} B of references for {} B of envelopes",
            envelope_bytes(&refs),
            envelope_bytes(&whole)
        );

        let sink = sink_of("envelope_refs_sink", &refs, &alice).await;
        for subject in &subjects {
            let sent = kept(&source, subject);
            assert!(!sent.is_empty());
            assert_eq!(kept(&sink, subject), sent, "{subject}");
            let report = crate::envelopes::attribute_history(&sink, subject)
                .await
                .unwrap();
            assert!(report.attributions.iter().all(|a| a.verified), "{report:?}");
        }
    }

    /// A peer that did not list the capability gets the frames it always got.
    #[tokio::test]
    async fn without_envelope_refs_the_push_is_unchanged() {
        let (source, alice, drive, _) = drive_with_history("envelope_refs_off").await;
        let entries: Vec<(String, Vec<u8>)> = cold_pull(&source, &alice, &drive, REFS)
            .await
            .into_iter()
            .flat_map(|push| push.entries)
            .map(|entry| (entry.subject, entry.loro_bytes))
            .collect();
        let borrowed: Vec<(&str, &[u8])> =
            entries.iter().map(|(s, b)| (s.as_str(), &b[..])).collect();
        let before = protocol::encode_sync_push_chunks_with_envelopes(
            &drive,
            &borrowed,
            &crate::envelopes::for_subjects(&source, entries.iter().map(|(s, _)| s.as_str())),
        );
        for caps in [&["canonical-scheme"][..], protocol::CLIENT_CAPABILITIES] {
            let wire = WireScheme::from_caps(caps);
            let frames = sync_push_chunks_for_wire(&source, &drive, &entries, wire);
            let unchanged = frames == before;
            assert_eq!(unchanged, !caps.contains(&protocol::CAP_ENVELOPE_REFS));
        }
    }

    /// A reference is verified after it is expanded: one that names another
    /// span, or whose signed fields were changed, is dropped like any
    /// envelope with a bad signature.
    #[tokio::test]
    async fn a_tampered_envelope_reference_is_rejected() {
        let (source, alice, drive, subjects) = drive_with_history("envelope_refs_tamper").await;
        let tamper: [fn(&mut serde_json::Value); 3] = [
            |v| {
                let end = &mut v["loroUpdateSpan"]["peers"][0][2];
                *end = (end.as_i64().unwrap() - 1).into();
            },
            |v| {
                let end = &mut v["loroUpdateSpan"]["peers"][0][2];
                *end = (end.as_i64().unwrap() + 1_000).into();
            },
            |v| {
                let at = &mut v[crate::urls::CREATED_AT];
                *at = (at.as_i64().unwrap() + 1).into();
            },
        ];
        for (i, tamper) in tamper.into_iter().enumerate() {
            let mut pushes = cold_pull(&source, &alice, &drive, REFS).await;
            for envelope in pushes.iter_mut().flat_map(|push| &mut push.envelopes) {
                let mut value = serde_json::from_str(&envelope.json).unwrap();
                tamper(&mut value);
                envelope.json = value.to_string();
            }
            let sink = sink_of(&format!("envelope_refs_tamper_sink_{i}"), &pushes, &alice).await;
            for subject in &subjects {
                assert!(sink.get_resource(&subject.as_str().into()).await.is_ok());
                assert_eq!(kept(&sink, subject), Vec::<String>::new(), "{i} {subject}");
            }
        }
    }

    /// Where the sender's own history does not give back the signed bytes
    /// (here it was cut to a shallow snapshot), that envelope travels whole,
    /// beside references for the others.
    #[tokio::test]
    async fn an_envelope_the_sender_cannot_rebuild_travels_whole() {
        let (source, alice, drive, subjects) = drive_with_history("envelope_refs_fallback").await;
        let large = &subjects[1];
        let stored = source.get_loro_snapshot_bytes(large).unwrap();
        let shallow = AtomicLoroDoc::from_snapshot(&stored)
            .unwrap()
            .export_shallow_snapshot();
        source
            .kv
            .insert(Tree::LoroSnapshots, large.as_bytes(), &shallow)
            .unwrap();

        let pushes = cold_pull(&source, &alice, &drive, REFS).await;
        let sent: Vec<_> = pushes.iter().flat_map(|push| &push.envelopes).collect();
        for envelope in &sent {
            let whole = kept(&source, &envelope.subject).contains(&envelope.json);
            assert_eq!(whole, envelope.subject == *large, "{}", envelope.subject);
        }
        assert!(sent.iter().any(|envelope| envelope.subject == *large));
        let sink = sink_of("envelope_refs_fallback_sink", &pushes, &alice).await;
        for subject in &subjects {
            assert_eq!(kept(&sink, subject), kept(&source, subject), "{subject}");
        }
    }

    /// A pushed envelope is kept only when it is verified and names a subject
    /// imported from the same push; one for a subject the push did not carry
    /// (or that was rejected) is dropped without failing the push.
    #[tokio::test]
    async fn push_envelopes_are_kept_only_for_imported_subjects() {
        let source = Db::init_temp("push_envelopes_source").await.unwrap();
        let (alice, drive) = source.setup("Alice").await.unwrap();
        let note = source
            .create_resource(crate::urls::FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let drive_snapshot = source
            .kv
            .get(Tree::LoroSnapshots, drive.as_bytes())
            .unwrap()
            .unwrap();
        let note_snapshot = source
            .kv
            .get(Tree::LoroSnapshots, note.as_bytes())
            .unwrap()
            .unwrap();
        let note_envelope = crate::envelopes::latest_envelope(&source, &note)
            .unwrap()
            .json;
        let drive_envelope = crate::envelopes::latest_envelope(&source, &drive)
            .unwrap()
            .json;

        // Bootstrap the drive on a second node; the note's envelope rides
        // with it, the drive's own envelope names a subject that is not in
        // this frame's entries.
        let entries: [(&str, &[u8]); 2] = [(&drive, &drive_snapshot), (&note, &note_snapshot)];
        let envelopes = [
            (note.as_str(), note_envelope.as_str()),
            ("did:ad:not-in-this-push", drive_envelope.as_str()),
        ];
        let frame = protocol::encode_sync_push_with_envelopes(&drive, &entries, &envelopes, true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();

        let sink = Db::init_temp("push_envelopes_sink").await.unwrap();
        let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(alice), false)
            .await
            .unwrap();
        assert_eq!(count, 2);
        let kept = crate::envelopes::envelopes(&sink, &note);
        assert_eq!(kept.len(), 1, "the imported note keeps its envelope");
        assert_eq!(kept[0].json, note_envelope);
        assert!(
            crate::envelopes::envelopes(&sink, "did:ad:not-in-this-push").is_empty(),
            "an envelope for a subject the push did not import is dropped"
        );
        assert!(
            crate::envelopes::envelopes(&sink, &drive).is_empty(),
            "nothing is stored under the envelope's own subject either"
        );
        let report = crate::envelopes::attribute_history(&sink, &note)
            .await
            .unwrap();
        assert!(report.attributions.iter().any(|a| a.verified && a.genesis));
    }

    #[tokio::test]
    async fn rejected_sync_entry_does_not_persist_snapshot() {
        let db = Db::init_temp("rejected_sync_snapshot").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let subject = "atomic:unseen-victim-resource";
        let doc = AtomicLoroDoc::new();
        doc.set_property(
            crate::urls::DRIVE_PROP,
            &crate::Value::AtomicUrl("atomic:other-drive".into()),
        )
        .unwrap();
        doc.set_property(
            crate::urls::NAME,
            &crate::Value::String("Rejected data".into()),
        )
        .unwrap();
        let frame = protocol::encode_sync_push(&drive, &[(subject, &doc.export_snapshot())], true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let (count, _) = import_sync_push(&push, &db, &ForAgent::from(alice.clone()), false)
            .await
            .unwrap();
        assert_eq!(count, 0);
        assert!(
            db.kv
                .get(Tree::LoroSnapshots, subject.as_bytes())
                .unwrap()
                .is_none(),
            "rejected data must not seed a later legitimate merge"
        );
        assert!(db.get_resource(&subject.into()).await.is_err());

        // A subsequent valid import of the same subject must start clean.
        let valid = AtomicLoroDoc::new();
        valid
            .set_property(
                crate::urls::DRIVE_PROP,
                &crate::Value::AtomicUrl(drive.clone().into()),
            )
            .unwrap();
        let frame =
            protocol::encode_sync_push(&drive, &[(subject, &valid.export_snapshot())], true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let (count, _) = import_sync_push(&push, &db, &ForAgent::from(alice), false)
            .await
            .unwrap();
        assert_eq!(count, 1);
        let stored = db.get_resource(&subject.into()).await.unwrap();
        assert!(
            stored.get(crate::urls::NAME).is_err(),
            "rejected properties must not reappear"
        );
        assert!(db
            .kv
            .get(Tree::LoroSnapshots, subject.as_bytes())
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn parent_only_existing_resource_cannot_be_pushed_through_another_drive() {
        let db = Db::init_temp("parent_only_existing_cross_drive")
            .await
            .unwrap();
        let (_alice, drive) = db.setup("Alice").await.unwrap();
        let other_drive = "https://localhost/other-drive";
        db.add_resource_opts(&crate::Resource::new(other_drive.into()), false, true, true)
            .await
            .unwrap();

        let subject = "https://localhost/parent-only-child";
        let mut child = crate::Resource::new(subject.into());
        child
            .set_unsafe(
                crate::urls::PARENT.into(),
                crate::Value::AtomicUrl(drive.clone().into()),
            )
            .unwrap();
        child
            .set_unsafe(
                crate::urls::NAME.into(),
                crate::Value::String("Original".into()),
            )
            .unwrap();
        db.add_resource_opts(&child, false, true, true)
            .await
            .unwrap();

        let mut incoming = db.get_resource(&subject.into()).await.unwrap();
        incoming
            .set_unsafe(
                crate::urls::NAME.into(),
                crate::Value::String("Must not land".into()),
            )
            .unwrap();
        let bytes = incoming.build_state_doc().unwrap().export_snapshot();
        let frame = protocol::encode_sync_push(other_drive, &[(subject, bytes.as_slice())], true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();

        let (count, _) = import_sync_push(&push, &db, &ForAgent::Sudo, false)
            .await
            .unwrap();
        assert_eq!(count, 0);
        assert_eq!(
            db.get_resource(&subject.into())
                .await
                .unwrap()
                .get(crate::urls::NAME)
                .unwrap()
                .to_string(),
            "Original"
        );
    }

    /// The state of a resource stamped into `drive`, with `props`.
    fn stamped_state(drive: &str, props: &[(&str, crate::Value)]) -> Vec<u8> {
        let doc = AtomicLoroDoc::new();
        doc.set_property(
            crate::urls::DRIVE_PROP,
            &crate::Value::AtomicUrl(drive.into()),
        )
        .unwrap();
        for (property, value) in props {
            doc.set_property(property, value).unwrap();
        }
        doc.export_snapshot()
    }

    async fn push_entry(
        db: &Db,
        drive: &str,
        agent: &crate::agents::Agent,
        subject: &str,
        state: &[u8],
    ) -> Result<usize, SyncPushRejected> {
        let frame = protocol::encode_sync_push(drive, &[(subject, state)], true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        import_sync_push(&push, db, &ForAgent::from(agent), false)
            .await
            .map(|(count, _)| count)
    }

    fn property_state(drive: &str, shortname: &str, datatype: &str) -> Vec<u8> {
        stamped_state(
            drive,
            &[
                (crate::urls::PARENT, crate::Value::AtomicUrl(drive.into())),
                (crate::urls::SHORTNAME, crate::Value::Slug(shortname.into())),
                (
                    crate::urls::DATATYPE_PROP,
                    crate::Value::AtomicUrl(datatype.into()),
                ),
            ],
        )
    }

    /// The id of a property is the hash of its parent, shortname and
    /// datatype, for state that arrives in a push as for a commit.
    #[tokio::test]
    async fn a_pushed_property_matches_the_hash_in_its_id() {
        let db = Db::init_temp("push_property_identity").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let id =
            crate::property_identity::property_id(&drive, "size", crate::urls::INTEGER).unwrap();
        let other_datatype = property_state(&drive, "size", crate::urls::STRING);
        let own_fields = property_state(&drive, "size", crate::urls::INTEGER);

        for spelling in [id.clone(), crate::identifiers::to_legacy_scheme(&id)] {
            let count = push_entry(&db, &drive, &alice, &spelling, &other_datatype).await;
            assert_eq!(count, Ok(0), "{spelling}");
            let no_fields = stamped_state(&drive, &[]);
            let count = push_entry(&db, &drive, &alice, &spelling, &no_fields).await;
            assert_eq!(count, Ok(0), "{spelling}");
        }
        assert!(db.get_resource(&id.as_str().into()).await.is_err());

        assert_eq!(
            push_entry(&db, &drive, &alice, &id, &own_fields).await,
            Ok(1)
        );

        // Edits keep syncing as long as those three fields stay as they are.
        let stored = db.get_loro_snapshot_bytes(&id).unwrap();
        let edited = |property: &str, value: crate::Value| {
            let doc = AtomicLoroDoc::from_snapshot(&stored).unwrap();
            doc.use_fresh_peer().unwrap();
            doc.set_property(property, &value).unwrap();
            doc.commit_with_message("edit");
            doc.export_snapshot()
        };
        let datatype = edited(
            crate::urls::DATATYPE_PROP,
            crate::Value::AtomicUrl(crate::urls::STRING.into()),
        );
        assert_eq!(push_entry(&db, &drive, &alice, &id, &datatype).await, Ok(0));
        let description = edited(
            crate::urls::DESCRIPTION,
            crate::Value::Markdown("In pixels".into()),
        );
        assert_eq!(
            push_entry(&db, &drive, &alice, &id, &description).await,
            Ok(1)
        );
        let kept = db.get_resource(&id.as_str().into()).await.unwrap();
        assert_eq!(
            kept.get(crate::urls::DATATYPE_PROP).unwrap().to_string(),
            crate::urls::INTEGER
        );
        assert_eq!(
            kept.get(crate::urls::DESCRIPTION).unwrap().to_string(),
            "In pixels"
        );
    }

    #[tokio::test]
    async fn a_pushed_lens_matches_the_hash_in_its_id() {
        let db = Db::init_temp("push_lens_identity").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let state = |transform: serde_json::Value| {
            stamped_state(
                &drive,
                &[
                    (
                        crate::urls::PARENT,
                        crate::Value::AtomicUrl(drive.clone().into()),
                    ),
                    (
                        crate::urls::LENS_FROM,
                        crate::Value::AtomicUrl(crate::urls::NAME.into()),
                    ),
                    (
                        crate::urls::LENS_TO,
                        crate::Value::AtomicUrl(crate::urls::SHORTNAME.into()),
                    ),
                    (crate::urls::LENS_TRANSFORM, crate::Value::Json(transform)),
                ],
            )
        };
        let transform = serde_json::json!({"op": "rename"});
        let id =
            crate::lens::lens_id(crate::urls::NAME, crate::urls::SHORTNAME, &transform).unwrap();

        let other = state(serde_json::json!({"op": "wrap"}));
        assert_eq!(push_entry(&db, &drive, &alice, &id, &other).await, Ok(0));
        let own = state(transform);
        assert_eq!(push_entry(&db, &drive, &alice, &id, &own).await, Ok(1));
    }

    /// A push does not create resources under a commit id: a commit is only
    /// recorded by applying it.
    #[tokio::test]
    async fn a_push_does_not_create_commit_resources() {
        let db = Db::init_temp("push_commit_identity").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let signature = crate::agents::encode_base64(&[7u8; 64]);
        for id in [
            crate::identifiers::commit_subject(&signature),
            format!("did:ad:commit:{signature}"),
        ] {
            let state = stamped_state(&drive, &[]);
            assert_eq!(push_entry(&db, &drive, &alice, &id, &state).await, Ok(0));
            assert!(db.get_resource(&id.as_str().into()).await.is_err());
        }
    }

    /// An Agent resource is only written by the agent its id names, whichever
    /// drive the push or the state names.
    #[tokio::test]
    async fn a_pushed_agent_resource_comes_from_that_agent() {
        let db = Db::init_temp("push_agent_identity").await.unwrap();
        db.setup("Node").await.unwrap();
        let alice = crate::agents::Agent::new(Some("Alice")).unwrap();
        let bob = crate::agents::Agent::new(Some("Bob")).unwrap();
        let drive = {
            let source = Db::init_temp("push_agent_identity_source").await.unwrap();
            source.set_default_agent(alice.clone());
            let drive = source.create_drive("Alice's").await.unwrap();
            let root = source.get_loro_snapshot_bytes(&drive).unwrap();
            assert_eq!(push_entry(&db, &drive, &alice, &drive, &root).await, Ok(1));
            drive
        };
        let name = (crate::urls::NAME, crate::Value::String("Pushed".into()));
        let state = stamped_state(&drive, std::slice::from_ref(&name));

        let bobs = bob.subject.to_string();
        for id in [
            bobs.clone(),
            crate::identifiers::to_legacy_scheme(&bobs),
            "atomic:agent:not-a-key".to_string(),
        ] {
            assert_eq!(
                push_entry(&db, &drive, &alice, &id, &state).await,
                Ok(0),
                "{id}"
            );
            assert!(db
                .get_loro_snapshot_bytes(&crate::Subject::from_raw(&id, None).pure_id())
                .is_none());
        }

        // An agent's resource is its own root. Named as the drive of the
        // push, it takes the agent itself to write it.
        let own_state = {
            let doc = AtomicLoroDoc::new();
            doc.set_property(name.0, &name.1).unwrap();
            doc.export_snapshot()
        };
        assert!(push_entry(&db, &bobs, &alice, &bobs, &own_state)
            .await
            .is_err());
        assert_eq!(push_entry(&db, &bobs, &bob, &bobs, &own_state).await, Ok(1));
    }

    /// Drive and unstamped child (`parent` set, no `drive`), as an older
    /// client sends it. The child's bytes are those of its signed genesis
    /// commit: this store stamps the copy it keeps. Asserts they have no
    /// `drive` property before anything is imported.
    async fn genesis_drive_and_child(
        id: &str,
    ) -> (Db, crate::agents::Agent, String, String, Vec<u8>, Vec<u8>) {
        let source = Db::init_temp(id).await.unwrap();
        let alice = crate::agents::Agent::new(Some("Ordering")).unwrap();
        source.set_default_agent(alice.clone());
        let mut root = crate::Resource::new("did:ad:placeholder".into());
        root.set_class(crate::urls::DRIVE).unwrap();
        for property in [crate::urls::READ, crate::urls::WRITE] {
            root.set_unsafe(
                property.into(),
                crate::Value::ResourceArray(vec![alice.subject.to_string().into()]),
            )
            .unwrap();
        }
        root.save_as_genesis(&source).await.unwrap();
        let drive = root.get_subject().to_string();

        let mut child = crate::Resource::new("did:ad:placeholder".into());
        child
            .set_unsafe(
                crate::urls::PARENT.into(),
                crate::Value::AtomicUrl(drive.clone().into()),
            )
            .unwrap();
        child.set_name("Child without a drive stamp").unwrap();
        let genesis = child.save_as_genesis(&source).await.unwrap().commit;
        let note = child.get_subject().to_string();

        let root_bytes = source.get_loro_snapshot(root.get_subject()).unwrap();
        let child_bytes = genesis.loro_update.unwrap();
        let mut decoded = crate::Resource::new(note.clone());
        decoded
            .apply_state_doc(AtomicLoroDoc::from_snapshot(&child_bytes).unwrap())
            .unwrap();
        assert!(
            decoded.get(crate::urls::DRIVE_PROP).is_err(),
            "the child snapshot has a parent and no drive stamp"
        );
        (source, alice, drive, note, root_bytes, child_bytes)
    }

    /// State that arrives without a commit is held to the same rule as a
    /// commit: resources whose parents refer to each other are not all
    /// stored, so no parent loop exists on the receiver.
    #[tokio::test]
    async fn pushed_resources_cannot_form_a_parent_loop() {
        let (source, alice, drive, a, root_bytes, _child_bytes) =
            genesis_drive_and_child("push_parent_loop_source").await;
        let mut child = crate::Resource::new("did:ad:placeholder".into());
        child
            .set_unsafe(
                crate::urls::PARENT.into(),
                crate::Value::AtomicUrl(a.clone().into()),
            )
            .unwrap();
        let genesis = child.save_as_genesis(&source).await.unwrap().commit;
        let b = child.get_subject().to_string();
        // On the source, `a` is filed below its own child, bypassing commits.
        let mut looped = source.get_resource(&a.as_str().into()).await.unwrap();
        looped
            .set_unsafe(
                crate::urls::PARENT.into(),
                crate::Value::AtomicUrl(b.clone().into()),
            )
            .unwrap();
        // Stamped into the drive, so neither entry depends on its parent
        // being present to be admitted.
        looped
            .set_unsafe(
                crate::urls::DRIVE_PROP.into(),
                crate::Value::AtomicUrl(drive.clone().into()),
            )
            .unwrap();
        source
            .add_resource_opts(&looped, false, true, true)
            .await
            .unwrap();
        let a_bytes = source.get_loro_snapshot(looped.get_subject()).unwrap();
        let b_bytes = genesis.loro_update.unwrap();

        let sink = Db::init_temp("push_parent_loop_sink").await.unwrap();
        let entries: [(&str, &[u8]); 3] = [(&drive, &root_bytes), (&a, &a_bytes), (&b, &b_bytes)];
        let frame = protocol::encode_sync_push(&drive, &entries, true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
            .await
            .unwrap();
        assert_eq!(count, 2, "the drive and one of the two");

        let parent_of = |subject: &str| {
            let (sink, subject) = (&sink, crate::Subject::from(subject));
            async move {
                let resource = sink.get_resource(&subject).await.ok()?;
                let parent = resource.get(crate::urls::PARENT).ok()?.to_string();
                Some(crate::Subject::from(parent).pure_id())
            }
        };
        let (a_id, b_id) = (
            crate::Subject::from(a.as_str()).pure_id(),
            crate::Subject::from(b.as_str()).pure_id(),
        );
        assert!(
            !(parent_of(&a).await == Some(b_id) && parent_of(&b).await == Some(a_id)),
            "the two are not stored as each other's parent"
        );

        // Sent again on its own, the one that was left out is still refused.
        let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
            .await
            .unwrap();
        assert!(count <= 2);
        let stored = [&a, &b]
            .into_iter()
            .filter(|s| sink.has_resource_locally(&crate::Subject::from(s.as_str()).pure_id()))
            .count();
        assert_eq!(stored, 1);
    }

    fn assert_no_snapshot(store: &Db, subject: &str) {
        let key = crate::Subject::from_raw(subject, store.get_base_domain().as_deref()).pure_id();
        assert!(
            store
                .kv
                .get(Tree::LoroSnapshots, key.as_bytes())
                .unwrap()
                .is_none(),
            "no snapshot for {subject}"
        );
    }

    #[tokio::test]
    async fn unstamped_child_imports_in_either_entry_order() {
        let (_source, alice, drive, note, root_bytes, child_bytes) =
            genesis_drive_and_child("unstamped_order_source").await;
        let parent_first: [(&str, &[u8]); 2] = [(&drive, &root_bytes), (&note, &child_bytes)];
        let child_first: [(&str, &[u8]); 2] = [(&note, &child_bytes), (&drive, &root_bytes)];
        for (i, entries) in [&parent_first[..], &child_first[..]]
            .into_iter()
            .enumerate()
        {
            let sink = Db::init_temp(&format!("unstamped_order_sink_{i}"))
                .await
                .unwrap();
            let frame = protocol::encode_sync_push(&drive, entries, true);
            let push = protocol::decode_sync_push(&frame[1..]).unwrap();
            let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
                .await
                .unwrap();
            assert_eq!(count, 2, "order {i}");
            assert!(sink.get_resource(&drive.as_str().into()).await.is_ok());
            let stored = sink.get_resource(&note.as_str().into()).await.unwrap();
            assert!(
                stored.get(crate::urls::DRIVE_PROP).is_err(),
                "import must not stamp a drive onto the child"
            );
        }
    }

    async fn push_of(source: &Db, drive: &str, subjects: &[&str]) -> protocol::DecodedSyncPush {
        let bytes: Vec<Vec<u8>> = subjects
            .iter()
            .map(|s| source.get_loro_snapshot(&(*s).into()).unwrap())
            .collect();
        let entries: Vec<(&str, &[u8])> = subjects
            .iter()
            .zip(&bytes)
            .map(|(s, b)| (*s, b.as_slice()))
            .collect();
        protocol::decode_sync_push(&protocol::encode_sync_push(drive, &entries, true)[1..]).unwrap()
    }

    /// A class made in an ontology that was not loaded yet, and a tag below the
    /// class, name the ontology as their drive, also when the class is not in
    /// the ontology any more. They arrive anyway: in either order, and when the
    /// ontology or the class came in an earlier push.
    #[tokio::test]
    async fn items_stamped_with_an_item_in_the_drive_import() {
        let source = Db::init_temp("folder_stamp_source").await.unwrap();
        let (alice, drive) = source.setup("Alice").await.unwrap();
        let made = stamped_with_ontology(&source, &drive).await;
        let [ontology, class, tag, moved, moved_tag] = made.each_ref().map(|s| s.as_str());
        let drive = drive.as_str();
        let rounds: [&[&[&str]]; 5] = [
            &[&[drive, ontology, class, tag, moved, moved_tag]],
            &[&[moved_tag, moved, tag, class, ontology, drive]],
            &[&[drive, ontology], &[class, moved], &[tag, moved_tag]],
            &[&[drive, ontology], &[tag, class, moved_tag, moved]],
            &[&[drive], &[moved_tag, tag, moved, class, ontology]],
        ];
        for (i, pushes) in rounds.into_iter().enumerate() {
            let sink = Db::init_temp(&format!("folder_stamp_sink_{i}"))
                .await
                .unwrap();
            for subjects in pushes {
                let push = push_of(&source, drive, subjects).await;
                let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
                    .await
                    .unwrap();
                assert_eq!(count, subjects.len(), "round {i}: {subjects:?}");
            }
            for subject in [class, tag, moved, moved_tag] {
                assert!(sink.get_resource(&subject.into()).await.is_ok());
                assert!(!held_in_another_drive(&sink, subject, drive).await);
            }
        }
    }

    /// The whole exchange with somebody who may only read the drive: the items
    /// are sent, taken, and the next sync finds both sides equal.
    #[tokio::test]
    async fn items_stamped_with_an_item_in_the_drive_sync_once() {
        let source = Db::init_temp("folder_stamp_exchange").await.unwrap();
        let (alice, drive) = source.setup("Alice").await.unwrap();
        let subjects = stamped_with_ontology(&source, &drive).await;
        let bob = crate::agents::Agent::new(Some("Bob")).unwrap();
        let mut root = source.get_resource(&drive.as_str().into()).await.unwrap();
        root.set_unsafe(
            crate::urls::READ.into(),
            crate::Value::ResourceArray(vec![bob.subject.to_string().into()]),
        )
        .unwrap();
        source.add_resource(&root).await.unwrap();

        let sink = Db::init_temp("folder_stamp_exchange_sink").await.unwrap();
        let answers = sync_twice(&source, &sink, &drive, &alice, ForAgent::from(&bob)).await;
        assert_eq!(answers, [tag::SYNC_DIFF, tag::SYNC_OK]);
        for subject in &subjects {
            assert!(sink.get_resource(&subject.as_str().into()).await.is_ok());
        }
    }

    /// `sink` asks `source` for `drive` as `reader` and takes what comes back
    /// as `sender`, two times. Returns the first answer to each.
    async fn sync_twice(
        source: &Db,
        sink: &Db,
        drive: &str,
        sender: &crate::agents::Agent,
        mut reader: ForAgent,
    ) -> Vec<u8> {
        let mut answers = Vec::new();
        for _ in 0..2 {
            let held = collect_drive_subjects(sink, &drive.into()).await;
            let ask = encode_dense_sync(drive, &build_drive_vvs(sink, &held), None);
            let frames = handle_frame(&ask, source, &mut reader).await;
            answers.push(frames[0][0]);
            for frame in frames.iter().filter(|f| f[0] == tag::SYNC_PUSH) {
                let push = protocol::decode_sync_push(&frame[1..]).unwrap();
                import_sync_push(&push, sink, &ForAgent::from(sender), false)
                    .await
                    .unwrap();
            }
        }
        answers
    }

    /// Moving a folder to another drive writes the folder alone: what is in it
    /// keeps the stamp of the old drive. A device that gets the new drive takes
    /// all of it, whichever part is read first, and files it under the new drive.
    #[tokio::test]
    async fn the_contents_of_a_moved_folder_sync_to_a_device_without_the_old_drive() {
        use crate::urls;
        let source = Db::init_temp("moved_folder_push").await.unwrap();
        let (alice, old) = source.setup("Alice").await.unwrap();
        let new = source.create_drive("New").await.unwrap();
        let mut made = vec![old.clone()];
        for name in ["folder", "child", "grandchild"] {
            let parent = made.last().unwrap();
            let subject = source
                .create_resource(urls::FOLDER, parent, name, None)
                .await
                .unwrap();
            made.push(subject);
        }
        let [_, folder, child, grandchild] = [0, 1, 2, 3].map(|i| made[i].as_str());
        let mut moved = source.get_resource(&folder.into()).await.unwrap();
        moved
            .set_unsafe(
                urls::PARENT.into(),
                crate::Value::AtomicUrl(new.as_str().into()),
            )
            .unwrap();
        moved.save_locally(&source).await.unwrap();

        let filed = |store: Db, drive: String| async move {
            let query = crate::storelike::Query::new_prop_val(urls::DRIVE_PROP, &drive);
            let found = store.query(&query).await.unwrap().subjects;
            [folder, child, grandchild].map(|s| found.iter().any(|f| f.pure_id() == s))
        };
        let below_first = [grandchild, child, folder, &new];
        let above_first = [&new, folder, child, grandchild];
        for (i, order) in [below_first, above_first].into_iter().enumerate() {
            let sink = Db::init_temp(&format!("moved_folder_push_{i}"))
                .await
                .unwrap();
            let push = push_of(&source, &new, &order).await;
            // Again: what is stored now is recognized as the same.
            for _ in 0..2 {
                let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
                    .await
                    .unwrap();
                assert_eq!(count, 4);
                assert_eq!(filed(sink.clone(), new.clone()).await, [true; 3]);
                assert_eq!(filed(sink.clone(), old.clone()).await, [false; 3]);
            }
        }

        // The whole exchange settles, and later live updates keep it filed.
        let sink = Db::init_temp("moved_folder_exchange").await.unwrap();
        let answers = sync_twice(&source, &sink, &new, &alice, ForAgent::from(&alice)).await;
        assert_eq!(answers, [tag::SYNC_DIFF, tag::SYNC_OK]);
        let mut renamed = source.get_resource(&child.into()).await.unwrap();
        renamed.set_name("renamed").unwrap();
        let state = renamed.build_state_doc().unwrap().export_snapshot();
        crate::sync::ws_apply::apply_state_update(&sink, child, &state)
            .await
            .unwrap();
        let stored = sink.get_resource(&child.into()).await.unwrap();
        assert_eq!(stored.get(urls::NAME).unwrap().to_string(), "renamed");
        assert_eq!(filed(sink.clone(), new.clone()).await, [true; 3]);
        assert_eq!(filed(sink.clone(), old.clone()).await, [false; 3]);
    }

    /// Whatever the stamp says, a resource is taken when all its parents up to
    /// the drive of the push are known, with no other drive among them. It is
    /// filed under that drive, not under the one in its stamp.
    #[tokio::test]
    async fn items_stamped_with_anything_else_go_by_their_parents() {
        let source = Db::init_temp("folder_stamp_refused").await.unwrap();
        let (alice, drive) = source.setup("Alice").await.unwrap();
        let [ontology, class, item, moved, moved_tag] =
            stamped_with_ontology(&source, &drive).await;
        let (_, other) = source.setup("Alice elsewhere").await.unwrap();
        let foreign = source
            .create_resource(crate::urls::FOLDER, &other, "Elsewhere", None)
            .await
            .unwrap();
        let foreign_child = source
            .create_resource(crate::urls::FOLDER, &foreign, "Below it", None)
            .await
            .unwrap();
        // A drive inside the drive, and an item in that one.
        let nested = source
            .create_resource(crate::urls::DRIVE, &drive, "Nested", None)
            .await
            .unwrap();
        let in_nested = source
            .create_resource(crate::urls::FOLDER, &nested, "In nested", None)
            .await
            .unwrap();

        let known = [&*drive, &ontology, &class, &moved];
        let no_ontology = [&*drive, &moved];
        let cases: [(&str, &str, &str, &[&str], bool); 13] = [
            ("another drive", &item, &other, &known, true),
            ("an unknown id", &item, "atomic:unknown", &known, true),
            ("a folder in another drive", &item, &foreign, &known, true),
            ("an item below that", &item, &foreign_child, &known, true),
            ("on a moved class", &moved_tag, &foreign_child, &known, true),
            ("a nested drive", &item, &nested, &known, true),
            ("an item in a nested drive", &item, &in_nested, &known, true),
            ("a missing item", &moved_tag, &ontology, &no_ontology, true),
            ("itself", &item, &item, &known, false),
            ("parents elsewhere", &foreign_child, &foreign, &known, false),
            (
                "the same, item here",
                &foreign_child,
                &ontology,
                &known,
                false,
            ),
            (
                "a drive above it",
                &in_nested,
                &nested,
                &[&*drive, &nested],
                false,
            ),
            (
                "a missing parent",
                &item,
                &ontology,
                &[&*drive, &ontology],
                false,
            ),
        ];
        for (i, (case, subject, stamp, held, taken)) in cases.into_iter().enumerate() {
            let row = source.get_resource(&subject.into()).await.unwrap();
            let own = row.get(crate::urls::DRIVE_PROP).unwrap().to_string();
            restamp(&source, subject, stamp).await;
            // The receiver holds the other drives and what is in them too.
            for with_other in [false, true] {
                let sink = Db::init_temp(&format!("folder_stamp_refused_{i}_{with_other}"))
                    .await
                    .unwrap();
                let from = ForAgent::from(&alice);
                let push = push_of(&source, &drive, held).await;
                import_sync_push(&push, &sink, &from, false).await.unwrap();
                if with_other {
                    let there = [&other, &foreign, &foreign_child, &nested, &in_nested];
                    for held in there.into_iter().filter(|held| *held != subject) {
                        let row = source.get_resource(&held.as_str().into()).await.unwrap();
                        sink.add_resource_opts(&row, false, true, true)
                            .await
                            .unwrap();
                    }
                }
                let push = push_of(&source, &drive, &[subject]).await;
                let (count, _) = import_sync_push(&push, &sink, &from, false).await.unwrap();
                assert_eq!(count, usize::from(taken), "{case}");
                if !taken {
                    assert_no_snapshot(&sink, subject);
                    continue;
                }
                let stamped = |drive: &str| {
                    crate::storelike::Query::new_prop_val(crate::urls::DRIVE_PROP, drive)
                };
                for (listed_in, is_listed) in [(&*drive, true), (stamp, false)] {
                    let found = sink.query(&stamped(listed_in)).await.unwrap();
                    let listed = found.subjects.iter().any(|s| s.pure_id() == subject);
                    assert_eq!(listed, is_listed, "{case}");
                }
            }
            restamp(&source, subject, &own).await;
        }
    }

    #[tokio::test]
    async fn unstamped_grandchild_imports_grandchild_first() {
        let (source, alice, drive, note, root_bytes, child_bytes) =
            genesis_drive_and_child("unstamped_chain_source").await;
        let mut grandchild = crate::Resource::new("did:ad:placeholder".into());
        grandchild
            .set_unsafe(
                crate::urls::PARENT.into(),
                crate::Value::AtomicUrl(note.clone().into()),
            )
            .unwrap();
        grandchild.set_name("Grandchild").unwrap();
        let genesis = grandchild.save_as_genesis(&source).await.unwrap().commit;
        let grand = grandchild.get_subject().to_string();
        let grand_bytes = genesis.loro_update.unwrap();
        let mut decoded = crate::Resource::new(grand.clone());
        decoded
            .apply_state_doc(AtomicLoroDoc::from_snapshot(&grand_bytes).unwrap())
            .unwrap();
        assert!(decoded.get(crate::urls::DRIVE_PROP).is_err());

        let sink = Db::init_temp("unstamped_chain_sink").await.unwrap();
        let entries: [(&str, &[u8]); 3] = [
            (&grand, &grand_bytes),
            (&note, &child_bytes),
            (&drive, &root_bytes),
        ];
        let frame = protocol::encode_sync_push(&drive, &entries, true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
            .await
            .unwrap();
        assert_eq!(count, 3);
        assert!(sink.get_resource(&drive.as_str().into()).await.is_ok());
        assert!(sink.get_resource(&note.as_str().into()).await.is_ok());
        assert!(sink.get_resource(&grand.as_str().into()).await.is_ok());
    }

    #[tokio::test]
    async fn unstamped_child_with_absent_parent_is_not_stored() {
        let (_source, alice, drive, note, _root_bytes, child_bytes) =
            genesis_drive_and_child("unstamped_absent_source").await;
        let sink = Db::init_temp("unstamped_absent_sink").await.unwrap();
        // The frame names `drive`, and the child's parent URL is that drive,
        // but the drive resource is neither stored nor in the frame.
        let frame = protocol::encode_sync_push(&drive, &[(&note, child_bytes.as_slice())], true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
            .await
            .unwrap();
        assert_eq!(count, 0);
        assert!(sink.get_resource(&note.as_str().into()).await.is_err());
        assert_no_snapshot(&sink, &note);
    }

    #[tokio::test]
    async fn unstamped_child_skipped_when_parent_resolves_to_another_drive() {
        let parent = "https://localhost/foreign-parent";
        let child = "https://localhost/foreign-child";
        let other = "https://localhost/other-drive";

        // Parent already stored, and its drive is not the one this push names.
        let parent_doc = AtomicLoroDoc::new();
        parent_doc
            .set_property(
                crate::urls::DRIVE_PROP,
                &crate::Value::AtomicUrl(other.into()),
            )
            .unwrap();
        let parent_bytes = parent_doc.export_snapshot();
        let child_doc = AtomicLoroDoc::new();
        child_doc
            .set_property(crate::urls::PARENT, &crate::Value::AtomicUrl(parent.into()))
            .unwrap();
        child_doc
            .set_property(
                crate::urls::NAME,
                &crate::Value::String("Must not land".into()),
            )
            .unwrap();
        let child_bytes = child_doc.export_snapshot();
        let stored_orders: [[(&str, &[u8]); 2]; 2] = [
            [(parent, &parent_bytes), (child, &child_bytes)],
            [(child, &child_bytes), (parent, &parent_bytes)],
        ];
        for (i, entries) in stored_orders.iter().enumerate() {
            let sink = Db::init_temp(&format!("unstamped_other_stored_{i}"))
                .await
                .unwrap();
            let (alice, drive) = sink.setup("Alice").await.unwrap();
            let mut stored_parent = crate::Resource::new(parent.into());
            stored_parent
                .set_unsafe(
                    crate::urls::DRIVE_PROP.into(),
                    crate::Value::AtomicUrl(other.into()),
                )
                .unwrap();
            sink.add_resource_opts(&stored_parent, false, true, true)
                .await
                .unwrap();
            let frame = protocol::encode_sync_push(&drive, entries, true);
            let push = protocol::decode_sync_push(&frame[1..]).unwrap();
            let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(alice), false)
                .await
                .unwrap();
            assert_eq!(count, 0, "stored parent, order {i}");
            assert!(sink.get_resource(&child.into()).await.is_err());
            assert_no_snapshot(&sink, child);
        }

        // Parent is in the frame and is itself rejected. Child-first defers,
        // then the strict pass skips it; nothing is persisted either way.
        let rejected_parent = AtomicLoroDoc::new();
        rejected_parent
            .set_property(
                crate::urls::DRIVE_PROP,
                &crate::Value::AtomicUrl(other.into()),
            )
            .unwrap();
        let rejected_bytes = rejected_parent.export_snapshot();
        let rejected_orders: [[(&str, &[u8]); 2]; 2] = [
            [(parent, &rejected_bytes), (child, &child_bytes)],
            [(child, &child_bytes), (parent, &rejected_bytes)],
        ];
        for (i, entries) in rejected_orders.iter().enumerate() {
            let sink = Db::init_temp(&format!("unstamped_other_rejected_{i}"))
                .await
                .unwrap();
            let (alice, drive) = sink.setup("Alice").await.unwrap();
            let frame = protocol::encode_sync_push(&drive, entries, true);
            let push = protocol::decode_sync_push(&frame[1..]).unwrap();
            let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(alice), false)
                .await
                .unwrap();
            assert_eq!(count, 0, "rejected parent, order {i}");
            assert!(sink.get_resource(&child.into()).await.is_err());
            assert!(sink.get_resource(&parent.into()).await.is_err());
            assert_no_snapshot(&sink, child);
            assert_no_snapshot(&sink, parent);
        }
    }

    #[tokio::test]
    async fn deferred_child_import_does_not_resurrect_a_rejected_snapshot() {
        let (_source, alice, drive, note, root_bytes, child_bytes) =
            genesis_drive_and_child("unstamped_defer_source").await;
        let sink = Db::init_temp("unstamped_defer_sink").await.unwrap();

        let poison = AtomicLoroDoc::new();
        poison
            .set_property(
                crate::urls::DRIVE_PROP,
                &crate::Value::AtomicUrl("https://localhost/other-drive".into()),
            )
            .unwrap();
        poison
            .set_property(
                crate::urls::DESCRIPTION,
                &crate::Value::String("Rejected data".into()),
            )
            .unwrap();
        let frame = protocol::encode_sync_push(&drive, &[(&note, &poison.export_snapshot())], true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
            .await
            .unwrap();
        assert_eq!(count, 0);
        assert_no_snapshot(&sink, &note);

        // Child first: the first pass defers it, the retry imports it once the
        // drive in this same frame is stored.
        let entries: [(&str, &[u8]); 2] = [(&note, &child_bytes), (&drive, &root_bytes)];
        let frame = protocol::encode_sync_push(&drive, &entries, true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
            .await
            .unwrap();
        assert_eq!(count, 2);
        let stored = sink.get_resource(&note.as_str().into()).await.unwrap();
        assert!(
            stored.get(crate::urls::DESCRIPTION).is_err(),
            "the rejected snapshot must not have been merged"
        );

        let valid = AtomicLoroDoc::new();
        valid
            .set_property(
                crate::urls::DRIVE_PROP,
                &crate::Value::AtomicUrl(drive.clone().into()),
            )
            .unwrap();
        let frame = protocol::encode_sync_push(&drive, &[(&note, &valid.export_snapshot())], true);
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let (count, _) = import_sync_push(&push, &sink, &ForAgent::from(&alice), false)
            .await
            .unwrap();
        assert_eq!(count, 1);
        let stored = sink.get_resource(&note.as_str().into()).await.unwrap();
        assert!(
            stored.get(crate::urls::DESCRIPTION).is_err(),
            "a later valid import must not resurrect the rejected property"
        );
    }

    /// The pre-merge drive check does not look at where an existing resource
    /// goes: a sender admitted for its own drive must not be able to re-parent
    /// one of its resources under a parent in another drive, but may still
    /// move it within the admitted drive.
    #[tokio::test]
    async fn existing_resource_cannot_be_reparented_into_another_drive_by_push() {
        let db = Db::init_temp("existing_reparent_cross_drive")
            .await
            .unwrap();
        let (_alice, drive) = db.setup("Alice").await.unwrap();
        let other_drive = crate::test_utils::create_test_drive(&db)
            .await
            .unwrap()
            .to_string();
        assert_ne!(drive, other_drive);
        let victim_folder = db
            .create_resource(crate::urls::FOLDER, &other_drive, "victim", None)
            .await
            .unwrap();
        let own_folder = db
            .create_resource(crate::urls::FOLDER, &drive, "own", None)
            .await
            .unwrap();
        let subject = db
            .create_resource(crate::urls::FOLDER, &drive, "mine", None)
            .await
            .unwrap();

        let push_with_parent = |db: &Db, parent: &str| {
            let db = db.clone();
            let subject = subject.clone();
            let drive = drive.clone();
            let parent = parent.to_string();
            async move {
                let mut incoming = db.get_resource(&subject.as_str().into()).await.unwrap();
                incoming
                    .set_unsafe(
                        crate::urls::PARENT.into(),
                        crate::Value::AtomicUrl(parent.as_str().into()),
                    )
                    .unwrap();
                let bytes = incoming.build_state_doc().unwrap().export_snapshot();
                let frame = protocol::encode_sync_push(
                    &drive,
                    &[(subject.as_str(), bytes.as_slice())],
                    true,
                );
                protocol::decode_sync_push(&frame[1..]).unwrap()
            }
        };
        let parent_of = |db: &Db| {
            let db = db.clone();
            let subject = subject.clone();
            async move {
                db.get_resource(&subject.as_str().into())
                    .await
                    .unwrap()
                    .get(crate::urls::PARENT)
                    .unwrap()
                    .to_string()
            }
        };
        let original_parent = parent_of(&db).await;

        let push = push_with_parent(&db, &victim_folder).await;
        let (count, _) = import_sync_push(&push, &db, &ForAgent::Sudo, false)
            .await
            .unwrap();
        assert_eq!(count, 0, "re-parenting into another drive must be skipped");
        assert_eq!(
            parent_of(&db).await,
            original_parent,
            "the resource must stay under its old parent"
        );

        let push = push_with_parent(&db, &own_folder).await;
        let (count, _) = import_sync_push(&push, &db, &ForAgent::Sudo, false)
            .await
            .unwrap();
        assert_eq!(count, 1, "moving within the admitted drive is allowed");
        assert_eq!(parent_of(&db).await, own_folder);
    }

    /// The hub's ownership gate compares hosts. A subject that merely
    /// mentions this host (in its query, userinfo or path) or that ends in `/`
    /// on a foreign host is not ours; the base host and the host the request
    /// came in on are.
    #[tokio::test]
    async fn ownership_gate_compares_hosts_not_substrings() {
        use crate::client::commit_to_wire_json;
        use crate::commit::CommitBuilder;

        const OWNERSHIP_ERR: &str = "Subject of commit should be sent to other domain - this store can not own this resource.";

        let db = Db::init_temp("ingest_commit_ownership_hosts")
            .await
            .unwrap();
        let (alice, _drive) = db.setup("Alice").await.unwrap();
        let db = db.clone_with_url("http://atomic.example.de".into());

        // The error the hub gives for a destroy of a subject that does not
        // exist: anything but the ownership error means the gate let it pass.
        let outcome = |subject: &'static str, origin: Option<&'static str>| {
            let db = &db;
            let alice = &alice;
            async move {
                let empty = crate::Resource::new(subject.to_string());
                let mut builder = CommitBuilder::new(subject.into());
                builder.destroy(true);
                let commit = builder.sign(alice, db, &empty).await.unwrap();
                let json = commit_to_wire_json(&commit, db).await.unwrap();
                let opts = CommitIngestOpts::hub(None, origin.map(String::from));
                ingest_commit_json(db, &json, &opts)
                    .await
                    .expect_err("nothing to destroy")
                    .to_string()
            }
        };

        for foreign in [
            "https://evil.example/x?h=atomic.example.de",
            "https://evil.example/atomic.example.de/x",
            "https://atomic.example.de@evil.example/x",
            "https://atomic.example.de.evil.example/x",
            "https://evil.example/",
        ] {
            assert_eq!(
                outcome(foreign, None).await,
                OWNERSHIP_ERR,
                "{foreign} is not on this host"
            );
        }

        for own in [
            "https://atomic.example.de/doc",
            "http://atomic.example.de/doc",
            "https://atomic.example.de/",
        ] {
            assert_ne!(outcome(own, None).await, OWNERSHIP_ERR, "{own} is ours");
        }

        // The host the request came in on counts too, and only that host.
        assert_ne!(
            outcome(
                "https://other.example.org/doc",
                Some("https://other.example.org")
            )
            .await,
            OWNERSHIP_ERR,
            "a subject on the request origin's host is accepted"
        );
        assert_eq!(
            outcome("https://evil.example/", Some("https://other.example.org")).await,
            OWNERSHIP_ERR,
            "a request origin does not open up other hosts"
        );
    }

    #[tokio::test]
    async fn public_cannot_bootstrap_a_missing_drive_even_on_open() {
        let db = Db::init_temp("oq5_public_open").await.unwrap();
        let drive = "did:ad:newdrivepublic";
        let push = empty_push(drive);

        let err = import_sync_push(&push, &db, &ForAgent::Public, false)
            .await
            .expect_err("Public must not create a drive on an open node");
        assert!(
            err.reason.contains("unauthenticated"),
            "reason names the cause: {}",
            err.reason
        );
        assert!(
            db.get_resource(&drive.into()).await.is_err(),
            "the refused push must not have stored the drive"
        );
    }

    #[tokio::test]
    async fn authenticated_first_sync_on_open_still_admits_a_new_drive() {
        let db = Db::init_temp("oq5_auth_open").await.unwrap();
        let (alice, _) = db.setup("Alice").await.unwrap();
        let drive = "did:ad:newdrivealice";
        let push = empty_push(drive);

        import_sync_push(
            &push,
            &db,
            &ForAgent::AgentSubject(alice.subject.clone()),
            false,
        )
        .await
        .expect("an authenticated agent on Open may bootstrap a drive");
    }

    #[tokio::test]
    async fn owner_mode_refuses_a_stranger_bootstrapping_a_new_drive() {
        let db = Db::init_temp("oq5_owner_stranger").await.unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();
        let stranger = db.create_agent(Some("Stranger")).await.unwrap();
        db.set_sync_policy(Arc::new(OwnerPolicy::new(owner.subject.to_string())));

        let drive = "did:ad:strangerdrive";
        let push = empty_push(drive);
        let err = import_sync_push(
            &push,
            &db,
            &ForAgent::AgentSubject(stranger.subject.clone()),
            false,
        )
        .await
        .expect_err("a stranger must not dump a drive onto an owner-gated node");
        assert!(
            err.reason.contains("does not host new Drives"),
            "the refusal speaks to the visitor: {}",
            err.reason
        );
        assert!(
            !db.sync_policy().admit_drive_write(drive),
            "the refused drive must not have been enrolled"
        );
    }

    #[tokio::test]
    async fn owner_mode_enrolls_the_owners_new_drive_from_sync_push() {
        let db = Db::init_temp("oq5_owner_self").await.unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();
        db.set_sync_policy(Arc::new(OwnerPolicy::new(owner.subject.to_string())));

        let drive = "did:ad:ownerssecond";
        let push = empty_push(drive);
        import_sync_push(
            &push,
            &db,
            &ForAgent::AgentSubject(owner.subject.clone()),
            false,
        )
        .await
        .expect("the owner may bootstrap a second drive");
        assert!(
            db.sync_policy().admit_drive_write(drive),
            "the owner's new drive must be enrolled so later writes land"
        );
    }

    #[tokio::test]
    async fn owner_mode_enrolls_a_members_new_drive_from_sync_push() {
        let db = Db::init_temp("oq5_owner_member").await.unwrap();
        let (owner, members) = db.setup("Owner").await.unwrap();
        let member = db.create_agent(Some("Member")).await.unwrap();
        let mut home = db.get_resource(&members.as_str().into()).await.unwrap();
        home.set_unsafe(
            crate::urls::READ.into(),
            crate::Value::ResourceArray(vec![member.subject.to_string().into()]),
        )
        .unwrap();
        db.add_resource_opts(&home, false, true, true)
            .await
            .unwrap();
        db.set_sync_policy(Arc::new(
            OwnerPolicy::new(owner.subject.to_string()).with_member_drive(members.to_string()),
        ));

        let drive = "did:ad:membersown";
        import_sync_push(
            &empty_push(drive),
            &db,
            &ForAgent::AgentSubject(member.subject.clone()),
            false,
        )
        .await
        .expect("a member may bootstrap a drive");
        assert!(db.sync_policy().admit_drive_write(drive));

        // Only members: the same rule as for a commit.
        let stranger = db.create_agent(Some("Stranger")).await.unwrap();
        let drive = "did:ad:strangersown";
        import_sync_push(
            &empty_push(drive),
            &db,
            &ForAgent::AgentSubject(stranger.subject.clone()),
            false,
        )
        .await
        .expect_err("a stranger may not bootstrap a drive");
        assert!(!db.sync_policy().admit_drive_write(drive));
    }

    #[tokio::test]
    async fn truncated_requests_keep_their_frame_specific_errors() {
        let db = Db::init_temp("truncated_requests").await.unwrap();
        let mut agent = ForAgent::Public;
        for (tag, name) in [
            (tag::GET, "GET"),
            (tag::GET_MANY, "GET_MANY"),
            (tag::COMMIT, "COMMIT"),
            (tag::SYNC, "SYNC"),
            (tag::SYNC_PUSH, "SYNC_PUSH"),
            (tag::BLOB_REQUEST, "BLOB_REQUEST"),
            (tag::BLOB_RESPONSE, "BLOB_RESPONSE"),
        ] {
            let reply = handle_frame(&[tag], &db, &mut agent).await;
            let message = format!("Invalid {name} frame");
            assert_eq!(
                reply,
                [protocol::encode_error(0, error_code::UNKNOWN, &message)]
            );
        }
    }

    #[tokio::test]
    async fn get_many_answers_every_subject_in_order() {
        let db = Db::init_temp("get_many").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let alice_subject = alice.subject.to_string();
        let frame = protocol::encode_get_many(21, &[&drive, "did:ad:missing", &alice_subject]);
        let mut agent = ForAgent::from(alice.clone());
        let out = handle_frame_full(&frame, &db, &mut agent).await;
        assert_eq!(out.frames.len(), 1, "one result frame for the whole batch");
        assert_eq!(out.frames[0][0], tag::GET_MANY_RESULT);
        let result = protocol::decode_get_many_result(&out.frames[0][1..]).unwrap();
        assert_eq!(result.request_id, 21);
        assert_eq!(result.frames.len(), 3);

        let first = protocol::decode_update(&result.frames[0][1..]).unwrap();
        assert_eq!(result.frames[0][0], tag::UPDATE);
        assert_eq!(first.subject, drive);
        assert_eq!(first.request_id, 21);
        assert!(!first.loro_bytes.is_empty());

        assert_eq!(
            result.frames[1][0],
            tag::ERROR,
            "a missing subject is an ERROR entry"
        );
        let missing = protocol::decode_error(&result.frames[1][1..]).unwrap();
        assert!(
            missing.message.contains("did:ad:missing"),
            "{}",
            missing.message
        );

        let third = protocol::decode_update(&result.frames[2][1..]).unwrap();
        assert_eq!(third.subject, alice_subject);
    }

    #[tokio::test]
    async fn get_many_over_the_subject_limit_is_one_error() {
        let db = Db::init_temp("get_many_limit").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let subjects: Vec<&str> = vec![drive.as_str(); 1001];
        let frame = protocol::encode_get_many(33, &subjects);
        let mut agent = ForAgent::from(alice);
        let out = handle_frame_full(&frame, &db, &mut agent).await;
        assert_eq!(out.frames.len(), 1);
        assert_eq!(
            out.frames[0][0],
            tag::ERROR,
            "an oversized batch is refused"
        );
        let error = protocol::decode_error(&out.frames[0][1..]).unwrap();
        assert_eq!(error.request_id, 33);
        assert_eq!(error.code, protocol::error_code::RESULT_TOO_LARGE);
        assert!(error.message.contains("1000"), "{}", error.message);
    }

    #[tokio::test]
    async fn get_many_stops_at_the_byte_budget_and_keeps_the_entry_count() {
        let db = Db::init_temp("get_many_budget").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let alice_subject = alice.subject.to_string();
        let agent = ForAgent::from(alice);
        let subjects = [drive.as_str(), alice_subject.as_str(), drive.as_str()];

        // A budget of one byte is spent by the first answer.
        let entries = answer_get_many(&db, &agent, 5, &subjects, WireScheme::CANONICAL, 1).await;
        assert_eq!(entries.len(), subjects.len(), "one entry per subject");
        assert_eq!(entries[0][0], tag::UPDATE);
        for entry in &entries[1..] {
            assert_eq!(entry[0], tag::ERROR);
            let error = protocol::decode_error(&entry[1..]).unwrap();
            assert_eq!(error.request_id, 5);
            assert_eq!(error.code, protocol::error_code::RESULT_TOO_LARGE);
            assert!(error.message.contains("size limit"), "{}", error.message);
        }
        let total: usize = entries.iter().map(|e| e.len()).sum();
        assert!(total < entries[0].len() + 4 * entries.len() + 1024 + 1);

        // An ample budget answers everything.
        let entries =
            answer_get_many(&db, &agent, 5, &subjects, WireScheme::CANONICAL, 1 << 30).await;
        assert!(entries.iter().all(|e| e[0] == tag::UPDATE));
    }

    #[tokio::test]
    async fn legacy_filtered_sync_finds_canonical_snapshots() {
        let db = Db::init_temp("legacy_filtered_sync").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let legacy = crate::identifiers::to_legacy_scheme(&drive);
        let filter = std::collections::HashSet::from([legacy.clone()]);
        let frames = handle_sync_vv_filtered(
            &legacy,
            "",
            &[],
            &Default::default(),
            Some(&filter),
            &db,
            &ForAgent::from(alice.clone()),
            WireScheme::LEGACY,
            false,
        )
        .await;
        let diff = protocol::decode_sync_diff(&frames[0][1..]).unwrap();
        assert!(
            diff.push.contains(&legacy),
            "a legacy filtered request must receive the canonical snapshot"
        );
        let agent = ForAgent::from(alice);
        let snapshots =
            collect_readable_snapshots(&db, &agent, std::slice::from_ref(&legacy)).await;
        assert_eq!(
            snapshots.len(),
            1,
            "legacy pull requests must find canonical snapshots"
        );
        let items = drive_items_for_wire(&db, &drive, &agent, WireScheme::LEGACY)
            .await
            .unwrap();
        assert!(items.iter().all(|(s, _)| !s.starts_with("atomic:")));
        let vv = &items.iter().find(|(s, _)| s == &legacy).unwrap().1;
        let peers: Vec<String> = vv.keys().cloned().collect();
        let counters: Vec<i32> = peers.iter().map(|p| vv[p]).collect();
        let resources = std::collections::HashMap::from([(legacy.clone(), counters)]);
        for filter in [Some(&filter), None] {
            let frames = handle_sync_vv_filtered(
                &legacy,
                "",
                &peers,
                &resources,
                filter,
                &db,
                &agent,
                WireScheme::LEGACY,
                false,
            )
            .await;
            let diff = protocol::decode_sync_diff(&frames[0][1..]).unwrap();
            assert!(
                !diff.pull.contains(&legacy),
                "the same legacy VV must not be treated as missing"
            );
            assert!(
                !diff.push.contains(&legacy),
                "the same legacy VV must not need a snapshot"
            );
        }
    }

    #[tokio::test]
    async fn get_answers_in_the_scheme_the_peer_listed() {
        let db = Db::init_temp("get_wire_scheme").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        assert!(drive.starts_with("atomic:"), "{drive}");
        let mut agent = ForAgent::from(alice.clone());

        // Asked with the legacy spelling by a peer that listed no
        // capabilities: answered in the legacy spelling.
        let legacy_drive = crate::identifiers::to_legacy_scheme(&drive);
        let frame = protocol::encode_get(7, &legacy_drive);
        let out = handle_frame_full_for_caps(&frame, &db, &mut agent, WireScheme::LEGACY).await;
        let update = protocol::decode_update(&out.frames[0][1..]).unwrap();
        assert_eq!(out.frames[0][0], tag::UPDATE);
        assert_eq!(update.subject, legacy_drive);
        if let Some(commit_id) = update.commit_id {
            assert!(commit_id.starts_with("did:ad:commit:"), "{commit_id}");
        }

        // The same request from a peer that listed `canonical-scheme`.
        let caps = vec![crate::identifiers::CAP_CANONICAL_SCHEME.to_string()];
        let out =
            handle_frame_full_for_caps(&frame, &db, &mut agent, WireScheme::from_caps(&caps)).await;
        let update = protocol::decode_update(&out.frames[0][1..]).unwrap();
        assert_eq!(update.subject, drive);

        // GET_MANY takes the same path per entry.
        let frame = protocol::encode_get_many(8, &[&drive]);
        let out = handle_frame_full_for_caps(&frame, &db, &mut agent, WireScheme::LEGACY).await;
        let result = protocol::decode_get_many_result(&out.frames[0][1..]).unwrap();
        let first = protocol::decode_update(&result.frames[0][1..]).unwrap();
        assert_eq!(first.subject, legacy_drive);
    }

    #[tokio::test]
    async fn sub_on_a_public_drive_is_a_session_command_not_an_error() {
        let db = Db::init_temp("sub_public").await.unwrap();
        let (_alice, drive) = db.setup("Alice").await.unwrap();
        let mut resource = db.get_resource(&drive.as_str().into()).await.unwrap();
        resource
            .set_unsafe(
                crate::urls::READ.into(),
                crate::Value::ResourceArray(vec![crate::urls::PUBLIC_AGENT.into()]),
            )
            .unwrap();
        db.add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();

        let frame = protocol::encode_sub(&drive);
        let mut agent = ForAgent::Public;
        let out = handle_frame_full(&frame, &db, &mut agent).await;
        assert!(
            out.frames.is_empty(),
            "a granted SUB has no reply on the wire"
        );
        assert_eq!(out.subscribe.as_deref(), Some(drive.as_str()));
        assert!(out.unsubscribe.is_none());
    }

    #[tokio::test]
    async fn sub_without_read_right_is_refused_out_loud() {
        let db = Db::init_temp("sub_denied").await.unwrap();
        let (_alice, drive) = db.setup("Alice").await.unwrap();
        let mallory = db.create_agent(Some("Mallory")).await.unwrap();

        let frame = protocol::encode_sub(&drive);
        let mut agent = ForAgent::AgentSubject(mallory.subject.clone());
        let out = handle_frame_full(&frame, &db, &mut agent).await;
        assert!(out.subscribe.is_none(), "must not ask the hub to register");
        let err = out
            .frames
            .iter()
            .find(|f| f.first() == Some(&tag::ERROR))
            .expect("an unauthorized SUB is answered with ERROR");
        assert_eq!(
            u16::from_be_bytes([err[3], err[4]]),
            error_code::UNAUTHORIZED_READ
        );
        let msg = String::from_utf8_lossy(&err[5..]);
        assert!(msg.contains("SUB refused"), "{msg}");
        assert!(msg.contains(&drive), "{msg}");
    }

    async fn signed_destroy_json(
        db: &Db,
        agent: &crate::agents::Agent,
        subject: &crate::Subject,
    ) -> String {
        let resource = db.get_resource(subject).await.unwrap();
        let mut builder = crate::commit::CommitBuilder::new(subject.clone());
        builder.destroy(true);
        let commit = builder.sign(agent, db, &resource).await.unwrap();
        commit
            .into_resource(db)
            .await
            .unwrap()
            .to_json_ad(None)
            .unwrap()
    }

    async fn secret_child(db: &Db, drive: &str) -> String {
        db.create_resource(
            crate::urls::CLASS,
            drive,
            "Secret Doc",
            Some(vec![
                (
                    crate::urls::DESCRIPTION,
                    crate::Value::String("top secret".into()),
                ),
                (
                    crate::urls::SHORTNAME,
                    crate::Value::Slug("secret-doc".into()),
                ),
            ]),
        )
        .await
        .unwrap()
    }

    fn decode_diff(frames: Vec<Vec<u8>>) -> protocol::DecodedSyncDiff {
        frames
            .into_iter()
            .find(|f| f.first() == Some(&tag::SYNC_DIFF))
            .and_then(|f| protocol::decode_sync_diff(&f[1..]))
            .expect("reconcile answers with a SYNC_DIFF")
    }

    /// A reader who may not write the drive is never asked to push: its
    /// `SYNC_PUSH` would be refused as a whole (`import_sync_push`). Covers
    /// both ways the full reconcile asks for a subject: one the client holds
    /// that the drive tree lacks, and one whose VV matches but whose blob the
    /// server does not have. The owner, on the same state, is still asked.
    #[tokio::test]
    async fn full_sync_asks_only_drive_writers_to_push() {
        let db = Db::init_temp("pull_write_gate").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let bob = db.create_agent(Some("Bob")).await.unwrap();
        let drive_subject = crate::Subject::from_raw(&drive, None);
        let mut drive_res = db.get_resource(&drive_subject).await.unwrap();
        drive_res
            .set_unsafe(
                crate::urls::READ.into(),
                crate::Value::ResourceArray(vec![bob.subject.to_string().into()]),
            )
            .unwrap();
        db.add_resource_opts(&drive_res, false, true, true)
            .await
            .unwrap();

        // A file whose blob this server never received.
        let file = secret_child(&db, &drive).await;
        let file_subject = crate::Subject::from_raw(&file, None);
        let mut file_res = db.get_resource(&file_subject).await.unwrap();
        file_res
            .set_unsafe(
                crate::urls::BLOB.into(),
                crate::Value::String(format!("did:ad:blob:{}", "ab".repeat(32))),
            )
            .unwrap();
        db.add_resource_opts(&file_res, false, true, true)
            .await
            .unwrap();

        let bob_agent = ForAgent::AgentSubject(bob.subject.clone());
        let file = file_subject.pure_id();
        let outside = "atomic:outside-the-drive";
        let mut vvs: std::collections::HashMap<_, std::collections::HashMap<_, _>> =
            drive_items_for(&db, &drive, &bob_agent)
                .await
                .unwrap()
                .into_iter()
                .map(|(s, vv)| (s, vv.into_iter().collect()))
                .collect();
        assert!(vvs.contains_key(&file), "Bob can read the file");
        vvs.insert(
            outside.into(),
            std::collections::HashMap::from([("client-peer".into(), 3)]),
        );

        let reconcile = |agent: ForAgent, wire, ahead| {
            let (drive, db) = (&drive, &db);
            let mut client = vvs.clone();
            if ahead {
                client
                    .get_mut(&file)
                    .unwrap()
                    .insert("client-peer".into(), 1);
            }
            async move {
                decode_diff(
                    handle_sync_vv_reconcile(
                        drive,
                        "",
                        2,
                        || client,
                        None,
                        db,
                        &agent,
                        wire,
                        false,
                    )
                    .await,
                )
            }
        };

        let reader = reconcile(bob_agent, WireScheme::CANONICAL, false).await;
        assert!(
            reader.pull.is_empty() && reader.pull_from.is_empty(),
            "a read-only session must not be asked to push: {:?}",
            reader.pull
        );

        // The server requests the file once even if the client is ahead
        // as well as holding the missing blob. Both keys use the wire scheme.
        for (wire, ahead) in [(WireScheme::CANONICAL, false), (WireScheme::LEGACY, true)] {
            let owner = reconcile(ForAgent::from(&alice), wire, ahead).await;
            assert_eq!(owner.pull, [wire.subject(&file), wire.subject(outside)]);
            assert_eq!(owner.pull_from[&wire.subject(&file)], vvs[&file]);
            assert!(owner.pull_from[&wire.subject(outside)].is_empty());
        }
    }

    /// The destroyed resource is gone, so the only thing left to check a
    /// removal against is the drive: a session that may not read the drive is
    /// not told of it, by envelope or by subject.
    #[tokio::test]
    async fn a_removal_is_only_told_to_drive_readers() {
        let db = Db::init_temp("envelope_read_gate").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let child = secret_child(&db, &drive).await;
        let subject = crate::Subject::from_raw(&child, None);
        let json = signed_destroy_json(&db, &alice, &subject).await;
        ingest_commit_json(&db, &json, &CommitIngestOpts::peer())
            .await
            .expect("the owner's destroy applies");
        let stored = super::super::tombstones::destroy_envelope(&db, &child).unwrap();

        let mut client_resources = std::collections::HashMap::new();
        client_resources.insert(child.clone(), Vec::<i32>::new());

        let public = handle_sync_vv_filtered(
            &drive,
            "",
            &[],
            &client_resources,
            None,
            &db,
            &ForAgent::Public,
            WireScheme::CANONICAL,
            false,
        )
        .await;

        assert_eq!(
            public,
            [drive_not_held_error(&drive, WireScheme::CANONICAL)]
        );

        for wire in [WireScheme::CANONICAL, WireScheme::LEGACY] {
            let owner = decode_diff(
                handle_sync_vv_filtered(
                    &drive,
                    "",
                    &[],
                    &client_resources,
                    None,
                    &db,
                    &ForAgent::from(&alice),
                    wire,
                    false,
                )
                .await,
            );
            let key = wire.subject(&child);
            assert_eq!(owner.remove_commits[&key], stored);
            assert_eq!(owner.remove, [key]);
        }
    }

    /// Only a server names what is gone without a signed deletion. Another
    /// device gets the signed ones, and `SYNC_OK` when there is nothing else.
    #[tokio::test]
    async fn a_device_only_names_signed_deletions() {
        let db = Db::init_temp("unsigned_removals").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let owner = ForAgent::from(&alice);
        let signed = secret_child(&db, &drive).await;
        let subject = crate::Subject::from_raw(&signed, None);
        let json = signed_destroy_json(&db, &alice, &subject).await;
        ingest_commit_json(&db, &json, &CommitIngestOpts::peer())
            .await
            .unwrap();
        let unsigned = secret_child(&db, &drive).await;
        db.remove_resource(&unsigned.as_str().into()).await.unwrap();

        // The peer is level, except for what `gone` names.
        let level = collect_drive_subjects(&db, &drive.as_str().into()).await;
        let level = build_drive_vvs(&db, &level);
        let ask = |drive: &str, gone: &[&String], wire| {
            let mut theirs = if gone.contains(&&drive.to_string()) {
                Default::default()
            } else {
                level.clone()
            };
            for subject in gone {
                theirs.insert(
                    subject.to_string(),
                    std::collections::HashMap::from([("1".to_string(), 1)]),
                );
            }
            let (db, owner, drive) = (&db, &owner, drive.to_string());
            async move {
                handle_sync_vv_reconcile(&drive, "", 2, || theirs, None, db, owner, wire, false)
                    .await
            }
        };
        let device = WireScheme::CANONICAL;
        let both = decode_diff(ask(&drive, &[&signed, &unsigned], device).await);
        assert_eq!(both.remove, std::slice::from_ref(&signed));
        assert!(both.remove_commits.contains_key(&signed) && both.pull.is_empty());
        assert_eq!(
            ask(&drive, &[&unsigned], device).await,
            [protocol::encode_sync_ok(&drive)]
        );
        let server = device.with_unsigned_removals();
        let named = decode_diff(ask(&drive, &[&unsigned], server).await);
        assert_eq!(named.remove, std::slice::from_ref(&unsigned));

        // A reader's own change is not taken, so it must not hear "in sync".
        let mut reader = db.get_resource(&drive.as_str().into()).await.unwrap();
        reader
            .set_unsafe(
                crate::urls::READ.into(),
                crate::Value::ResourceArray(vec![crate::urls::PUBLIC_AGENT.into()]),
            )
            .unwrap();
        reader.save_locally(&db).await.unwrap();
        let mut theirs = build_drive_vvs(
            &db,
            &collect_drive_subjects(&db, &drive.as_str().into()).await,
        );
        theirs.insert(
            unsigned.clone(),
            std::collections::HashMap::from([("1".to_string(), 1)]),
        );
        let public = ForAgent::Public;
        let answer = |theirs: std::collections::HashMap<
            String,
            std::collections::HashMap<String, i32>,
        >| {
            let (db, drive, public) = (&db, &drive, &public);
            async move {
                handle_sync_vv_reconcile(drive, "", 2, || theirs, None, db, public, device, false)
                    .await
            }
        };
        assert_eq!(
            answer(theirs.clone()).await,
            [protocol::encode_sync_ok(&drive)]
        );
        theirs.get_mut(&drive).unwrap().insert("7".to_string(), 5);
        let refused = decode_diff(answer(theirs).await);
        assert!(refused.pull.is_empty() && refused.remove.is_empty());

        // A drive that is gone as a whole is not level with the peer's copy.
        let other = db.create_drive("Other").await.unwrap();
        db.remove_resource(&other.as_str().into()).await.unwrap();
        assert_eq!(
            ask(&other, &[&other], device).await,
            [drive_not_held_error(&other, device)]
        );
    }

    /// A destroy envelope is durable and re-sent by bulk sync, so a stale
    /// replica can present it again after the subject was legitimately
    /// recreated. The commit is already stored here: refuse it.
    #[tokio::test]
    async fn replayed_destroy_is_refused_after_the_subject_is_recreated() {
        let db = Db::init_temp("destroy_replay_stored").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let subject = crate::Subject::from_raw(&drive, None);
        let json = signed_destroy_json(&db, &alice, &subject).await;

        ingest_commit_json(&db, &json, &CommitIngestOpts::peer())
            .await
            .expect("the first destroy applies");
        assert!(db.get_resource(&subject).await.is_err());

        // The private drive has a deterministic subject: a repeat genesis
        // brings back the very same DID (and clears the tombstone).
        let again = db.ensure_private_drive().await.unwrap();
        assert_eq!(again, drive, "repeat genesis recreates the same subject");
        assert!(db.get_resource(&subject).await.is_ok());

        let err = ingest_commit_json(&db, &json, &CommitIngestOpts::peer())
            .await
            .expect_err("the same envelope must not destroy the recreated drive");
        assert!(err.to_string().contains("already applied"), "{err}");
        assert!(
            db.get_resource(&subject).await.is_ok(),
            "the recreated drive survives the replay"
        );
        assert!(!super::super::tombstones::is_tombstoned(&db, &drive));
    }

    /// A destroy older than the genesis of the resource it names cannot be
    /// about this resource: refuse it even when the commit is unknown here.
    #[tokio::test]
    async fn destroy_predating_the_genesis_is_refused() {
        let db = Db::init_temp("destroy_replay_genesis").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let mut builder = crate::commit::CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::PARENT.into(),
            crate::Value::AtomicUrl(drive.into()),
        );
        builder.set_genesis_date(crate::utils::now() + 60_000);
        let genesis = crate::Commit::create_did(builder, &alice, &db)
            .await
            .unwrap();
        let subject = genesis.subject.clone();
        let child = subject.to_string();
        db.apply_commit(
            genesis,
            &crate::commit::CommitOpts::no_validations_no_index(),
        )
        .await
        .unwrap();

        let json = signed_destroy_json(&db, &alice, &subject).await;
        let err = ingest_commit_json(&db, &json, &CommitIngestOpts::peer())
            .await
            .expect_err("a destroy stamped before the genesis is a replay");
        assert!(err.to_string().contains("predates"), "{err}");
        assert!(db.get_resource(&subject).await.is_ok());
        assert!(!super::super::tombstones::is_tombstoned(&db, &child));
    }

    async fn signed_rename_json(
        db: &Db,
        agent: &crate::agents::Agent,
        subject: &crate::Subject,
    ) -> String {
        let resource = db.get_resource(subject).await.unwrap();
        let mut builder = crate::commit::CommitBuilder::new(subject.clone());
        builder.set(
            crate::urls::NAME.into(),
            crate::Value::String(format!("renamed by {}", agent.subject)),
        );
        let commit = builder.sign(agent, db, &resource).await.unwrap();
        commit
            .into_resource(db)
            .await
            .unwrap()
            .to_json_ad(None)
            .unwrap()
    }

    /// The signer's Agent resource is materialized only for a commit that
    /// was accepted. A refused commit from a key nobody here has seen must
    /// not leave a durable resource behind (C7).
    #[tokio::test]
    async fn signer_agent_is_only_created_for_an_accepted_commit() {
        let db = Db::init_temp("agent_after_accept").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let child = secret_child(&db, &drive).await;
        let subject = crate::Subject::from_raw(&child, None);

        let stranger = crate::agents::Agent::new(Some("Stranger")).unwrap();
        let json = signed_rename_json(&db, &stranger, &subject).await;
        ingest_commit_json(&db, &json, &CommitIngestOpts::peer())
            .await
            .expect_err("a stranger may not edit Alice's document");
        // `Db::get_resource` synthesizes a minimal Agent for any unknown
        // `did:ad:agent:` subject, so ask the KV, not the resolver.
        assert!(
            !db.has_resource_locally(&stranger.subject.pure_id()),
            "a refused commit must not store the signer's Agent resource"
        );

        // Bob is granted write on the drive; his first accepted commit
        // brings his Agent resource into being.
        let bob = crate::agents::Agent::new(Some("Bob")).unwrap();
        let drive_subject = crate::Subject::from_raw(&drive, None);
        let mut drive_res = db.get_resource(&drive_subject).await.unwrap();
        drive_res
            .set_unsafe(
                crate::urls::WRITE.into(),
                crate::Value::ResourceArray(vec![
                    alice.subject.to_string().into(),
                    bob.subject.to_string().into(),
                ]),
            )
            .unwrap();
        db.add_resource_opts(&drive_res, false, true, true)
            .await
            .unwrap();
        assert!(!db.has_resource_locally(&bob.subject.pure_id()));

        let json = signed_rename_json(&db, &bob, &subject).await;
        ingest_commit_json(&db, &json, &CommitIngestOpts::peer())
            .await
            .expect("a drive writer's commit applies");
        let renamed = db.get_resource(&subject).await.unwrap();
        assert!(
            renamed
                .get(crate::urls::NAME)
                .unwrap()
                .to_string()
                .contains("Bob")
                || renamed
                    .get(crate::urls::NAME)
                    .unwrap()
                    .to_string()
                    .contains(&bob.subject.to_string()),
            "Bob's accepted commit lands"
        );
    }

    #[tokio::test]
    async fn unsub_is_a_session_command() {
        let db = Db::init_temp("unsub_cmd").await.unwrap();
        let frame = protocol::encode_unsub("did:ad:whatever");
        let mut agent = ForAgent::Public;
        let out = handle_frame_full(&frame, &db, &mut agent).await;
        assert!(out.frames.is_empty());
        assert_eq!(out.unsubscribe.as_deref(), Some("did:ad:whatever"));
    }
}

/// The causality guard on `SYNC_PUSH` (G4 in the 2026-12 test audit).
///
/// `/commit` refuses a Loro delta whose ops depend on ops the receiver never
/// got (`commit_with_pending_loro_deps_is_rejected` in `commit.rs`). The
/// `SYNC_PUSH` importer (`prepare_sync_entry`) calls `import_update`, which
/// drops Loro's pending status, and stores the merged snapshot. These tests
/// pin what a receiver must do with such a delta: not count it as imported
/// (the sender would believe it delivered), and not lose it once the missing
/// base arrives.
#[cfg(test)]
mod sync_push_pending_deps_tests {
    use super::*;
    use crate::agents::ForAgent;
    use crate::loro::AtomicLoroDoc;
    use crate::sync::protocol;
    use crate::values::Value;

    /// A folder on `db`, and the deltas of two edits to it made elsewhere:
    /// `base` (the description) and `orphan` (the name), where `orphan` was
    /// exported after `base` and so depends on it.
    struct Fixture {
        db: Db,
        agent: crate::agents::Agent,
        drive: String,
        subject: String,
        base: Vec<u8>,
        orphan: Vec<u8>,
    }

    async fn fixture(name: &str) -> Fixture {
        let db = Db::init_temp(name).await.unwrap();
        let (agent, drive) = db.setup("Alice").await.unwrap();
        let subject = db
            .create_resource(crate::urls::FOLDER, &drive, "Original", None)
            .await
            .unwrap();
        let key = crate::Subject::from_raw(&subject, db.get_base_domain().as_deref()).pure_id();
        let stored = db
            .kv
            .get(Tree::LoroSnapshots, key.as_bytes())
            .unwrap()
            .expect("a created resource has a snapshot");

        let device = AtomicLoroDoc::from_snapshot(&stored).unwrap();
        device.use_fresh_peer().unwrap();
        let synced = device.oplog_vv();
        device
            .set_property(
                crate::urls::DESCRIPTION,
                &Value::String("the edit that never arrived".into()),
            )
            .unwrap();
        device.commit_with_message("base");
        let base = device.export_updates_since(&synced);
        let after_base = device.oplog_vv();
        device
            .set_property(crate::urls::NAME, &Value::String("Renamed".into()))
            .unwrap();
        device.commit_with_message("orphan");
        let orphan = device.export_updates_since(&after_base);

        Fixture {
            db,
            agent,
            drive,
            subject,
            base,
            orphan,
        }
    }

    async fn push(f: &Fixture, bytes: &[u8]) -> usize {
        let frame = protocol::encode_sync_push(&f.drive, &[(f.subject.as_str(), bytes)], true);
        let decoded = protocol::decode_sync_push(&frame[1..]).unwrap();
        import_sync_push(&decoded, &f.db, &ForAgent::from(f.agent.clone()), false)
            .await
            .map(|(count, _)| count)
            .unwrap_or(0)
    }

    async fn stored(f: &Fixture, prop: &str) -> Option<String> {
        f.db.get_resource(&f.subject.as_str().into())
            .await
            .unwrap()
            .get(prop)
            .ok()
            .map(|v| v.to_string())
    }

    /// G4: a delta whose ops all park as pending changed nothing, so it is
    /// not reported as imported.
    #[tokio::test]
    async fn a_pushed_delta_with_missing_deps_is_not_counted_as_imported() {
        let f = fixture("push_pending_not_counted").await;
        let count = push(&f, &f.orphan).await;
        assert_eq!(
            stored(&f, crate::urls::NAME).await.as_deref(),
            Some("Original"),
            "nothing of a parked delta can be applied"
        );
        assert_eq!(
            count, 0,
            "a delta whose ops all parked as pending must not be reported as imported"
        );
    }

    /// Whatever the importer reports, the parked ops must not be lost: once
    /// the missing base arrives, both edits are there. The stored snapshot
    /// does not keep Loro's pending ops, so the delta is parked beside it.
    #[tokio::test]
    async fn a_pushed_delta_with_missing_deps_lands_once_its_base_arrives() {
        let f = fixture("push_pending_then_base").await;
        push(&f, &f.orphan).await;
        push(&f, &f.base).await;
        assert_eq!(
            stored(&f, crate::urls::DESCRIPTION).await.as_deref(),
            Some("the edit that never arrived")
        );
        assert_eq!(
            stored(&f, crate::urls::NAME).await.as_deref(),
            Some("Renamed"),
            "the delta that arrived first must not have been dropped"
        );
    }

    /// Control: the same two deltas in causal order import normally.
    #[tokio::test]
    async fn the_same_deltas_in_order_import_normally() {
        let f = fixture("push_in_order").await;
        assert_eq!(push(&f, &f.base).await, 1);
        assert_eq!(push(&f, &f.orphan).await, 1);
        assert_eq!(
            stored(&f, crate::urls::NAME).await.as_deref(),
            Some("Renamed")
        );
    }
}

/// Diverged version vectors (G3 in the 2026-12 test audit): two devices of
/// the same person each edit the SAME subject before they reconcile, so each
/// side is ahead of the other. `handle_sync_vv_reconcile` must push the
/// server's side and ask for the client's (`pull` + `pullFrom`), and after
/// that both stores hold both edits and agree on the drive hash.
#[cfg(test)]
mod diverged_reconcile_tests {
    use crate::agents::ForAgent;
    use crate::db::trees::Tree;
    use crate::loro::AtomicLoroDoc;
    use crate::sync::{engine, protocol};
    use crate::{Db, Storelike, Value};
    use std::collections::HashMap;

    fn snapshot_key(db: &Db, subject: &str) -> String {
        crate::Subject::from_raw(subject, db.get_base_domain().as_deref()).pure_id()
    }

    /// An edit made on this device: a delta from a fresh peer, applied the
    /// way a local write lands in the store.
    async fn edit(db: &Db, subject: &str, props: &[(&str, &str)]) {
        let stored = db
            .kv
            .get(Tree::LoroSnapshots, snapshot_key(db, subject).as_bytes())
            .unwrap()
            .expect("subject is stored");
        let doc = AtomicLoroDoc::from_snapshot(&stored).unwrap();
        doc.use_fresh_peer().unwrap();
        let before = doc.oplog_vv();
        for (prop, value) in props {
            doc.set_property(prop, &Value::String((*value).into()))
                .unwrap();
        }
        doc.commit_with_message("local edit");
        crate::sync::ws_apply::apply_state_update(db, subject, &doc.export_updates_since(&before))
            .await
            .unwrap();
    }

    async fn drive_vvs(db: &Db, drive: &str) -> HashMap<String, HashMap<String, i32>> {
        let subject = crate::Subject::from_raw(drive, db.get_base_domain().as_deref());
        let subjects = engine::collect_drive_subjects(db, &subject).await;
        engine::build_drive_vvs(db, &subjects)
    }

    /// One client-initiated reconcile, client `b` against server `a`, the
    /// way the WS and Iroh initiators run it: SYNC_VV, import the server's
    /// SYNC_PUSH, answer the SYNC_DIFF's `pull` with deltas since `pullFrom`.
    /// Returns (imported on b, imported on a).
    async fn reconcile(a: &Db, b: &Db, drive: &str, owner: &ForAgent) -> (usize, usize) {
        // The sparse `SYNC` (hash v2) that current clients send. The dense
        // v1 hash indexes counters by the sorted peer list and never names a
        // peer, so two devices that each edited a subject under a fresh peer
        // hash the same whenever those peers sort into the same place: the
        // server then answers SYNC_OK and the edits never cross. That made
        // this test pass or fail by the random peer ids.
        let vvs = drive_vvs(b, drive).await;
        let hash = engine::compute_drive_hash_v2(&vvs);
        let frames = engine::handle_sync_vv_reconcile(
            drive,
            &hash,
            2,
            || vvs,
            None,
            a,
            owner,
            engine::WireScheme::CANONICAL,
            false,
        )
        .await;
        let (mut into_b, mut into_a) = (0, 0);
        for frame in frames.iter().filter(|f| !f.is_empty()) {
            let payload = &frame[1..];
            if frame[0] == protocol::tag::SYNC_PUSH {
                let push = protocol::decode_sync_push(payload).unwrap();
                into_b += engine::import_sync_push(&push, b, &ForAgent::Sudo, false)
                    .await
                    .unwrap()
                    .0;
            } else if frame[0] == protocol::tag::SYNC_DIFF {
                let diff = protocol::decode_sync_diff(payload).unwrap();
                let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
                for subject in &diff.pull {
                    let stored =
                        b.kv.get(Tree::LoroSnapshots, snapshot_key(b, subject).as_bytes())
                            .unwrap()
                            .expect("b holds what a asks for");
                    let doc = AtomicLoroDoc::from_snapshot(&stored).unwrap();
                    let since = diff
                        .pull_from
                        .get(subject)
                        .map(AtomicLoroDoc::vv_from_map)
                        .unwrap_or_default();
                    entries.push((subject.clone(), doc.export_updates_since(&since)));
                }
                if entries.is_empty() {
                    continue;
                }
                let refs: Vec<(&str, &[u8])> = entries
                    .iter()
                    .map(|(s, bytes)| (s.as_str(), bytes.as_slice()))
                    .collect();
                let frame = protocol::encode_sync_push(&diff.drive, &refs, true);
                let push = protocol::decode_sync_push(&frame[1..]).unwrap();
                into_a += engine::import_sync_push(&push, a, owner, false)
                    .await
                    .expect("the owner's push is admitted")
                    .0;
            }
        }
        (into_b, into_a)
    }

    async fn props(db: &Db, subject: &str) -> (String, String, String) {
        let r = db.get_resource(&subject.into()).await.unwrap();
        let get = |p: &str| r.get(p).map(|v| v.to_string()).unwrap_or_default();
        (
            get(crate::urls::NAME),
            get(crate::urls::DESCRIPTION),
            get(crate::urls::SHORTNAME),
        )
    }

    #[tokio::test]
    async fn both_devices_edited_the_same_subject_and_reconcile_to_both_edits() {
        // Device A (the server here) with a private drive and a folder.
        let a = Db::init_temp("diverged_a").await.unwrap();
        let (agent, drive) = a.setup("Alice").await.unwrap();
        let folder = a
            .create_resource(crate::urls::FOLDER, &drive, "Shared", None)
            .await
            .unwrap();
        let owner = ForAgent::AgentSubject(agent.subject.clone());

        // Device B: the same identity, synced once.
        let b = Db::init_temp("diverged_b").await.unwrap();
        let same = crate::agents::Agent::from_secret(&agent.build_secret().unwrap()).unwrap();
        b.set_default_agent(same);
        b.set_active_drive(&drive).unwrap();
        let (pulled, _) = reconcile(&a, &b, &drive, &owner).await;
        assert!(pulled > 0, "the first reconcile copies the drive to b");
        assert_eq!(props(&b, &folder).await.0, "Shared");

        // Both edit the same folder while apart: one property each, and the
        // name on both sides.
        edit(
            &a,
            &folder,
            &[
                (crate::urls::DESCRIPTION, "from A"),
                (crate::urls::NAME, "A's name"),
            ],
        )
        .await;
        edit(
            &b,
            &folder,
            &[
                (crate::urls::SHORTNAME, "from-b"),
                (crate::urls::NAME, "B's name"),
            ],
        )
        .await;
        let key = snapshot_key(&a, &folder);
        let vv_a = drive_vvs(&a, &drive).await[&key].clone();
        let vv_b = drive_vvs(&b, &drive).await[&key].clone();
        assert!(
            vv_a.iter()
                .any(|(p, c)| vv_b.get(p).copied().unwrap_or(0) < *c)
                && vv_b
                    .iter()
                    .any(|(p, c)| vv_a.get(p).copied().unwrap_or(0) < *c),
            "the version vectors must have diverged, or this tests nothing: {vv_a:?} vs {vv_b:?}"
        );

        let (into_b, into_a) = reconcile(&a, &b, &drive, &owner).await;
        assert!(into_b >= 1, "the server pushes its side of the folder");
        assert!(into_a >= 1, "the server asks for, and gets, b's side");

        let on_a = props(&a, &folder).await;
        let on_b = props(&b, &folder).await;
        assert_eq!(on_a.1, "from A", "A's own edit stays on A");
        assert_eq!(on_a.2, "from-b", "B's edit reaches A");
        assert_eq!(on_b.1, "from A", "A's edit reaches B");
        assert_eq!(on_b.2, "from-b", "B's own edit stays on B");
        assert_eq!(
            on_a, on_b,
            "the concurrent name resolves the same way on both"
        );
        assert!(
            ["A's name", "B's name"].contains(&on_a.0.as_str()),
            "the name is one of the two edits, got {}",
            on_a.0
        );

        // Converged: the same drive hash, and a third reconcile moves nothing.
        assert_eq!(
            engine::compute_drive_hash(&drive_vvs(&a, &drive).await),
            engine::compute_drive_hash(&drive_vvs(&b, &drive).await),
            "after reconciling both sides hold the same versions"
        );
        assert_eq!(reconcile(&a, &b, &drive, &owner).await, (0, 0));
    }
}
