//! Who was given access to what: "Joep shared Household with you".
//!
//! Adding someone by their Atomic ID gives them the right, but nothing of theirs
//! points at the thing: mostly no server holds their private drive, and their
//! devices do not hold what was shared. So the server that has the thing keeps a
//! row per share ([`record`]) and their apps ask for theirs ([`shared_with`],
//! `GET /shared-with-me`). A device puts the answer in the Inbox
//! ([`super::news::News::record_shares`]).
//!
//! It never enters someone's lists by itself, or a stranger who knows an Atomic
//! ID could fill them: only opening the notification does that
//! ([`super::lists::list_shared`]).
//!
//! The rows are not resources: they are the server's own, one list per agent in
//! [`Tree::PluginMeta`]. What a row is about is read again for every answer, so
//! someone who lost access learns nothing any more.

use super::{
    blocked::BlockList,
    lists::private_drive_list,
    news::creator_of,
    notifications::Found,
    rows::{row_resource, title_of},
    wake::{named_above, named_in},
};
use crate::{
    agents::{agent_key, same_agent, ForAgent},
    commit::CommitResponse,
    db::trees::{Method, Operation, Tree},
    errors::AtomicResult,
    hierarchy,
    identifiers::{canonicalize_scheme, commit_subject},
    urls, Db, Storelike, Subject,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// The kind of the Notification.
pub const ACCESS_GRANTED: &str = "access-granted";

const PREFIX: &str = "shared-with/v1/";

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// How long a share is told about.
const KEEP_MS: i64 = 90 * DAY_MS;

/// Shares one agent is told about per day; the rest is not. A stranger can
/// alert someone's phone, but not all day.
const PER_DAY: usize = 20;

/// Agents one commit can tell about a share; with more, it tells nobody.
const PER_COMMIT: usize = 100;

/// How many characters of a name are told.
const NAME_MAX: usize = 140;

/// Rights that one commit gave.
pub struct Grant {
    target: Subject,
    by: String,
    /// The [`agent_key`]s of who is named in the rights now, and not before.
    to: Vec<String>,
    commit: String,
    at: i64,
}

impl Grant {
    /// What a commit gave, or `None` when nobody was added. Runs on the write
    /// path: reads nothing but the response.
    pub fn from_commit(response: &CommitResponse) -> Option<Self> {
        let new = response.resource_new.as_ref()?;
        if response.commit.destroy.unwrap_or(false) {
            return None;
        }
        let had = response.resource_old.as_ref().map(named_in);
        let had = had.unwrap_or_default();
        let named = named_in(new);
        if named == had {
            return None;
        }
        let by = response.commit.signer.to_string();
        let mut known = keys_of(&had);
        known.extend(agent_key(&by));
        let to: Vec<String> = named
            .iter()
            .filter(|agent| *agent != urls::PUBLIC_AGENT)
            .filter_map(|agent| agent_key(agent))
            .filter(|key| known.insert(key.clone()))
            .collect();
        (1..=PER_COMMIT).contains(&to.len()).then(|| Self {
            target: response.commit.subject.without_params(),
            by,
            to,
            commit: commit_subject(response.commit.signature.as_deref().unwrap_or_default()),
            at: crate::utils::now(),
        })
    }
}

fn keys_of(agents: &[String]) -> HashSet<String> {
    agents.iter().filter_map(|agent| agent_key(agent)).collect()
}

/// A share as it is stored.
#[derive(Serialize, Deserialize)]
struct Row {
    subject: String,
    by: String,
    /// When (ms), by this server's clock.
    at: i64,
    /// The commit that did it: what a Notification of it has as its source.
    commit: String,
}

/// A share as the agent it is with gets to see it.
#[derive(Serialize, Deserialize)]
pub struct Share {
    #[serde(flatten)]
    row: Row,
    /// What the thing is called, "" when it has no name.
    name: String,
}

/// The body of `GET /shared-with-me`.
#[derive(Serialize, Deserialize)]
pub struct Shares {
    pub shares: Vec<Share>,
}

fn rows_of(store: &Db, key: &str, now: i64) -> Vec<Row> {
    let stored = store
        .kv
        .get(Tree::PluginMeta, format!("{PREFIX}{key}").as_bytes());
    let mut rows: Vec<Row> = stored
        .ok()
        .flatten()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    rows.retain(|row| row.at > now - KEEP_MS);
    rows
}

/// Whether `agent` is this server's own identity, which signs for people who
/// accept an invite. A desktop node has its person for that: they have a private
/// drive on it.
fn is_node(store: &Db, agent: &str) -> bool {
    let is_default = store
        .get_default_agent()
        .is_ok_and(|own| same_agent(own.subject.as_str(), agent));
    let home = store.private_drive_subject().unwrap_or_default();
    is_default && !store.has_stored_resource(&Subject::from(home))
}

/// Keeps `grant` for everyone it is news for, and gives their [`agent_key`]s.
///
/// Not for who made the thing, who had access through something above it, a
/// member of a conversation (which has a list of its own), an app, or what the
/// server itself signed. One thing is told once a day at most.
///
/// One at a time: it reads and writes the list of an agent.
pub async fn record(store: &Db, grant: &Grant) -> AtomicResult<Vec<String>> {
    let Some(target) = row_resource(store, &grant.target).await else {
        return Ok(Vec::new());
    };
    if target.has_class(urls::CONVERSATION)
        || crate::trash::is_in_trash(store, &target)
        || is_node(store, &grant.by)
    {
        return Ok(Vec::new());
    }
    let named = keys_of(&named_in(&target));
    let mut others: Vec<String> = named_above(store, &target).await.into_iter().collect();
    others.push(creator_of(store, &target));
    others.extend(
        store
            .app_agent_keys()
            .iter()
            .map(|app| app.subject.to_string()),
    );
    let others = keys_of(&others);
    let subject = target.get_subject().pure_id();
    let mut told = Vec::new();
    let mut batch = Vec::new();
    for key in &grant.to {
        if !named.contains(key) || others.contains(key) {
            continue;
        }
        let mut rows = rows_of(store, key, grant.at);
        let today = |row: &&Row| row.at > grant.at - DAY_MS;
        if rows.iter().filter(today).count() >= PER_DAY
            || rows.iter().filter(today).any(|row| row.subject == subject)
        {
            continue;
        }
        rows.retain(|row| row.subject != subject);
        rows.push(Row {
            subject: subject.clone(),
            by: grant.by.clone(),
            at: grant.at,
            commit: grant.commit.clone(),
        });
        batch.push(Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: format!("{PREFIX}{key}").into_bytes(),
            val: Some(serde_json::to_vec(&rows)?),
        });
        told.push(key.clone());
    }
    if !batch.is_empty() {
        store.kv.apply_batch(&batch)?;
    }
    Ok(told)
}

/// Drops the lists of agents that have nothing left to be told. Like
/// [`record`], one at a time with it.
pub fn forget_old(store: &Db, now: i64) -> AtomicResult<()> {
    let mut batch = Vec::new();
    for entry in store.kv.scan_prefix(Tree::PluginMeta, PREFIX.as_bytes()) {
        let (key, stored) = entry?;
        let rows: Vec<Row> = serde_json::from_slice(&stored).unwrap_or_default();
        if rows.iter().all(|row| row.at <= now - KEEP_MS) {
            batch.push(Operation {
                tree: Tree::PluginMeta,
                method: Method::Delete,
                key,
                val: None,
            });
        }
    }
    store.kv.apply_batch(&batch)
}

/// What was shared with `agent` and still is, the newest last.
pub async fn shared_with(store: &Db, agent: &Subject, now: i64) -> Shares {
    let mut shares = Vec::new();
    let me = agent.to_string();
    let who = ForAgent::AgentSubject(agent.clone());
    for row in rows_of(store, &agent_key(&me).unwrap_or_default(), now) {
        let Some(target) = row_resource(store, &Subject::from(row.subject.as_str())).await else {
            continue;
        };
        if named_in(&target).iter().any(|name| same_agent(name, &me))
            && !crate::trash::is_in_trash(store, &target)
            && hierarchy::check_read(store, &target, &who).await.is_ok()
        {
            let name = title_of(&target).chars().take(NAME_MAX).collect();
            shares.push(Share { row, name });
        }
    }
    Shares { shares }
}

/// Of the answer of a server, what goes in the Inbox of this device's person:
/// not what is on their lists already, nor what someone they blocked did.
pub(super) async fn news_of(store: &Db, shares: Shares) -> AtomicResult<Vec<Found>> {
    let mut listed = private_drive_list(store, urls::SHARED_WITH_ME).await?;
    listed.extend(private_drive_list(store, urls::DRIVES).await?);
    let id = |subject: &str| canonicalize_scheme(&Subject::from(subject).pure_id());
    let listed: Vec<String> = listed.iter().map(|subject| id(subject)).collect();
    let blocked = BlockList::read(store).await;
    let new = shares.shares.into_iter().filter(|Share { row, .. }| {
        !listed.contains(&id(&row.subject)) && !blocked.contains(&row.by)
    });
    Ok(new
        .map(|Share { row, name }| Found {
            source: row.commit,
            about: row.subject,
            place: name.clone(),
            kind: ACCESS_GRANTED,
            actor: row.by,
            actor_name: String::new(),
            // What a system notification shows below who shared it.
            text: name,
            at: row.at,
        })
        .collect())
}

#[cfg(test)]
mod tests;
