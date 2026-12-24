//! End-to-end encryption for conversations: direct messages and group chats.
//!
//! A conversation is a drive its members share. Whoever hosts it stores and
//! forwards ciphertext: it still verifies commit signatures and the ACL, which
//! stay plaintext, but it never sees what a message says. Design notes:
//! `planning/encrypted-conversations.md`.
//!
//! Three pieces:
//!
//! - **An agent's encryption keys.** An X25519 key and an X-Wing (X25519 +
//!   ML-KEM-768) key, both derived from the agent's vault proof (its
//!   deterministic signature over a fixed message, see
//!   [`crate::vault::secret_envelope::AGENT_VAULT_PROOF_MESSAGE`]) under their
//!   own context strings. Every device that holds the agent derives the same
//!   keys, so a new device or a restored identity reads every past
//!   conversation. The public halves are published on the Agent resource.
//! - **A [`Keyring`]** per conversation: one random key per epoch, wrapped to
//!   each member's public key. An epoch is wrapped with X-Wing when every
//!   member has published an X-Wing key, so a stored wrapper cannot be opened
//!   by a future quantum computer, and with plain X25519 otherwise. A
//!   membership change starts a new epoch, so someone who leaves cannot read
//!   what follows.
//! - **Sealed messages.** XChaCha20-Poly1305 under a per-message key derived
//!   from the epoch key and a random message id. The header and the
//!   conversation's subject are associated data, so a ciphertext cannot be
//!   moved into another conversation. Revealing one message's key (to report
//!   abuse) reveals nothing else.
//! - **Sealed files.** An attachment is encrypted under its own random key,
//!   which travels only inside the sealed message that carries it. See
//!   [`seal_file`].

use crate::errors::AtomicResult;
use chacha20poly1305::aead::{Aead, AeadInPlace, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use x25519_dalek::{PublicKey, StaticSecret};
use x_wing::{
    DecapsulationKeyRejectNonContrib, Decapsulator, EncapsulationKey, KeyExport, TryDecapsulate,
};

/// Turns the vault proof into the agent's X25519 secret. Distinct from the
/// vault's own context, so the same proof yields unrelated keys.
const ENCRYPTION_KEY_CONTEXT: &str = "atomic 2026 agent conversation encryption key";
/// Turns the vault proof into the seed of the agent's X-Wing key.
const HYBRID_KEY_CONTEXT: &str = "atomic 2026 agent conversation hybrid key";
/// Turns an X25519 shared secret into the key that wraps an epoch key.
const WRAP_CONTEXT: &str = "atomic 2026 conversation key wrap";
/// Turns an X-Wing shared secret into the key that wraps an epoch key.
const HYBRID_WRAP_CONTEXT: &str = "atomic 2026 conversation hybrid key wrap";
/// Turns an epoch key and a message id into that message's key.
const MESSAGE_CONTEXT: &str = "atomic 2026 sealed message key";
/// Prefixes the associated data of a sealed file, so a file ciphertext can
/// never be read as a message or the other way around.
const FILE_CONTEXT: &str = "atomic 2026 conversation file";

/// The keyring format of classical (X25519) wrappers.
pub const KEYRING_FORMAT: u32 = 1;
/// The format of a keyring that holds at least one X-Wing wrapper.
pub const KEYRING_FORMAT_HYBRID: u32 = 2;
const SEALED_VERSION: u8 = 1;
const FILE_VERSION: u8 = 1;
/// version (1) + nonce (24); the AEAD tag (16) follows the ciphertext.
const FILE_HEADER_LEN: usize = 1 + NONCE_LEN;
const FILE_TAG_LEN: usize = 16;
const KEY_LEN: usize = 32;
/// An X-Wing public key: ML-KEM-768 (1184) + X25519 (32).
const HYBRID_KEY_LEN: usize = x_wing::ENCAPSULATION_KEY_SIZE;
const NONCE_LEN: usize = 24;
const MESSAGE_ID_LEN: usize = 16;
/// version (1) + epoch (4, big-endian) + message id (16) + nonce (24).
const SEALED_HEADER_LEN: usize = 1 + 4 + MESSAGE_ID_LEN + NONCE_LEN;

fn b64(bytes: &[u8]) -> String {
    crate::agents::encode_base64(bytes)
}

fn unb64_array<const N: usize>(text: &str, what: &str) -> AtomicResult<[u8; N]> {
    crate::agents::decode_base64(text)?
        .try_into()
        .map_err(|_| format!("{what} has the wrong length").into())
}

/// The agent's X25519 secret, derived from its vault proof.
fn encryption_secret(vault_proof: &[u8]) -> StaticSecret {
    StaticSecret::from(blake3::derive_key(ENCRYPTION_KEY_CONTEXT, vault_proof))
}

/// The public key others encrypt to, base64url. Published on the Agent
/// resource as `encryptionKey`.
pub fn encryption_public_key(vault_proof: &[u8]) -> String {
    b64(PublicKey::from(&encryption_secret(vault_proof)).as_bytes())
}

fn hybrid_secret(vault_proof: &[u8]) -> DecapsulationKeyRejectNonContrib {
    DecapsulationKeyRejectNonContrib::from(blake3::derive_key(HYBRID_KEY_CONTEXT, vault_proof))
}

/// The public X-Wing key others encrypt to (1216 bytes, base64url). Published
/// on the Agent resource as `hybridEncryptionKey`.
pub fn hybrid_public_key(vault_proof: &[u8]) -> String {
    b64(&hybrid_secret(vault_proof).encapsulation_key().to_bytes())
}

/// One epoch's key, in the clear. Only ever held in memory.
#[derive(Clone)]
pub struct ConversationKey {
    pub epoch: u32,
    key: [u8; KEY_LEN],
}

impl ConversationKey {
    fn generate(epoch: u32) -> Self {
        let mut key = [0u8; KEY_LEN];
        rand::thread_rng().fill_bytes(&mut key);
        Self { epoch, key }
    }
}

impl std::fmt::Debug for ConversationKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConversationKey")
            .field("epoch", &self.epoch)
            .finish_non_exhaustive()
    }
}

/// A member, as the creator of an epoch sees them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    /// The agent's subject, `did:ad:agent:…`.
    pub agent: String,
    /// Their `encryptionKey`, base64url.
    pub encryption_key: String,
    /// Their `hybridEncryptionKey` (X-Wing), base64url, when they have
    /// published one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hybrid_key: Option<String>,
}

/// An epoch key sealed to one member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyWrapper {
    pub agent: String,
    /// The one-off X25519 public key the sender used for this wrapper. Empty
    /// in a hybrid wrapper, which carries `kem` instead.
    pub ephemeral: String,
    pub nonce: String,
    pub wrapped_key: String,
    /// The X-Wing ciphertext (1120 bytes, base64url) of a hybrid wrapper.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EpochKeys {
    pub epoch: u32,
    pub wrappers: Vec<KeyWrapper>,
}

/// Every epoch key of one conversation, each wrapped to that epoch's members.
///
/// Stored as JSON on the conversation's root. The host can read who has a
/// wrapper (it already knows the members from the ACL) and nothing else.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Keyring {
    /// 1 while every wrapper is classical, 2 once any epoch is hybrid.
    pub format: u32,
    pub epochs: Vec<EpochKeys>,
}

impl Default for Keyring {
    fn default() -> Self {
        Self {
            format: KEYRING_FORMAT,
            epochs: Vec::new(),
        }
    }
}

/// What the wrap key and the wrapper's associated data are bound to, so a
/// wrapper cannot be relabelled for another agent or epoch.
fn wrapper_binding(agent: &str, epoch: u32) -> Vec<u8> {
    [agent.as_bytes(), &[0], &epoch.to_be_bytes()].concat()
}

fn wrap_key_for(
    shared: &x25519_dalek::SharedSecret,
    ephemeral: &PublicKey,
    recipient: &PublicKey,
    binding: &[u8],
) -> [u8; KEY_LEN] {
    let mut hasher = blake3::Hasher::new_derive_key(WRAP_CONTEXT);
    hasher.update(shared.as_bytes());
    hasher.update(ephemeral.as_bytes());
    hasher.update(recipient.as_bytes());
    hasher.update(binding);
    *hasher.finalize().as_bytes()
}

fn aead_seal(
    key: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    msg: &[u8],
    aad: &[u8],
) -> AtomicResult<Vec<u8>> {
    XChaCha20Poly1305::new(Key::from_slice(key))
        .encrypt(XNonce::from_slice(nonce), Payload { msg, aad })
        .map_err(|_| "failed to encrypt".into())
}

fn aead_open(
    key: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    msg: &[u8],
    aad: &[u8],
) -> AtomicResult<Vec<u8>> {
    XChaCha20Poly1305::new(Key::from_slice(key))
        .decrypt(XNonce::from_slice(nonce), Payload { msg, aad })
        .map_err(|_| "could not decrypt: wrong key, or the data was altered".into())
}

fn random_nonce() -> [u8; NONCE_LEN] {
    let mut nonce = [0u8; NONCE_LEN];
    rand::thread_rng().fill_bytes(&mut nonce);
    nonce
}

fn hybrid_wrap_key_for(
    shared: &[u8],
    kem: &[u8],
    recipient: &[u8],
    binding: &[u8],
) -> [u8; KEY_LEN] {
    let mut hasher = blake3::Hasher::new_derive_key(HYBRID_WRAP_CONTEXT);
    hasher.update(shared);
    hasher.update(kem);
    hasher.update(recipient);
    hasher.update(binding);
    *hasher.finalize().as_bytes()
}

/// Checks an X-Wing public key and returns it, so a malformed key is an
/// error instead of a silent fall back to X25519.
fn parse_hybrid_key(member: &Member, text: &str) -> AtomicResult<EncapsulationKey> {
    let invalid = || format!("{} has an invalid hybrid encryption key", member.agent);
    let bytes =
        unb64_array::<HYBRID_KEY_LEN>(text, "hybrid encryption key").map_err(|_| invalid())?;
    let key = EncapsulationKey::try_from(&bytes[..]).map_err(|_| invalid())?;
    // The X25519 half comes last. A low-order point makes that half's secret
    // independent of anything the recipient holds.
    let x25519 = PublicKey::from(
        <[u8; KEY_LEN]>::try_from(&bytes[HYBRID_KEY_LEN - KEY_LEN..]).expect("32 bytes"),
    );
    if !StaticSecret::from([1u8; KEY_LEN])
        .diffie_hellman(&x25519)
        .was_contributory()
    {
        return Err(invalid().into());
    }
    Ok(key)
}

fn wrap_hybrid(
    key: &ConversationKey,
    member: &Member,
    recipient: &EncapsulationKey,
) -> AtomicResult<KeyWrapper> {
    // `encapsulate_deterministic` is "hazmat" only because the caller must
    // supply uniformly random bytes, which is what this does, once.
    let mut randomness = [0u8; 64];
    rand::thread_rng().fill_bytes(&mut randomness);
    let (kem, shared) = recipient.encapsulate_deterministic(&randomness.into());
    let binding = wrapper_binding(&member.agent, key.epoch);
    let kek = hybrid_wrap_key_for(&shared, &kem, &recipient.to_bytes(), &binding);
    let nonce = random_nonce();
    let wrapped = aead_seal(&kek, &nonce, &key.key, &binding)?;
    Ok(KeyWrapper {
        agent: member.agent.clone(),
        ephemeral: String::new(),
        nonce: b64(&nonce),
        wrapped_key: b64(&wrapped),
        kem: Some(b64(&kem)),
    })
}

fn wrap(key: &ConversationKey, member: &Member) -> AtomicResult<KeyWrapper> {
    let recipient = PublicKey::from(unb64_array::<KEY_LEN>(
        &member.encryption_key,
        "encryption key",
    )?);
    let mut ephemeral_bytes = [0u8; KEY_LEN];
    rand::thread_rng().fill_bytes(&mut ephemeral_bytes);
    let ephemeral_secret = StaticSecret::from(ephemeral_bytes);
    let ephemeral = PublicKey::from(&ephemeral_secret);
    let shared = ephemeral_secret.diffie_hellman(&recipient);
    // A low-order public key makes the shared secret independent of our
    // secret, so anyone could compute the wrap key.
    if !shared.was_contributory() {
        return Err(format!("{} has an invalid encryption key", member.agent).into());
    }
    let binding = wrapper_binding(&member.agent, key.epoch);
    let kek = wrap_key_for(&shared, &ephemeral, &recipient, &binding);
    let nonce = random_nonce();
    let wrapped = aead_seal(&kek, &nonce, &key.key, &binding)?;
    Ok(KeyWrapper {
        agent: member.agent.clone(),
        ephemeral: b64(ephemeral.as_bytes()),
        nonce: b64(&nonce),
        wrapped_key: b64(&wrapped),
        kem: None,
    })
}

fn unwrap_hybrid(
    wrapper: &KeyWrapper,
    kem: &str,
    epoch: u32,
    vault_proof: &[u8],
) -> AtomicResult<ConversationKey> {
    if !wrapper.ephemeral.is_empty() {
        return Err("a hybrid key wrapper has no ephemeral key".into());
    }
    let secret = hybrid_secret(vault_proof);
    let kem = crate::agents::decode_base64(kem)?;
    let ciphertext = x_wing::Ciphertext::try_from(&kem[..])
        .map_err(|_| "key wrapper has a ciphertext of the wrong length")?;
    let shared = secret
        .try_decapsulate(&ciphertext)
        .map_err(|_| "key wrapper has an invalid ciphertext")?;
    let binding = wrapper_binding(&wrapper.agent, epoch);
    let kek = hybrid_wrap_key_for(
        &shared,
        &kem,
        &secret.encapsulation_key().to_bytes(),
        &binding,
    );
    open_wrapped_key(&kek, wrapper, &binding, epoch)
}

fn open_wrapped_key(
    kek: &[u8; KEY_LEN],
    wrapper: &KeyWrapper,
    binding: &[u8],
    epoch: u32,
) -> AtomicResult<ConversationKey> {
    let nonce = unb64_array::<NONCE_LEN>(&wrapper.nonce, "wrapper nonce")?;
    let key: [u8; KEY_LEN] = aead_open(
        kek,
        &nonce,
        &crate::agents::decode_base64(&wrapper.wrapped_key)?,
        binding,
    )?
    .try_into()
    .map_err(|_| "wrapped conversation key has the wrong length")?;
    Ok(ConversationKey { epoch, key })
}

fn unwrap(wrapper: &KeyWrapper, epoch: u32, vault_proof: &[u8]) -> AtomicResult<ConversationKey> {
    if let Some(kem) = &wrapper.kem {
        return unwrap_hybrid(wrapper, kem, epoch, vault_proof);
    }
    let secret = encryption_secret(vault_proof);
    let recipient = PublicKey::from(&secret);
    let ephemeral = PublicKey::from(unb64_array::<KEY_LEN>(&wrapper.ephemeral, "ephemeral key")?);
    let shared = secret.diffie_hellman(&ephemeral);
    if !shared.was_contributory() {
        return Err("key wrapper has an invalid ephemeral key".into());
    }
    let binding = wrapper_binding(&wrapper.agent, epoch);
    let kek = wrap_key_for(&shared, &ephemeral, &recipient, &binding);
    open_wrapped_key(&kek, wrapper, &binding, epoch)
}

impl Keyring {
    pub fn from_json(json: &str) -> AtomicResult<Self> {
        let keyring: Self =
            serde_json::from_str(json).map_err(|e| format!("failed to parse keyring: {e}"))?;
        keyring.check_format()?;
        Ok(keyring)
    }

    /// Accepts format 1 and 2, and refuses an X-Wing wrapper in a format 1
    /// keyring: an old client would not know what to do with it, and it would
    /// be a hybrid wrapper dressed up as a classical one.
    fn check_format(&self) -> AtomicResult<()> {
        if self.format != KEYRING_FORMAT && self.format != KEYRING_FORMAT_HYBRID {
            return Err(format!(
                "unsupported keyring format {}, this build understands {KEYRING_FORMAT} and {KEYRING_FORMAT_HYBRID}",
                self.format
            )
            .into());
        }
        if self.format == KEYRING_FORMAT
            && self
                .epochs
                .iter()
                .any(|e| e.wrappers.iter().any(|w| w.kem.is_some()))
        {
            return Err("a format 1 keyring cannot hold hybrid key wrappers".into());
        }
        Ok(())
    }

    pub fn to_json(&self) -> AtomicResult<String> {
        serde_json::to_string(self).map_err(|e| format!("failed to serialize keyring: {e}").into())
    }

    pub fn current_epoch(&self) -> Option<u32> {
        self.epochs.iter().map(|e| e.epoch).max()
    }

    /// Starts a new epoch with a fresh key, wrapped to exactly `members`.
    ///
    /// Call it to create a conversation and on every membership change. Who is
    /// left out of `members` cannot read anything sealed from now on.
    ///
    /// The epoch is wrapped with X-Wing when every member has a `hybrid_key`
    /// and with X25519 otherwise: a mixed epoch would be only as strong as its
    /// weakest wrapper. A `hybrid_key` that does not parse is an error even
    /// when the epoch would be classical anyway.
    pub fn add_epoch(&mut self, members: &[Member]) -> AtomicResult<u32> {
        if members.is_empty() {
            return Err("an epoch needs at least one member, or nobody can read it".into());
        }
        self.check_format()?;
        let hybrid_keys = members
            .iter()
            .map(|m| {
                m.hybrid_key
                    .as_deref()
                    .map(|text| parse_hybrid_key(m, text))
                    .transpose()
            })
            .collect::<AtomicResult<Vec<_>>>()?;
        let epoch = self.current_epoch().map_or(0, |e| e + 1);
        let key = ConversationKey::generate(epoch);
        let wrappers = if hybrid_keys.iter().all(Option::is_some) {
            members
                .iter()
                .zip(&hybrid_keys)
                .map(|(m, hybrid)| wrap_hybrid(&key, m, hybrid.as_ref().expect("all hybrid")))
                .collect::<AtomicResult<Vec<_>>>()?
        } else {
            members
                .iter()
                .map(|m| wrap(&key, m))
                .collect::<AtomicResult<Vec<_>>>()?
        };
        if wrappers.iter().any(|w| w.kem.is_some()) {
            self.format = KEYRING_FORMAT_HYBRID;
        }
        self.epochs.push(EpochKeys { epoch, wrappers });
        Ok(epoch)
    }

    /// Every epoch key `agent` can open, oldest first. Epochs they were not a
    /// member of are skipped, not an error.
    pub fn open(&self, agent: &str, vault_proof: &[u8]) -> AtomicResult<Vec<ConversationKey>> {
        self.check_format()?;
        let mut keys = Vec::new();
        for epoch in &self.epochs {
            // A member's subject has several spellings (`atomic:agent:` or
            // `did:ad:agent:`, a padded or URL-safe key). The wrapper binds
            // the spelling it was sealed to, so only the lookup is lenient.
            if let Some(wrapper) = epoch
                .wrappers
                .iter()
                .find(|w| crate::agents::same_agent(&w.agent, agent))
            {
                keys.push(unwrap(wrapper, epoch.epoch, vault_proof)?);
            }
        }
        keys.sort_by_key(|k| k.epoch);
        Ok(keys)
    }

    /// The newest epoch key, which is what new messages are sealed with.
    pub fn open_current(&self, agent: &str, vault_proof: &[u8]) -> AtomicResult<ConversationKey> {
        let current = self
            .current_epoch()
            .ok_or("this conversation has no keys yet")?;
        self.open(agent, vault_proof)?
            .into_iter()
            .find(|k| k.epoch == current)
            .ok_or_else(|| format!("{agent} is not a member of the current epoch").into())
    }
}

fn message_key(key: &ConversationKey, message_id: &[u8]) -> [u8; KEY_LEN] {
    let mut hasher = blake3::Hasher::new_derive_key(MESSAGE_CONTEXT);
    hasher.update(&key.key);
    hasher.update(message_id);
    *hasher.finalize().as_bytes()
}

/// The parsed fixed-size prefix of a sealed message.
struct SealedHeader<'a> {
    bytes: &'a [u8],
    epoch: u32,
    message_id: &'a [u8],
    nonce: [u8; NONCE_LEN],
    ciphertext: &'a [u8],
}

fn parse_sealed(raw: &[u8]) -> AtomicResult<SealedHeader<'_>> {
    if raw.len() < SEALED_HEADER_LEN {
        return Err("sealed message is too short".into());
    }
    if raw[0] != SEALED_VERSION {
        return Err(format!("unsupported sealed message version {}", raw[0]).into());
    }
    let epoch = u32::from_be_bytes(raw[1..5].try_into().expect("four bytes"));
    let message_id = &raw[5..5 + MESSAGE_ID_LEN];
    let nonce: [u8; NONCE_LEN] = raw[5 + MESSAGE_ID_LEN..SEALED_HEADER_LEN]
        .try_into()
        .expect("nonce length");
    Ok(SealedHeader {
        bytes: &raw[..SEALED_HEADER_LEN],
        epoch,
        message_id,
        nonce,
        ciphertext: &raw[SEALED_HEADER_LEN..],
    })
}

/// The header plus the conversation it belongs to.
fn sealed_aad(header: &[u8], conversation: &str) -> Vec<u8> {
    [header, conversation.as_bytes()].concat()
}

/// Encrypts a message's payload for `conversation` (the chat it is posted
/// in) under the given epoch key. Returns base64url, the value of `sealed`.
pub fn seal_message(
    key: &ConversationKey,
    conversation: &str,
    plaintext: &[u8],
) -> AtomicResult<String> {
    let mut message_id = [0u8; MESSAGE_ID_LEN];
    rand::thread_rng().fill_bytes(&mut message_id);
    let nonce = random_nonce();
    let header = [
        &[SEALED_VERSION][..],
        &key.epoch.to_be_bytes(),
        &message_id,
        &nonce,
    ]
    .concat();
    let ciphertext = aead_seal(
        &message_key(key, &message_id),
        &nonce,
        plaintext,
        &sealed_aad(&header, conversation),
    )?;
    Ok(b64(&[header, ciphertext].concat()))
}

/// The epoch a sealed message was written in, readable without any key.
pub fn sealed_epoch(sealed: &str) -> AtomicResult<u32> {
    Ok(parse_sealed(&crate::agents::decode_base64(sealed)?)?.epoch)
}

/// Decrypts a sealed message with whichever of `keys` matches its epoch.
pub fn open_message(
    keys: &[ConversationKey],
    conversation: &str,
    sealed: &str,
) -> AtomicResult<Vec<u8>> {
    let raw = crate::agents::decode_base64(sealed)?;
    let header = parse_sealed(&raw)?;
    let key = keys
        .iter()
        .find(|k| k.epoch == header.epoch)
        .ok_or_else(|| format!("no key for epoch {}", header.epoch))?;
    aead_open(
        &message_key(key, header.message_id),
        &header.nonce,
        header.ciphertext,
        &sealed_aad(header.bytes, conversation),
    )
}

/// The key of one message, base64url, for reporting it. Whoever receives it
/// can read that message and no other.
pub fn reveal_message_key(keys: &[ConversationKey], sealed: &str) -> AtomicResult<String> {
    let raw = crate::agents::decode_base64(sealed)?;
    let header = parse_sealed(&raw)?;
    let key = keys
        .iter()
        .find(|k| k.epoch == header.epoch)
        .ok_or_else(|| format!("no key for epoch {}", header.epoch))?;
    Ok(b64(&message_key(key, header.message_id)))
}

/// Opens one message with a key from [`reveal_message_key`].
pub fn open_revealed_message(
    message_key: &str,
    conversation: &str,
    sealed: &str,
) -> AtomicResult<Vec<u8>> {
    let key = unb64_array::<KEY_LEN>(message_key, "message key")?;
    let raw = crate::agents::decode_base64(sealed)?;
    let header = parse_sealed(&raw)?;
    aead_open(
        &key,
        &header.nonce,
        header.ciphertext,
        &sealed_aad(header.bytes, conversation),
    )
}

/// Seals a short private value for whoever holds `key`, bound to `aad` (what
/// it belongs to): base64url of `version(1) | nonce(24) | ciphertext+tag`.
pub(crate) fn seal_value(key: &[u8; KEY_LEN], aad: &str, plaintext: &[u8]) -> AtomicResult<String> {
    let nonce = random_nonce();
    let mut out = vec![SEALED_VERSION];
    out.extend_from_slice(&nonce);
    out.extend(aead_seal(key, &nonce, plaintext, aad.as_bytes())?);
    Ok(b64(&out))
}

/// Opens what [`seal_value`] made.
pub(crate) fn open_value(key: &[u8; KEY_LEN], aad: &str, sealed: &str) -> AtomicResult<Vec<u8>> {
    let raw = crate::agents::decode_base64(sealed)?;
    match raw.split_first() {
        Some((&SEALED_VERSION, rest)) if rest.len() > NONCE_LEN => {
            let (nonce, ciphertext) = rest.split_at(NONCE_LEN);
            let nonce = nonce.try_into().map_err(|_| "bad nonce")?;
            aead_open(key, nonce, ciphertext, aad.as_bytes())
        }
        _ => Err("not a sealed value".into()),
    }
}

fn file_aad(conversation: &str) -> Vec<u8> {
    [FILE_CONTEXT.as_bytes(), conversation.as_bytes()].concat()
}

/// Encrypts an attachment for `conversation`. Returns the file key (base64url)
/// and the ciphertext, laid out as `version(1) | nonce(24) | ciphertext+tag`.
///
/// The key is random and belongs to this file alone. It is not derived from
/// the conversation's epoch key: it travels only inside the sealed message
/// that references the file, so rotating the epoch later changes nothing, and
/// revealing one attachment's key reveals nothing else. The conversation's
/// subject is associated data, so the ciphertext cannot be moved into another
/// conversation. Sealing the same bytes twice gives unrelated ciphertexts.
pub fn seal_file(conversation: &str, plaintext: &[u8]) -> AtomicResult<(String, Vec<u8>)> {
    let mut key = [0u8; KEY_LEN];
    rand::thread_rng().fill_bytes(&mut key);
    let nonce = random_nonce();
    // One allocation: header, then the plaintext, encrypted where it lies.
    let mut out = Vec::with_capacity(FILE_HEADER_LEN + plaintext.len() + FILE_TAG_LEN);
    out.push(FILE_VERSION);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(plaintext);
    let tag = XChaCha20Poly1305::new(Key::from_slice(&key))
        .encrypt_in_place_detached(
            XNonce::from_slice(&nonce),
            &file_aad(conversation),
            &mut out[FILE_HEADER_LEN..],
        )
        .map_err(|_| "failed to encrypt the file")?;
    out.extend_from_slice(&tag);
    Ok((b64(&key), out))
}

/// Decrypts what [`seal_file`] produced, given the conversation it was sealed
/// for and the key from the message that references it.
pub fn open_file(conversation: &str, key: &str, sealed: &[u8]) -> AtomicResult<Vec<u8>> {
    let key = unb64_array::<KEY_LEN>(key, "file key")?;
    if sealed.len() < FILE_HEADER_LEN + FILE_TAG_LEN {
        return Err("sealed file is too short".into());
    }
    if sealed[0] != FILE_VERSION {
        return Err(format!("unsupported sealed file version {}", sealed[0]).into());
    }
    let nonce = &sealed[1..FILE_HEADER_LEN];
    let (body, tag) =
        sealed[FILE_HEADER_LEN..].split_at(sealed.len() - FILE_HEADER_LEN - FILE_TAG_LEN);
    let mut plaintext = body.to_vec();
    XChaCha20Poly1305::new(Key::from_slice(&key))
        .decrypt_in_place_detached(
            XNonce::from_slice(nonce),
            &file_aad(conversation),
            &mut plaintext,
            tag.into(),
        )
        .map_err(|_| "could not decrypt the file: wrong key, or the data was altered")?;
    Ok(plaintext)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: &str = "did:ad:conversation-room";

    fn proof(byte: u8) -> Vec<u8> {
        vec![byte; 64]
    }

    fn member(name: &str, byte: u8) -> Member {
        Member {
            agent: format!("did:ad:agent:{name}"),
            encryption_key: encryption_public_key(&proof(byte)),
            hybrid_key: None,
        }
    }

    /// A member who has published an X-Wing key as well.
    fn hybrid_member(name: &str, byte: u8) -> Member {
        Member {
            hybrid_key: Some(hybrid_public_key(&proof(byte))),
            ..member(name, byte)
        }
    }

    fn hybrid_keyring() -> Keyring {
        let mut keyring = Keyring::default();
        keyring
            .add_epoch(&[hybrid_member("alice", 1), hybrid_member("bob", 2)])
            .unwrap();
        keyring
    }

    fn alice() -> &'static str {
        "did:ad:agent:alice"
    }

    fn bob() -> &'static str {
        "did:ad:agent:bob"
    }

    fn two_person_keyring() -> Keyring {
        let mut keyring = Keyring::default();
        keyring
            .add_epoch(&[member("alice", 1), member("bob", 2)])
            .unwrap();
        keyring
    }

    #[test]
    fn a_keyring_opens_for_any_spelling_of_a_member() {
        // Sealed to `did:ad:agent:`, opened by `atomic:agent:`.
        let keyring = two_person_keyring();
        let alice = keyring
            .open_current("atomic:agent:alice", &proof(1))
            .unwrap();
        let bob = keyring.open("atomic:agent:bob", &proof(2)).unwrap();
        let sealed = seal_message(&alice, ROOM, b"hi").unwrap();
        assert_eq!(open_message(&bob, ROOM, &sealed).unwrap(), b"hi");

        // Sealed to `atomic:agent:` with a padded standard-alphabet key,
        // opened by `did:ad:agent:` with the URL-safe key without padding.
        let mut keyring = Keyring::default();
        let mut carol = member("x", 3);
        carol.agent = "atomic:agent:ab+c/d==".into();
        keyring.add_epoch(&[carol, member("dave", 4)]).unwrap();
        assert!(keyring
            .open_current("did:ad:agent:ab-c_d", &proof(3))
            .is_ok());

        // Another agent is still not a member.
        assert!(keyring
            .open_current("atomic:agent:erin", &proof(3))
            .is_err());
        assert!(keyring
            .open_current("did:ad:agent:ab-c_e", &proof(3))
            .is_err());
    }

    #[test]
    fn the_encryption_key_is_the_same_on_every_device() {
        assert_eq!(
            encryption_public_key(&proof(1)),
            encryption_public_key(&proof(1))
        );
        assert_ne!(
            encryption_public_key(&proof(1)),
            encryption_public_key(&proof(2))
        );
    }

    #[test]
    fn the_hybrid_key_is_the_same_on_every_device() {
        let key = hybrid_public_key(&proof(1));
        assert_eq!(key, hybrid_public_key(&proof(1)));
        assert_ne!(key, hybrid_public_key(&proof(2)));
        assert_eq!(
            crate::agents::decode_base64(&key).unwrap().len(),
            HYBRID_KEY_LEN
        );
        // Unrelated to the X25519 key, though both come from one proof.
        assert_ne!(key, encryption_public_key(&proof(1)));
    }

    /// X-Wing test vector 0 of draft-connolly-cfrg-xwing-kem
    /// (`spec/test-vectors.json`): seed, randomness and shared secret in full;
    /// the 1216-byte public key and 1120-byte ciphertext as BLAKE3 digests of
    /// the published bytes.
    #[test]
    fn the_xwing_implementation_matches_the_official_test_vector() {
        use x_wing::{Decapsulate, DecapsulationKey, KeyInit};
        let seed = hex::decode("7f9c2ba4e88f827d616045507605853ed73b8093f6efbc88eb1a6eacfa66ef26")
            .unwrap();
        let eseed = hex::decode(
            "3cb1eea988004b93103cfb0aeefd2a686e01fa4a58e8a3639ca8a1e3f9ae57e2\
             35b8cc873c23dc62b8d260169afa2f75ab916a58d974918835d25e6a435085b2",
        )
        .unwrap();
        let shared = "d2df0522128f09dd8e2c92b1e905c793d8f57a54c3da25861f10bf4ca613e384";

        let secret = DecapsulationKey::new(&seed.as_slice().try_into().unwrap());
        let public = secret.encapsulation_key();
        assert_eq!(
            blake3::hash(&public.to_bytes()).to_hex().as_str(),
            "feef93be794a93e4e5e9ea6b57c0cb74477e7624a4a5cc269372392b8cb49ca2"
        );
        let randomness: [u8; 64] = eseed.try_into().unwrap();
        let (ciphertext, secret_sent) = public.encapsulate_deterministic(&randomness.into());
        assert_eq!(
            blake3::hash(&ciphertext).to_hex().as_str(),
            "ad7464c3f36f257dfe3369a82fef9f60f84fd14fffc232ec50568de4511e0ff3"
        );
        assert_eq!(hex::encode(secret_sent), shared);
        assert_eq!(hex::encode(secret.decapsulate(&ciphertext)), shared);

        // Our key derivation hands the same seed to the same implementation.
        let ours = hybrid_secret(&proof(1));
        assert_eq!(
            b64(&ours.encapsulation_key().to_bytes()),
            hybrid_public_key(&proof(1))
        );
    }

    #[test]
    fn the_encryption_key_is_not_the_vault_key() {
        let vault_kek = crate::vault::secret_envelope::agent_secret_kek(&proof(1));
        assert_ne!(encryption_secret(&proof(1)).to_bytes(), vault_kek);
    }

    #[test]
    fn both_members_read_what_either_writes() {
        let keyring = two_person_keyring();
        let alice = keyring
            .open_current("did:ad:agent:alice", &proof(1))
            .unwrap();
        let bob = keyring.open("did:ad:agent:bob", &proof(2)).unwrap();

        let sealed = seal_message(&alice, ROOM, b"hello bob").unwrap();
        assert_eq!(open_message(&bob, ROOM, &sealed).unwrap(), b"hello bob");
    }

    #[test]
    fn someone_outside_the_conversation_cannot_open_it() {
        let keyring = two_person_keyring();
        // Carol claims Bob's wrapper with her own key.
        assert!(keyring.open("did:ad:agent:bob", &proof(3)).is_err());
        // And has no wrapper of her own.
        assert!(keyring
            .open("did:ad:agent:carol", &proof(3))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_wrapper_cannot_be_relabelled_for_another_agent() {
        let mut keyring = two_person_keyring();
        // Bob's wrapper, renamed to Alice. Alice's key can't open it, and Bob's
        // key fails too, because the agent is bound into the wrap.
        keyring.epochs[0].wrappers[1].agent = "did:ad:agent:alice".into();
        keyring.epochs[0].wrappers.remove(0);
        assert!(keyring.open("did:ad:agent:alice", &proof(1)).is_err());
        assert!(keyring.open("did:ad:agent:alice", &proof(2)).is_err());
    }

    #[test]
    fn a_message_cannot_be_moved_to_another_conversation() {
        let keyring = two_person_keyring();
        let keys = keyring.open("did:ad:agent:alice", &proof(1)).unwrap();
        let sealed = seal_message(&keys[0], ROOM, b"only here").unwrap();
        assert!(open_message(&keys, "did:ad:other-room", &sealed).is_err());
    }

    #[test]
    fn tampering_is_detected() {
        let keyring = two_person_keyring();
        let keys = keyring.open("did:ad:agent:alice", &proof(1)).unwrap();
        let mut raw =
            crate::agents::decode_base64(&seal_message(&keys[0], ROOM, b"x").unwrap()).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 1;
        assert!(open_message(&keys, ROOM, &b64(&raw)).is_err());
    }

    #[test]
    fn someone_who_left_cannot_read_the_next_epoch() {
        let mut keyring = two_person_keyring();
        keyring.add_epoch(&[member("alice", 1)]).unwrap();

        let alice = keyring
            .open_current("did:ad:agent:alice", &proof(1))
            .unwrap();
        assert_eq!(alice.epoch, 1);
        let sealed = seal_message(&alice, ROOM, b"after bob left").unwrap();

        let bob = keyring.open("did:ad:agent:bob", &proof(2)).unwrap();
        assert_eq!(bob.len(), 1, "bob keeps epoch 0 only");
        assert!(open_message(&bob, ROOM, &sealed).is_err());
        assert!(keyring.open_current("did:ad:agent:bob", &proof(2)).is_err());
        assert_eq!(sealed_epoch(&sealed).unwrap(), 1);
    }

    #[test]
    fn earlier_epochs_stay_readable_for_members() {
        let mut keyring = two_person_keyring();
        let first = keyring
            .open_current("did:ad:agent:alice", &proof(1))
            .unwrap();
        let old = seal_message(&first, ROOM, b"old").unwrap();
        keyring
            .add_epoch(&[member("alice", 1), member("bob", 2), member("carol", 3)])
            .unwrap();

        assert_eq!(
            open_message(
                &keyring.open("did:ad:agent:bob", &proof(2)).unwrap(),
                ROOM,
                &old
            )
            .unwrap(),
            b"old"
        );
        // Carol joined in epoch 1 and does not see history.
        assert!(open_message(
            &keyring.open("did:ad:agent:carol", &proof(3)).unwrap(),
            ROOM,
            &old
        )
        .is_err());
    }

    #[test]
    fn a_revealed_message_key_opens_that_message_only() {
        let keyring = two_person_keyring();
        let keys = keyring.open("did:ad:agent:bob", &proof(2)).unwrap();
        let reported = seal_message(&keys[0], ROOM, b"abusive").unwrap();
        let other = seal_message(&keys[0], ROOM, b"private").unwrap();

        let revealed = reveal_message_key(&keys, &reported).unwrap();
        assert_eq!(
            open_revealed_message(&revealed, ROOM, &reported).unwrap(),
            b"abusive"
        );
        assert!(open_revealed_message(&revealed, ROOM, &other).is_err());
    }

    #[test]
    fn a_low_order_encryption_key_is_refused() {
        let mut keyring = Keyring::default();
        let bad = Member {
            agent: "did:ad:agent:mallory".into(),
            encryption_key: b64(&[0u8; 32]),
            hybrid_key: None,
        };
        assert!(keyring.add_epoch(&[bad]).is_err());
    }

    #[test]
    fn a_file_round_trips() {
        let (key, sealed) = seal_file(ROOM, b"holiday photo").unwrap();
        assert_ne!(&sealed[FILE_HEADER_LEN..], b"holiday photo");
        assert_eq!(open_file(ROOM, &key, &sealed).unwrap(), b"holiday photo");
    }

    #[test]
    fn a_file_cannot_be_moved_to_another_conversation() {
        let (key, sealed) = seal_file(ROOM, b"only here").unwrap();
        assert!(open_file("did:ad:other-room", &key, &sealed).is_err());
    }

    #[test]
    fn a_file_needs_its_own_key() {
        let (_, sealed) = seal_file(ROOM, b"secret").unwrap();
        let (other_key, _) = seal_file(ROOM, b"secret").unwrap();
        assert!(open_file(ROOM, &other_key, &sealed).is_err());
        assert!(open_file(ROOM, "not a key", &sealed).is_err());
    }

    #[test]
    fn a_tampered_file_is_refused_wherever_the_byte_flips() {
        let (key, sealed) = seal_file(ROOM, b"some bytes worth protecting").unwrap();
        // Version, nonce, body and tag.
        for index in [
            0,
            1,
            FILE_HEADER_LEN,
            sealed.len() - FILE_TAG_LEN,
            sealed.len() - 1,
        ] {
            let mut altered = sealed.clone();
            altered[index] ^= 1;
            assert!(
                open_file(ROOM, &key, &altered).is_err(),
                "flipping byte {index} went unnoticed"
            );
        }
        assert!(open_file(ROOM, &key, &sealed[..sealed.len() - 1]).is_err());
        assert!(open_file(ROOM, &key, &[]).is_err());
    }

    #[test]
    fn sealing_the_same_file_twice_gives_different_output() {
        let (key_a, a) = seal_file(ROOM, b"same bytes").unwrap();
        let (key_b, b) = seal_file(ROOM, b"same bytes").unwrap();
        assert_ne!(key_a, key_b);
        assert_ne!(a, b);
        assert_ne!(a[1..FILE_HEADER_LEN], b[1..FILE_HEADER_LEN], "nonce reused");
    }

    #[test]
    fn an_empty_file_round_trips() {
        let (key, sealed) = seal_file(ROOM, b"").unwrap();
        assert_eq!(sealed.len(), FILE_HEADER_LEN + FILE_TAG_LEN);
        assert!(open_file(ROOM, &key, &sealed).unwrap().is_empty());
    }

    #[test]
    fn the_largest_attachment_round_trips() {
        let plaintext: Vec<u8> = (0..25 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
        let (key, sealed) = seal_file(ROOM, &plaintext).unwrap();
        assert_eq!(
            sealed.len(),
            plaintext.len() + FILE_HEADER_LEN + FILE_TAG_LEN
        );
        assert!(open_file(ROOM, &key, &sealed).unwrap() == plaintext);
    }

    #[test]
    fn the_keyring_round_trips_through_json() {
        let keyring = two_person_keyring();
        let parsed = Keyring::from_json(&keyring.to_json().unwrap()).unwrap();
        assert_eq!(parsed, keyring);
        let hybrid = hybrid_keyring();
        assert_eq!(
            Keyring::from_json(&hybrid.to_json().unwrap()).unwrap(),
            hybrid
        );
        assert!(Keyring::from_json(r#"{"format":2,"epochs":[]}"#).is_ok());
        assert!(Keyring::from_json(r#"{"format":0,"epochs":[]}"#).is_err());
        assert!(Keyring::from_json(r#"{"format":3,"epochs":[]}"#).is_err());
    }

    #[test]
    fn hybrid_wrapping_round_trips_for_two_members() {
        let keyring = hybrid_keyring();
        assert_eq!(keyring.format, KEYRING_FORMAT_HYBRID);
        assert!(keyring.epochs[0].wrappers.iter().all(|w| w.kem.is_some()));
        let alice_key = keyring.open_current(alice(), &proof(1)).unwrap();
        let bob_keys = keyring.open(bob(), &proof(2)).unwrap();

        let sealed = seal_message(&alice_key, ROOM, b"hello bob").unwrap();
        assert_eq!(
            open_message(&bob_keys, ROOM, &sealed).unwrap(),
            b"hello bob"
        );
    }

    #[test]
    fn hybrid_wrapping_round_trips_for_three_members() {
        let mut keyring = Keyring::default();
        keyring
            .add_epoch(&[
                hybrid_member("alice", 1),
                hybrid_member("bob", 2),
                hybrid_member("carol", 3),
            ])
            .unwrap();
        assert_eq!(keyring.format, KEYRING_FORMAT_HYBRID);
        let sealed = seal_message(
            &keyring
                .open_current("did:ad:agent:carol", &proof(3))
                .unwrap(),
            ROOM,
            b"three of us",
        )
        .unwrap();
        for (name, byte) in [("alice", 1), ("bob", 2), ("carol", 3)] {
            let keys = keyring
                .open(&format!("did:ad:agent:{name}"), &proof(byte))
                .unwrap();
            assert_eq!(open_message(&keys, ROOM, &sealed).unwrap(), b"three of us");
        }
    }

    #[test]
    fn a_non_member_cannot_open_a_hybrid_epoch() {
        let keyring = hybrid_keyring();
        // Carol claims Bob's wrapper with her own key.
        assert!(keyring.open(bob(), &proof(3)).is_err());
        // Bob's key does not open Alice's wrapper either.
        assert!(keyring.open(alice(), &proof(2)).is_err());
        assert!(keyring
            .open("did:ad:agent:carol", &proof(3))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn one_member_without_a_hybrid_key_makes_the_epoch_classical() {
        let mut keyring = Keyring::default();
        keyring
            .add_epoch(&[hybrid_member("alice", 1), member("bob", 2)])
            .unwrap();
        assert_eq!(keyring.format, KEYRING_FORMAT);
        assert!(keyring.epochs[0].wrappers.iter().all(|w| w.kem.is_none()));
        assert!(keyring.to_json().unwrap().find("kem").is_none());
        // Both still read it, with their classical keys.
        assert_eq!(keyring.open(alice(), &proof(1)).unwrap().len(), 1);
        assert_eq!(keyring.open(bob(), &proof(2)).unwrap().len(), 1);
    }

    #[test]
    fn a_malformed_hybrid_key_is_an_error_not_a_fallback() {
        for bad in [
            String::new(),
            "not base64!".to_string(),
            b64(&[7u8; 100]),
            // Right length, but the X25519 half is a low-order point.
            b64(&[0u8; HYBRID_KEY_LEN]),
        ] {
            let mut keyring = Keyring::default();
            let broken = Member {
                hybrid_key: Some(bad),
                ..member("bob", 2)
            };
            assert!(keyring
                .add_epoch(&[hybrid_member("alice", 1), broken.clone()])
                .is_err());
            // Also when the epoch would have been classical anyway.
            assert!(keyring.add_epoch(&[member("alice", 1), broken]).is_err());
            assert!(keyring.epochs.is_empty());
        }
    }

    #[test]
    fn a_classical_and_a_hybrid_epoch_both_open() {
        let mut keyring = two_person_keyring();
        let old = seal_message(
            &keyring.open_current(alice(), &proof(1)).unwrap(),
            ROOM,
            b"classical",
        )
        .unwrap();
        assert_eq!(keyring.format, KEYRING_FORMAT);
        keyring
            .add_epoch(&[hybrid_member("alice", 1), hybrid_member("bob", 2)])
            .unwrap();
        assert_eq!(keyring.format, KEYRING_FORMAT_HYBRID);
        assert!(keyring.epochs[0].wrappers.iter().all(|w| w.kem.is_none()));
        assert!(keyring.epochs[1].wrappers.iter().all(|w| w.kem.is_some()));

        let keys = keyring.open(bob(), &proof(2)).unwrap();
        assert_eq!(keys.iter().map(|k| k.epoch).collect::<Vec<_>>(), [0, 1]);
        assert_eq!(open_message(&keys, ROOM, &old).unwrap(), b"classical");
        let new = seal_message(&keys[1], ROOM, b"hybrid").unwrap();
        let alice_keys = keyring.open(alice(), &proof(1)).unwrap();
        assert_eq!(open_message(&alice_keys, ROOM, &new).unwrap(), b"hybrid");

        // Once hybrid, a later classical epoch keeps the format at 2.
        keyring
            .add_epoch(&[hybrid_member("alice", 1), member("bob", 2)])
            .unwrap();
        assert_eq!(keyring.format, KEYRING_FORMAT_HYBRID);
        assert_eq!(keyring.open(bob(), &proof(2)).unwrap().len(), 3);
    }

    fn tampered(edit: impl FnOnce(&mut Keyring)) -> Keyring {
        let mut keyring = hybrid_keyring();
        edit(&mut keyring);
        keyring
    }

    #[test]
    fn a_tampered_hybrid_wrapper_does_not_open() {
        // A changed ciphertext (flip a byte in the X25519 half, then the
        // ML-KEM half), a changed agent, a changed epoch.
        for index in [1119, 0, 600] {
            let keyring = tampered(|k| {
                let wrapper = &mut k.epochs[0].wrappers[0];
                let mut kem = crate::agents::decode_base64(wrapper.kem.as_ref().unwrap()).unwrap();
                kem[index] ^= 1;
                wrapper.kem = Some(b64(&kem));
            });
            assert!(keyring.open(alice(), &proof(1)).is_err(), "byte {index}");
        }
        let truncated = tampered(|k| {
            let wrapper = &mut k.epochs[0].wrappers[0];
            let kem = crate::agents::decode_base64(wrapper.kem.as_ref().unwrap()).unwrap();
            wrapper.kem = Some(b64(&kem[..1119]));
        });
        assert!(truncated.open(alice(), &proof(1)).is_err());

        // Alice's wrapper relabelled as Bob's, with Bob's own key.
        let relabelled = tampered(|k| {
            k.epochs[0].wrappers[0].agent = bob().into();
            k.epochs[0].wrappers.remove(1);
        });
        assert!(relabelled.open(bob(), &proof(2)).is_err());
        assert!(relabelled.open(bob(), &proof(1)).is_err());

        // The same wrapper filed under another epoch.
        let moved = tampered(|k| k.epochs[0].epoch = 5);
        assert!(moved.open(alice(), &proof(1)).is_err());

        // An ephemeral key has no place in a hybrid wrapper.
        let extra = tampered(|k| k.epochs[0].wrappers[0].ephemeral = b64(&[9u8; 32]));
        assert!(extra.open(alice(), &proof(1)).is_err());

        // Dropping the kem leaves a classical wrapper that cannot open.
        let stripped = tampered(|k| k.epochs[0].wrappers[0].kem = None);
        assert!(stripped.open(alice(), &proof(1)).is_err());
    }

    #[test]
    fn a_hybrid_wrapper_cannot_be_relabelled_into_a_format_1_keyring() {
        let mut keyring = hybrid_keyring();
        keyring.format = KEYRING_FORMAT;
        assert!(keyring.open(alice(), &proof(1)).is_err());
        assert!(keyring.add_epoch(&[hybrid_member("alice", 1)]).is_err());
        assert!(Keyring::from_json(&serde_json::to_string(&keyring).unwrap()).is_err());
    }

    #[test]
    fn a_classical_keyring_serializes_exactly_as_before() {
        let json = two_person_keyring().to_json().unwrap();
        assert!(json.starts_with(r#"{"format":1,"epochs":[{"epoch":0,"wrappers":[{"agent":"#));
        assert!(!json.contains("kem"));
        let wrapper =
            &serde_json::to_value(two_person_keyring()).unwrap()["epochs"][0]["wrappers"][0];
        let mut keys: Vec<_> = wrapper.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["agent", "ephemeral", "nonce", "wrappedKey"]);
    }

    /// A keyring written by the code before X-Wing existed (format 1), with the
    /// vault proofs `[1; 64]` (alice) and `[2; 64]` (bob). Must open forever.
    const GOLDEN_FORMAT_1_KEYRING: &str = r#"{"format":1,"epochs":[{"epoch":0,"wrappers":[{"agent":"did:ad:agent:alice","ephemeral":"UOYxsc7TPczjhZRGVoGPe4A_cS0ARxsyXiCYHg8oxj0","nonce":"sFxVVfkkuvwXG0xBnLNEkO3XhHvGu1IH","wrappedKey":"E7tg0J6VVMRKq8OnQuNOuNWIV_SNpgTiDyqfmYq0pAmatbKX64q2YOVIgHRor_AW"},{"agent":"did:ad:agent:bob","ephemeral":"tHQCGFBzD2TKUzs0DgbBYHMf7UqXmPTql6KwZIDqPnc","nonce":"onoIfl-SJO1LhC5VofxZvIRmRJp1HZPQ","wrappedKey":"qz2fVXpb2cj7lciaB4xTCsV_xeyzoJPSpffAuYo_8jD2opju3LvUoRe1q-v2Vf1m"}]},{"epoch":1,"wrappers":[{"agent":"did:ad:agent:alice","ephemeral":"ZqELz9ZmdYklAuR3p0ULh4kmkopt4azKgH0Hi3tpRDE","nonce":"gfgvdcAZ9nVd5TpRJpt_W8vICGgFb9ci","wrappedKey":"HUzEk9_IgVbXxc9zMPDvBgDkik-QfZ7PNNPpwwsdl8VgwBZj9l6nQtEsuveve_QO"}]}]}"#;
    const GOLDEN_FORMAT_1_SEALED: &str = r#"AQAAAAHtGwmQnAirPTF58J-1zhlp6QIt-Mfo7qWn3BgfQu8_ytZ4DaO0OKejMtrucZI-EsiO_-4e4Yq1fHff0aRVz7cCqZctjw"#;

    #[test]
    fn a_format_1_keyring_from_before_x_wing_still_opens() {
        let keyring = Keyring::from_json(GOLDEN_FORMAT_1_KEYRING).unwrap();
        assert_eq!(keyring.format, 1);
        let alice_keys = keyring.open(alice(), &proof(1)).unwrap();
        assert_eq!(alice_keys.len(), 2);
        assert_eq!(
            open_message(
                &alice_keys,
                "did:ad:conversation-room",
                GOLDEN_FORMAT_1_SEALED
            )
            .unwrap(),
            b"golden hello"
        );
        // Bob was in epoch 0 only, and reads that epoch's key.
        let bob_keys = keyring.open(bob(), &proof(2)).unwrap();
        assert_eq!(bob_keys.len(), 1);
        assert_eq!(bob_keys[0].key, alice_keys[0].key);
        // Writing it back changes nothing.
        assert_eq!(keyring.to_json().unwrap(), GOLDEN_FORMAT_1_KEYRING);
    }

    /// The same, written by this code (format 2, every epoch hybrid).
    const GOLDEN_FORMAT_2_KEYRING: &str = r#"{"format":2,"epochs":[{"epoch":0,"wrappers":[{"agent":"did:ad:agent:alice","ephemeral":"","nonce":"uX1_Idlpqmyw0BRjKbGvN-FFlNbGuG_W","wrappedKey":"lcxe-swvErSQWLMKVwZZ5RrKjtQUCVgb1i5Lt3wQVgSX3p6JejH5VIybkfBfh7rr","kem":"Un2CxuMgztnxMyNTjHOtL75mikVfiAJjx1b8LksywkA2uVKt4O2NmfZ9r0F2b6iIUrU5X9Z4BaqtPHW6sTdwbODUyjREINGTBlpuc585hfg2fAo2CQUxgIM4REtI5yczEQZkN0oFvm6uhHKqgfmdlfPpTAPHTe-xL0XDJBR_VSsHQGJkQcDm29GoACvsqrCsVB9E6nfG1GDMV6dXRf0eNXy8y_MWlNbM7l1vkE11PJA84Ow8_xWEoXQYJjUaVa7jfSyko8qXGyqPirq3d6NmTiteRmdTeDyP59PSLLhQaNrNwS3hK_NN5cheXkGdmnF835NUtdSM_WoTz-uHb20r9iT5MoXyhuSYZLoXkn4y9FT0wByX55RRPJ0aMa3_GNcydhT6moR_Oh2vFQUU7rcfIJsvNjub_loNCv0YMRbwviqbjfO-5U6n1JGik82LNMqjjGIyfrZuECgK6TD1QTGdDHlFKhQtosHeegRHr3oXhIrpzB7U1xW02bfH_WRIwiFuXoXBcB_mFgiiDzl0SAq5e1fTdXyJTTmDzzG_PNNXjbsXg1vYCMWAbPjSRw85FYlskstroxiOpX-_4jKbII4afK2bH2GF0JJ5P_LPjC7gr8L8TX-qMNQz-BVXYBEI1hB4_ZPDVFbwjfCsFPGyJd6-hHXDuO_Xv9rfVkFeqntXdh7HBOonn4aZHNg0P3Mx5ptW70PEY4y5vSsKkRT9J0nVFQN5DmbapQfAr_h4Mv_A6RpFMVnEIz08m4_Om2jx-gvr-syoYUVnp-O1W-5HuAYhgLJqzKZ43JZrspjRwgy7G9wFUgrQg82LjCtrQS3g0t0RmtruELsB0tQi-np3lWc0hzWqHdAXG0oJNM7IMapTsHlz56LtEeCr-KEHOSSGgArgTT8PrA2ruk06BoBPiMBxKNxaVfsasB8hrxiCZB8jkNbPIgPvZhBG2PAz7dreTKBwXqvEZDh5_FG6ynNY__JiJ8hn0CoawqJLoQe2Rvc2vMnqVMhOSzzTzgpXixVsyrgfLBArrl2Yci0Movp4WChPHqjX_hoi3WkFo3fBfxRfXJ3I3OafRyMCpTVtC19_dzBrGq_eeMay49vwXGTsZjthn6j-WFP9jQ5O6IgRO8uifewim75bp5C0o-I0pKrEvX1xDW1scn0icsnyls4AOXcXem57-nXXW0xqr_qwo90UOoFXDS1I0SFz_bOO-MA3cTGLMX5RXucl9DK0vVUoFwdzN0wNYMjelXv0WYIdMcRlVDg3oCip-U-L-6Cjqamc1u1QdunusK5SQzBQWEIJM3WX3z-EIQ4F7VYFA5bnEES7aAJeoO5n6yXvlEdkWlUqggACCnJaTbkNLzNYAY_CUmVCa8nXpwavGnQUpqTVwtCi_EK_D29od2gsUcRXJTMlk1Aj2dd2blahX5lFVDMw8tcNGdYmtVquje-12zFXWmz01jPRPrXKBlmVcY7f9srbYoP8DbZ5-JfjILP61I943blLFA"},{"agent":"did:ad:agent:bob","ephemeral":"","nonce":"fUxvNPVoj-xX_6Jj1KFWPR1U3XYlfabn","wrappedKey":"ksg7FcmZGt6UQ0plkuHeVIYTd0IbZXEEcojQVm667yWHCwc6ln41QDuB2p-Xywa5","kem":"ExrO5qyQXS5aZAexZwljvMQN2pLEGQKzYLQ7jUcOkes04h6Jm-ULG4Z7T_UqgRBdBK2dBY2qrjh-oAM7Fv8OyFc8SrX_2NnhVzNwglcG34lD7V0BpxyTDZ-kflUWABbXluRrSz4ziq_nJNttKbJhZcO2ui_vh1ECbQlBlVqiStzWw71EAfaY9Eaycl_1XQYYFZUMt0QufT3eHEAwOp_YsuNXEGkyZ_xcc3yNtpqBpCbB1K2Y0KmRnA7EojanlhExvzs3UCs9R-AgsENYx-71C3W0DmzvwAWqtPbsr7q1NQsPNEo04bQIO4snMvaWmxXIg4E4q-EysCDD87ioQ69NOWnH8zWUHqOrLhlMgEBC0gCdqIL0VQgpWzZD6UGd-85aBtiJt4GMz-VtMvz2J7WFLBSqi3GwFtMrC4ESYDsTzkrv1vOErTE-pzBxNpmGphv4JNTirZ4Zn_Z8Rzx8N47LvUOjE7CI3iDE6iBXeYTKxrXMQWI9C7RNl0DaYGl51ZBrNeWpakVnt5kQ58VBvdB-BdprzzOFS8lSvndvk0eb8mLm0SYzuzJt09UNV6aTu5GK4MybkzvjqAOltIds8WaCd7f_cgQ4sQfz16aBCNpFEEkUtS2VDFMvMoyLC7Hpe1ES5hx4kN0I1hYBPuGQ5c91PKpwpWDbpZlCMNtfwVBpH8xzIM67PVhwIuhkoQZ6HV3yc13Iq1HwGQ166E9q49kDYmfT_9UTxHvpBCRO--LcHgWfCkNH8juBCFXBpNS7t33Pxjo0dkWlsi-vmDiidoDlXY8efAmkrOKjPzNGrRA2L738DWwa88KSBniyh9rrnSL7BmOzWSd1Hn9KjvPfe4ZSkNf5WZa4nPG1bZKXGfxOv4DLDF5Fp2pxQhp9KFJO3trGfOnd1HClsfvyehohjjPbsbwc_qBXveVRlg1SH5ZILXjK9IOmy7JrumIaQ32uOhm0AW2E5WM-GYsgW3poLloNL7I9iybvexH0o4z6aRB6NtzKiek-0tBODlqn1lfEznXnyfxTyTqrg2ahRuYfXlJxFb9HaSB75-AjYQlIdUgXEkAZkUF-UM28cyyNllPItnOnYTs-WvIbH9C4TLrQlMR0dlyPswT7MWj1mvPcVuwF9IVZajcWgN_Wv0AOpaAWl-yRB_7XqbMbpmhWPuI1M7Un5sCbPoKssZQLEuEKBhaTswN4YRC-8936uzqhToGaiu-wbn26P7YuBdO66eJZL3C2_hmILZki49itXfsojqOkXquVFxSDmTj0m5mlaoeq89iWRt8nW-FO_Wb4f1uVvr1lyBSGDsdkC6fe8RDqLo2slTP-AxKtBSLmuPEL_lY23Vi5Nz9-_OWvSieUBOvd8UXXRquBtLxKHEd6zBb9ifx07nTKpuSuDFDJao4y7eJ5BNij6txsSliRNcKd4nB2YKYlyGl7e-wr5b0F6u21FY7Q-TCE4LlO_nHrS6TS1z4KJirITtAJfPskOSqUMtBaD6s8XA"}]},{"epoch":1,"wrappers":[{"agent":"did:ad:agent:alice","ephemeral":"","nonce":"gC1kY1BXkZuz6RD9YDg3I6_7GRdb4T-r","wrappedKey":"LZz-4rdw52Xx2yL3jlNpr8wm7tuCZ2QK9cqC5pVsdHoZVDnOP2DmxBUREtNBsMNX","kem":"9m-_miOl9b7OOZnsT9IjmQ8BbC2aMndxPy0N_FlkpqGoNsFP4-XKcBOrEVqKaZoQFXlual8QhoTvkRFcJruzdlNxiIKOUEm8UQH84x6qWqVng00sptAbiUoDFjoI3KzZQLd1E__gOZDwtEYnvvI3Na7WHx1wpSenIgxvdTU6R6qFRqO85LxIHyJWmBRletxJndSbOdMYfTPU6wvTdGCsxDxTeSCsKFbeLpIwtCTQzGE8CnlFvNnAq5Zw5YJHpOFsyxRpDyKWFGx8adF2L7MJDGW-xZH-K1qc4iV_g1Ys6tQy_uiHDamwvJ90KPa6HFAsCPgbK1hYU_8M_HeeALIivt8DhqKrqX-nHmlbitkMQYXwMMDuNlFIsaz_bzUm4f6WQo2iOQt9Pf_282ie9JCySYHwwWn8de7uEzsRg3VUM9zPCsPVZzCSvetbcikzFAwNPlmtjqY15K7nr9XZkLf9I-8NVOn4gaS4NMkKIVDa0zreE6yMI35mWdNlvv9SKmGD6srmbFq4BHHOVGdSpx09RyzfylYDMbFPPVRPJV376LVLtM3QzEscMGtuFEtZYRNjFSx0CyDHPexVdirUefu3Li9wpq7lPoO7WHee37OhDl_OxgV0g1L-JDSG8zdfPLNCe5HStFYIXdrAR0Iu3eXfMwYtOV-gWnoxMoNw0dXHujqxk-ovxa4dqipQDj2E2pYvrKGNen3uzMgdhfGEX_FkHHlG2nDDcDGywF0ipDr3PoLcpxdeaQE357jf-rqNYrsLfPhIUcUT8lNAxLmlPPOVoWR3ecPRJVnBXSPBqOPEo1hRBAcQWBWauePNMW-kGaX2KUp7rbrAZc2armzSW3kmxvZXdPKn1eKCzPFGJO39QDNwtTVf0AW0Xe2HhQ4LAqjz3bz_pfqXCruL_0-gEafiSyYpJRcWe5phff1aYdb0xvVuqJUQXPOUHWzx-Ya3KjQOfkO-9acH3kp-I_jbN0NZ1TtXCXvxQ5wEPR_xfN2K1evb-iQWFjgpgWDtzd9NWMKTeB-L7IO3fBs4jlwUw2dJekzmV4N7mBoUz50QVqIRTdkEk3TMjIQ-i2RKJJsSxjyi3wtjcOUeQhj7r2A_IWncsgLXYWClOcBFDy5ktzVhKchqFVSBov-y3NWw_iAGcgYIHfKqofhuEgrxckdZqIsyvirgj5N33Tp1Jk88sMf5MZ7aRBgOnNbT9-ziRPd7t-XuC9q1SaiQMnIBwq3w-MBQrSmbF2k-5bqTpI85srObBm5-fqSxkCn0E_FaiXcX6wH_dyj0nG5-rsEeIZPYg5aKP6q4pwOCOOIRQxMPK-bCU-7hVhnY47dImEI9XgNO8E9s6nwOj1URRb5VZKF3cTOfZjB4fWZL1JO72w5lZTePxb1QZ4pEZFGgGA96yOql-C20a0Apig-9vJTA60y9ZlxSvHU33Xo7vPwzICeD4Z2FWKVaYcFbo0Ae7kQIKo9MUR7N_WTESoqB5vRcq0FKEitcOQ"}]}]}"#;
    const GOLDEN_FORMAT_2_SEALED: &str = r#"AQAAAAE_JadWQ62U2DSFzENhbF-myXnm-HGN_AjHfGSJ8hgtwxIkIs1uJmWIsdfEipQjwBAWH6WPCT6Jl19FaYoP7YhJp3nDvw"#;

    #[test]
    fn a_format_2_keyring_keeps_opening() {
        let keyring = Keyring::from_json(GOLDEN_FORMAT_2_KEYRING).unwrap();
        assert_eq!(keyring.format, 2);
        let alice_keys = keyring.open(alice(), &proof(1)).unwrap();
        assert_eq!(alice_keys.len(), 2);
        assert_eq!(
            open_message(
                &alice_keys,
                "did:ad:conversation-room",
                GOLDEN_FORMAT_2_SEALED
            )
            .unwrap(),
            b"golden hello"
        );
        let bob_keys = keyring.open(bob(), &proof(2)).unwrap();
        assert_eq!(bob_keys.len(), 1);
        assert_eq!(bob_keys[0].key, alice_keys[0].key);
        assert_eq!(keyring.to_json().unwrap(), GOLDEN_FORMAT_2_KEYRING);
        // The format 1 constraint applies to it all the same.
        let relabelled = GOLDEN_FORMAT_2_KEYRING.replacen(r#""format":2"#, r#""format":1"#, 1);
        assert!(Keyring::from_json(&relabelled).is_err());
    }
}
