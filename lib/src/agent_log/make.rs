//! Sealing and replacing keys, for tests only. Panics on misuse.

use super::*;
use crate::agents::{encode_base64, Agent};
use ed25519_dalek::{Signer, SigningKey};

/// The keys of one rotation.
pub struct KeySet {
    pub ed25519: SigningKey,
    pub ml_dsa: ml_dsa::SigningKey<MlDsa65>,
}

impl KeySet {
    pub fn from_seed(seed: &[u8; 32]) -> Self {
        let ed25519 = blake3::derive_key("atomic-agent 2027 ed25519", seed);
        let ml_dsa = blake3::derive_key("atomic-agent 2027 ml-dsa-65", seed);
        Self {
            ed25519: SigningKey::from_bytes(&ed25519),
            ml_dsa: ml_dsa::SigningKey::from_seed(&ml_dsa.into()),
        }
    }

    /// What the record before this key set promises.
    pub fn commitment(&self) -> [u8; 32] {
        blake3::derive_key(NEXT_CONTEXT, &self.public())
    }

    fn public(&self) -> Vec<u8> {
        let ml_dsa = self.ml_dsa.expanded_key().verifying_key().encode();
        [&self.ed25519.verifying_key().to_bytes()[..], &ml_dsa[..]].concat()
    }
}

pub fn seal(key: &SigningKey, next: [u8; 32], day_one: [u8; 48]) -> Vec<u8> {
    let agent = key.verifying_key().to_bytes();
    let body = [&[SEAL][..], &agent, &next, &day_one].concat();
    let signature = key.sign(&message(&body)).to_bytes();
    [&body[..], &signature].concat()
}

/// The rotation that follows `log` and reveals `keys`.
pub fn rotation(log: &[u8], keys: &KeySet, next: [u8; 32]) -> Vec<u8> {
    let records = split(log).unwrap();
    let prev = tip(records.known.last().unwrap()).unwrap().prev;
    let body = [&[ROTATION][..], &prev, &keys.public(), &next].concat();
    let message = message(&body);
    let ed25519 = keys.ed25519.sign(&message).to_bytes();
    let ml_dsa = keys
        .ml_dsa
        .expanded_key()
        .sign_deterministic(&message, b"")
        .unwrap()
        .encode();
    [&body[..], &ed25519, &ml_dsa[..]].concat()
}

/// The bytes of a v3 genesis certificate that `signer` makes as `agent`.
pub fn v3_cert(signer: &Agent, agent: &Key) -> Vec<u8> {
    let signer = crate::agents::decode_base64(&signer.public_key).unwrap();
    let mut bytes = vec![crate::genesis::GENESIS_VERSION_V3, 0];
    bytes.extend(signer);
    bytes.extend(agent);
    bytes.extend(1_234_567i64.to_le_bytes());
    bytes.extend([7; 16]);
    for subject in [&b"atomic:parent"[..], b"atomic:drive"] {
        bytes.extend((subject.len() as u16).to_le_bytes());
        bytes.extend(subject);
    }
    bytes
}

/// Somebody with a recovery code.
pub struct Owner {
    root: [u8; 32],
    /// The agent with the key in its id.
    pub day_one: Agent,
}

impl Owner {
    pub fn new() -> Self {
        Self::of(Agent::new(None).unwrap())
    }

    pub fn of(day_one: Agent) -> Self {
        Self::with_root(day_one, rand::random())
    }

    pub fn with_root(day_one: Agent, root: [u8; 32]) -> Self {
        Self { root, day_one }
    }

    pub fn id(&self) -> Key {
        agent_id(self.day_one.subject.as_str()).unwrap()
    }

    /// The keys of rotation `n`, from 1. A seed gives the earlier ones.
    pub fn keys(&self, n: usize) -> KeySet {
        let seed = (n..MAX_ROTATIONS).fold(self.root, |seed, _| {
            blake3::derive_key("atomic-agent 2027 previous seed", &seed)
        });
        KeySet::from_seed(&seed)
    }

    /// The agent after `n` replacements: the same id, another key.
    pub fn agent(&self, n: usize) -> Agent {
        if n == 0 {
            return self.day_one.clone();
        }
        let key = encode_base64(self.keys(n).ed25519.as_bytes());
        Agent::from_private_key_and_subject(&key, self.day_one.subject.as_str()).unwrap()
    }

    /// The agent's log after `n` replacements.
    pub fn log(&self, n: usize) -> Vec<u8> {
        let mut log = seal(
            &self.day_one_key(),
            self.keys(1).commitment(),
            self.day_one_sealed(),
        );
        for i in 1..=n {
            // The last one has no seed after it.
            let next = match i < MAX_ROTATIONS {
                true => self.keys(i + 1).commitment(),
                false => [0; 32],
            };
            let record = rotation(&log, &self.keys(i), next);
            log.extend(record);
        }
        log
    }

    pub fn day_one_key(&self) -> SigningKey {
        let key = self.day_one.private_key.as_ref().unwrap();
        let key = crate::agents::decode_base64(key).unwrap();
        SigningKey::from_bytes(&key.try_into().unwrap())
    }

    /// The first private key, as the seal holds it. The cipher is used once per
    /// root and agent, so its nonce is fixed.
    #[cfg(feature = "db")]
    fn day_one_sealed(&self) -> [u8; 48] {
        use chacha20poly1305::{aead::Aead, ChaCha20Poly1305, KeyInit};
        let key = blake3::derive_key(
            "atomic-agent 2027 day-one key",
            &[self.root, self.id()].concat(),
        );
        ChaCha20Poly1305::new(&key.into())
            .encrypt(&Default::default(), &self.day_one_key().to_bytes()[..])
            .unwrap()
            .try_into()
            .unwrap()
    }

    #[cfg(not(feature = "db"))]
    fn day_one_sealed(&self) -> [u8; 48] {
        [0; 48]
    }
}

impl Default for Owner {
    fn default() -> Self {
        Self::new()
    }
}
