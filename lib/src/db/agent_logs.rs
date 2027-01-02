//! The key logs this store holds, see [`crate::agent_log`].
//!
//! Kept apart from the Agent resource: whoever holds the current key can edit
//! that, and could hide the log there.

use crate::{
    agent_log::{claimed_agent, AgentLog, Key, Merge},
    db::{trees::Tree, Db},
    errors::{AtomicError, AtomicResult},
    Storelike,
};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tokio::sync::broadcast::{channel, Receiver, Sender};

const CONFLICT: &[u8] = b"agent-log-conflict:";

#[derive(Clone)]
pub(super) struct AgentLogs {
    accept: Arc<AtomicBool>,
    /// Held from a last look at a log until its extension is written.
    writing: Arc<Mutex<()>>,
    changed: Sender<Key>,
}

impl Default for AgentLogs {
    fn default() -> Self {
        Self {
            accept: Default::default(),
            writing: Default::default(),
            changed: channel(64).0,
        }
    }
}

fn disagrees() -> AtomicError {
    "This key log disagrees with the one held for this agent".into()
}

fn conflict_key(agent: &Key) -> Vec<u8> {
    [CONFLICT, agent].concat()
}

impl Db {
    /// Whether this store takes key logs. **Experimental, off by default**: the
    /// format is not reviewed yet, and as long as no app can save a recovery
    /// code only a thief would have a use for one. A log that is already held
    /// counts either way, or the key it replaced would work again.
    pub fn set_accept_agent_logs(&self, on: bool) {
        self.agent_logs.accept.store(on, Ordering::Relaxed);
    }

    pub fn accepts_agent_logs(&self) -> bool {
        self.agent_logs.accept.load(Ordering::Relaxed)
    }

    /// The agents whose key was replaced. Who missed some of them has to look
    /// at each session again.
    pub fn subscribe_agent_logs(&self) -> Receiver<Key> {
        self.agent_logs.changed.subscribe()
    }

    /// Store what `offered` adds to the log held for its agent, and answer
    /// whether it added anything. Anyone may bring that: only the owner can
    /// make it.
    ///
    /// The *first* log of an agent is stored when `may_start` says so. Anyone
    /// can make agents, so it is for the caller to know where a log came from.
    ///
    /// An error when the log is not valid, or says something else than the one
    /// held. That one stays, and the other is kept as a conflict.
    pub fn merge_agent_log(&self, offered: &[u8], may_start: bool) -> AtomicResult<bool> {
        if !self.accepts_agent_logs() {
            return Ok(false);
        }
        let agent = claimed_agent(offered)?;
        loop {
            // Checking takes long, so it is done before the lock.
            let before = self.agent_log(&agent)?;
            let held = before.clone().map(AgentLog::from_store).transpose()?;
            let log = match held {
                None if !may_start => return Ok(false),
                None => AgentLog::verify(offered)?,
                // One conflict says enough. Anyone can send the same again.
                Some(held)
                    if held.disagrees(offered)? && self.agent_log_conflict(&agent)?.is_some() =>
                {
                    return Err(disagrees())
                }
                Some(held) => match held.merge(offered)? {
                    Merge::Unchanged => return Ok(false),
                    Merge::Extended(log) => log,
                    Merge::Conflict(other) => {
                        self.keep_conflict(&agent, &other)?;
                        return Err(disagrees());
                    }
                },
            };
            let writing = self.agent_logs.writing.lock();
            let writing = writing.unwrap_or_else(|e| e.into_inner());
            if self.agent_log(&agent)? != before {
                continue;
            }
            self.kv.insert(Tree::AgentLogs, &agent, log.as_bytes())?;
            drop(writing);
            // A seal alone ends no session. Fails when nobody listens.
            if log.keys()?.len() > 1 {
                let _ = self.agent_logs.changed.send(agent);
            }
            // A crash must not bring back the key that this replaces.
            self.kv.flush()?;
            return Ok(true);
        }
    }

    fn keep_conflict(&self, agent: &Key, other: &AgentLog) -> AtomicResult<()> {
        tracing::warn!(agent = %hex::encode(agent), "Two key logs of one agent disagree");
        self.kv
            .insert(Tree::PluginMeta, &conflict_key(agent), other.as_bytes())
    }

    /// The first valid log that disagreed with the one held for `agent`.
    pub fn agent_log_conflict(&self, agent: &Key) -> AtomicResult<Option<Vec<u8>>> {
        self.kv.get(Tree::PluginMeta, &conflict_key(agent))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        agent_log::{current_key, known_key, make::Owner, KeyAge},
        Storelike,
    };

    fn stored(store: &Db, owner: &Owner) -> Option<Vec<u8>> {
        store.agent_log(&owner.id()).unwrap()
    }

    #[tokio::test]
    async fn takes_nothing_until_switched_on() {
        let store = Db::init_temp("agent_logs_off").await.unwrap();
        let owner = Owner::new();
        assert!(!store.merge_agent_log(&owner.log(0), true).unwrap());
        assert_eq!(stored(&store, &owner), None);

        store.set_accept_agent_logs(true);
        assert!(store.merge_agent_log(&owner.log(1), true).unwrap());

        store.set_accept_agent_logs(false);
        assert!(!store.merge_agent_log(&owner.log(2), true).unwrap());
        let (day_one, first) = (owner.id(), agent_key(&owner, 1));
        assert_eq!(current_key(&store, &day_one).unwrap(), first);
        let age = known_key(&store, &day_one, &day_one).unwrap();
        assert_eq!(age, Some(KeyAge::Replaced));
    }

    fn agent_key(owner: &Owner, n: usize) -> Key {
        owner.keys(n).ed25519.verifying_key().to_bytes()
    }

    #[tokio::test]
    async fn only_extends_and_says_so() {
        let store = Db::init_temp("agent_logs_extend").await.unwrap();
        store.set_accept_agent_logs(true);
        let mut changes = store.subscribe_agent_logs();
        let owner = Owner::new();

        assert!(!store.merge_agent_log(&owner.log(2), false).unwrap());
        assert_eq!(stored(&store, &owner), None, "a stranger brought the first");
        assert!(store.merge_agent_log(&owner.log(0), true).unwrap());
        assert!(store.merge_agent_log(&owner.log(2), false).unwrap());
        assert!(!store.merge_agent_log(&owner.log(1), true).unwrap());
        assert_eq!(stored(&store, &owner).unwrap(), owner.log(2));
        assert_eq!(changes.try_recv().unwrap(), owner.id(), "not for the seal");
        assert!(changes.try_recv().is_err());
    }

    #[tokio::test]
    async fn keeps_the_first_log_and_the_first_conflict() {
        let store = Db::init_temp("agent_logs_conflict").await.unwrap();
        store.set_accept_agent_logs(true);
        let owner = Owner::new();
        let thief = Owner::of(owner.day_one.clone());
        store.merge_agent_log(&owner.log(0), true).unwrap();

        assert!(store.merge_agent_log(&thief.log(1), true).is_err());
        assert!(store.merge_agent_log(&thief.log(2), true).is_err());
        assert_eq!(stored(&store, &owner).unwrap(), owner.log(0));
        let conflict = store.agent_log_conflict(&owner.id()).unwrap().unwrap();
        assert_eq!(conflict, thief.log(1));

        // Once there is one, nothing that disagrees is checked again.
        let mut junk = thief.log(3);
        *junk.last_mut().unwrap() ^= 1;
        let refused = store.merge_agent_log(&junk, true).unwrap_err();
        assert!(refused.to_string().contains("disagrees"), "{refused}");
        // The owner can still go on.
        assert!(store.merge_agent_log(&owner.log(1), true).unwrap());
        assert!(store.merge_agent_log(&owner.log(0), true).is_ok());

        let stranger = Owner::new();
        let mut forged = owner.log(0);
        forged[40] ^= 1;
        assert!(store.merge_agent_log(&forged, true).is_err());
        assert_eq!(store.agent_log_conflict(&stranger.id()).unwrap(), None);
    }

    /// A newer version stored a record this one cannot read.
    #[tokio::test]
    async fn an_unreadable_log_never_falls_back() {
        let store = Db::init_temp("agent_logs_unreadable").await.unwrap();
        store.set_accept_agent_logs(true);
        let owner = Owner::new();
        let newer = [owner.log(1), vec![0x03; 40]].concat();
        assert!(store.merge_agent_log(&newer, true).is_err());
        assert_eq!(stored(&store, &owner), None, "cannot be checked");

        store
            .kv
            .insert(Tree::AgentLogs, &owner.id(), &newer)
            .unwrap();
        assert!(current_key(&store, &owner.id()).is_err());
        assert!(store.merge_agent_log(&owner.log(2), true).is_err());
        let age = known_key(&store, &owner.id(), &owner.id()).unwrap();
        assert_eq!(age, Some(KeyAge::Replaced), "history stays readable");
    }
}
