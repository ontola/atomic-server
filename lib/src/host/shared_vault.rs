//! Opt-in, native shared-drive experiment for mutually trusted writers.
//!
//! Only the pairing exchange uses the conversation keyring. It transports
//! a one-time credential so each writer can wrap the same envelope locally.
//! Persist only the standard SecretEnvelope through Cloud Vault rekey.
//! Pin the drive, creator, pseudonym and expected epoch outside the bucket.

pub mod client;
pub mod exchange;
mod outbox;

use super::conversations::vault_proof;
use crate::agents::{agent_key, decode_base64, same_agent, sign_as, Agent};
use crate::conversation::{self, Keyring, Member};
use crate::db::Db;
use crate::errors::AtomicResult;
use crate::storelike::Storelike;
use crate::vault::dek::DriveVaultKey;
use crate::vault::secret_envelope::{NewWrapper, SecretEnvelope, Unlock, Wrapper, WrapperKind};
use crate::vault::store::VaultObjectStore;
use crate::vault::sync::{
    commit_lane_state, drive_prefix, export_scoped, import_scoped, parse_checkpoint_key,
    parse_segment_key, plan_pull, read_lane_state, BackupSummary, CheckpointPolicy, VaultUse,
};
use crate::{urls, Subject, Value};
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, VerifyingKey};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::BTreeMap;

fn verify(agent: &str, message: &[u8], signature: &str) -> AtomicResult<()> {
    let public = agent_key(agent).ok_or("Expected an agent identity")?;
    let bytes = decode_base64(&public)?
        .try_into()
        .map_err(|_| "Invalid agent key")?;
    let key = VerifyingKey::from_bytes(&bytes).map_err(|_| "Invalid agent key")?;
    let signature =
        Signature::from_slice(&decode_base64(signature)?).map_err(|_| "Invalid signature")?;
    key.verify_strict(message, &signature)
        .map_err(|_| "Invalid vault signature".into())
}

fn member(agent: &Agent) -> AtomicResult<Member> {
    let proof = vault_proof(agent)?;
    Ok(Member {
        agent: agent.subject.to_string(),
        encryption_key: conversation::encryption_public_key(&proof),
        hybrid_key: Some(conversation::hybrid_public_key(&proof)),
    })
}

/// A writer's consent and public keys for a particular drive and owner.
#[derive(Serialize, Deserialize)]
pub struct Enrollment {
    member: Member,
    signature: String,
}

fn request(drive: &Subject, owner: &str, epoch: u32, writer: &Member) -> AtomicResult<Vec<u8>> {
    Ok(serde_json::to_vec(&(
        "atomic.shared-vault.join.v1",
        drive.to_string(),
        owner,
        epoch,
        writer,
    ))?)
}

impl Enrollment {
    pub async fn sign(
        writer: &Agent,
        drive: &Subject,
        owner: &str,
        epoch: u32,
    ) -> AtomicResult<Self> {
        let member = member(writer)?;
        let signature = sign_as(writer, &request(drive, owner, epoch, &member)?).await?;
        Ok(Self { member, signature })
    }

    pub fn writer(&self) -> &str {
        &self.member.agent
    }
}

/// Ephemeral pairing offer. Never publish this on the service.
#[derive(Serialize, Deserialize)]
pub struct Pairing {
    drive_pseudonym: String,
    temporary: SecretEnvelope,
    ring: Keyring,
    sealed: String,
    signature: String,
}

fn binding(drive: &Subject, owner: &str, epoch: u32) -> AtomicResult<String> {
    Ok(serde_json::to_string(&(
        "atomic.shared-vault.key.v1",
        drive.to_string(),
        owner,
        epoch,
    ))?)
}

impl Pairing {
    fn message(&self, context: &str) -> AtomicResult<Vec<u8>> {
        Ok(serde_json::to_vec(&(
            "atomic.shared-vault.grant.v1",
            context,
            &self.drive_pseudonym,
            &self.temporary,
            &self.ring,
            &self.sealed,
        ))?)
    }

    /// The owner explicitly selects existing writers. An empty set rotates
    /// back to owner-only. Keep the service-issued pseudonym across epochs.
    pub async fn issue(
        store: &Db,
        drive: &Subject,
        epoch: u32,
        writers: &[Enrollment],
        drive_pseudonym: &str,
    ) -> AtomicResult<Self> {
        let owner = store.get_default_agent()?;
        let root = store.get_resource_shallow(drive)?;
        if !valid_id(drive_pseudonym)
            || epoch < 2
            || !root.has_class(urls::DRIVE)
            || crate::identifiers::canonicalize_scheme(&drive.pure_id())
                == crate::identifiers::canonicalize_scheme(
                    &Subject::from_raw(&store.private_drive_subject()?, None).pure_id(),
                )
        {
            return Err("Expected a non-private drive and a new epoch".into());
        }
        let Value::ResourceArray(acl) = root.get(urls::WRITE)? else {
            return Err("Missing writers".into());
        };
        let me = owner.subject.to_string();
        if !root.genesis_signer().is_some_and(|id| same_agent(&id, &me))
            || !acl.iter().any(|id| same_agent(&id.to_string(), &me))
        {
            return Err("Only the drive creator with current write access may issue grants".into());
        }
        let mut members = vec![member(&owner)?];
        for writer in writers {
            let id = writer.writer();
            if !acl.iter().any(|a| same_agent(&a.to_string(), id))
                || members.iter().any(|m| same_agent(&m.agent, id))
                || writer.member.hybrid_key.is_none()
            {
                return Err("Expected a distinct enrolled drive writer with a hybrid key".into());
            }
            verify(
                id,
                &request(drive, &me, epoch, &writer.member)?,
                &writer.signature,
            )?;
            members.push(writer.member.clone());
        }
        let mut ring = Keyring::default();
        ring.add_epoch(&members)?;
        let group = ring.open_current(&me, &vault_proof(&owner)?)?;
        let context = binding(drive, &me, epoch)?;
        let key = DriveVaultKey::generate(epoch);
        let kek = rand::random::<[u8; 32]>();
        let temporary = SecretEnvelope::create(
            key.expose_secret(),
            &[
                NewWrapper::AgentSecret {
                    agent_secret: &vault_proof(&owner)?,
                },
                NewWrapper::NodeKey { kek },
            ],
        )?;
        let sealed = conversation::seal_message(&group, &context, &kek)?;
        let mut grant = Self {
            drive_pseudonym: drive_pseudonym.into(),
            temporary,
            ring,
            sealed,
            signature: String::new(),
        };
        grant.signature = sign_as(&owner, &grant.message(&context)?).await?;
        Ok(grant)
    }

    /// Return just this writer's route to the DEK. The agent's proof
    /// stays on their own device. The device lane and account handle are
    /// signed together with the owner's one-time offer.
    pub async fn accept(
        &self,
        agent: &Agent,
        drive: &Subject,
        owner: &str,
        epoch: u32,
        writer_id: String,
        device: [u8; 32],
    ) -> AtomicResult<Acceptance> {
        let context = binding(drive, owner, epoch)?;
        verify(owner, &self.message(&context)?, &self.signature)?;
        if !valid_id(&writer_id) || same_agent(owner, agent.subject.as_str()) {
            return Err("Expected a separate paired account".into());
        }
        let proof = vault_proof(agent)?;
        let group = self.ring.open_current(agent.subject.as_str(), &proof)?;
        let raw = conversation::open_message(&[group], &context, &self.sealed)?;
        let unlock = Unlock::Kek(raw.try_into().map_err(|_| "Invalid pairing credential")?);
        let wrapper = self.temporary.paired_agent_wrapper(&unlock, &proof)?;
        let mut reply = Acceptance {
            agent: agent.subject.to_string(),
            writer: Writer {
                writer_id,
                lane_device_pubkey: hex::encode(device),
            },
            wrapper,
            signature: String::new(),
        };
        reply.signature = sign_as(agent, &reply.message(&self.signature)?).await?;
        Ok(reply)
    }

    /// Build the existing POST /rekey payload. Only agent wrappers survive.
    pub fn finish(
        self,
        store: &Db,
        drive: &Subject,
        epoch: u32,
        replies: Vec<Acceptance>,
    ) -> AtomicResult<Rekey> {
        // A writer may have been removed while the pairing dialog was open.
        let owner = store.get_default_agent()?;
        let root = store.get_resource_shallow(drive)?;
        let Value::ResourceArray(acl) = root.get(urls::WRITE)? else {
            return Err("Missing writers".into());
        };
        let allowed = |id: &str| acl.iter().any(|entry| same_agent(&entry.to_string(), id));
        if !allowed(owner.subject.as_str()) || replies.iter().any(|reply| !allowed(&reply.agent)) {
            return Err("Drive membership changed during pairing".into());
        }
        verify(
            owner.subject.as_str(),
            &self.message(&binding(drive, owner.subject.as_str(), epoch)?)?,
            &self.signature,
        )?;
        let mut envelope = self.temporary;
        envelope.remove_wrapper("node-key")?;
        let mut members = self
            .ring
            .epochs
            .first()
            .ok_or("Missing pairing members")?
            .wrappers
            .iter()
            .filter(|w| !same_agent(&w.agent, owner.subject.as_str()))
            .map(|w| w.agent.as_str())
            .collect::<std::collections::BTreeSet<_>>();
        let mut writers = Vec::new();
        for reply in replies {
            if !members.remove(reply.agent.as_str())
                || reply.wrapper.kind != WrapperKind::AgentSecret
                || envelope.wrappers.iter().any(|w| w.id == reply.wrapper.id)
            {
                return Err("Unexpected pairing response".into());
            }
            verify(
                &reply.agent,
                &reply.message(&self.signature)?,
                &reply.signature,
            )?;
            envelope.wrappers.push(reply.wrapper);
            writers.push(reply.writer);
        }
        if !members.is_empty() {
            return Err("Missing pairing response".into());
        }
        Ok(Rekey {
            previous_epoch: epoch.checked_sub(1).ok_or("Invalid epoch")?,
            envelope: envelope.to_json()?,
            writers,
        })
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[derive(Serialize, Deserialize)]
pub struct Writer {
    pub writer_id: String,
    pub lane_device_pubkey: String,
}

#[derive(Serialize, Deserialize)]
pub struct Acceptance {
    agent: String,
    writer: Writer,
    wrapper: Wrapper,
    signature: String,
}

impl Acceptance {
    fn message(&self, offer: &str) -> AtomicResult<Vec<u8>> {
        Ok(serde_json::to_vec(&(
            "atomic.shared-vault.accept.v1",
            offer,
            &self.agent,
            &self.writer,
            &self.wrapper,
        ))?)
    }
}

#[derive(Serialize)]
pub struct Rekey {
    pub previous_epoch: u32,
    pub envelope: String,
    pub writers: Vec<Writer>,
}

/// Fields consumed from GET /key. Compare with the paired vault and current
/// epoch reported by GET /state before opening.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StoredKey {
    pub drive_pseudonym: String,
    pub key_epoch: u32,
    pub envelope: String,
}

/// Monotonic counters from the authenticated service, including history
/// retained from earlier key epochs. The store view contains current keys.
pub struct Heads {
    pub drive_pseudonym: String,
    pub key_epoch: u32,
    pub lanes: BTreeMap<String, u32>,
    pub last_checkpoint: u64,
}

/// A single native device. Its lane is exclusive to this store: the host asks
/// [`crate::vault::lane::begin_lane`] for it, with the same heads as the pass.
/// Hosts signal on a local change, a content-free notification, reconnect or
/// resume. No polling timer. Startup also reconciles missed notifications.
pub struct Session<'a> {
    db: &'a Db,
    drive: Subject,
    agent: String,
    owner: String,
    namespace: String,
    lane: String,
    key: DriveVaultKey,
    pending: bool,
    /// Older checkpoints nothing contains yet, from GET /state.
    unsuperseded: Vec<u64>,
}

impl<'a> Session<'a> {
    pub fn connect(
        db: &'a Db,
        drive: Subject,
        owner: &str,
        epoch: u32,
        pseudonym: &str,
        record: &StoredKey,
        device: [u8; 32],
    ) -> AtomicResult<Self> {
        let agent = db.get_default_agent()?;
        if !valid_id(pseudonym)
            || epoch == 0
            || record.drive_pseudonym != pseudonym
            || record.key_epoch != epoch
        {
            return Err("Unexpected Cloud Vault or key epoch".into());
        }
        let envelope = SecretEnvelope::from_json(&record.envelope)?;
        let raw = envelope.unwrap_secret(&Unlock::AgentSecret(&vault_proof(&agent)?))?;
        let key = DriveVaultKey::from_bytes(
            raw.try_into().map_err(|_| "Invalid drive key length")?,
            epoch,
        );
        if let Ok(root) = db.get_resource_shallow(&drive) {
            if !root
                .genesis_signer()
                .is_some_and(|id| same_agent(&id, owner))
            {
                return Err("Unexpected drive creator".into());
            }
        }
        Ok(Self {
            db,
            drive,
            owner: owner.into(),
            agent: agent.subject.to_string(),
            namespace: pseudonym.into(),
            lane: hex::encode(device),
            key,
            pending: true,
            unsuperseded: Vec::new(),
        })
    }

    pub fn signal(&mut self) {
        self.pending = true;
    }

    fn usage(&self) -> VaultUse {
        if same_agent(&self.agent, &self.owner) {
            VaultUse::SharedPublisher
        } else {
            VaultUse::SharedWriter
        }
    }

    /// Import what other devices stored in this epoch. Returns the lane heads,
    /// raised by what is listed, and the newest listed checkpoint.
    async fn pull(
        &self,
        vault: &dyn VaultObjectStore,
        remote: &Heads,
    ) -> AtomicResult<(BTreeMap<String, u32>, u64)> {
        if !same_agent(
            &self.db.get_default_agent()?.subject.to_string(),
            &self.agent,
        ) {
            return Err("Vault account changed".into());
        }
        if remote.key_epoch != self.key.epoch() || remote.drive_pseudonym != self.namespace {
            return Err("Refresh the Cloud Vault key before syncing".into());
        }
        let prefix = drive_prefix(&self.namespace);
        let keys = vault.list(&prefix)?;
        let mut heads = remote.lanes.clone();
        let mut checkpoint = 0;
        for key in &keys {
            if !key.starts_with(&prefix) {
                return Err("Object outside vault namespace".into());
            }
            if let Some((lane, n)) = parse_segment_key(key) {
                let head = heads.entry(lane).or_default();
                *head = (*head).max(n);
            }
            if let Some(n) = parse_checkpoint_key(key) {
                checkpoint = checkpoint.max(n);
            }
        }
        if self.usage() == VaultUse::SharedWriter && checkpoint == 0 {
            return Err("Waiting for owner's first checkpoint".into());
        }
        let state = read_lane_state(self.db, &self.namespace, &self.lane);
        let plan = plan_pull(
            &state,
            &self.lane,
            &heads,
            &keys,
            checkpoint,
            &self.unsuperseded,
        );
        if !plan.objects.is_empty() {
            let got = import_scoped(
                self.db,
                &self.key,
                vault,
                &plan.objects,
                Some((&self.namespace, &self.lane)),
                Some(&self.drive),
                self.usage(),
            )
            .await?;
            if got.objects_unreadable != 0 || got.out_of_scope != 0 {
                return Err("Incomplete shared drive import".into());
            }
        }
        Ok((heads, checkpoint))
    }

    /// The host supplies confirmed objects for this epoch only, with the
    /// high-water marks from /state across ALL epochs. Never reuse an object
    /// number after rotation or pruning. A failed or cancelled
    /// pass stays pending. The host schedules retries with backoff.
    pub async fn prepare<'s>(
        &'s mut self,
        vault: &dyn VaultObjectStore,
        remote: &Heads,
    ) -> AtomicResult<Option<Prepared<'s, 'a>>> {
        if !self.pending {
            return Ok(None);
        }
        let (heads, checkpoint) = self.pull(vault, remote).await?;
        let root = self.db.get_resource_shallow(&self.drive)?;
        let Value::ResourceArray(writers) = root.get(urls::WRITE)? else {
            return Err("Missing writers".into());
        };
        if !root.has_class(urls::DRIVE)
            || !root
                .genesis_signer()
                .is_some_and(|id| same_agent(&id, &self.owner))
            || !writers
                .iter()
                .any(|id| same_agent(&id.to_string(), &self.agent))
        {
            return Err("Drive creator or writer mismatch".into());
        }
        let segment = heads
            .get(&self.lane)
            .copied()
            .unwrap_or_default()
            .checked_add(1)
            .ok_or("Lane full")?;
        let sent = export_scoped(
            self.db,
            &self.drive,
            &self.key,
            vault,
            &self.namespace,
            &self.lane,
            segment,
            checkpoint
                .max(remote.last_checkpoint)
                .checked_add(1)
                .ok_or("Checkpoint space exhausted")?,
            checkpoint > 0,
            &heads,
            CheckpointPolicy::default(),
            crate::vault::parts::ObjectSplit::WHOLE,
            self.usage(),
        )
        .await?;
        let Some(summary) = sent else {
            self.pending = false;
            return Ok(None);
        };
        if summary.too_large {
            return Err("Vault object too large".into());
        }
        Ok(Some(Prepared {
            sealed: vault.get(&summary.object_key)?,
            session: self,
            summary,
            segment,
        }))
    }

    /// Check locally before making any HTTP request, including GET /state.
    pub fn pending(&self) -> bool {
        self.pending
    }

    #[cfg(test)]
    async fn flush(
        &mut self,
        vault: &dyn VaultObjectStore,
        remote: &Heads,
    ) -> AtomicResult<Option<BackupSummary>> {
        self.prepare(vault, remote)
            .await?
            .map(Prepared::confirm)
            .transpose()
    }
}

/// A staged upload borrows the session until it is confirmed or dropped.
/// Dropping the receipt on a failed upload leaves the cursor unchanged.
#[must_use]
pub struct Prepared<'s, 'a> {
    session: &'s mut Session<'a>,
    pub summary: BackupSummary,
    segment: u32,
    sealed: Vec<u8>,
}

/// Body of POST /upload-urls for one whole sealed object. `shared` keeps a
/// personal backup from publishing agent profiles into a shared vault. The
/// hashes say which bytes the number stands for: the service gives a number to
/// one object only.
fn upload_request(object_key: &str, epoch: u32, sealed: &[u8]) -> serde_json::Value {
    let mut object = serde_json::json!({
        "key_epoch": epoch,
        "size_bytes": sealed.len(),
        "content_hash": content_hash(sealed),
        "content_md5": STANDARD.encode(Md5::digest(sealed)),
    });
    if let Some(n) = parse_checkpoint_key(object_key) {
        object["kind"] = "checkpoint".into();
        object["checkpoint_n"] = n.into();
    } else if let Some((lane, segment)) = parse_segment_key(object_key) {
        object["kind"] = "pack".into();
        object["lane_device_pubkey"] = lane.into();
        object["segment"] = segment.into();
    }
    serde_json::json!({"shared":true,"objects":[object]})
}

fn content_hash(sealed: &[u8]) -> String {
    hex::encode(Sha256::digest(sealed))
}

impl Prepared<'_, '_> {
    /// Body of POST /upload-urls.
    pub fn upload_request(&self) -> serde_json::Value {
        upload_request(
            &self.summary.object_key,
            self.session.key.epoch(),
            &self.sealed,
        )
    }

    /// Call only after successful confirm-upload and, for a checkpoint,
    /// publication of its coverage. Queue any intervening signals afterwards.
    pub fn confirm(self) -> AtomicResult<BackupSummary> {
        let session = self.session;
        commit_lane_state(session.db, &session.namespace, &session.lane, self.segment)?;
        session.pending = false;
        Ok(self.summary)
    }
}

#[cfg(test)]
mod tests;
