//! Push a drive to a *remote* Atomic Server, as a sync client.
//!
//! This is the server-side analogue of the browser's `resyncDrive`
//! (`browser/lib/src/websockets.ts`): it speaks the same WebSocket sync
//! handshake, but it runs inside a server that already holds the *complete*
//! drive. A browser can only ever push what its partial cache happens to hold,
//! which is why "back up my self-hosted drive somewhere else" cannot be done
//! from the browser alone.
//!
//! The mechanism is deliberately generic — any drive, any remote — and is only
//! ever invoked because a user asked for it. It carries no knowledge of who the
//! remote is; the caller supplies the target.
//!
//! Two identities are in play, and conflating them is the trap:
//!
//! - **`export_as`** — whose *read* rights bound what leaves this server. Only
//!   subjects this identity can read are exported. This is the user who asked.
//! - **`auth`** — whose *write* rights the remote will check when it imports
//!   ([`super::engine::import_sync_push`] runs `check_write` against the
//!   connection's agent). This must be an agent authorized on the drive at the
//!   remote — i.e. the drive owner.
//!
//! For the "back up my drive to a hosted node" flow both are the same person,
//! but this server does not have that person's private key. Hence
//! [`ReplicateAuth::PreSigned`]: the owner's browser mints the AUTH frame and
//! hands it over, so the key never leaves the browser.

use crate::{
    agents::{Agent, ForAgent},
    client::ws::{WsClient, WsMessage},
    db::Db,
    errors::{AtomicError, AtomicResult},
    sync::{engine, protocol},
    Storelike,
};
use tokio::sync::broadcast::{error::RecvError, Receiver};

/// How to authenticate to the remote server.
pub enum ReplicateAuth {
    /// Sign the AUTH frame with an agent whose key we hold (this server's own
    /// identity). Only lands data if *that* agent has write rights on the drive
    /// at the remote.
    Agent(Box<Agent>),
    /// Relay an AUTH frame signed elsewhere — by the drive owner's browser —
    /// so this server can push as the owner without ever holding their key.
    /// The frame is timestamp-bound (`AUTH_MAX_AGE_MS`), so it must be minted
    /// for this attempt. Its `requestedSubject` is a
    /// [`replication_subject`](crate::authentication::replication_subject)
    /// for this drive and the *remote's* origin: the remote refuses one for
    /// another origin, and any other frame than a push of that drive takes.
    PreSigned(Vec<u8>),
    /// Connect anonymously. Only useful for *reading*: a WebSocket remote
    /// refuses `SYNC_PUSH` before `AUTH` (`ERROR` code `AUTH_REQUIRED`), so an
    /// anonymous replication can verify that a public drive is already in
    /// sync, but can never land data.
    Anonymous,
}

/// What a replication attempt actually accomplished.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplicateOutcome {
    /// Resources whose state we sent.
    pub pushed: usize,
    /// Blobs the remote asked for and we served.
    pub blobs_served: usize,
    /// Whether the remote still asked for bytes of files at the end: this side
    /// does not have them either, or they did not land. A later exchange asks
    /// for them again. `in_sync` is about the resources, not about these.
    pub files_missing: bool,
    /// Resources taken from the remote. Always 0 for a push.
    pub pulled: usize,
    /// The remote's drive hash matched ours on a second probe — i.e. the data
    /// really landed. A refused import comes back as an `ERROR` frame
    /// (`SYNC_REJECTED`) and fails the attempt outright; the second probe
    /// guards against the subtler case where the remote accepted the push but
    /// kept less than we sent (per-subject drops, quota), so we re-ask rather
    /// than trust the per-chunk `SYNC_OK` ack.
    pub in_sync: bool,
    /// The remote lacks nothing of ours, though it may be ahead: `in_sync`, or
    /// a push after which it asks for nothing more and says what it has newer.
    /// It does not tell when it leaves one of our resources out because it
    /// keeps that in another drive.
    pub delivered: bool,
}

/// How long to wait for the remote to say anything before deciding it's done
/// talking. Blob transfers of large files are the slow case here.
const IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// The same while bytes of ours are under way: over a slow link the remote has
/// nothing to say until they are there.
const UPLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);
/// How long the remote gets to store the last blob it received, and to ask for
/// the next. Then we ask it what is still missing.
const STORE_TIME: std::time::Duration = std::time::Duration::from_secs(1);
/// How many times in a row the remote may ask for the same blobs again.
const SAME_BLOBS_LIMIT: usize = 3;
/// Ceiling on the whole exchange, so a chatty or malicious remote can't pin
/// this task open forever. A server lets a session for copying one drive last
/// as long.
pub const TOTAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30 * 60);

/// Push `drive` to the Atomic Server at `target_ws_url` (a `ws://` or `wss://`
/// URL, e.g. `wss://example.com/ws`).
///
/// Exports only what `export_as` may read, and authenticates to the remote per
/// `auth`. This is a **push**: state the remote sends back is not imported, so
/// a remote we dial can never write into us.
pub async fn replicate_drive_to_remote(
    store: &Db,
    drive: &str,
    target_ws_url: &str,
    export_as: &ForAgent,
    auth: ReplicateAuth,
) -> AtomicResult<ReplicateOutcome> {
    exchange_drive(store, drive, target_ws_url, export_as, auth, Way::Push).await
}

/// Merge our copy of `drive` with the one on the server that hosts it: push
/// like [`replicate_drive_to_remote`], and import what the server has and we
/// lack. The import has the rights of `agent`, and stays within the drive.
///
/// Deletes nothing on either side. The server is never told to remove anything,
/// and what it says it removed is not applied: a node can hold a deletion mark
/// for something nobody deleted.
pub async fn merge_drive_with_host(
    store: &Db,
    drive: &str,
    host_ws_url: &str,
    agent: Agent,
) -> AtomicResult<ReplicateOutcome> {
    let rights = ForAgent::AgentSubject(agent.subject.clone());
    let auth = ReplicateAuth::Agent(Box::new(agent));

    exchange_drive(store, drive, host_ws_url, &rights, auth, Way::Merge).await
}

/// Import what the server that hosts `drive` has and we lack, like
/// [`merge_drive_with_host`], and send it nothing of ours. For a copy that is
/// kept as a backup: making one must not change the drive.
pub async fn take_drive_from_host(
    store: &Db,
    drive: &str,
    host_ws_url: &str,
    agent: Agent,
) -> AtomicResult<ReplicateOutcome> {
    let rights = ForAgent::AgentSubject(agent.subject.clone());
    let auth = ReplicateAuth::Agent(Box::new(agent));

    exchange_drive(store, drive, host_ws_url, &rights, auth, Way::Take).await
}

/// Which way the resources of a drive go.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Way {
    Push,
    Take,
    Merge,
}

impl Way {
    fn takes(self) -> bool {
        self != Self::Push
    }

    fn sends(self) -> bool {
        self != Self::Take
    }
}

/// The bytes of files that the remote asked for.
#[derive(Default)]
struct Blobs {
    served: std::collections::HashSet<[u8; 32]>,
    /// It asked for a blob that is not here.
    lacking: bool,
    /// In the last round: whether it asked at all, whether we had some of it,
    /// and whether that was the first time.
    asked: bool,
    sent: bool,
    new: bool,
}

impl Blobs {
    /// Whether the remote still lacks bytes. One that `asks_again` says so in
    /// each round. An older one asks once, and then we only know what we could
    /// not give it.
    fn missing(&self, asks_again: bool) -> bool {
        if asks_again {
            self.asked
        } else {
            self.lacking
        }
    }
}

/// Whether the drive itself lets `agent` edit it. A node's own agent may do
/// everything on that node, which says nothing about the host.
pub async fn may_write(store: &Db, drive: &str, agent: &ForAgent) -> bool {
    let store = store.with_own_agent(None);
    match store.get_resource(&drive.into()).await {
        Ok(root) => crate::hierarchy::check_write(&store, &root, agent)
            .await
            .is_ok(),
        Err(_) => false,
    }
}

/// Only send items of the drive itself: `export_as` may read more than that.
async fn only_of_drive(store: &Db, drive: &str, mut asked: Vec<String>) -> Vec<String> {
    let of_drive = engine::collect_drive_subjects(store, &drive.into()).await;
    asked.retain(|subject| {
        of_drive.contains(&store.normalize_subject(&subject.as_str().into()).pure_id())
    });
    asked
}

async fn exchange_drive(
    store: &Db,
    drive: &str,
    target_ws_url: &str,
    export_as: &ForAgent,
    auth: ReplicateAuth,
    way: Way,
) -> AtomicResult<ReplicateOutcome> {
    let outcome = exchange(store, drive, target_ws_url, export_as, auth, way).await?;
    if way.sends() {
        super::outbox::retry_after_sync(store, drive).await;
    }
    Ok(outcome)
}

async fn exchange(
    store: &Db,
    drive: &str,
    target_ws_url: &str,
    export_as: &ForAgent,
    auth: ReplicateAuth,
    way: Way,
) -> AtomicResult<ReplicateOutcome> {
    let started = std::time::Instant::now();
    let client = WsClient::connect(target_ws_url).await?;

    match auth {
        ReplicateAuth::Agent(agent) => client.authenticate_from(store, &agent).await?,
        ReplicateAuth::PreSigned(frame) => {
            client.authenticate_with_frame_from(store, frame).await?
        }
        ReplicateAuth::Anonymous => {}
    }
    if way.sends() {
        client.send_logs_of_drive(store, drive).await?;
    }

    let mut rx = client.subscribe();
    let mut outcome = ReplicateOutcome {
        pushed: 0,
        blobs_served: 0,
        files_missing: false,
        pulled: 0,
        in_sync: false,
        delivered: false,
    };

    let mut blobs = Blobs::default();
    let asks_again = client
        .server_capabilities()
        .iter()
        .any(|c| c == protocol::CAP_MISSING_BLOBS);

    let sparse = client
        .server_capabilities()
        .iter()
        .any(|c| c == protocol::CAP_SPARSE_SYNC);

    // Round 1 — offer our version vector; the remote replies with what it wants.
    client
        .send_binary(build_sync_frame(store, drive, sparse).await)
        .await?;
    let sent = drive_exchange(
        &client,
        &mut rx,
        store,
        drive,
        export_as,
        way,
        &mut outcome,
        &mut blobs,
        started,
    )
    .await?;

    // Only after round 1 do we know which Trash the drive points at. Round 2
    // sends the move to the host, which only takes it from someone who may edit.
    let folded = if way == Way::Merge && may_write(store, drive, export_as).await {
        crate::trash::fold_duplicate_trash_folders(store, drive)
            .await
            .unwrap_or_else(|e| {
                tracing::warn!("Could not join the Trash folders of {drive}: {e}");
                0
            })
    } else {
        0
    };

    if sent == 0 && folded == 0 && !blobs.sent && (outcome.in_sync || way.takes()) {
        // We sent nothing that a second probe could verify.
        outcome.files_missing = blobs.missing(asks_again);
        return Ok(outcome);
    }

    // Round 2 — the honest verification. Re-offer our (unchanged) version
    // vector: if the push really landed, the remote's hash now matches ours and
    // it answers SYNC_OK. A SYNC_DIFF here means it kept less than we sent
    // (an outright refusal would already have surfaced as an ERROR frame).
    //
    // The remote also asks again for bytes of files it still lacks. As long as
    // that brings it something, look again: the last look says what is missing.
    let mut same_again = 0;
    loop {
        outcome.in_sync = false;
        outcome.delivered = false;
        client
            .send_binary(build_sync_frame(store, drive, sparse).await)
            .await?;
        drive_exchange(
            &client,
            &mut rx,
            store,
            drive,
            export_as,
            way,
            &mut outcome,
            &mut blobs,
            started,
        )
        .await?;

        outcome.files_missing = blobs.missing(asks_again);
        same_again = if blobs.new { 0 } else { same_again + 1 };
        if !blobs.sent || same_again == SAME_BLOBS_LIMIT {
            break;
        }
    }

    if outcome.delivered && !outcome.in_sync && outcome.pushed == 0 {
        // It also asks for nothing when we may not write there.
        outcome.delivered = takes_our_push(&client, &mut rx, drive).await?;
    }

    Ok(outcome)
}

fn same_drive(a: &str, b: &str) -> bool {
    crate::identifiers::canonicalize_scheme(a) == crate::identifiers::canonicalize_scheme(b)
}

/// Whether the remote accepts a push of `drive` from us, by sending an empty
/// one. A refusal is an error, as it is for any other push.
async fn takes_our_push(
    client: &WsClient,
    rx: &mut Receiver<WsMessage>,
    drive: &str,
) -> AtomicResult<bool> {
    client
        .send_binary(protocol::encode_sync_push(drive, &[], true))
        .await?;
    loop {
        match tokio::time::timeout(IDLE_TIMEOUT, rx.recv()).await {
            Ok(Ok(WsMessage::SyncOk { drive: d })) if same_drive(&d, drive) => return Ok(true),
            Ok(Ok(WsMessage::Error { message, .. })) => return Err(refused(drive, &message)),
            // What it has newer is still coming in, and we do not take it.
            Ok(Ok(_) | Err(RecvError::Lagged(_))) => {}
            Err(_) | Ok(Err(RecvError::Closed)) => return Ok(false),
        }
    }
}

fn refused(drive: &str, message: &str) -> AtomicError {
    AtomicError::from(format!("Remote refused to sync {drive}: {message}"))
}

/// Read replies until the acknowledged resource-only exchange is drained, or
/// the remote goes quiet. Returns how many resources we pushed in this round.
#[allow(clippy::too_many_arguments)]
async fn drive_exchange(
    client: &WsClient,
    rx: &mut Receiver<WsMessage>,
    store: &Db,
    drive: &str,
    export_as: &ForAgent,
    way: Way,
    outcome: &mut ReplicateOutcome,
    blobs: &mut Blobs,
    started: std::time::Instant,
) -> AtomicResult<usize> {
    let mut sent_this_round = 0;
    let mut pending_chunks = 0;
    let mut draining = false;
    // Blobs we sent that the remote did not get yet, by its keepalive echoes.
    let mut uploading = 0;
    (blobs.asked, blobs.sent, blobs.new) = (false, false, false);
    // The remote announced state that has not all arrived. Only when we take it.
    let mut incoming = false;
    let mut answered = false;
    let echoes_keepalive = client
        .server_capabilities()
        .iter()
        .any(|c| c == "keepalive");

    loop {
        if started.elapsed() > TOTAL_TIMEOUT {
            return Err(AtomicError::from(format!(
                "Replicating {drive} exceeded the time limit"
            )));
        }

        let exchanging = draining || incoming || pending_chunks > 0;
        let patience = if uploading > 0 {
            UPLOAD_TIMEOUT
        } else if answered && blobs.sent && !exchanging && echoes_keepalive {
            STORE_TIME
        } else {
            IDLE_TIMEOUT
        };
        let msg = match tokio::time::timeout(patience, rx.recv()).await {
            // It asked for more files than we could keep up with. Those it
            // still lacks come back in the next round.
            Ok(Err(RecvError::Lagged(_))) if blobs.asked && !incoming => {
                uploading = 0;
                continue;
            }
            // Quiet, or the socket closed: the remote has said all it will say.
            Err(_) | Ok(Err(_)) => break,
            Ok(Ok(msg)) => msg,
        };

        match msg {
            WsMessage::SyncOk { drive: d } if same_drive(&d, drive) => {
                answered = true;
                if sent_this_round == 0 {
                    outcome.in_sync = true;
                    outcome.delivered = true;
                    if !way.sends() || !echoes_keepalive {
                        break;
                    }
                    // Requests for files it still lacks come after this. One
                    // that hangs up now has said that it is level.
                    if client.send_keepalive().await.is_err() {
                        break;
                    }
                    draining = true;
                    continue;
                }
                // Each accepted chunk has its own ack. None proves matching
                // state: only the separate SYNC probe may set in_sync.
                if pending_chunks > 0 {
                    pending_chunks -= 1;
                    if pending_chunks == 0 && !incoming && echoes_keepalive {
                        // The server queues blob requests AFTER the chunk ack.
                        // Its WS keepalive echo drains those trailing frames;
                        // it is not a barrier for asynchronous blob writes.
                        client.send_keepalive().await?;
                        draining = true;
                    }
                }
            }
            WsMessage::Keepalive if draining || uploading > 0 => {
                // Echoes come in the order of our keepalives.
                if draining {
                    draining = false;
                    if !blobs.sent {
                        break;
                    }
                } else {
                    uploading -= 1;
                }
                // Blob writes have no completion ack. Leave the remote some
                // time to store them (the idle timeout for older peers without
                // the keepalive capability) rather than racing its storage.
            }
            WsMessage::SyncDiff {
                drive: d,
                pull,
                push,
                remove,
                remove_commits,
                ..
            } if same_drive(&d, drive) => {
                answered = true;
                incoming = way.takes() && !push.is_empty();
                // What it only marks as deleted, without a signed deletion,
                // may be something it lost.
                outcome.delivered = way == Way::Push
                    && pull.is_empty()
                    && !(push.is_empty() && remove.is_empty())
                    && remove.iter().all(|s| remove_commits.contains_key(s));
                if pull.is_empty() || !way.sends() {
                    if incoming {
                        continue;
                    }
                    break;
                }

                // No paired-replica relaxation here: this is the relayed
                // WebSocket path, where there is no dialled node identity to
                // stand in for the owner's pairing choice. Rights only.
                let pull = only_of_drive(store, drive, pull).await;
                let entries = engine::collect_readable_snapshots(store, export_as, &pull).await;

                if entries.is_empty() {
                    tracing::warn!(
                        "[replicate] remote asked for {} subjects of {drive} but none are readable by {export_as:?}",
                        pull.len()
                    );

                    if incoming {
                        continue;
                    }
                    break;
                }

                let refs: Vec<(&str, &[u8])> = entries
                    .iter()
                    .map(|(s, b)| (s.as_str(), b.as_slice()))
                    .collect();

                let chunks = protocol::encode_sync_push_chunks(drive, &refs);
                pending_chunks += chunks.len();
                for chunk in chunks {
                    client.send_binary(chunk).await?;
                }

                sent_this_round += entries.len();
                outcome.pushed += entries.len();
                tracing::info!("[replicate] pushed {} resources of {drive}", entries.len());
            }
            WsMessage::BlobRequest { hash } if way.sends() => {
                blobs.asked = true;
                // The remote has a resource referencing a blob it lacks.
                // Blobs are only ever served on request — it will not accept an
                // unsolicited one.
                match store.get_blob(&hash).await {
                    Ok(Some(bytes)) => {
                        client
                            .send_binary(protocol::encode_blob_response(&hash, &bytes))
                            .await?;
                        if echoes_keepalive {
                            client.send_keepalive().await?;
                            uploading += 1;
                        }
                        blobs.sent = true;
                        blobs.new |= blobs.served.insert(hash);
                        outcome.blobs_served = blobs.served.len();
                    }
                    _ => {
                        blobs.lacking = true;
                        tracing::warn!("[replicate] remote asked for a blob we don't have");
                    }
                }
            }
            WsMessage::SyncPush {
                drive: d,
                entries,
                last,
                ..
            } if incoming && same_drive(&d, drive) => {
                let push = protocol::DecodedSyncPush {
                    drive: drive.to_string(),
                    entries: entries
                        .into_iter()
                        .map(|(subject, loro_bytes)| protocol::SyncPushEntry {
                            subject,
                            loro_bytes,
                        })
                        .collect(),
                    envelopes: Vec::new(),
                    last,
                };
                // Files are fetched when somebody opens them, not here.
                let (count, _missing_blobs) =
                    engine::import_sync_push(&push, store, export_as, false)
                        .await
                        .map_err(|e| format!("Could not take changes to {drive}: {e}"))?;
                outcome.pulled += count;

                if last {
                    incoming = false;
                    if sent_this_round == 0 {
                        break;
                    }
                    if pending_chunks == 0 && echoes_keepalive {
                        client.send_keepalive().await?;
                        draining = true;
                    }
                }
            }
            WsMessage::AgentLog { payload } if way.takes() => {
                client.take_agent_log(store, &payload).await;
            }
            WsMessage::DriveSchema { schema } if way.takes() => {
                store.cache_property_schema(&schema.properties)?;
            }
            // We are a pusher: whatever the remote offers us, we don't import.
            // Dialing a remote never gave it the right to write into us.
            WsMessage::SyncPush { .. } => {}
            WsMessage::Error { message, .. } => {
                return Err(refused(drive, &message));
            }
            _ => {}
        }
    }

    if incoming {
        return Err(format!("{drive}: the server stopped before it sent everything").into());
    }
    if way == Way::Take && !answered {
        return Err(format!("{drive}: the server did not answer").into());
    }

    Ok(sent_this_round)
}

/// Our version vector for the whole drive, as `SYNC` expects it. `sparse` when
/// the remote reads that: hash version 1, which the dense shape carries, names
/// no Loro peers, so two edits made apart can hash the same and never travel.
async fn build_sync_frame(store: &Db, drive: &str, sparse: bool) -> Vec<u8> {
    let drive_subject = crate::Subject::from_raw(drive, store.get_base_domain().as_deref());
    let subjects = engine::collect_drive_subjects(store, &drive_subject).await;
    let vvs = engine::build_drive_vvs(store, &subjects);

    if sparse {
        let hash = engine::compute_drive_hash_v2(&vvs);
        return protocol::encode_sync_sparse(drive, &hash, &vvs);
    }

    engine::encode_dense_sync(drive, &vvs, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::{SinkExt, StreamExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::{accept_async, tungstenite::Message, WebSocketStream};

    type Peer = WebSocketStream<TcpStream>;

    async fn receive(peer: &mut Peer, tag: u8) -> Vec<u8> {
        let frame = peer.next().await.unwrap().unwrap().into_data().to_vec();
        assert_eq!(frame.first(), Some(&tag), "unexpected frame: {frame:?}");
        frame
    }

    async fn send(peer: &mut Peer, frame: Vec<u8>) {
        peer.send(Message::Binary(frame.into())).await.unwrap();
    }

    async fn source() -> (Db, String) {
        let db = Db::init_redb(Some("https://localhost".into()))
            .await
            .unwrap();
        let (_, drive) = db.setup("Replication test").await.unwrap();
        (db, drive)
    }

    async fn accept_peer(listener: TcpListener, caps: &[&str]) -> Peer {
        let mut peer = accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        // This scripted peer tests exchange ordering, not AUTH verification.
        receive(&mut peer, protocol::tag::HELLO).await;
        receive(&mut peer, protocol::tag::AUTH).await;
        send(&mut peer, protocol::encode_auth_ok_with_caps(caps)).await;
        receive(&mut peer, protocol::tag::SYNC).await;
        peer
    }

    fn request(drive: &str, count: usize) -> Vec<u8> {
        protocol::encode_sync_diff(
            drive,
            &vec![drive.to_owned(); count],
            &[],
            &[],
            &Default::default(),
            &Default::default(),
        )
    }

    async fn with_peer<F, Fut>(
        caps: &'static [&'static str],
        script: F,
    ) -> AtomicResult<ReplicateOutcome>
    where
        F: FnOnce(Peer, String) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send,
    {
        let (db, drive) = source().await;
        db.put_blob(blake3::hash(b"attachment").as_bytes(), b"attachment")
            .await
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let remote_drive = drive.clone();
        let peer = tokio::spawn(async move {
            let peer = accept_peer(listener, caps).await;
            script(peer, remote_drive).await;
        });
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            replicate_drive_to_remote(
                &db,
                &drive,
                &url,
                &ForAgent::Sudo,
                ReplicateAuth::PreSigned(vec![protocol::tag::AUTH]),
            ),
        )
        .await
        .expect("replication waited for the 30-second idle timeout");
        peer.await.unwrap();
        outcome
    }

    async fn drain(peer: &mut Peer) {
        receive(peer, protocol::tag::KEEPALIVE).await;
        send(peer, protocol::encode_keepalive()).await;
    }

    async fn assert_waiting(peer: &mut Peer) {
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(150), peer.next())
                .await
                .is_err(),
            "client advanced before the exchange was complete"
        );
    }

    #[tokio::test]
    async fn acknowledged_push_is_verified_without_waiting_for_idle() {
        let outcome = with_peer(&["keepalive"], |mut peer, drive| async move {
            send(&mut peer, request(&drive, 1)).await;
            receive(&mut peer, protocol::tag::SYNC_PUSH).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
            drain(&mut peer).await;
            receive(&mut peer, protocol::tag::SYNC).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
        })
        .await
        .unwrap();
        assert_eq!(outcome.pushed, 1);
        assert!(outcome.in_sync);
    }

    #[tokio::test]
    async fn names_the_loro_peers_to_a_server_that_reads_them() {
        let (db, drive) = source().await;
        let decode = |frame: Vec<u8>| protocol::decode_sync(&frame[1..]).unwrap();

        let sparse = decode(build_sync_frame(&db, &drive, true).await);
        assert_eq!(sparse.hash_version, 2);
        assert!(sparse.vvs.is_some_and(|vvs| !vvs.is_empty()));

        let dense = decode(build_sync_frame(&db, &drive, false).await);
        assert_eq!(dense.hash_version, 1);
        assert!(dense.vvs.is_none() && !dense.peers.is_empty());
    }

    /// Two drives of the same person in one store.
    #[tokio::test]
    async fn only_sends_items_of_the_drive_itself() {
        let (db, drive) = source().await;
        let folder = "https://atomicdata.dev/classes/Folder";
        let inside = db
            .create_resource(folder, &drive, "Inside", None)
            .await
            .unwrap();
        let (_, other_drive) = db.setup("Other drive").await.unwrap();
        let elsewhere = db
            .create_resource(folder, &other_drive, "Elsewhere", None)
            .await
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let asked = vec![other_drive, elsewhere, inside.clone()];
        let remote_drive = drive.clone();
        let peer = tokio::spawn(async move {
            let mut peer = accept_peer(listener, &["keepalive"]).await;
            let diff = protocol::encode_sync_diff(
                &remote_drive,
                &asked,
                &[],
                &[],
                &Default::default(),
                &Default::default(),
            );
            send(&mut peer, diff).await;
            let push = receive(&mut peer, protocol::tag::SYNC_PUSH).await;
            send(&mut peer, protocol::encode_sync_ok(&remote_drive)).await;
            drain(&mut peer).await;
            receive(&mut peer, protocol::tag::SYNC).await;
            send(&mut peer, protocol::encode_sync_ok(&remote_drive)).await;
            protocol::decode_sync_push(&push[1..])
                .unwrap()
                .entries
                .into_iter()
                .map(|entry| entry.subject)
                .collect::<Vec<_>>()
        });
        let outcome = replicate_drive_to_remote(
            &db,
            &drive,
            &url,
            &ForAgent::Sudo,
            ReplicateAuth::PreSigned(vec![protocol::tag::AUTH]),
        )
        .await
        .unwrap();
        assert_eq!(peer.await.unwrap(), vec![inside]);
        assert_eq!(outcome.pushed, 1);
    }

    /// The exchange may have brought the parent an edit was parked for.
    #[tokio::test]
    async fn a_finished_push_lets_an_edit_parked_for_its_parent_go_again() {
        let (db, drive) = source().await;
        let node = crate::runtime::AtomicNode::from_db(db.clone());
        let subject: crate::Subject = drive.as_str().into();
        let mut root = db.get_resource(&subject).await.unwrap();
        let name = crate::Value::String("Renamed".into());
        root.set_unsafe(crate::urls::NAME.into(), name).unwrap();
        node.save_locally(&mut root).await.unwrap();
        node.outbox().park_for_missing_parent(&drive);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let remote_drive = drive.clone();
        let peer = tokio::spawn(async move {
            let mut peer = accept_peer(listener, &["keepalive"]).await;
            send(&mut peer, protocol::encode_sync_ok(&remote_drive)).await;
        });
        let auth = ReplicateAuth::PreSigned(vec![protocol::tag::AUTH]);
        replicate_drive_to_remote(&db, &drive, &url, &ForAgent::Sudo, auth)
            .await
            .unwrap();
        peer.await.unwrap();
        assert!(node.outbox().has_pending(&drive));
        assert!(!node.outbox().is_parked(&drive));
    }

    #[tokio::test]
    async fn waits_for_every_chunk_ack_and_ignores_other_drives() {
        let outcome = with_peer(&["keepalive"], |mut peer, drive| async move {
            // Repeating one readable snapshot exercises the real chunk encoder
            // without creating 101 unrelated resources in the test fixture.
            send(
                &mut peer,
                request(&drive, protocol::SYNC_PUSH_MAX_ENTRIES + 1),
            )
            .await;
            let first = receive(&mut peer, protocol::tag::SYNC_PUSH).await;
            assert!(!protocol::decode_sync_push(&first[1..]).unwrap().last);
            let last = receive(&mut peer, protocol::tag::SYNC_PUSH).await;
            assert!(protocol::decode_sync_push(&last[1..]).unwrap().last);
            send(&mut peer, protocol::encode_sync_ok("did:ad:another-drive")).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
            assert_waiting(&mut peer).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
            drain(&mut peer).await;
            receive(&mut peer, protocol::tag::SYNC).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
        })
        .await
        .unwrap();
        assert_eq!(outcome.pushed, protocol::SYNC_PUSH_MAX_ENTRIES + 1);
        assert!(outcome.in_sync);
    }

    #[tokio::test]
    async fn chunk_ack_does_not_prove_the_final_hash_matches() {
        let outcome = with_peer(&["keepalive"], |mut peer, drive| async move {
            send(&mut peer, request(&drive, 1)).await;
            receive(&mut peer, protocol::tag::SYNC_PUSH).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
            drain(&mut peer).await;
            receive(&mut peer, protocol::tag::SYNC).await;
            // The remote still differs, even though it acknowledged the push.
            send(
                &mut peer,
                protocol::encode_sync_diff(
                    &drive,
                    &[],
                    std::slice::from_ref(&drive),
                    &[],
                    &Default::default(),
                    &Default::default(),
                ),
            )
            .await;
        })
        .await
        .unwrap();
        assert_eq!(outcome.pushed, 1);
        assert!(!outcome.in_sync && outcome.delivered);
    }

    /// The remote answers each SYNC with a diff that asks for nothing.
    async fn asks_for_nothing(
        push: bool,
        remove: bool,
        answer: Option<fn(&str) -> Vec<u8>>,
    ) -> AtomicResult<ReplicateOutcome> {
        with_peer(&["keepalive"], move |mut peer, drive| async move {
            let list = |named: bool| if named { vec![drive.clone()] } else { vec![] };
            let diff = protocol::encode_sync_diff(
                &drive,
                &[],
                &list(push),
                &list(remove),
                &Default::default(),
                &Default::default(),
            );
            send(&mut peer, diff.clone()).await;
            receive(&mut peer, protocol::tag::SYNC).await;
            send(&mut peer, diff).await;
            if let Some(answer) = answer {
                receive(&mut peer, protocol::tag::SYNC_PUSH).await;
                send(&mut peer, answer(&drive)).await;
            }
        })
        .await
    }

    #[tokio::test]
    async fn a_remote_that_asks_for_nothing_has_it_only_if_it_would_take_a_push() {
        let ahead = asks_for_nothing(true, false, Some(protocol::encode_sync_ok))
            .await
            .unwrap();
        assert!(ahead.delivered && !ahead.in_sync && ahead.pushed == 0);

        let refusal: fn(&str) -> Vec<u8> = |_| {
            let code = protocol::error_code::SYNC_REJECTED;
            protocol::encode_error(0, code, "no write right")
        };
        let error = asks_for_nothing(true, false, Some(refusal))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("no write right"), "{error}");

        // Hashes that differ for no stated reason, and a deletion that nobody
        // signed.
        for (push, remove) in [(false, false), (true, true), (false, true)] {
            let outcome = asks_for_nothing(push, remove, None).await.unwrap();
            assert!(!outcome.delivered, "push {push}, remove {remove}");
        }
    }

    #[tokio::test]
    async fn trailing_blob_request_keeps_the_storage_grace_period() {
        let error = with_peer(&["keepalive"], |mut peer, drive| async move {
            send(&mut peer, request(&drive, 1)).await;
            receive(&mut peer, protocol::tag::SYNC_PUSH).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
            receive(&mut peer, protocol::tag::KEEPALIVE).await;
            let hash = *blake3::hash(b"attachment").as_bytes();
            // The engine sends blob requests after the corresponding ack.
            send(&mut peer, protocol::encode_blob_request(&hash)).await;
            send(&mut peer, protocol::encode_keepalive()).await;
            let frame = receive(&mut peer, protocol::tag::BLOB_RESPONSE).await;
            let response = protocol::decode_blob_response(&frame[1..]).unwrap();
            assert_eq!(response.hash, hash);
            assert_eq!(response.bytes, b"attachment");
            // Asks whether the bytes are there yet.
            receive(&mut peer, protocol::tag::KEEPALIVE).await;
            assert_waiting(&mut peer).await;
            // Asynchronous remote storage failure must still reach the caller.
            send(
                &mut peer,
                protocol::encode_error(0, protocol::error_code::UNKNOWN, "Blob storage failed"),
            )
            .await;
        })
        .await
        .unwrap_err();
        assert!(error.to_string().contains("Blob storage failed"));
    }

    /// An older server asks for the whole of a file in chunks, which is not
    /// here, and does not ask again when it is level.
    #[tokio::test]
    async fn a_blob_an_older_server_did_not_get_is_reported() {
        let outcome = with_peer(&["keepalive"], |mut peer, drive| async move {
            send(&mut peer, request(&drive, 1)).await;
            receive(&mut peer, protocol::tag::SYNC_PUSH).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
            receive(&mut peer, protocol::tag::KEEPALIVE).await;
            send(&mut peer, protocol::encode_blob_request(&[7; 32])).await;
            send(&mut peer, protocol::encode_keepalive()).await;
            receive(&mut peer, protocol::tag::SYNC).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
            drain(&mut peer).await;
        })
        .await
        .unwrap();
        assert!(outcome.in_sync && outcome.files_missing);
    }

    #[tokio::test]
    async fn older_peer_without_keepalive_keeps_the_idle_fallback() {
        let error = with_peer(&[], |mut peer, drive| async move {
            send(&mut peer, request(&drive, 1)).await;
            receive(&mut peer, protocol::tag::SYNC_PUSH).await;
            send(&mut peer, protocol::encode_sync_ok(&drive)).await;
            assert_waiting(&mut peer).await;
            send(
                &mut peer,
                protocol::encode_error(0, protocol::error_code::SYNC_REJECTED, "Import refused"),
            )
            .await;
        })
        .await
        .unwrap_err();
        assert!(error.to_string().contains("Import refused"));
    }
}
