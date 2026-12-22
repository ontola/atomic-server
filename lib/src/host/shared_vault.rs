//! Opt-in, native shared-drive experiment for mutually trusted writers.
//!
//! Exchange enrollment and grant over the paired channel. They identify the
//! participants and must not go into object storage. Only sealed vault objects
//! go there. The owner and current epoch must come from trusted pairing state,
//! never from the grant or the storage service. This does not confer server ACLs.

use super::conversations::vault_proof;
use crate::agents::{agent_key, decode_base64, same_agent, sign_as, Agent};
use crate::conversation::{self, Keyring, Member};
use crate::db::Db;
use crate::errors::AtomicResult;
use crate::storelike::Storelike;
use crate::vault::dek::DriveVaultKey;
use crate::vault::store::VaultObjectStore;
use crate::vault::sync::{
    commit_lane_state, drive_prefix, export_scoped, import_scoped, parse_checkpoint_key,
    parse_segment_key, plan_pull, read_lane_state, BackupSummary, CheckpointPolicy, VaultUse,
};
use crate::{urls, Subject, Value};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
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

/// One fresh drive key, sealed using Atomic's existing hybrid group encryption.
/// Keep this grant for recovery. Never generate two grants for the same epoch.
#[derive(Serialize, Deserialize)]
pub struct Grant {
    namespace: String,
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

impl Grant {
    fn message(&self, context: &str) -> AtomicResult<Vec<u8>> {
        Ok(serde_json::to_vec(&(
            "atomic.shared-vault.grant.v1",
            context,
            &self.namespace,
            &self.ring,
            &self.sealed,
        ))?)
    }

    /// The owner explicitly selects existing writers. An empty set rotates
    /// back to owner-only. Publish a full checkpoint in a fresh namespace
    /// after rotation, then retire the previous namespace.
    pub async fn issue(
        store: &Db,
        drive: &Subject,
        epoch: u32,
        writers: &[Enrollment],
    ) -> AtomicResult<Self> {
        let owner = store.get_default_agent()?;
        let root = store.get_resource_shallow(drive)?;
        if epoch == 0
            || !root.has_class(urls::DRIVE)
            || crate::identifiers::canonicalize_scheme(&drive.pure_id())
                == crate::identifiers::canonicalize_scheme(
                    &Subject::from_raw(&store.private_drive_subject()?, None).pure_id(),
                )
        {
            return Err("Expected a non-private drive and a positive epoch".into());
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
        let sealed = conversation::seal_message(&group, &context, key.expose_secret())?;
        let mut grant = Self {
            namespace: hex::encode(rand::random::<[u8; 32]>()),
            ring,
            sealed,
            signature: String::new(),
        };
        grant.signature = sign_as(&owner, &grant.message(&context)?).await?;
        Ok(grant)
    }

    /// Verify the pinned owner, drive and exact expected epoch before opening.
    fn open(
        &self,
        agent: &Agent,
        drive: &Subject,
        owner: &str,
        epoch: u32,
    ) -> AtomicResult<DriveVaultKey> {
        let context = binding(drive, owner, epoch)?;
        verify(owner, &self.message(&context)?, &self.signature)?;
        let group = self
            .ring
            .open_current(&agent.subject.to_string(), &vault_proof(agent)?)?;
        let raw = conversation::open_message(&[group], &context, &self.sealed)?;
        Ok(DriveVaultKey::from_bytes(
            raw.try_into().map_err(|_| "Invalid drive key length")?,
            epoch,
        ))
    }
}

/// A single native device. One stable, exclusive lane per installation.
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
}

impl<'a> Session<'a> {
    pub fn connect(
        db: &'a Db,
        drive: Subject,
        owner: &str,
        epoch: u32,
        grant: &Grant,
        device: [u8; 32],
    ) -> AtomicResult<Self> {
        let agent = db.get_default_agent()?;
        let key = grant.open(&agent, &drive, owner, epoch)?;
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
            namespace: grant.namespace.clone(),
            lane: hex::encode(device),
            key,
            pending: true,
        })
    }

    pub fn signal(&mut self) {
        self.pending = true;
    }

    /// Run serially against a consistent object store. A failed or cancelled
    /// pass stays pending. The host schedules retries with backoff.
    pub async fn flush(
        &mut self,
        vault: &dyn VaultObjectStore,
    ) -> AtomicResult<Option<BackupSummary>> {
        if !self.pending {
            return Ok(None);
        }
        if !same_agent(
            &self.db.get_default_agent()?.subject.to_string(),
            &self.agent,
        ) {
            return Err("Vault account changed".into());
        }
        let prefix = drive_prefix(&self.namespace);
        let keys = vault.list(&prefix)?;
        let mut heads = BTreeMap::<String, u32>::new();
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
        let owner = same_agent(&self.agent, &self.owner);
        let usage = if owner {
            VaultUse::SharedPublisher
        } else {
            VaultUse::SharedWriter
        };
        if !owner && checkpoint == 0 {
            return Err("Waiting for owner's first checkpoint".into());
        }
        let state = read_lane_state(self.db, &self.namespace, &self.lane);
        let plan = plan_pull(&state, &self.lane, &heads, &keys, checkpoint, &[]);
        if !plan.objects.is_empty() {
            let got = import_scoped(
                self.db,
                &self.key,
                vault,
                &plan.objects,
                Some((&self.namespace, &self.lane)),
                Some(&self.drive),
                usage,
            )
            .await?;
            if got.objects_unreadable != 0 || got.out_of_scope != 0 {
                return Err("Incomplete shared drive import".into());
            }
        }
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
                .checked_add(1)
                .ok_or("Checkpoint space exhausted")?,
            checkpoint > 0,
            &heads,
            CheckpointPolicy::default(),
            crate::vault::parts::ObjectSplit::WHOLE,
            usage,
        )
        .await?;
        if let Some(summary) = &sent {
            if summary.too_large {
                return Err("Vault object too large".into());
            }
            commit_lane_state(self.db, &self.namespace, &self.lane, segment)?;
        }
        self.pending = false;
        Ok(sent)
    }
}

#[cfg(test)]
mod tests;
