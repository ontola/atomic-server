//! The durable outbox: local writes that have not reached a hub yet.
//!
//! Port of the browser's `local-outbox.ts` (`planning/unified-sync.md`
//! "Outbox modernization" item 6, `planning/serverless-p2p.md` P2) so a
//! Rust binding gets the same guarantees the web app has: an edit made
//! offline survives an app kill, is signed once per subject when a
//! connection exists, backs off on failure and is parked, still visible,
//! when the hub says it can never succeed by retrying.
//!
//! Sign-at-drain shape: the outbox tracks **dirty subjects**, not signed
//! commits. A local commit marks its subject dirty and records the Loro
//! version the hub is known to hold (`base_version`); the drain exports
//! everything since that version from the stored snapshot, signs ONE commit
//! per subject per pass and sends it as a `COMMIT` frame. Two things are
//! stored verbatim instead of re-derived: a genesis envelope (its signature
//! is the subject, so it cannot be re-signed) and a destroy envelope.
//!
//! Entries live in [`Tree::Outbox`] under the signing agent, so a second
//! identity on the same device never drains the first one's writes. An outbox
//! is the queue of one signer: the device's default agent ([`Outbox::new`]) or
//! an app's own agent ([`Outbox::for_signer`]), which signs its commits at
//! drain time. [`Outbox::drain_all`] drains the default agent's queue and then
//! every app agent's.

use crate::agents::Agent;
use crate::commit::{CommitBuilder, CommitResponse};
use crate::db::trees::{Method, Operation, Tree};
use crate::errors::AtomicResult;
use crate::loro::AtomicLoroDoc;
use crate::sync::protocol::error_code;
use crate::{Db, Storelike};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Consecutive failures a blocking-classified refusal must reach before the
/// entry is parked. A `401` under sign-at-drain is often transient: a child
/// races ahead of its parent's genesis ack. The backoff sums to well over a
/// minute by the eighth attempt, past any ordering race.
pub const BLOCK_AFTER_FAILURES: u32 = 8;

const BACKOFF_BASE_MS: i64 = 1_000;
const BACKOFF_MAX_MS: i64 = 30_000;

/// Exponential backoff before a failed entry is attempted again: 1s, 2s, 4s
/// … capped at 30s. Zero for an entry that never failed.
pub fn backoff_ms(failures: u32) -> i64 {
    if failures == 0 {
        return 0;
    }
    let shift = (failures - 1).min(20);
    (BACKOFF_BASE_MS << shift).min(BACKOFF_MAX_MS)
}

/// One dirty subject.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboxEntry {
    /// The subject's pure id.
    pub subject: String,
    /// When the subject first went dirty since its last successful drain.
    pub enqueued_at: i64,
    /// Bumped on every [`Outbox::mark_dirty`], so a drain can tell whether a
    /// subject was edited again while its commit was in flight.
    #[serde(default)]
    pub generation: u64,
    /// Signature of the latest queued local write. A row recreated after a
    /// drain or explicit clear can start again at the same generation.
    #[serde(default)]
    pub revision: Option<String>,
    /// Encoded Loro `VersionVector` of the last state the hub holds. The
    /// drain exports everything after it. `None` sends the whole snapshot.
    #[serde(default)]
    pub base_version: Option<Vec<u8>>,
    /// A pre-signed commit sent verbatim before any delta: the genesis of a
    /// new resource, or a destroy. Cleared once acknowledged.
    #[serde(default)]
    pub envelope_json: Option<String>,
    /// The envelope is a destroy: nothing follows it and the entry is
    /// removed once it is acknowledged.
    #[serde(default)]
    pub destroy: bool,
    /// Consecutive failed attempts; drives [`backoff_ms`]. Reset on success
    /// and on a fresh local edit.
    #[serde(default)]
    pub failures: u32,
    #[serde(default)]
    pub last_attempt_at: Option<i64>,
    #[serde(default)]
    pub last_error: Option<String>,
    /// Parked after a refusal retrying cannot fix. Stays visible; skipped by
    /// the drain until a fresh local edit re-arms it.
    #[serde(default)]
    pub blocked: bool,
}

/// Why a hub refused a commit, as the `ERROR` frame carries it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitRefused {
    /// One of [`error_code`], or `UNKNOWN` when the hub did not classify. The
    /// drain decides on this alone, never on the message.
    pub code: u16,
    pub message: String,
}

impl CommitRefused {
    /// The write can never succeed: drop it.
    pub fn is_terminal(&self) -> bool {
        matches!(
            self.code,
            error_code::GENESIS_COLLISION
                | error_code::MISSING_REQUIRED_PROPERTY
                | error_code::IMMUTABLE_COMMIT
                | error_code::GENESIS_BEFORE_DESTROY
        )
    }

    /// Retrying cannot help but the write is not necessarily lost: park it.
    pub fn is_blocking(&self) -> bool {
        matches!(
            self.code,
            error_code::UNAUTHORIZED_WRITE
                | error_code::MISSING_CLASS
                | error_code::SYNC_REJECTED
                | error_code::MISSING_PARENT
                | error_code::INVALID_SIGNATURE
                | error_code::CAUSALITY_CONFLICT
        )
    }
}

impl std::fmt::Display for CommitRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "COMMIT refused (code {}): {}", self.code, self.message)
    }
}

/// Where a drain sends its commits: anything that can deliver one `COMMIT`
/// frame and report the matching `COMMIT_OK` or `ERROR`. The WebSocket
/// client implements it; tests use the in-process [`ChannelTransport`].
///
/// [`ChannelTransport`]: crate::sync::transport::ChannelTransport
pub trait CommitTransport: Send {
    /// Deliver `commit_json` under `request_id`; `Ok` carries the commit id
    /// the hub stored it under.
    fn post_commit(
        &mut self,
        request_id: u16,
        commit_json: &str,
    ) -> impl std::future::Future<Output = Result<String, CommitRefused>> + Send;
}

/// What one drain pass did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DrainReport {
    /// Commits the hub acknowledged (a genesis and its delta count twice).
    pub sent: usize,
    /// Entries left dirty for a later pass (transient failure or backoff).
    pub deferred: usize,
    /// Entries parked this pass.
    pub blocked: usize,
    /// Entries dropped this pass because the hub said they can never apply.
    pub dropped: usize,
    /// Entries still in the outbox after the pass, blocked ones included.
    pub remaining: usize,
}

/// Handle on the outbox of one signer: the store's default agent, or an app's
/// agent ([`Outbox::for_signer`]).
#[derive(Clone)]
pub struct Outbox {
    db: Db,
    /// `None` is the store's default agent, looked up on every use (it can
    /// change while the outbox lives).
    signer: Option<Agent>,
}

impl Outbox {
    pub fn new(db: Db) -> Self {
        Self { db, signer: None }
    }

    /// The outbox of `agent`, which signs the commits of its drain. The agent
    /// needs its private key. `Outbox::new` is the default agent's.
    pub fn for_signer(db: Db, agent: Agent) -> Self {
        Self {
            db,
            signer: Some(agent),
        }
    }

    /// Whoever signs for this outbox.
    fn signer(&self) -> AtomicResult<Agent> {
        match &self.signer {
            Some(agent) => Ok(agent.clone()),
            None => self.db.get_default_agent(),
        }
    }

    /// The outboxes of every signer on this device: the default agent's, then
    /// one for each app agent that has a key (revoked ones are skipped), once
    /// per agent.
    pub fn all_signers(db: &Db) -> Vec<Outbox> {
        let mut outboxes = vec![Outbox::new(db.clone())];
        let mut seen: HashSet<String> = HashSet::new();
        if let Ok(default) = db.get_default_agent() {
            seen.insert(default.subject.pure_id());
        }
        for agent in db.app_agent_keys() {
            if seen.insert(agent.subject.pure_id()) {
                outboxes.push(Outbox::for_signer(db.clone(), agent));
            }
        }
        outboxes
    }

    /// Whether any signer on this device has a queued entry.
    pub fn any_pending(db: &Db) -> bool {
        Self::all_signers(db)
            .iter()
            .any(|outbox| outbox.entries().is_ok_and(|e| !e.is_empty()))
    }

    /// Drain the default agent's outbox and then each app agent's over the
    /// same transport. The reports are added up. `Err` only for a store or
    /// transport failure, which stops the pass.
    pub async fn drain_all<T: CommitTransport>(
        db: &Db,
        transport: &mut T,
    ) -> AtomicResult<DrainReport> {
        let mut total = DrainReport::default();
        for outbox in Self::all_signers(db) {
            // An app agent's queue is only drained when it has entries; the
            // default agent's pass always runs (as `drain` always did).
            if outbox.signer.is_some() && outbox.entries()?.is_empty() {
                continue;
            }
            let report = outbox.drain(transport).await?;
            total.sent += report.sent;
            total.deferred += report.deferred;
            total.blocked += report.blocked;
            total.dropped += report.dropped;
            total.remaining += report.remaining;
        }
        Ok(total)
    }

    fn agent_prefix(&self) -> AtomicResult<Vec<u8>> {
        let agent = self.signer()?;
        Ok(agent_prefix(&agent.subject.pure_id()))
    }

    fn key(&self, subject: &str) -> AtomicResult<Vec<u8>> {
        let mut key = self.agent_prefix()?;
        key.extend_from_slice(pure(subject).as_bytes());
        Ok(key)
    }

    fn get(&self, subject: &str) -> AtomicResult<Option<OutboxEntry>> {
        let key = self.key(subject)?;
        Ok(self
            .db
            .kv
            .get(Tree::Outbox, &key)?
            .and_then(|bytes| serde_json::from_slice(&bytes).ok()))
    }

    fn put(&self, entry: &OutboxEntry) -> AtomicResult<()> {
        let key = self.key(&entry.subject)?;
        let value = serde_json::to_vec(entry)?;
        self.db.kv.apply_batch(&[Operation {
            tree: Tree::Outbox,
            method: Method::Insert,
            key,
            val: Some(value),
        }])
    }

    /// Queue keys retain the signed subject. Local HTTP URLs and internal
    /// paths address the same snapshot and must take the same write guard.
    fn stored_subject(&self, subject: &str) -> String {
        self.db.normalize_subject(&subject.into()).pure_id()
    }

    /// Forget a subject's entry, acknowledged or not. Retry if a local write
    /// or drain is currently changing the row.
    pub fn clear(&self, subject: &str) -> AtomicResult<()> {
        let subject = pure(subject);
        let _guard = self
            .db
            .subject_locks
            .try_lock(&self.stored_subject(&subject))
            .ok_or_else(|| {
                crate::AtomicError::from(
                    "Subject is being updated. Retry clearing the outbox entry.",
                )
                .with_code(error_code::BUSY)
            })?;
        self.clear_locked(&subject)
    }

    fn clear_locked(&self, subject: &str) -> AtomicResult<()> {
        let key = self.key(subject)?;
        self.db.kv.apply_batch(&[Operation {
            tree: Tree::Outbox,
            method: Method::Delete,
            key,
            val: None,
        }])
    }

    /// Every entry of the default agent, oldest first.
    pub fn entries(&self) -> AtomicResult<Vec<OutboxEntry>> {
        let prefix = self.agent_prefix()?;
        let mut entries: Vec<OutboxEntry> = self
            .db
            .kv
            .scan_prefix(Tree::Outbox, &prefix)
            .filter_map(|row| row.ok())
            .filter_map(|(_, v)| serde_json::from_slice(&v).ok())
            .collect();
        entries.sort_by_key(|e| e.enqueued_at);
        Ok(entries)
    }

    /// Subjects with an entry, blocked ones included. A bulk reconcile must
    /// not push these: the drain is their only writer.
    pub fn pending_subjects(&self) -> AtomicResult<HashSet<String>> {
        Ok(self.entries()?.into_iter().map(|e| e.subject).collect())
    }

    pub fn has_pending(&self, subject: &str) -> bool {
        self.get(subject).ok().flatten().is_some()
    }

    /// Record a commit this device just applied locally, signed by this
    /// outbox's signer (the default agent unless made by
    /// [`Outbox::for_signer`]). Commits by anyone else (a peer's, a hub's, or
    /// another signer's) are ignored: they are not this queue's to deliver.
    ///
    /// A genesis or destroy keeps its signed envelope to send verbatim; any
    /// other commit only moves the dirty bit, and the drain re-exports the
    /// accumulated delta. A fresh edit re-arms a blocked entry.
    pub async fn mark_dirty(&self, response: &CommitResponse) -> AtomicResult<bool> {
        let commit = &response.commit;
        let storage_subject = self.db.normalize_subject(&commit.subject).pure_id();
        let _guard = self.db.subject_locks.lock(&storage_subject).await;
        let wire_json = crate::client::commit_to_wire_json(commit, &self.db);
        let Some(op) = self.dirty_operation(commit, wire_json).await? else {
            return Ok(false);
        };
        self.db.kv.apply_batch(&[op])?;
        Ok(true)
    }

    /// The caller holds the pure subject's lock until the batch lands.
    pub(crate) async fn dirty_operation(
        &self,
        commit: &crate::Commit,
        wire_json: impl std::future::Future<Output = AtomicResult<String>>,
    ) -> AtomicResult<Option<Operation>> {
        let agent = self.signer()?;
        if commit.signer.pure_id() != agent.subject.pure_id() || commit.signature.is_none() {
            return Ok(None);
        }
        let subject = commit.subject.pure_id();
        let now = crate::utils::now();
        let is_genesis = commit.is_genesis == Some(true);
        let is_destroy = commit.destroy == Some(true);

        let mut key = agent_prefix(&agent.subject.pure_id());
        key.extend_from_slice(subject.as_bytes());
        let current = self
            .db
            .kv
            .get(Tree::Outbox, &key)?
            .map(|bytes| serde_json::from_slice::<OutboxEntry>(&bytes))
            .transpose()?;
        let mut entry = current.unwrap_or_else(|| OutboxEntry {
            subject: subject.clone(),
            enqueued_at: now,
            generation: 0,
            revision: None,
            // The hub holds everything before this commit's ops.
            base_version: commit
                .loro_update
                .as_deref()
                .and_then(|u| AtomicLoroDoc::update_range(u).ok())
                .map(|(start, _)| start.encode()),
            envelope_json: None,
            destroy: false,
            failures: 0,
            last_attempt_at: None,
            last_error: None,
            blocked: false,
        });

        if is_genesis || is_destroy {
            entry.envelope_json = Some(wire_json.await?);
            entry.destroy = is_destroy;
            if is_genesis {
                // The genesis envelope carries its own ops; the delta the
                // drain signs afterwards starts where they end.
                entry.base_version = commit
                    .loro_update
                    .as_deref()
                    .and_then(|u| AtomicLoroDoc::update_range(u).ok())
                    .map(|(_, end)| end.encode());
            }
        }

        entry.generation = entry.generation.wrapping_add(1);
        entry.revision = commit.signature.clone();
        entry.blocked = false;
        entry.failures = 0;
        entry.last_error = None;
        Ok(Some(Operation {
            tree: Tree::Outbox,
            method: Method::Insert,
            key,
            val: Some(serde_json::to_vec(&entry)?),
        }))
    }

    /// Ordering tier: agents first (a child's rights walk needs its signer),
    /// then drive roots, then everything else by depth, so a child's genesis
    /// never reaches the hub before its parent's.
    async fn tier(&self, subject: &str) -> (u8, u32) {
        if crate::identifiers::is_agent_id(subject) {
            return (0, 0);
        }
        let mut depth = 0u32;
        let mut current = subject.to_string();
        while depth < 20 {
            let Ok(resource) = self.db.get_resource(&current.as_str().into()).await else {
                break;
            };
            let Ok(parent) = resource.get(crate::urls::PARENT) else {
                break;
            };
            let parent = parent.to_string();
            if pure(&parent) == pure(&current) {
                break;
            }
            depth += 1;
            current = parent;
        }
        if depth == 0 {
            // No parent chain: a drive root (or an orphan, which also has
            // nothing to wait for).
            return (1, 0);
        }
        (2, depth)
    }

    /// Attempt every entry that is neither blocked nor backing off, in
    /// dependency order, one subject at a time. Never returns `Err` for a
    /// refused commit; those become entry state. `Err` means the store or
    /// the transport itself failed and the pass stopped.
    pub async fn drain<T: CommitTransport>(&self, transport: &mut T) -> AtomicResult<DrainReport> {
        // Keep the signer (and therefore the namespace of every read and
        // acknowledgement) fixed even if the device switches accounts mid-pass.
        let agent = self.signer()?;
        let signer_id = agent.subject.pure_id();
        let outbox = Self::for_signer(self.db.clone(), agent);
        let now = crate::utils::now();
        let mut candidates = Vec::new();
        for entry in outbox.entries()? {
            if entry.blocked {
                continue;
            }
            if let Some(last) = entry.last_attempt_at {
                if last + backoff_ms(entry.failures) > now {
                    continue;
                }
            }
            let tier = outbox.tier(&entry.subject).await;
            candidates.push((tier, entry));
        }
        candidates.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.enqueued_at.cmp(&b.1.enqueued_at)));

        let mut report = DrainReport::default();
        let mut request_id: u16 = 1;
        for (_, entry) in candidates {
            // Only drainers take this reservation. A second connection sending
            // the same genesis could receive GENESIS_COLLISION before the
            // first connection receives its ACK and discard a pending edit.
            let key = format!("{signer_id}\0{}", self.stored_subject(&entry.subject));
            let Some(_delivery) = self.db.outbox_drains.try_lock(&key) else {
                continue;
            };
            match outbox
                .drain_subject(entry, transport, &mut request_id)
                .await?
            {
                SubjectOutcome::Sent(n) => report.sent += n,
                SubjectOutcome::Deferred => report.deferred += 1,
                SubjectOutcome::Blocked => report.blocked += 1,
                SubjectOutcome::Dropped => report.dropped += 1,
            }
        }
        report.remaining = outbox.entries()?.len();
        Ok(report)
    }

    async fn drain_subject<T: CommitTransport>(
        &self,
        mut entry: OutboxEntry,
        transport: &mut T,
        request_id: &mut u16,
    ) -> AtomicResult<SubjectOutcome> {
        let subject = pure(&entry.subject);
        let stored_subject = self.stored_subject(&subject);
        let mut sent = 0usize;

        if let Some(json) = entry.envelope_json.as_deref() {
            {
                let _guard = self.db.subject_locks.lock(&stored_subject).await;
                if self.get(&subject)?.as_ref() != Some(&entry) {
                    return Ok(SubjectOutcome::Deferred);
                }
            }
            let result = transport.post_commit(next_id(request_id), json).await;
            let _guard = self.db.subject_locks.lock(&stored_subject).await;
            let Some(mut latest) = self.get(&subject)? else {
                return Ok(SubjectOutcome::Sent(usize::from(result.is_ok())));
            };
            match result {
                Ok(_) => sent += 1,
                Err(refused) if entry.destroy && refused.code == error_code::DESTROY_SETTLED => {}
                Err(refused) => return self.record_refusal_locked(&entry, latest, refused),
            }

            // An edit can keep the same signed genesis. Consume that envelope
            // exactly once and keep the latest edit's revision and base. A
            // replacement envelope (in particular a destroy) has its own ACK.
            if latest.envelope_json != entry.envelope_json {
                return Ok(SubjectOutcome::Sent(sent));
            }
            if entry.destroy && latest == entry {
                self.clear_locked(&subject)?;
                return Ok(SubjectOutcome::Sent(sent));
            }
            if entry.destroy {
                // A fresh edit survived the delete. The hub now holds no base.
                latest.base_version = None;
                latest.destroy = false;
            }
            latest.envelope_json = None;
            if latest.revision == entry.revision && latest.generation == entry.generation {
                latest.failures = 0;
                latest.last_error = None;
            }
            self.put(&latest)?;
            entry = latest;
        }

        // Capture the dirty row and the bytes it describes under the same
        // guard as the local commit. The resource supplies its routing hint,
        // while the snapshot supplies the exact update being acknowledged.
        let (delta, resource) = {
            let _guard = self.db.subject_locks.lock(&stored_subject).await;
            if self.get(&subject)?.as_ref() != Some(&entry) {
                return Ok(SubjectOutcome::Sent(sent));
            }
            let Some(snapshot) = self
                .db
                .kv
                .get(Tree::LoroSnapshots, stored_subject.as_bytes())?
            else {
                self.clear_locked(&subject)?;
                return Ok(SubjectOutcome::Sent(sent));
            };
            let doc = AtomicLoroDoc::from_snapshot(&snapshot)?;
            let delta = match entry.base_version.as_deref() {
                Some(bytes) => {
                    let base = loro::VersionVector::decode(bytes)
                        .map_err(|e| format!("outbox base version undecodable: {e}"))?;
                    doc.export_updates_since(&base)
                }
                None => doc.export_snapshot(),
            };
            if delta.is_empty() {
                self.clear_locked(&subject)?;
                return Ok(SubjectOutcome::Sent(sent));
            }
            (
                delta,
                self.db.get_resource_shallow(&subject.as_str().into())?,
            )
        };

        let agent = self.signer()?;
        let wire_subject = if resource.get_subject().is_did() {
            // The persisted subject may supply a drive routing hint.
            resource.get_subject().clone()
        } else {
            subject.as_str().into()
        };
        let mut builder = CommitBuilder::new(wire_subject);
        builder.set_loro_update(delta);
        let commit = builder.sign(&agent, &self.db, &resource).await?;
        let json = crate::client::commit_to_wire_json(&commit, &self.db).await?;
        let result = transport.post_commit(next_id(request_id), &json).await;
        let _guard = self.db.subject_locks.lock(&stored_subject).await;
        let latest = self.get(&subject)?;
        match result {
            Ok(_) => {
                if latest.as_ref() == Some(&entry) {
                    self.clear_locked(&subject)?;
                }
                // A newer row keeps its original base and signed envelope.
                // Re-exporting overlapping Loro ops is idempotent.
                Ok(SubjectOutcome::Sent(sent + 1))
            }
            Err(refused) => match latest {
                Some(latest) => self.record_refusal_locked(&entry, latest, refused),
                None => Ok(SubjectOutcome::Sent(sent)),
            },
        }
    }

    /// The hub may have accepted the genesis and lost its reply, or another
    /// resource may really own this subject. A refusal of the genesis says
    /// nothing about the later edits waiting behind it.
    fn has_genesis_followup(&self, entry: &OutboxEntry) -> AtomicResult<bool> {
        let Some(json) = entry.envelope_json.as_deref() else {
            return Ok(false);
        };
        if entry.destroy {
            return Ok(false);
        }
        if let Some(revision) = entry.revision.as_ref() {
            return Ok(crate::Commit::from_json_ad(json)?.signature.as_ref() != Some(revision));
        }
        // Older rows have no revision. Compare the stored snapshot with the
        // cursor at the end of the signed genesis.
        if let (Some(base), Some(snapshot)) = (
            entry.base_version.as_deref(),
            self.db.kv.get(
                Tree::LoroSnapshots,
                self.stored_subject(&entry.subject).as_bytes(),
            )?,
        ) {
            let base = loro::VersionVector::decode(base)
                .map_err(|e| format!("outbox base version undecodable: {e}"))?;
            return Ok(!base.includes_vv(&AtomicLoroDoc::from_snapshot(&snapshot)?.oplog_vv()));
        }
        Ok(entry.generation > 1)
    }

    fn record_refusal_locked(
        &self,
        attempted: &OutboxEntry,
        mut entry: OutboxEntry,
        refused: CommitRefused,
    ) -> AtomicResult<SubjectOutcome> {
        if &entry != attempted {
            return Ok(SubjectOutcome::Deferred);
        }
        if refused.code == error_code::PENDING_DEPS && entry.envelope_json.is_none() {
            // The hub does not have the base of this delta. Retry with a snapshot.
            entry.base_version = None;
        }
        let genesis_with_edits = refused.is_terminal() && self.has_genesis_followup(&entry)?;
        if refused.is_terminal() && !genesis_with_edits {
            tracing::warn!(
                "outbox: dropping {}: {refused}",
                &entry.subject[..entry.subject.len().min(30)]
            );
            self.clear_locked(&entry.subject)?;
            return Ok(SubjectOutcome::Dropped);
        }
        entry.failures += 1;
        entry.last_attempt_at = Some(crate::utils::now());
        entry.last_error = Some(if genesis_with_edits {
            format!(
                "Genesis refused with later edits still queued: {}",
                refused.message
            )
        } else {
            refused.message.clone()
        });
        if genesis_with_edits || (refused.is_blocking() && entry.failures >= BLOCK_AFTER_FAILURES) {
            entry.blocked = true;
            self.put(&entry)?;
            tracing::warn!(
                "outbox: parked {} after {} refusals: {refused}",
                &entry.subject[..entry.subject.len().min(30)],
                entry.failures
            );
            return Ok(SubjectOutcome::Blocked);
        }
        self.put(&entry)?;
        Ok(SubjectOutcome::Deferred)
    }
}

enum SubjectOutcome {
    Sent(usize),
    Deferred,
    Blocked,
    Dropped,
}

fn next_id(request_id: &mut u16) -> u16 {
    let id = *request_id;
    *request_id = request_id.wrapping_add(1).max(1);
    id
}

fn pure(subject: &str) -> String {
    crate::Subject::from_raw(subject, None).pure_id()
}

/// `{agent}\0`: the key prefix of every entry in `agent`'s outbox.
fn agent_prefix(agent: &str) -> Vec<u8> {
    let mut key = pure(agent).into_bytes();
    key.push(0);
    key
}

/// Rows another client keeps in [`Tree::Outbox`] under its own value format.
///
/// The browser tab runs its own drain (`browser/lib/src/local-outbox.ts`) and
/// only needs the table as durable storage: one opaque JSON value per dirty
/// subject, keyed `{agent}\0{subject}` like [`OutboxEntry`] rows so the
/// canonical-scheme rewrite and the per-agent split apply to it too. These
/// values do not parse as [`OutboxEntry`], so [`Outbox::entries`] skips them.
pub mod raw {
    use super::*;

    /// Every stored value of `agent`'s outbox, in key order.
    pub fn entries(db: &Db, agent: &str) -> AtomicResult<Vec<Vec<u8>>> {
        let prefix = agent_prefix(agent);
        db.kv
            .scan_prefix(Tree::Outbox, &prefix)
            .map(|row| row.map(|(_, value)| value))
            .collect()
    }

    /// Store `puts` (`(subject, value)`) and remove `deletes` for `agent`, in
    /// one batch.
    pub fn write(
        db: &Db,
        agent: &str,
        puts: &[(String, Vec<u8>)],
        deletes: &[String],
    ) -> AtomicResult<()> {
        let prefix = agent_prefix(agent);
        let key = |subject: &str| {
            let mut key = prefix.clone();
            key.extend_from_slice(pure(subject).as_bytes());
            key
        };
        let mut ops: Vec<Operation> = deletes
            .iter()
            .map(|subject| Operation {
                tree: Tree::Outbox,
                method: Method::Delete,
                key: key(subject),
                val: None,
            })
            .collect();
        ops.extend(puts.iter().map(|(subject, value)| Operation {
            tree: Tree::Outbox,
            method: Method::Insert,
            key: key(subject),
            val: Some(value.clone()),
        }));
        if ops.is_empty() {
            return Ok(());
        }
        db.kv.apply_batch(&ops)
    }
}

/// A request/response transport is a commit transport: send the frame,
/// read until the matching `COMMIT_OK` or `ERROR`. Other frames the
/// responder may send in between (an `UPDATE` echo) are skipped.
impl CommitTransport for crate::sync::transport::ChannelTransport {
    async fn post_commit(
        &mut self,
        request_id: u16,
        commit_json: &str,
    ) -> Result<String, CommitRefused> {
        use crate::sync::protocol::{self, tag};
        use crate::sync::transport::AtomicTransport;

        self.send(protocol::encode_commit(request_id, commit_json))
            .await
            .map_err(|e| CommitRefused {
                code: error_code::UNKNOWN,
                message: format!("transport: {e}"),
            })?;
        loop {
            let frame = match self.recv().await {
                Ok(Some(frame)) => frame,
                Ok(None) => {
                    return Err(CommitRefused {
                        code: error_code::UNKNOWN,
                        message: "transport closed before COMMIT_OK".into(),
                    })
                }
                Err(e) => {
                    return Err(CommitRefused {
                        code: error_code::UNKNOWN,
                        message: format!("transport: {e}"),
                    })
                }
            };
            match frame.first() {
                Some(&tag::COMMIT_OK) => {
                    if let Some(ok) = protocol::decode_commit_ok(&frame[1..]) {
                        if ok.request_id == request_id {
                            return Ok(ok.commit_id);
                        }
                    }
                }
                Some(&tag::ERROR) => {
                    if let Some(err) = protocol::decode_error(&frame[1..]) {
                        if err.request_id == request_id {
                            return Err(CommitRefused {
                                code: err.code,
                                message: err.message,
                            });
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(all(test, feature = "db"))]
mod tests {
    use super::*;
    use crate::sync::session::SyncSession;
    use crate::sync::transport::ChannelTransport;
    use crate::{urls, Value};

    /// A hub that already holds the device's agent and drive, as it does
    /// once the drive was synced there once.
    async fn hub_for(device: &Db, drive: &str) -> Db {
        let hub = Db::init_temp(&format!("outbox_hub_{}", crate::utils::random_string(6)))
            .await
            .unwrap();
        hub.setup("Hub").await.unwrap();
        let agent = device.get_default_agent().unwrap();
        let agent_resource = device.get_resource(&agent.subject).await.unwrap();
        hub.add_resource_opts(&agent_resource, false, true, true)
            .await
            .unwrap();
        let drive_resource = device.get_resource(&drive.into()).await.unwrap();
        hub.add_resource_opts(&drive_resource, false, true, true)
            .await
            .unwrap();
        hub
    }

    /// Serve `hub` on one end of an in-process pipe; the other end is the
    /// device's transport.
    fn serve(hub: Db) -> ChannelTransport {
        let (device_end, mut hub_end) = ChannelTransport::pair();
        tokio::spawn(async move {
            let mut session = SyncSession::new(hub);
            let _ = session.serve(&mut hub_end).await;
        });
        device_end
    }

    async fn create_and_edit(device: &Db, drive: &str) -> (String, CommitResponse) {
        let subject = device
            .create_resource(urls::FOLDER, drive, "note", None)
            .await
            .unwrap();
        let mut resource = device.get_resource(&subject.as_str().into()).await.unwrap();
        resource
            .set(
                urls::NAME.into(),
                Value::String("edited offline".into()),
                device,
            )
            .await
            .unwrap();
        let response = resource.save_locally(device).await.unwrap();
        (subject, response)
    }

    /// `create_resource` and `save_locally` are the local write paths; the
    /// binding records each with `mark_dirty`.
    async fn record_all(outbox: &Outbox, device: &Db, subject: &str) {
        for envelope in crate::envelopes::envelopes(device, subject) {
            let commit = crate::commit::Commit::from_json_ad(&envelope.json).unwrap();
            let response = CommitResponse {
                commit,
                commit_resource: crate::Resource::new("x".into()),
                resource_new: None,
                resource_old: None,
                add_atoms: vec![],
                remove_atoms: vec![],
                changed_props: Default::default(),
                source_id: None,
                broadcast_update: None,
                vv_before: None,
            };
            outbox.mark_dirty(&response).await.unwrap();
        }
    }

    #[tokio::test]
    async fn offline_create_and_edit_reach_the_hub_in_one_pass() {
        let device = Db::init_temp("outbox_device_create").await.unwrap();
        device.set_envelope_retention(crate::envelopes::EnvelopeRetention::All);
        let (_agent, drive) = device.setup("Alice").await.unwrap();
        let hub = hub_for(&device, &drive).await;

        let outbox = Outbox::new(device.clone());
        let (subject, edit) = create_and_edit(&device, &drive).await;
        // The genesis went through create_resource, the edit through
        // save_locally; both are the binding's job to record.
        record_all(&outbox, &device, &subject).await;
        assert!(outbox.mark_dirty(&edit).await.unwrap());
        let entry = outbox.get(&subject).unwrap().expect("entry");
        assert!(entry.envelope_json.is_some(), "genesis kept verbatim");
        assert!(entry.base_version.is_some());
        assert!(outbox.has_pending(&subject));

        let mut transport = serve(hub.clone());
        let report = outbox.drain(&mut transport).await.unwrap();
        assert_eq!(report.sent, 2, "genesis then one delta: {report:?}");
        assert_eq!(report.remaining, 0, "{report:?}");
        assert!(!outbox.has_pending(&subject));

        let on_hub = hub.get_resource(&subject.as_str().into()).await.unwrap();
        assert_eq!(
            on_hub.get(urls::NAME).unwrap().to_string(),
            "edited offline",
            "the delta signed at drain time carried the offline edit"
        );
    }

    #[tokio::test]
    async fn entries_survive_a_reopen() {
        let dir = std::env::temp_dir().join(format!(
            "atomic-outbox-reopen-{}-{}",
            std::process::id(),
            crate::utils::random_string(6)
        ));
        let uploads = dir.join("uploads");
        std::fs::create_dir_all(&uploads).unwrap();
        let device = Db::init_redb_file(&dir, Some("https://localhost".into()), &uploads)
            .await
            .unwrap();
        let agent = device.create_agent(None).await.unwrap();
        device.set_default_agent(agent.clone());
        device.populate().await.unwrap();
        let drive = device.create_drive("Offline").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        Outbox::new(device.clone()).mark_dirty(&edit).await.unwrap();
        drop(device);

        let reopened = Db::init_redb_file(&dir, Some("https://localhost".into()), &uploads)
            .await
            .unwrap();
        reopened.set_default_agent(agent);
        let entries = Outbox::new(reopened).entries().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].subject, pure(&subject));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn outboxes_are_scoped_to_the_signing_agent() {
        let device = Db::init_temp("outbox_scope").await.unwrap();
        let (alice, drive) = device.setup("Alice").await.unwrap();
        let (_subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();
        assert_eq!(outbox.entries().unwrap().len(), 1);

        let bob = device.create_agent(Some("Bob")).await.unwrap();
        device.set_default_agent(bob);
        assert!(
            outbox.entries().unwrap().is_empty(),
            "Bob must not see Alice's queue"
        );
        assert!(
            !outbox.mark_dirty(&edit).await.unwrap(),
            "a commit signed by someone else is not Bob's to deliver"
        );
        device.set_default_agent(alice);
        assert_eq!(outbox.entries().unwrap().len(), 1);
    }

    struct Refusing(CommitRefused);
    impl CommitTransport for Refusing {
        async fn post_commit(&mut self, _: u16, _: &str) -> Result<String, CommitRefused> {
            Err(self.0.clone())
        }
    }

    #[tokio::test]
    async fn a_local_http_subject_drains_its_internal_snapshot_to_the_signed_url() {
        let db = Db::init_temp("outbox_local_http").await.unwrap();
        let node = crate::runtime::AtomicNode::from_db(db.clone());
        let subject = "https://localhost/outbox-local-http";
        let resource = crate::Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set(urls::NAME.into(), Value::String("queued edit".into()));
        let commit = builder
            .sign(&db.get_default_agent().unwrap(), &db, &resource)
            .await
            .unwrap();
        node.apply_local_commit(
            commit,
            &crate::commit::CommitOpts::no_validations_no_index(),
        )
        .await
        .unwrap();
        let mut transport = Recording(Vec::new());
        let report = node.outbox().drain(&mut transport).await.unwrap();
        assert_eq!(report.sent, 1);
        assert_eq!(report.remaining, 0);
        let wire = crate::Commit::from_json_ad(&transport.0[0]).unwrap();
        assert_eq!(wire.subject.as_str(), subject);
        let doc = AtomicLoroDoc::from_snapshot(wire.loro_update.as_ref().unwrap()).unwrap();
        assert_eq!(
            doc.get_string_property(urls::NAME).as_deref(),
            Some("queued edit")
        );
    }

    struct ConcurrentDrain {
        outbox: Outbox,
        posts: usize,
    }

    impl CommitTransport for ConcurrentDrain {
        async fn post_commit(&mut self, _: u16, _: &str) -> Result<String, CommitRefused> {
            self.posts += 1;
            let mut other_connection = Refusing(CommitRefused {
                code: error_code::GENESIS_COLLISION,
                message: "duplicate genesis".into(),
            });
            let other = self.outbox.drain(&mut other_connection).await.unwrap();
            assert_eq!(other.dropped, 0, "another drain sent the in-flight subject");
            assert_eq!(other.remaining, 1);
            Ok("accepted".into())
        }
    }

    #[tokio::test]
    async fn concurrent_drains_send_a_subject_only_once() {
        let device = Db::init_temp("outbox_concurrent_genesis").await.unwrap();
        device.set_envelope_retention(crate::envelopes::EnvelopeRetention::All);
        let (_, drive) = device.setup("Alice").await.unwrap();
        let (subject, _) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        record_all(&outbox, &device, &subject).await;
        let mut transport = ConcurrentDrain {
            outbox: Outbox::new(device),
            posts: 0,
        };
        let report = outbox.drain(&mut transport).await.unwrap();
        assert_eq!(transport.posts, 2, "one genesis and one subsequent edit");
        assert_eq!(report.remaining, 0);
    }

    struct EditDuringGenesis {
        connection: ChannelTransport,
        outbox: Outbox,
        subject: String,
        geneses: usize,
    }

    impl CommitTransport for EditDuringGenesis {
        async fn post_commit(&mut self, id: u16, json: &str) -> Result<String, CommitRefused> {
            if crate::Commit::from_json_ad(json).unwrap().is_genesis == Some(true) {
                self.geneses += 1;
                let db = &self.outbox.db;
                let mut resource = db
                    .get_resource(&self.subject.as_str().into())
                    .await
                    .unwrap();
                resource.set_name("edited during genesis").unwrap();
                self.outbox
                    .mark_dirty(&resource.save_locally(db).await.unwrap())
                    .await
                    .unwrap();
            }
            self.connection.post_commit(id, json).await
        }
    }

    #[tokio::test]
    async fn genesis_ack_delivers_an_in_flight_edit_without_replaying_genesis() {
        let device = Db::init_temp("outbox_genesis_edit").await.unwrap();
        device.set_envelope_retention(crate::envelopes::EnvelopeRetention::All);
        let (_, drive) = device.setup("Alice").await.unwrap();
        let hub = hub_for(&device, &drive).await;
        let (subject, _) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        record_all(&outbox, &device, &subject).await;
        let mut transport = EditDuringGenesis {
            connection: serve(hub.clone()),
            outbox: outbox.clone(),
            subject: subject.clone(),
            geneses: 0,
        };
        let report = outbox.drain(&mut transport).await.unwrap();
        assert_eq!(report.remaining, 0);
        assert_eq!(transport.geneses, 1);
        let on_hub = hub.get_resource(&subject.as_str().into()).await.unwrap();
        assert_eq!(
            on_hub.get(urls::NAME).unwrap().to_string(),
            "edited during genesis"
        );
    }

    struct EditBeforeRefusal {
        outbox: Outbox,
        subject: String,
        code: u16,
    }

    impl CommitTransport for EditBeforeRefusal {
        async fn post_commit(&mut self, _: u16, _: &str) -> Result<String, CommitRefused> {
            let device = &self.outbox.db;
            let mut resource = device
                .get_resource(&self.subject.as_str().into())
                .await
                .unwrap();
            resource.set_name("corrected").unwrap();
            let edit = resource.save_locally(device).await.unwrap();
            self.outbox.mark_dirty(&edit).await.unwrap();
            Err(CommitRefused {
                code: self.code,
                message: "earlier edit refused".into(),
            })
        }
    }

    #[tokio::test]
    async fn a_refusal_leaves_an_edit_queued_while_sending_ready_to_retry() {
        let device = Db::init_temp("outbox_edit_before_refusal").await.unwrap();
        let (_, drive) = device.setup("Alice").await.unwrap();
        let outbox = Outbox::new(device.clone());
        for code in [
            error_code::MISSING_REQUIRED_PROPERTY,
            error_code::PENDING_DEPS,
        ] {
            let (subject, edit) = create_and_edit(&device, &drive).await;
            outbox.mark_dirty(&edit).await.unwrap();
            let mut transport = EditBeforeRefusal {
                outbox: outbox.clone(),
                subject: subject.clone(),
                code,
            };
            outbox.drain(&mut transport).await.unwrap();
            let queued = outbox
                .get(&subject)
                .unwrap()
                .expect("newer edit must survive");
            assert_eq!(queued.failures, 0);
            assert!(queued.last_error.is_none());
            assert!(queued.base_version.is_some());
            outbox.clear(&subject).unwrap();
        }
    }

    /// The codes and dispositions every client shares, with the TypeScript
    /// outbox (`browser/lib/src/local-outbox.test.ts` reads the same file).
    fn fixture() -> Vec<serde_json::Value> {
        let raw = include_str!("../../tests/fixtures/commit-refusals.json");
        serde_json::from_str::<serde_json::Value>(raw).unwrap()["codes"]
            .as_array()
            .unwrap()
            .clone()
    }

    #[test]
    fn dispositions_match_the_shared_fixture() {
        for row in fixture() {
            let code = row["code"].as_u64().unwrap() as u16;
            let refused = CommitRefused {
                code,
                message: "wording is irrelevant".into(),
            };
            let got = match (refused.is_terminal(), refused.is_blocking()) {
                (true, false) => "drop",
                (false, true) => "park",
                (false, false) => "retry",
                (true, true) => "both",
            };
            assert_eq!(got, row["disposition"], "{row}");
        }
    }

    /// A new `error_code` constant without a fixture row fails here, so a code
    /// cannot be added to Rust alone.
    #[test]
    fn every_error_code_has_a_fixture_row() {
        let source = include_str!("protocol.rs");
        let block = &source[source.find("pub mod error_code {").unwrap()..];
        let block = &block[..block.find("\n}\n").unwrap()];
        let mut declared = vec![];
        for line in block.lines() {
            if let Some(rest) = line.trim().strip_prefix("pub const ") {
                let (name, value) = rest.split_once(": u16 = ").unwrap();
                declared.push((
                    name.to_string(),
                    value.trim_end_matches(';').parse::<u64>().unwrap(),
                ));
            }
        }
        let rows: Vec<(String, u64)> = fixture()
            .iter()
            .map(|r| {
                (
                    r["name"].as_str().unwrap().to_string(),
                    r["code"].as_u64().unwrap(),
                )
            })
            .collect();
        assert_eq!(declared, rows);
    }

    #[tokio::test]
    async fn pending_deps_resends_a_snapshot_not_the_delta() {
        let device = Db::init_temp("outbox_pending_deps").await.unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();
        assert!(outbox
            .get(&subject)
            .unwrap()
            .unwrap()
            .base_version
            .is_some());

        let mut transport = Refusing(CommitRefused {
            code: error_code::PENDING_DEPS,
            message: "depends on ops the server does not have".into(),
        });
        outbox.drain(&mut transport).await.unwrap();
        let entry = outbox.get(&subject).unwrap().unwrap();
        assert!(entry.base_version.is_none(), "{entry:?}");
        assert!(!entry.blocked);
    }

    #[tokio::test]
    async fn a_settled_destroy_is_acknowledged_by_its_refusal() {
        let device = Db::init_temp("outbox_settled_destroy").await.unwrap();
        let outbox = Outbox::new(device.clone());
        let subject = "did:ad:gone".to_string();
        outbox
            .put(&OutboxEntry {
                subject: subject.clone(),
                enqueued_at: 0,
                generation: 1,
                revision: None,
                base_version: None,
                envelope_json: Some("{}".into()),
                destroy: true,
                failures: 0,
                last_attempt_at: None,
                last_error: None,
                blocked: false,
            })
            .unwrap();
        let mut transport = Refusing(CommitRefused {
            code: error_code::DESTROY_SETTLED,
            message: "has no such resource to destroy".into(),
        });
        let report = outbox.drain(&mut transport).await.unwrap();
        assert_eq!(report.remaining, 0, "{report:?}");
        assert!(!outbox.has_pending(&subject));
    }

    #[tokio::test]
    async fn a_genesis_collision_keeps_edits_queued_after_a_lost_reply() {
        let device = Db::init_temp("outbox_genesis_collision_after_edit")
            .await
            .unwrap();
        device.set_envelope_retention(crate::envelopes::EnvelopeRetention::All);
        let (_, drive) = device.setup("Alice").await.unwrap();
        let subject = device
            .create_resource(urls::FOLDER, &drive, "initial", None)
            .await
            .unwrap();
        let outbox = Outbox::new(device.clone());
        record_all(&outbox, &device, &subject).await;
        let mut lost_reply = Refusing(CommitRefused {
            code: error_code::UNKNOWN,
            message: "connection lost before ACK".into(),
        });
        let report = outbox.drain(&mut lost_reply).await.unwrap();
        assert_eq!(report.deferred, 1);

        let mut resource = device.get_resource(&subject.as_str().into()).await.unwrap();
        resource.set_name("unsent edit").unwrap();
        outbox
            .mark_dirty(&resource.save_locally(&device).await.unwrap())
            .await
            .unwrap();
        let before = outbox.get(&subject).unwrap().unwrap();
        let mut collision = Refusing(CommitRefused {
            code: error_code::GENESIS_COLLISION,
            message: "genesis already exists".into(),
        });
        for revision in [before.revision.clone(), None] {
            // Exercise a pre-revision row too: its persisted Loro state can
            // still prove it contains edits beyond the genesis envelope.
            let expected = OutboxEntry {
                revision,
                ..before.clone()
            };
            outbox.put(&expected).unwrap();
            let report = outbox.drain(&mut collision).await.unwrap();
            assert_eq!(report.blocked, 1);
            let after = outbox.get(&subject).unwrap().unwrap();
            assert!(after.blocked && after.last_error.is_some());
            assert_eq!(after.revision, expected.revision);
            assert_eq!(after.envelope_json, expected.envelope_json);
            assert_eq!(after.base_version, expected.base_version);
        }

        let genesis_only = device
            .create_resource(urls::FOLDER, &drive, "genesis only", None)
            .await
            .unwrap();
        record_all(&outbox, &device, &genesis_only).await;
        let report = outbox.drain(&mut collision).await.unwrap();
        assert_eq!(
            report.dropped, 1,
            "an isolated terminal refusal still drops the genesis"
        );
        assert!(!outbox.has_pending(&genesis_only));
    }

    #[test]
    fn causality_conflict_is_blocking_not_terminal() {
        let refusal = CommitRefused {
            code: error_code::CAUSALITY_CONFLICT,
            message: "stale".into(),
        };
        assert!(refusal.is_blocking());
        assert!(!refusal.is_terminal());
    }

    #[tokio::test]
    async fn unauthorized_backs_off_then_parks_and_a_fresh_edit_rearms() {
        let device = Db::init_temp("outbox_block").await.unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();

        let mut transport = Refusing(CommitRefused {
            code: error_code::UNAUTHORIZED_WRITE,
            message: "No write right".into(),
        });
        let report = outbox.drain(&mut transport).await.unwrap();
        assert_eq!(report.deferred, 1, "{report:?}");
        let entry = outbox.get(&subject).unwrap().unwrap();
        assert_eq!(entry.failures, 1);
        assert!(!entry.blocked);
        assert_eq!(entry.last_error.as_deref(), Some("No write right"));

        // Within the backoff window the entry is not attempted again.
        let report = outbox.drain(&mut transport).await.unwrap();
        assert_eq!(report.deferred, 0, "{report:?}");
        assert_eq!(outbox.get(&subject).unwrap().unwrap().failures, 1);

        // Past enough failures a blocking refusal parks the entry.
        for _ in 1..BLOCK_AFTER_FAILURES {
            let mut e = outbox.get(&subject).unwrap().unwrap();
            e.last_attempt_at = Some(0);
            outbox.put(&e).unwrap();
            outbox.drain(&mut transport).await.unwrap();
        }
        let entry = outbox.get(&subject).unwrap().unwrap();
        assert!(entry.blocked, "{entry:?}");
        assert_eq!(entry.failures, BLOCK_AFTER_FAILURES);
        assert!(outbox.has_pending(&subject), "parked entries stay visible");

        // A fresh local edit re-arms it.
        outbox.mark_dirty(&edit).await.unwrap();
        let entry = outbox.get(&subject).unwrap().unwrap();
        assert!(!entry.blocked);
        assert_eq!(entry.failures, 0);
    }

    #[tokio::test]
    async fn terminal_refusal_drops_the_entry() {
        let device = Db::init_temp("outbox_terminal").await.unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();
        let mut transport = Refusing(CommitRefused {
            code: error_code::GENESIS_COLLISION,
            message: "is_genesis: true, but the resource already exists".into(),
        });
        let report = outbox.drain(&mut transport).await.unwrap();
        assert_eq!(report.dropped, 1, "{report:?}");
        assert!(!outbox.has_pending(&subject));
    }

    /// A genesis refused as older than a destroy is the same on every
    /// attempt: the entry is dropped and reported, never retried.
    #[tokio::test]
    async fn genesis_before_destroy_drops_the_entry() {
        let device = Db::init_temp("outbox_genesis_before_destroy")
            .await
            .unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();
        let refused = CommitRefused {
            code: error_code::GENESIS_BEFORE_DESTROY,
            message: "wording is irrelevant".into(),
        };
        assert!(refused.is_terminal() && !refused.is_blocking());
        let report = outbox.drain(&mut Refusing(refused)).await.unwrap();
        assert_eq!(report.dropped, 1, "{report:?}");
        assert!(!outbox.has_pending(&subject));
    }

    #[test]
    fn backoff_doubles_and_caps() {
        assert_eq!(backoff_ms(0), 0);
        assert_eq!(backoff_ms(1), 1_000);
        assert_eq!(backoff_ms(2), 2_000);
        assert_eq!(backoff_ms(5), 16_000);
        assert_eq!(backoff_ms(6), 30_000);
        assert_eq!(backoff_ms(40), 30_000);
    }

    #[tokio::test]
    async fn drain_order_puts_parents_before_children() {
        let device = Db::init_temp("outbox_order").await.unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let outbox = Outbox::new(device.clone());
        let folder = device
            .create_resource(urls::FOLDER, &drive, "folder", None)
            .await
            .unwrap();
        let child = device
            .create_resource(urls::FOLDER, &folder, "child", None)
            .await
            .unwrap();
        // Record the child first so enqueue order alone would be wrong.
        record_all(&outbox, &device, &child).await;
        record_all(&outbox, &device, &folder).await;
        let tiers = (
            outbox.tier(&pure(&drive)).await,
            outbox.tier(&pure(&folder)).await,
            outbox.tier(&pure(&child)).await,
        );
        assert!(tiers.0 < tiers.1 && tiers.1 < tiers.2, "{tiers:?}");
        assert_eq!(outbox.tier("did:ad:agent:x").await, (0, 0));
    }

    #[tokio::test]
    async fn raw_rows_are_scoped_per_agent_and_keyed_by_canonical_subject() {
        let device = Db::init_temp("outbox_raw").await.unwrap();
        let alice = "did:ad:agent:alice";
        let bob = "__anonymous__";
        raw::write(
            &device,
            alice,
            &[
                ("did:ad:one".into(), b"{\"subject\":\"one\"}".to_vec()),
                ("did:ad:two".into(), b"{\"subject\":\"two\"}".to_vec()),
            ],
            &[],
        )
        .unwrap();
        raw::write(&device, bob, &[("did:ad:one".into(), b"bob".to_vec())], &[]).unwrap();
        assert_eq!(raw::entries(&device, alice).unwrap().len(), 2);
        assert_eq!(raw::entries(&device, bob).unwrap(), vec![b"bob".to_vec()]);

        // Either spelling of a subject addresses the same row, so a delete
        // after the canonical-scheme rewrite still finds it.
        raw::write(&device, alice, &[], &["atomic:one".into()]).unwrap();
        assert_eq!(
            raw::entries(&device, alice).unwrap(),
            vec![b"{\"subject\":\"two\"}".to_vec()]
        );
        // Browser rows are not Rust entries: the Rust outbox skips them.
        assert!(Outbox::new(device.clone())
            .entries()
            .map(|e| e.is_empty())
            .unwrap_or(true));
    }

    /// A transport that keeps what it is sent and accepts it.
    #[derive(Default)]
    struct Recording(Vec<String>);
    impl CommitTransport for Recording {
        async fn post_commit(&mut self, _: u16, json: &str) -> Result<String, CommitRefused> {
            self.0.push(json.to_string());
            Ok("did:ad:commit:recorded".into())
        }
    }

    #[tokio::test]
    async fn app_agent_commits_queue_under_the_app_prefix_and_drain_signed_by_the_app() {
        let device = Db::init_temp("outbox_app_signer").await.unwrap();
        let (alice, drive) = device.setup("Alice").await.unwrap();
        let app = Agent::new(Some("App")).unwrap();
        let key = crate::db::app_agent::AppAgentKey::new(&drive, "did:ad:the-app");
        device
            .set_app_agent(
                &key,
                &crate::db::app_agent::AppAgent::new(
                    app.subject.to_string(),
                    app.build_secret().unwrap(),
                    0,
                ),
            )
            .unwrap();
        let subject = device
            .create_resource(urls::FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let mut resource = device.get_resource(&subject.as_str().into()).await.unwrap();
        resource
            .set(
                urls::NAME.into(),
                Value::String("by the app".into()),
                &device,
            )
            .await
            .unwrap();
        let by_app = resource.save_as(&app, &device).await.unwrap();

        // Not the default agent's to deliver; the app's outbox takes it.
        let default_outbox = Outbox::new(device.clone());
        assert!(!default_outbox.mark_dirty(&by_app).await.unwrap());
        let app_outbox = Outbox::for_signer(device.clone(), app.clone());
        assert!(app_outbox.mark_dirty(&by_app).await.unwrap());
        assert!(default_outbox.entries().unwrap().is_empty());
        assert_eq!(app_outbox.entries().unwrap().len(), 1);
        assert!(app_outbox.has_pending(&subject));
        assert!(!default_outbox.has_pending(&subject));
        assert_eq!(
            raw::entries(&device, &app.subject.to_string())
                .unwrap()
                .len(),
            1
        );
        assert!(raw::entries(&device, &alice.subject.to_string())
            .unwrap()
            .is_empty());
        assert!(Outbox::any_pending(&device));

        // drain_all reaches the app's queue and signs as the app.
        assert_eq!(device.app_agent_keys().len(), 1);
        let mut transport = Recording::default();
        let report = Outbox::drain_all(&device, &mut transport).await.unwrap();
        assert_eq!(report.sent, 1, "{report:?}");
        assert_eq!(report.remaining, 0, "{report:?}");
        assert_eq!(transport.0.len(), 1);
        let wire: serde_json::Value = serde_json::from_str(&transport.0[0]).unwrap();
        let signer = wire[urls::SIGNER].as_str().unwrap();
        assert_eq!(pure(signer), pure(&app.subject.to_string()));
        assert!(!Outbox::any_pending(&device));

        // A revoked key is not drained any more.
        device.delete_app_agent(&key).unwrap();
        assert!(device.app_agent_keys().is_empty());
    }
}
