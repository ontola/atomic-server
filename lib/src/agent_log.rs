//! The key log of an agent: which key an agent id uses now.
//!
//! An agent id names one Ed25519 key. An agent that saved a recovery code also
//! has a log: one **seal**, signed by the key in the id, that holds the hash of
//! the next key set, followed by zero or more **rotations** that each reveal
//! the promised keys and hold the hash of the ones after. An agent without a
//! log behaves as if this module did not exist.
//!
//! ```text
//! seal      0x01  agent[32]  next[32]  day_one[48]                  ed25519[64]
//! rotation  0x02  prev[32]   keys[1984]  next[32]   ed25519[64]  ml_dsa_65[3309]
//! ```
//!
//! A log is these records one after the other; a record's type gives its length.
//! This module only reads and checks logs. Making them is for a later step, so
//! the code for it is compiled for tests only ([`make`]).
//!
//! Experimental: see `planning/agent-key-rotation.md` and
//! `docs/src/agents.md`. A store takes no logs unless switched on
//! (`Db::set_accept_agent_logs`).

use crate::{
    errors::{AtomicError, AtomicResult},
    sync::protocol::error_code::INVALID_SIGNATURE,
    Storelike,
};
use ed25519_dalek::{Signature, VerifyingKey};
use ml_dsa::MlDsa65;

/// An Ed25519 public key. The one in an agent id is the agent's id here: every
/// spelling of an agent id has the same 32 bytes.
pub type Key = [u8; 32];

/// How often an agent can replace its key.
pub const MAX_ROTATIONS: usize = 64;
/// The largest log there is.
pub const MAX_LOG_LEN: usize = SEAL_LEN + MAX_ROTATIONS * ROTATION_LEN;

const CONTEXT: &[u8] = b"atomic-agent-log/v1\n";
const NEXT_CONTEXT: &str = "atomic-agent 2027 next key set";

const SEAL: u8 = 0x01;
const SEAL_BODY_LEN: usize = 1 + 32 + 32 + 48;
const SEAL_LEN: usize = SEAL_BODY_LEN + 64;

const ROTATION: u8 = 0x02;
const ML_DSA_KEY_LEN: usize = 1952;
const ML_DSA_SIGNATURE_LEN: usize = 3309;
const ROTATION_BODY_LEN: usize = 1 + 32 + 32 + ML_DSA_KEY_LEN + 32;
const ROTATION_LEN: usize = ROTATION_BODY_LEN + 64 + ML_DSA_SIGNATURE_LEN;

/// The 32 bytes of the key in an agent id, however it is spelled:
/// `atomic:agent:`, `did:ad:agent:` or `https://host/agents/`, in either base64
/// alphabet. `None` when the id holds no key.
pub fn agent_id(agent: &str) -> Option<Key> {
    let key = crate::agents::agent_key(agent)?;
    crate::agents::decode_base64(&key).ok()?.try_into().ok()
}

/// Whether a key may still act for its agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyAge {
    /// The agent uses this key now.
    Current,
    /// The agent replaced this key later. A signature by it shows who signed,
    /// not that it was made before the replacement.
    Replaced,
}

/// A log of which every record was checked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentLog {
    bytes: Vec<u8>,
}

/// What [`AgentLog::merge`] makes of an offered log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Merge {
    /// It has nothing that the held log lacks.
    Unchanged,
    /// The held log and what the offered one adds to it.
    Extended(AgentLog),
    /// A valid log that says something else than the held one. The held log
    /// stays.
    Conflict(AgentLog),
}

/// The records of a log, by length only.
struct Records<'a> {
    known: Vec<&'a [u8]>,
    /// A record of a type this version cannot read follows.
    more: bool,
}

/// What the next record has to match.
struct Tip {
    next: [u8; 32],
    prev: [u8; 32],
}

fn take<const N: usize>(bytes: &[u8], at: usize) -> AtomicResult<[u8; N]> {
    bytes
        .get(at..at + N)
        .and_then(|part| part.try_into().ok())
        .ok_or_else(|| "The key log is cut off".into())
}

fn split(mut bytes: &[u8]) -> AtomicResult<Records<'_>> {
    if bytes.len() > MAX_LOG_LEN {
        return Err("The key log is too long".into());
    }
    let mut known = Vec::new();
    while let Some(kind) = bytes.first() {
        let len = match (*kind, known.is_empty()) {
            (SEAL, true) => SEAL_LEN,
            (SEAL, false) => return Err("A key log has one seal".into()),
            (_, true) => return Err("A key log starts with a seal".into()),
            (ROTATION, false) => ROTATION_LEN,
            _ => return Ok(Records { known, more: true }),
        };
        if bytes.len() < len {
            return Err("The key log is cut off".into());
        }
        let (record, rest) = bytes.split_at(len);
        known.push(record);
        bytes = rest;
    }
    match known.len() {
        0 => Err("The key log is empty".into()),
        n if n > MAX_ROTATIONS + 1 => Err("The key log has too many records".into()),
        _ => Ok(Records { known, more: false }),
    }
}

/// A record without its signatures. Two records with the same body say the same.
fn body(record: &[u8]) -> &[u8] {
    let len = match record.first() {
        Some(&SEAL) => SEAL_BODY_LEN,
        _ => ROTATION_BODY_LEN,
    };
    &record[..len.min(record.len())]
}

fn tip(record: &[u8]) -> AtomicResult<Tip> {
    let body = body(record);
    let next = match record.first() {
        Some(&SEAL) => take(body, 33)?,
        _ => take(body, ROTATION_BODY_LEN - 32)?,
    };
    Ok(Tip {
        next,
        prev: *blake3::hash(body).as_bytes(),
    })
}

fn message(body: &[u8]) -> Vec<u8> {
    [CONTEXT, body].concat()
}

fn check_ed25519(key: &Key, message: &[u8], signature: [u8; 64]) -> AtomicResult<()> {
    VerifyingKey::from_bytes(key)
        .and_then(|key| key.verify_strict(message, &Signature::from_bytes(&signature)))
        .map_err(|_| "An Ed25519 signature in the key log is not valid".into())
}

fn check_ml_dsa(key: &[u8], message: &[u8], signature: &[u8]) -> AtomicResult<()> {
    let key = ml_dsa::EncodedVerifyingKey::<MlDsa65>::try_from(key)
        .map_err(|_| "The key log is cut off")?;
    let key = ml_dsa::VerifyingKey::<MlDsa65>::decode(&key);
    let valid = ml_dsa::EncodedSignature::<MlDsa65>::try_from(signature)
        .ok()
        .and_then(|signature| ml_dsa::Signature::<MlDsa65>::decode(&signature))
        .is_some_and(|signature| key.verify_with_context(message, b"", &signature));
    if !valid {
        return Err("An ML-DSA signature in the key log is not valid".into());
    }
    Ok(())
}

fn check_seal(record: &[u8]) -> AtomicResult<()> {
    let agent = take(record, 1)?;
    check_ed25519(&agent, &message(body(record)), take(record, SEAL_BODY_LEN)?)
}

fn check_rotation(before: &Tip, record: &[u8]) -> AtomicResult<()> {
    if take::<32>(record, 1)? != before.prev {
        return Err("A record in the key log does not follow the one before it".into());
    }
    let keys: [u8; 32 + ML_DSA_KEY_LEN] = take(record, 33)?;
    if blake3::derive_key(NEXT_CONTEXT, &keys) != before.next {
        return Err("The new key is not the one the key log promised".into());
    }
    let message = message(body(record));
    check_ed25519(&take(&keys, 0)?, &message, take(record, ROTATION_BODY_LEN)?)?;
    let signature: [u8; ML_DSA_SIGNATURE_LEN] = take(record, ROTATION_BODY_LEN + 64)?;
    check_ml_dsa(&keys[32..], &message, &signature)
}

fn unreadable() -> AtomicError {
    AtomicError::from(
        "This agent's key log has a record this version cannot read. Update to go on.",
    )
    .with_code(INVALID_SIGNATURE)
}

impl AgentLog {
    /// Check every record of a log from elsewhere.
    ///
    /// A record of an unknown type is an error: it cannot be checked, so
    /// anyone could have put it there.
    pub fn verify(bytes: &[u8]) -> AtomicResult<Self> {
        let records = split(bytes)?;
        if records.more {
            return Err(unreadable());
        }
        check_all(&records.known)?;
        Ok(Self {
            bytes: bytes.to_vec(),
        })
    }

    /// A log from our own store, which was checked when it was stored. A newer
    /// version may have written records that this one cannot read.
    pub fn from_store(bytes: Vec<u8>) -> AtomicResult<Self> {
        split(&bytes)?;
        Ok(Self { bytes })
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// The agent this log belongs to.
    pub fn agent(&self) -> AtomicResult<Key> {
        take(&self.bytes, 1)
    }

    /// Every key the agent has used, the first one (in its id) first.
    pub fn keys(&self) -> AtomicResult<Vec<Key>> {
        keys(&split(&self.bytes)?)
    }

    /// The key the agent uses now. An error when the log has a record this
    /// version cannot read: an older key is then not known to be the current.
    pub fn current_key(&self) -> AtomicResult<Key> {
        let records = split(&self.bytes)?;
        if records.more {
            return Err(unreadable());
        }
        keys(&records)?
            .pop()
            .ok_or_else(|| "The key log is empty".into())
    }

    /// What becomes of this log when `offered` arrives. Only ever extends it,
    /// and only checks the records that are new.
    pub fn merge(&self, offered: &[u8]) -> AtomicResult<Merge> {
        let (held, new) = self.split_with(offered)?;
        let same = same_records(&held, &new);
        let (ours, added) = (held.known.get(..same), new.known.get(same..));
        let (Some(ours), Some(added)) = (ours, added.filter(|added| !added.is_empty())) else {
            return Ok(Merge::Unchanged);
        };
        let extends = same == held.known.len();
        if extends && held.more {
            return Err(unreadable());
        }
        match ours.last() {
            Some(last) => check_rotations(tip(last)?, added)?,
            None => check_all(added)?,
        }
        let log = Self {
            bytes: [ours.concat(), added.concat()].concat(),
        };
        Ok(match extends {
            true => Merge::Extended(log),
            false => Merge::Conflict(log),
        })
    }

    /// Whether `offered` says something else than this log. Checks no
    /// signature, so this costs next to nothing.
    pub fn disagrees(&self, offered: &[u8]) -> AtomicResult<bool> {
        let (held, new) = self.split_with(offered)?;
        Ok(same_records(&held, &new) < held.known.len().min(new.known.len()))
    }

    fn split_with<'a>(&'a self, offered: &'a [u8]) -> AtomicResult<(Records<'a>, Records<'a>)> {
        let (held, new) = (split(&self.bytes)?, split(offered)?);
        if take::<32>(offered, 1)? != self.agent()? {
            return Err("The key log is of another agent".into());
        }
        if new.more {
            return Err(unreadable());
        }
        Ok((held, new))
    }
}

/// How many records two logs start with that say the same.
fn same_records(ours: &Records, theirs: &Records) -> usize {
    let both = ours.known.iter().zip(&theirs.known);
    both.take_while(|(ours, theirs)| body(ours) == body(theirs))
        .count()
}

fn keys(records: &Records) -> AtomicResult<Vec<Key>> {
    records
        .known
        .iter()
        .map(|record| match record.first() {
            Some(&SEAL) => take(record, 1),
            _ => take(record, 33),
        })
        .collect()
}

fn check_all(records: &[&[u8]]) -> AtomicResult<()> {
    let (seal, rotations) = records.split_first().ok_or("The key log is empty")?;
    check_seal(seal)?;
    check_rotations(tip(seal)?, rotations)
}

fn check_rotations(mut before: Tip, rotations: &[&[u8]]) -> AtomicResult<()> {
    for record in rotations {
        check_rotation(&before, record)?;
        before = tip(record)?;
    }
    Ok(())
}

/// An error when the log holds a record of a type this version does not know.
pub fn is_readable(log: &[u8]) -> AtomicResult<()> {
    match split(log)?.more {
        true => Err(unreadable()),
        false => Ok(()),
    }
}

/// The agent whose log this says it is. Nothing is checked.
pub fn claimed_agent(log: &[u8]) -> AtomicResult<Key> {
    split(log)?;
    take(log, 1)
}

/// The log `store` holds for `agent`.
pub fn held(store: &impl Storelike, agent: &Key) -> AtomicResult<Option<AgentLog>> {
    store
        .agent_log(agent)?
        .map(AgentLog::from_store)
        .transpose()
}

/// **May this act now?** The one key that counts for `agent`: the last one in
/// its log, or the key in its id when it has no log. An error when the log
/// cannot be read; never an older key instead.
pub fn current_key(store: &impl Storelike, agent: &Key) -> AtomicResult<Key> {
    match held(store, agent)? {
        Some(log) => log.current_key(),
        None => Ok(*agent),
    }
}

/// **Who signed this?** Every key that `agent` has used, newest first.
pub fn known_keys(store: &impl Storelike, agent: &Key) -> AtomicResult<Vec<(Key, KeyAge)>> {
    let Some(log) = held(store, agent)? else {
        return Ok(vec![(*agent, KeyAge::Current)]);
    };
    let current = log.current_key().ok();
    let mut keys = log.keys()?;
    keys.reverse();
    Ok(keys
        .into_iter()
        .map(|key| match current == Some(key) {
            true => (key, KeyAge::Current),
            false => (key, KeyAge::Replaced),
        })
        .collect())
}

/// **Who signed this?** Whether `key` is or was a key of `agent`.
pub fn known_key(store: &impl Storelike, agent: &Key, key: &Key) -> AtomicResult<Option<KeyAge>> {
    Ok(known_keys(store, agent)?
        .into_iter()
        .find_map(|(known, age)| (known == *key).then_some(age)))
}

/// An error when `agent` may not act with `public_key` now. `false` when the id
/// of the agent holds no key, which says nothing about `public_key`.
pub fn check_current(store: &impl Storelike, agent: &str, public_key: &str) -> AtomicResult<bool> {
    let Some(id) = agent_id(agent) else {
        return Ok(false);
    };
    let current = current_key(store, &id)?;
    if crate::agents::decode_base64(public_key)?.as_slice() == current {
        return Ok(true);
    }
    Err(AtomicError::from(match current == id {
        true => format!("The public key '{public_key}' does not match the agent '{agent}'"),
        false => format!("The public key '{public_key}' is not the current key of '{agent}'"),
    })
    .with_code(INVALID_SIGNATURE))
}

/// Makes logs, for tests. Nothing in a normal build can seal or replace a key.
#[cfg(any(test, feature = "test-utils"))]
pub mod make;

#[cfg(test)]
mod tests;

#[cfg(all(test, feature = "db"))]
mod applied_tests;
