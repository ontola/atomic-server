//! Account-bound recipient keys and authenticated packs for a shared Vault.
//! The owner and drive are supplied by the pairing context, independently of
//! the relay. A membership change always creates a fresh key and wrapper set.

use super::dek::DriveVaultKey;
use super::envelope::{self, ObjectKind};
use crate::agents::{decode_base64, encode_base64, sign_message, Agent};
use crate::conversation::{self, Keyring, Member};
use crate::errors::AtomicResult;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const MAX_MEMBERS: usize = 64;

fn signed(agent: &Agent, message: &[u8]) -> AtomicResult<String> {
    sign_message(
        message,
        agent.private_key.as_deref().ok_or("missing signing key")?,
    )
}

fn verify(agent: &str, message: &[u8], signature: &str) -> AtomicResult<()> {
    let key = crate::identifiers::agent_public_key(agent).ok_or("expected an agent DID")?;
    let raw: [u8; 32] = decode_base64(key)?
        .try_into()
        .map_err(|_| "invalid signing key")?;
    if crate::identifiers::agent_subject(&encode_base64(&raw)) != agent {
        return Err("expected a canonical agent DID".into());
    }
    let key = ed25519_dalek::VerifyingKey::from_bytes(&raw).map_err(|_| "invalid signing key")?;
    let signature = ed25519_dalek::Signature::from_slice(&decode_base64(signature)?)
        .map_err(|_| "invalid signature length")?;
    key.verify_strict(message, &signature)
        .map_err(|_| "invalid shared vault signature".into())
}

fn proof(agent: &Agent) -> AtomicResult<Vec<u8>> {
    decode_base64(&signed(
        agent,
        super::secret_envelope::AGENT_VAULT_PROOF_MESSAGE,
    )?)
}

fn message<T: Serialize>(purpose: &str, value: T) -> AtomicResult<Vec<u8>> {
    serde_json::to_vec(&("atomic-shared-vault/v1", purpose, value))
        .map_err(|e| e.to_string().into())
}

/// A public, self-signed assertion. Compare its agent with the intended drive
/// member before granting access. The secret vault proof never leaves a client.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Recipient {
    pub member: Member,
    signature: String,
}

impl Recipient {
    pub fn register(agent: &Agent) -> AtomicResult<Self> {
        let proof = proof(agent)?;
        let member = Member {
            agent: agent.subject.to_string(),
            encryption_key: conversation::encryption_public_key(&proof),
            hybrid_key: Some(conversation::hybrid_public_key(&proof)),
        };
        let signature = signed(agent, &message("recipient", &member)?)?;
        let recipient = Self { member, signature };
        recipient.verify()?;
        Ok(recipient)
    }

    pub fn verify(&self) -> AtomicResult<()> {
        if self.member.hybrid_key.is_none() {
            return Err("missing shared vault hybrid key".into());
        }
        verify(
            &self.member.agent,
            &message("recipient", &self.member)?,
            &self.signature,
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Reader,
    Writer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Grant {
    pub drive: String,
    pub owner: String,
    pub epoch: u32,
    pub roles: BTreeMap<String, Role>,
    keyring: Keyring,
    wrapped: String,
    signature: String,
}

impl Grant {
    /// Identifies this exact signed roster and key, including across re-enrollment.
    pub fn id(&self) -> &str {
        &self.signature
    }

    /// `members` contains the identities the owner selected, with each signed
    /// key assertion checked against that independently selected identity.
    pub fn rotate(
        owner: &Agent,
        drive: &str,
        previous_epoch: u32,
        members: &BTreeMap<String, (Role, Recipient)>,
    ) -> AtomicResult<Self> {
        if members.len() > MAX_MEMBERS || drive.is_empty() {
            return Err("invalid shared vault roster or drive".into());
        }
        let owner_id = owner.subject.to_string();
        if !matches!(members.get(&owner_id), Some((Role::Writer, _))) {
            return Err("shared vault owner must remain a writer".into());
        }
        let epoch = previous_epoch
            .checked_add(1)
            .ok_or("shared vault epoch overflow")?;
        let mut roles = BTreeMap::new();
        let mut recipients = Vec::new();
        for (id, (role, recipient)) in members {
            recipient.verify()?;
            if recipient.member.agent != *id {
                return Err("recipient key belongs to another agent".into());
            }
            roles.insert(id.clone(), *role);
            recipients.push(recipient.member.clone());
        }
        let mut keyring = Keyring::default();
        keyring.add_epoch(&recipients)?;
        let group = keyring.open_current(&owner_id, &proof(owner)?)?;
        let key = DriveVaultKey::generate(epoch);
        let scope = grant_scope(drive, &owner_id, epoch)?;
        let wrapped = conversation::seal_message(&group, &scope, key.expose_secret())?;
        let mut grant = Self {
            drive: drive.into(),
            owner: owner_id,
            epoch,
            roles,
            keyring,
            wrapped,
            signature: String::new(),
        };
        grant.signature = signed(owner, &grant.signing_bytes()?)?;
        Ok(grant)
    }

    fn signing_bytes(&self) -> AtomicResult<Vec<u8>> {
        message(
            "grant",
            (
                &self.drive,
                &self.owner,
                self.epoch,
                &self.roles,
                &self.keyring,
                &self.wrapped,
            ),
        )
    }

    pub fn verify(&self, drive: &str, owner: &str, epoch: u32) -> AtomicResult<()> {
        if self.drive != drive
            || self.owner != owner
            || self.epoch != epoch
            || epoch == 0
            || self.roles.len() > MAX_MEMBERS
            || self.roles.get(owner) != Some(&Role::Writer)
        {
            return Err("unexpected shared vault grant".into());
        }
        verify(owner, &self.signing_bytes()?, &self.signature)
    }

    pub fn open(
        &self,
        agent: &Agent,
        drive: &str,
        owner: &str,
        epoch: u32,
    ) -> AtomicResult<DriveVaultKey> {
        self.verify(drive, owner, epoch)?;
        let id = agent.subject.to_string();
        if !self.roles.contains_key(&id) {
            return Err("no shared vault grant for agent".into());
        }
        let keys = self.keyring.open(&id, &proof(agent)?)?;
        let bytes =
            conversation::open_message(&keys, &grant_scope(drive, owner, epoch)?, &self.wrapped)?;
        Ok(DriveVaultKey::from_bytes(
            bytes.try_into().map_err(|_| "invalid wrapped drive key")?,
            epoch,
        ))
    }
}

fn grant_scope(drive: &str, owner: &str, epoch: u32) -> AtomicResult<String> {
    Ok(encode_base64(&message("drive key", (drive, owner, epoch))?))
}

/// Detached metadata. A reader holds the symmetric key but cannot sign as a
/// writer. Keep this alongside the one ciphertext in the relay ledger.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackSignature {
    pub author: String,
    pub digest: String,
    signature: String,
}

impl PackSignature {
    pub fn seal(
        agent: &Agent,
        grant: &Grant,
        key: &DriveVaultKey,
        bytes: &[u8],
    ) -> AtomicResult<(Self, Vec<u8>)> {
        let author = agent.subject.to_string();
        if grant.roles.get(&author) != Some(&Role::Writer) || key.epoch() != grant.epoch {
            return Err("writer and current epoch required".into());
        }
        let sealed = envelope::seal(key, ObjectKind::Pack, bytes)?;
        let digest = blake3::hash(&sealed).to_hex().to_string();
        let signature = signed(
            agent,
            &message("pack", (&grant.signature, &author, &digest))?,
        )?;
        Ok((
            Self {
                author,
                digest,
                signature,
            },
            sealed,
        ))
    }

    /// The relay can run this check without the ciphertext or the key.
    /// Caller verifies the stored grant against the trusted owner first.
    pub fn check_writer(&self, grant: &Grant) -> AtomicResult<()> {
        if grant.roles.get(&self.author) != Some(&Role::Writer)
            || self.digest.len() != 64
            || !self
                .digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("invalid writer or digest".into());
        }
        verify(
            &self.author,
            &message("pack", (&grant.signature, &self.author, &self.digest))?,
            &self.signature,
        )
    }

    pub fn open(&self, grant: &Grant, key: &DriveVaultKey, sealed: &[u8]) -> AtomicResult<Vec<u8>> {
        self.check_writer(grant)?;
        if key.epoch() != grant.epoch || self.digest != blake3::hash(sealed).to_hex().as_str() {
            return Err("shared vault pack does not match its descriptor".into());
        }
        let (header, bytes) = envelope::open(key, sealed)?;
        if header.kind != ObjectKind::Pack {
            return Err("expected a shared vault pack".into());
        }
        Ok(bytes)
    }
}
