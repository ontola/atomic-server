//! Whose phone a server wakes for a change that can be [`super::news`].
//!
//! The device decides what it tells its person, from what it has synced. All a
//! server does is say "sync now", so this looks for the same things `news`
//! does, as far as a server can see them: a line in a chat room, a comment or
//! chat line addressed to someone, a sealed message, a task. A phone that wakes
//! too often without telling anything gets its pushes delayed by the system, so
//! what `news` would not tell is left out here too.
//!
//! A sealed message is judged by its class, its place and its author; what it
//! says stays unread.

use super::{
    chat_rooms::line_of_entry,
    chats::entry_json,
    comments::{mentions, page_doc},
    news::{answered_author, assigning_change, creator_of, is_room},
    rows::{row_resource, AI_CHAT},
    tasks::{self, Clock, ASSIGNEES},
};
use crate::{
    agents::{agent_key, same_agent, ForAgent},
    chat_log::Entries,
    commit::CommitResponse,
    hierarchy, urls, Db, Resource, Subject,
};
use std::collections::{HashMap, HashSet, VecDeque};

/// A change that arrived without its commit does not say what is new in it.
/// What was made longer ago than this counts as old.
const REPLICA_NEW_MS: i64 = 24 * 60 * 60 * 1000;

/// How many things are remembered as handled.
const MAX_SEEN: usize = 20_000;

/// One applied change that may be news. Small: what it takes to look it up
/// later, off the write path.
#[derive(Clone)]
pub struct Change {
    subject: Subject,
    what: What,
}

#[derive(Clone)]
enum What {
    /// A commit on a `ChatLog` page, and the version before it.
    Page {
        signer: String,
        before: Option<loro::VersionVector>,
    },
    /// The commit that made a sealed message.
    Sealed { signer: String },
    /// A commit that added these assignees.
    Assigned { signer: String, added: Vec<String> },
    /// A state from a sync: no signer, and nothing says what is new.
    Replica,
}

impl Change {
    /// What a commit did, or `None` when it cannot be news. Runs on the write
    /// path: reads nothing but the response.
    pub fn from_commit(response: &CommitResponse) -> Option<Self> {
        let new = response.resource_new.as_ref()?;
        if response.commit.destroy.unwrap_or(false) {
            return None;
        }
        let signer = response.commit.signer.to_string();
        let what = if new.has_class(urls::CHAT_LOG) {
            What::Page {
                signer,
                before: response.vv_before.clone(),
            }
        } else if new.has_class(urls::SEALED_MESSAGE) {
            if response.resource_old.is_some() {
                return None;
            }
            What::Sealed { signer }
        } else {
            let mut added = new.get_subjects(ASSIGNEES);
            if let Some(old) = &response.resource_old {
                let key = |a: &String| agent_key(a).unwrap_or_else(|| a.clone());
                let had: HashSet<String> = old.get_subjects(ASSIGNEES).iter().map(key).collect();
                added.retain(|a| !had.contains(&key(a)));
            }
            if added.is_empty() {
                return None;
            }
            What::Assigned { signer, added }
        };
        Some(Self {
            subject: response.commit.subject.without_params(),
            what,
        })
    }

    /// A resource that a sync wrote.
    pub fn from_replica(subject: Subject) -> Self {
        Self {
            subject,
            what: What::Replica,
        }
    }
}

/// What was handled before, so that a state that is synced again wakes nobody.
#[derive(Default)]
pub struct Seen {
    known: HashSet<u64>,
    order: VecDeque<u64>,
}

impl Seen {
    /// Remembers `what`; false when it was known.
    fn add(&mut self, what: &str) -> bool {
        let digest = blake3::hash(what.as_bytes());
        let mark = u64::from_le_bytes(digest.as_bytes()[..8].try_into().expect("8 bytes"));
        if !self.known.insert(mark) {
            return false;
        }
        self.order.push_back(mark);
        if self.order.len() > MAX_SEEN {
            if let Some(oldest) = self.order.pop_front() {
                self.known.remove(&oldest);
            }
        }
        true
    }
}

/// The agents to wake for `change`, by their [`agent_key`]: those `has_device`
/// knows, that may read it and did not do it themselves.
pub async fn recipients(
    store: &Db,
    change: &Change,
    has_device: &(dyn Fn(&str) -> bool + Send + Sync),
    seen: &mut Seen,
    now: i64,
) -> HashSet<String> {
    let mut look = Look {
        store,
        has_device,
        seen,
        now,
        found: HashMap::new(),
    };
    look.at(change).await;
    look.found
        .into_iter()
        .filter_map(|(key, may)| may.then_some(key))
        .collect()
}

struct Look<'a> {
    store: &'a Db,
    has_device: &'a (dyn Fn(&str) -> bool + Send + Sync),
    seen: &'a mut Seen,
    now: i64,
    /// Agents that were looked at, and whether they are told.
    found: HashMap<String, bool>,
}

impl Look<'_> {
    async fn at(&mut self, change: &Change) {
        let Some(resource) = row_resource(self.store, &change.subject).await else {
            return;
        };
        match &change.what {
            What::Page { signer, before } => {
                self.page(&resource, Some(signer), before.as_ref()).await;
            }
            What::Sealed { signer } => self.sealed(&resource, signer).await,
            What::Assigned { signer, added } => {
                for agent in added {
                    self.seen.add(&assignment(&resource, agent));
                }
                self.assigned(&resource, signer, added).await;
            }
            What::Replica if resource.has_class(urls::CHAT_LOG) => {
                self.page(&resource, None, None).await;
            }
            What::Replica if resource.has_class(urls::SEALED_MESSAGE) => {
                let at = resource
                    .get(urls::CREATED_AT)
                    .and_then(|v| v.to_int())
                    .unwrap_or(0);
                if self.is_recent(at) {
                    self.sealed(&resource, &creator_of(self.store, &resource))
                        .await;
                }
            }
            What::Replica => self.replicated_task(&resource).await,
        }
    }

    fn is_recent(&self, at: i64) -> bool {
        at > self.now - REPLICA_NEW_MS
    }

    /// Tells `agent` when they have a device and may read all of `things`, none
    /// of which is in the Trash.
    async fn tell(&mut self, agent: &str, things: &[&Resource]) {
        let Some(key) = agent_key(agent) else { return };
        if self.found.get(&key) == Some(&true) || !(self.has_device)(&key) {
            return;
        }
        let who = ForAgent::AgentSubject(Subject::from(agent));
        let mut may = true;
        for thing in things {
            may &= !crate::trash::is_in_trash(self.store, thing)
                && hierarchy::check_read(self.store, thing, &who).await.is_ok();
        }
        self.found.insert(key, may);
    }

    /// The agents that `resource` or something above it names in its rights.
    /// Not everyone who may read something public: they are not in it.
    async fn members(&self, resource: &Resource) -> HashSet<String> {
        let mut out = named_above(self.store, resource).await;
        out.extend(named_in(resource));
        out
    }

    async fn page(
        &mut self,
        page: &Resource,
        signer: Option<&str>,
        before: Option<&loro::VersionVector>,
    ) {
        let about = tasks::text(page, urls::ABOUT);
        let is_comment = !about.is_empty();
        let place = if is_comment {
            about
        } else {
            tasks::text(page, urls::PARENT)
        };
        let place = row_resource(self.store, &Subject::from(place)).await;
        let is_signer = |who: &str| signer.is_some_and(|s| same_agent(s, who));
        // Of a room, who would be told. First, because it is mostly nobody, and
        // what follows reads the whole page.
        let mut members = None;
        if !is_comment {
            match &place {
                None => return,
                Some(chat) if chat.has_class(AI_CHAT) => return,
                Some(chat) if is_room(chat) => {
                    let mut with_device = self.members(page).await;
                    with_device.retain(|who| {
                        !is_signer(who) && agent_key(who).is_some_and(|key| (self.has_device)(&key))
                    });
                    if with_device.is_empty() {
                        return;
                    }
                    members = Some(with_device);
                }
                Some(_) => {}
            }
        }
        let subject = page.get_subject().pure_id();
        let Some(doc) = page_doc(self.store, &subject) else {
            return;
        };
        let entries = doc.entries();
        // `None`: not known, as for a sync. A commit that made the page had
        // nothing before it.
        let old: Option<Entries> = match (signer, before) {
            (None, _) => None,
            (Some(_), None) => Some(Entries::new()),
            (Some(_), Some(before)) => {
                let at = doc.doc().vv_to_frontiers(before);
                doc.fork_at(&crate::loro::VersionID::from_frontiers(&at))
                    .ok()
                    .map(|past| past.entries())
            }
        };
        let mut new = Vec::new();
        for (key, entry) in &entries {
            if old.as_ref().is_some_and(|old| old.contains_key(key)) {
                continue;
            }
            let Some(line) =
                entry_json(&subject, key, entry).and_then(|(at, json)| line_of_entry(&json, at))
            else {
                continue;
            };
            if old.is_none() && !self.is_recent(line.created_at) {
                continue;
            }
            let first = self.seen.add(&line.id);
            if (first || old.is_some()) && !line.event && !line.author.is_empty() {
                new.push(line);
            }
        }
        if new.is_empty() {
            return;
        }
        if let Some(members) = members {
            for who in members {
                if new.iter().any(|l| !same_agent(&l.author, &who)) {
                    self.tell(&who, &[page]).await;
                }
            }
            return;
        }
        let mut things = vec![page];
        things.extend(place.as_ref());
        for line in &new {
            let mut to = mentions(&line.text);
            to.extend(answered_author(self.store, &entries, line).await);
            if is_comment {
                to.extend(place.as_ref().map(|p| creator_of(self.store, p)));
            }
            for who in to {
                if !is_signer(&who) && !same_agent(&line.author, &who) {
                    self.tell(&who, &things).await;
                }
            }
        }
    }

    async fn sealed(&mut self, message: &Resource, author: &str) {
        let first = self.seen.add(&message.get_subject().pure_id());
        if !first {
            return;
        }
        for who in self.members(message).await {
            if !same_agent(&who, author) {
                self.tell(&who, &[message]).await;
            }
        }
    }

    async fn assigned(&mut self, task: &Resource, by: &str, added: &[String]) {
        let clock = Clock {
            now: self.now,
            local_day: |ms| ms.div_euclid(24 * 60 * 60 * 1000),
        };
        if tasks::is_done(task, clock) {
            return;
        }
        for who in added {
            if !same_agent(who, by) {
                self.tell(who, &[task]).await;
            }
        }
    }

    /// The history of a task says when each assignee was added.
    async fn replicated_task(&mut self, task: &Resource) {
        let mut assignees = task.get_subjects(ASSIGNEES);
        assignees.retain(|a| agent_key(a).is_some_and(|key| (self.has_device)(&key)));
        if assignees.is_empty() {
            return;
        }
        let Some(doc) = page_doc(self.store, &task.get_subject().pure_id()) else {
            return;
        };
        let creator = creator_of(self.store, task);
        for who in assignees {
            let Some(change) = assigning_change(&doc, &who) else {
                continue;
            };
            if self.is_recent(change.at) && self.seen.add(&assignment(task, &who)) {
                let by = if change.by_creator { &creator } else { "" };
                self.assigned(task, by, std::slice::from_ref(&who)).await;
            }
        }
    }
}

/// The agents that the rights of `resource` itself name.
pub(super) fn named_in(resource: &Resource) -> Vec<String> {
    let mut named = resource.get_subjects(urls::READ);
    named.extend(resource.get_subjects(urls::WRITE));
    named
}

/// The agents that something above `resource` names in its rights.
pub(super) async fn named_above(store: &Db, resource: &Resource) -> HashSet<String> {
    let parent = resource.get(urls::PARENT).ok().map(|p| p.to_string());
    let mut above = store
        .event_ancestors(parent.as_deref())
        .await
        .unwrap_or_default();
    above.extend(resource.get_drive().map(|d| d.pure_id()));
    let own = resource.get_subject().pure_id();
    let mut out = HashSet::new();
    for subject in above {
        // A drive is in its own drive.
        if subject == own {
            continue;
        }
        if let Some(r) = row_resource(store, &Subject::from(subject)).await {
            out.extend(named_in(&r));
        }
    }
    out
}

fn assignment(task: &Resource, agent: &str) -> String {
    format!(
        "{} {}",
        task.get_subject().pure_id(),
        agent_key(agent).unwrap_or_default()
    )
}

#[cfg(test)]
pub(super) mod tests;
