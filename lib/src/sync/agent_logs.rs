//! How agent key logs ([`crate::agent_log`]) travel in a session, the same for
//! every transport: which ones to send before which frame, which ones to take,
//! and whether the key a session was opened with still counts.

use super::protocol::{self, tag};
use crate::{
    agent_log::{
        agent_id, claimed_agent, current_key, held, is_readable, known_key, AgentLog, Key, KeyAge,
    },
    agents::ForAgent,
    authentication::AuthValues,
    db::{prop_val_sub_index::find_in_prop_val_sub_index, trees::Tree, Db},
    errors::AtomicResult,
    Storelike,
};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

/// How many first logs a store takes in one session, and how many logs of who
/// may use a drive it sends with that drive.
const MAX_LOGS: usize = 64;

/// What one session knows about key logs.
#[derive(Default)]
pub struct SessionLogs {
    /// The one log that the other side may send before its `AUTH`, when it is
    /// the first of that agent. Kept only if that agent then signs in.
    offered: Option<Vec<u8>>,
    /// That one frame was sent.
    offer_used: bool,
    /// The agent the other side proved to be, and the key it did that with. Both
    /// halves of a [`Self::split`] session know it.
    signed_in: Arc<Mutex<Option<(ForAgent, Key)>>>,
    /// How many first logs this session brought.
    brought: usize,
    /// The other side lists [`protocol::CAP_AGENT_LOG`].
    takes: bool,
    /// How much of each log the other side was sent. A log only grows.
    sent: HashMap<Key, usize>,
    /// The drives whose readers' and writers' logs were sent.
    drives: HashSet<String>,
}

impl SessionLogs {
    /// What the other side listed, in `HELLO` or `AUTH_OK`.
    pub fn set_capabilities(&mut self, caps: &[impl AsRef<str>]) {
        self.takes = caps.iter().any(|c| c.as_ref() == protocol::CAP_AGENT_LOG);
    }

    /// An `AGENT_LOG` arrived (`payload` is without the tag), from a session
    /// that proved to be `from`.
    ///
    /// What extends a log we hold is always taken: only its owner can make that.
    /// The first log of an agent is taken from that agent if this store knows
    /// them ([`is_known`]), and from someone who may write the drive that the
    /// frame names, else anyone could fill the store. With `trust_owned`, a
    /// device that we chose to sync our own drive with also counts, as it does
    /// for the drive itself. Use [`ForAgent::Sudo`] for the server of a drive.
    ///
    /// A log we do not take changes nothing. `false` when the session has to
    /// end: it sent more than one frame of this kind before its `AUTH`, or a
    /// larger one than there is.
    pub async fn receive(
        &mut self,
        store: &Db,
        payload: &[u8],
        from: &ForAgent,
        trust_owned: bool,
    ) -> bool {
        let before_auth = matches!(from, ForAgent::Public);
        if before_auth
            && (std::mem::replace(&mut self.offer_used, true)
                || payload.len() >= protocol::MAX_AGENT_LOG_FRAME)
        {
            return false;
        }
        if !store.accepts_agent_logs() {
            return true;
        }
        let Some((drive, log)) = protocol::decode_agent_log(payload) else {
            return true;
        };
        let may_start = match claimed_agent(log) {
            Ok(agent) => match from {
                ForAgent::Sudo => true,
                ForAgent::Public => {
                    self.offered = Some(log.to_vec());
                    false
                }
                ForAgent::AgentSubject(own) if agent_id(own.as_str()) == Some(agent) => {
                    is_known(store, &agent)
                }
                _ => may_write_drive(store, drive, from, trust_owned).await,
            },
            Err(e) => {
                tracing::debug!("ignored a key log: {e}");
                return true;
            }
        };
        let is_first = claimed_agent(log).is_ok_and(|agent| !is_held(store, &agent));
        match store.merge_agent_log(log, may_start && self.brought < MAX_LOGS) {
            Ok(stored) => self.brought += usize::from(stored && is_first),
            Err(e) => tracing::info!("refused a key log: {e}"),
        }
        true
    }

    /// What was offered before `AUTH`, for [`settle_offer`].
    pub fn take_offer(&mut self) -> Option<Vec<u8>> {
        self.offered.take()
    }

    /// The other side proved to be `agent`, with this key.
    pub fn sign_in(&mut self, agent: &ForAgent, public_key: &str) {
        let key = crate::agents::decode_base64(public_key.trim());
        let key = key.ok().and_then(|key| key.try_into().ok());
        *self.lock() = key.map(|key| (agent.clone(), key));
    }

    /// Who the other side proved to be.
    pub fn agent(&self) -> ForAgent {
        let signed_in = self.lock();
        let agent = signed_in.as_ref().map(|(agent, _)| agent.clone());
        agent.unwrap_or(ForAgent::Public)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<(ForAgent, Key)>> {
        self.signed_in.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// For a link that reads and writes in separate tasks: what reads goes on
    /// with `self`, what writes with the answer.
    pub fn split(&mut self) -> Self {
        Self {
            signed_in: self.signed_in.clone(),
            takes: self.takes,
            sent: std::mem::take(&mut self.sent),
            drives: std::mem::take(&mut self.drives),
            ..Default::default()
        }
    }

    /// Whether the other side still is who it proved to be. Not after its key
    /// was replaced: whoever replaced it may have done so because it was stolen.
    pub fn is_valid(&self, store: &Db) -> bool {
        match &*self.lock() {
            Some((ForAgent::AgentSubject(agent), key)) => agent_id(agent.as_str())
                .is_none_or(|agent| current_key(store, &agent).is_ok_and(|now| now == *key)),
            _ => true,
        }
    }

    /// The log of our own agent, to send before our `AUTH`. Only when the key
    /// was replaced: then the other side may refuse the `AUTH` without it. It
    /// did not say yet whether it takes one; who does not know the frame could
    /// not accept the new key either.
    pub fn before_auth(&mut self, store: &Db, own: &str) -> Option<Vec<u8>> {
        let log = to_send(store, &agent_id(own)?)?;
        let replaced = log.keys().is_ok_and(|keys| keys.len() > 1);
        replaced.then(|| self.frame("", &log)).flatten()
    }

    /// The log of our own agent after our `AUTH` was accepted.
    pub fn after_auth(&mut self, store: &Db, own: &str) -> Option<Vec<u8>> {
        if !self.takes {
            return None;
        }
        let log = to_send(store, &agent_id(own)?)?;
        self.frame("", &log)
    }

    /// `frames` for the other side, each after the logs it needs to check them:
    /// of who signed a commit, a deletion or an envelope in it.
    pub fn with_logs(&mut self, store: &Db, drive: &str, frames: Vec<Vec<u8>>) -> Vec<Vec<u8>> {
        if !self.takes || !has_logs(store) {
            return frames;
        }
        let mut out = Vec::with_capacity(frames.len());
        for frame in frames {
            out.extend(self.before_frame(store, drive, &frame));
            out.push(frame);
        }
        out
    }

    /// The logs that [`Self::with_logs`] puts before `frame`.
    pub fn before_frame(&mut self, store: &Db, drive: &str, frame: &[u8]) -> Vec<Vec<u8>> {
        if !self.takes || !has_logs(store) {
            return vec![];
        }
        let agents = signers_in(frame);
        let logs = agents
            .iter()
            .map(|agent| self.of_agent(store, drive, agent));
        logs.flatten().collect()
    }

    /// The logs of who may read or write `drive`, once per drive. They tell who
    /// that is, so only for an other side that may read the drive itself, not
    /// for a guest on one page.
    pub fn of_drive(&mut self, store: &Db, drive: &str) -> Vec<Vec<u8>> {
        if !self.takes || !has_logs(store) || !self.drives.insert(drive.to_string()) {
            return vec![];
        }
        let agents = named_agents(store, drive);
        let logs = agents
            .iter()
            .filter_map(|agent| self.of_agent(store, drive, agent));
        logs.take(MAX_LOGS).collect()
    }

    /// The log of `agent` was extended: the frame that tells the other side, if
    /// it was sent an earlier version or a drive that names this agent.
    pub fn extended(&mut self, store: &Db, agent: &Key) -> Option<Vec<u8>> {
        if !self.takes {
            return None;
        }
        let names = |drive: &&String| named_agents(store, drive).contains(agent);
        let drive = self.drives.iter().find(names).cloned();
        if drive.is_none() && !self.sent.contains_key(agent) {
            return None;
        }
        self.of_agent(store, &drive.unwrap_or_default(), agent)
    }

    /// [`Self::extended`] for every agent it can answer for.
    pub fn all_extended(&mut self, store: &Db) -> Vec<Vec<u8>> {
        if !self.takes || !has_logs(store) {
            return vec![];
        }
        let mut agents: HashSet<Key> = self.sent.keys().copied().collect();
        for drive in &self.drives {
            agents.extend(named_agents(store, drive));
        }
        let logs = agents.iter().map(|agent| self.extended(store, agent));
        logs.flatten().collect()
    }

    fn of_agent(&mut self, store: &Db, drive: &str, agent: &Key) -> Option<Vec<u8>> {
        self.frame(drive, &to_send(store, agent)?)
    }

    fn frame(&mut self, drive: &str, log: &AgentLog) -> Option<Vec<u8>> {
        let bytes = log.as_bytes();
        let sent = self.sent.entry(log.agent().ok()?).or_default();
        if *sent >= bytes.len() {
            return None;
        }
        *sent = bytes.len();
        Some(protocol::encode_agent_log(drive, bytes))
    }
}

/// Who signed something in `frame`.
fn signers_in(frame: &[u8]) -> Vec<Key> {
    let Some((&tag, data)) = frame.split_first() else {
        return vec![];
    };
    let signers = match tag {
        tag::COMMIT => protocol::decode_commit(data).map(|c| vec![signer(c.commit_json)]),
        tag::SYNC_PUSH => protocol::decode_sync_push(data)
            .map(|push| push.envelopes.iter().map(|e| signer(&e.json)).collect()),
        tag::SYNC_DIFF => protocol::decode_sync_diff(data)
            .map(|diff| diff.remove_commits.values().map(|c| signer(c)).collect()),
        _ => None,
    };
    signers.into_iter().flatten().flatten().collect()
}

/// The log that the sender of `auth` offered first. The signature in `auth` is
/// checked already. The log is stored when that was made with the key that it
/// ends with, for then the agent itself brought it, and the store knows them.
/// An error when the log holds what this version cannot read, so that nobody
/// goes on with an older key.
pub(crate) fn settle_offer(store: &Db, auth: &AuthValues, log: &[u8]) -> AtomicResult<()> {
    let agent = claimed_agent(log)?;
    if agent_id(auth.agent_subject.trim()) != Some(agent) {
        return Ok(());
    }
    is_readable(log)?;
    // Not checked yet, which the merge does.
    let last = AgentLog::from_store(log.to_vec())?.current_key()?;
    if crate::agents::decode_base64(auth.public_key.trim())?.as_slice() != last {
        return Ok(());
    }
    if let Err(e) = store.merge_agent_log(log, is_known(store, &agent)) {
        // Not the say of this log, then, but of the one held or the id.
        tracing::info!("refused a key log: {e}");
    }
    Ok(())
}

/// Whether this `AUTH` was signed just now, with a key that its agent replaced:
/// whoever sent it has a stolen key, or a device that was left behind.
pub(crate) fn shows_replaced_key(store: &Db, auth: &[u8]) -> bool {
    let Ok(auth) = serde_json::from_slice::<AuthValues>(auth) else {
        return false;
    };
    let key = crate::agents::decode_base64(auth.public_key.trim());
    let key = key.ok().and_then(|key| Key::try_from(key).ok());
    let Some((agent, key)) = agent_id(auth.agent_subject.trim()).zip(key) else {
        return false;
    };
    matches!(known_key(store, &agent, &key), Ok(Some(KeyAge::Replaced)))
        && crate::authentication::is_signed_now(&auth)
}

/// The frame with the log of this node's own agent, for a connection that sends
/// one `AUTH` and asks one thing. See [`SessionLogs::before_auth`].
pub(crate) fn own_log_before_auth(store: &Db) -> Option<Vec<u8>> {
    let own = store.get_default_agent().ok()?;
    SessionLogs::default().before_auth(store, own.subject.as_str())
}

/// Runs `apply`, which handles `frame` from the device of `agent`. A deletion
/// that was signed with a key that its signer replaced since counts as passed on
/// by that device, like one in `SYNC_DIFF`. What else was signed with such a key
/// is refused.
pub(crate) async fn passing_on<F: std::future::Future>(
    store: &Db,
    agent: &ForAgent,
    frame: &[u8],
    apply: F,
) -> F::Output {
    let commit = match frame.split_first() {
        Some((&tag::COMMIT, data)) if holds_logs(store) => protocol::decode_commit(data),
        _ => None,
    };
    match commit {
        Some(commit) if has_replaced_key(store, commit.commit_json).await => {
            super::ws_apply::passed_on(agent.clone(), apply).await
        }
        _ => apply.await,
    }
}

/// Whether the signer of this commit made it with a key they have replaced.
pub(super) async fn has_replaced_key(store: &Db, commit_json: &str) -> bool {
    let Ok(commit) = crate::Commit::from_json_ad(commit_json) else {
        return false;
    };
    let age = commit.validate_kept_signature(store).await;
    age.is_ok_and(|age| age == crate::agent_log::KeyAge::Replaced)
}

/// Nobody has a log yet, so this is what nearly every frame costs.
fn holds_logs(store: &Db) -> bool {
    store
        .kv
        .scan_prefix_lazy(Tree::AgentLogs, &[])
        .next()
        .is_some()
}

/// Whether there can be a log to send. Never when the store takes none.
fn has_logs(store: &Db) -> bool {
    store.accepts_agent_logs() && holds_logs(store)
}

fn to_send(store: &Db, agent: &Key) -> Option<AgentLog> {
    let sends = store.accepts_agent_logs();
    sends.then(|| held(store, agent).ok().flatten()).flatten()
}

fn is_held(store: &Db, agent: &Key) -> bool {
    !matches!(store.agent_log(agent), Ok(None))
}

/// Whether this store has a reason to keep the log of `agent`: something here
/// gives them rights, it has their profile, or they may bring a drive here.
/// Anyone can make agents, and a log for each.
fn is_known(store: &Db, agent: &Key) -> bool {
    let key = crate::agents::encode_base64(agent);
    let spellings = crate::identifiers::agent_pubkey_spellings(&key);
    spellings.iter().any(|key| {
        let agent = crate::Subject::from(crate::identifiers::agent_subject(key));
        let named = crate::Value::AtomicUrl(agent.clone());
        let rights = [crate::urls::READ, crate::urls::WRITE, crate::urls::APPEND];
        store.has_stored_resource(&agent)
            || store.may_enroll_drive(agent.as_str(), &ForAgent::AgentSubject(agent.clone()))
            || rights.iter().any(|right| {
                find_in_prop_val_sub_index(store, right, Some(&named))
                    .next()
                    .is_some()
            })
    })
}

fn signer(commit_json: &str) -> Option<Key> {
    let commit: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(commit_json).ok()?;
    agent_id(commit.get(crate::urls::SIGNER)?.as_str()?)
}

/// The agents whose logs belong with `drive`: who may read or write it.
pub(crate) fn named_agents(store: &Db, drive: &str) -> Vec<Key> {
    let Ok(root) = store.get_resource_shallow(&drive.into()) else {
        return vec![];
    };
    let mut agents: Vec<Key> = Vec::new();
    for right in [crate::urls::READ, crate::urls::WRITE] {
        let named = root.get(right).and_then(|who| who.to_subjects(None));
        for agent in named.iter().flatten().filter_map(|who| agent_id(who)) {
            if !agents.contains(&agent) {
                agents.push(agent);
            }
        }
    }
    agents
}

/// Whether `from` may bring what belongs with `drive`.
async fn may_write_drive(store: &Db, drive: &str, from: &ForAgent, trust_owned: bool) -> bool {
    if drive.is_empty() {
        return false;
    }
    match store.get_resource_shallow(&drive.into()) {
        Ok(root) => {
            store.sync_policy().admit_drive_write(drive)
                && super::engine::may_accept_drive_write(store, &root, from, trust_owned).await
        }
        // The logs come before the first copy of a drive. Only from someone who
        // may put any drive here, so that naming one that is not there gives
        // nobody more room than they have.
        Err(_) => store.may_enroll_drive(drive, from),
    }
}
