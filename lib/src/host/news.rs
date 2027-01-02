//! What is new for this device's agent since it was last told: what a system
//! notification says while nobody looks at the app.
//!
//! The device decides from what it has synced. The server's notifier
//! ([`crate::notify`]) writes into an Inbox it hosts, so it tells nothing to
//! someone whose private drive no server hosts, and it has no kind for a
//! direct message or a line in a chat.
//!
//! What was told is kept per agent in the store ([`Tree::PluginMeta`]), by
//! what it is and not by when it was made: a message written an hour ago can
//! arrive only now and is still new. A time matters in one place, [`SINCE`].
//!
//! Two steps: [`News::list`], then [`News::acknowledge`] once it is shown. A
//! crash in between tells it again instead of never.
//!
//! A comment or chat line addressed to the person (`mention`, `reply`,
//! `comment`) also goes in the Inbox, as the web app does while it is open
//! ([`notifications::record`]): with every look, also one that tells nothing
//! because the app is in front. Left out are a mention that the server of both
//! drives writes itself ([`crate::notify`]), and what the person saw or answered
//! already. Other chat lines and tasks do not go there: they have a list of
//! their own.
//!
//! A `Message` resource of an old client in a chat is not looked at; those
//! clients are gone and their messages were moved into the log.

use super::{
    blocked::BlockList,
    chat_rooms::{line_of_entry, ChatRooms, Line},
    chats::entry_json,
    comments::{mentions, page_doc},
    conversations::{
        held_conversations, members_of, message_subjects, name_from_json_ad, Conversations,
    },
    drive_sync,
    notifications::{self, source_id, Found},
    profiles::{same_agent, AgentProfiles},
    rows::{first_class, name_of, row_resource, title_of, AI_CHAT},
    shares::{self, Shares, ACCESS_GRANTED},
    tasks::{self, Clock, ASSIGNEES},
    LocalWritePusher,
};
use crate::{
    db::trees::{Method, Operation, Tree},
    errors::AtomicResult,
    identifiers::canonicalize_scheme,
    runtime::AtomicNode,
    storelike::Query,
    sync::{first_transfer, outbox::Outbox},
    urls, Db, Resource, Storelike, Subject,
};
use serde_json::{json, Value as Json};
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::time::Instant;

/// At most this many at once, the newest; the rest counts as told. Android
/// shows no more than 50 of one app.
const MAX_ITEMS: usize = 20;

/// How many characters of a text an item carries.
const TEXT_MAX: usize = 240;

/// Two looks can run at once: the app's own and that of a background sync in
/// the same process. What the first found is left to it for this long (ms).
const SHOWING_MS: i64 = 10_000;

/// How long one look waits for the server, all its questions together (who gave
/// a task, what someone is called). After that things are told without a name.
const ASK_FOR: Duration = Duration::from_secs(4);

/// How many lists wait for their acknowledgement at most.
const MAX_PENDING: u64 = 8;

/// Row: when this agent was first looked at on this device (ms). What was
/// written before is never news, so signing in on a new phone does not replay
/// old messages that arrive one conversation at a time.
const SINCE: &str = "since";

/// The Inbox kinds that are addressed to the person. `created` and `changed`
/// (what someone follows) stay in the app's list.
const INBOX_KINDS: [&str; 7] = [
    "mention",
    "reply",
    "comment",
    "chat",
    "assigned",
    "announcement",
    ACCESS_GRANTED,
];

/// What was found and who may be told, until it is acknowledged.
#[derive(Default)]
pub struct News {
    pending: Mutex<Pending>,
    /// One write of the rows at a time: they are read, merged and written.
    writing: Mutex<()>,
    /// One look at a time writes in the Inbox, so that two that found the same
    /// make one Notification.
    recording: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct Pending {
    last: u64,
    seen: HashMap<u64, Listed>,
}

/// A list that waits for its acknowledgement.
struct Listed {
    at: i64,
    /// The `id` and time of what is in it.
    items: Vec<(Json, Json)>,
    seen: Seen,
}

/// Something to record as told.
struct Marks {
    row: Vec<u8>,
    /// Of a chat log page: its version, so an unchanged one is not decoded.
    version: u64,
    add: Vec<u64>,
    /// Forget everything else (tasks: one that is assigned again is news).
    only: Option<HashSet<u64>>,
}

/// What one look records once it is acknowledged.
#[derive(Default)]
struct Seen {
    base: String,
    since: Option<i64>,
    drives: Vec<String>,
    marks: Vec<Marks>,
}

/// How far a drive is.
#[derive(Clone, Copy, PartialEq)]
enum Standing {
    /// Looked at before: what is not marked is new.
    Known,
    /// Here for the first time: what is addressed to the person is told, unless
    /// it is older than [`SINCE`]. The other lines in its chats are only marked.
    Fresh,
    /// Not here completely; looked at once it is.
    Waiting,
}

pub(super) fn hash(id: &str) -> u64 {
    let digest = blake3::hash(id.as_bytes());
    u64::from_le_bytes(digest.as_bytes()[..8].try_into().expect("8 bytes"))
}

/// One spelling of a subject, without query or drive hint.
fn id(subject: &str) -> String {
    canonicalize_scheme(&Subject::from(subject).pure_id())
}

/// A row: the version, then the marks, 8 bytes each.
fn read_row(store: &Db, key: &[u8]) -> Option<(u64, HashSet<u64>)> {
    let row = store.kv.get(Tree::PluginMeta, key).ok().flatten()?;
    let mut numbers = row
        .as_chunks::<8>()
        .0
        .iter()
        .map(|bytes| u64::from_le_bytes(*bytes));
    Some((numbers.next()?, numbers.collect()))
}

impl Seen {
    fn of(agent: &str) -> Self {
        Self {
            base: format!("news/v1/{:016x}/", hash(&canonicalize_scheme(agent))),
            ..Default::default()
        }
    }

    fn row(&self, name: &str) -> Vec<u8> {
        format!("{}{name}", self.base).into_bytes()
    }

    fn mark(&mut self, row: Vec<u8>, version: u64, add: Vec<u64>) {
        self.marks.push(Marks {
            row,
            version,
            add,
            only: None,
        });
    }

    /// Whether `mark` is in `row`, stored or about to be.
    fn has(&self, store: &Db, row: &[u8], mark: u64) -> bool {
        self.marks
            .iter()
            .any(|m| m.row == row && m.add.contains(&mark))
            || read_row(store, row).is_some_and(|(_, marks)| marks.contains(&mark))
    }

    fn save(&self, store: &Db) -> AtomicResult<()> {
        let put = |key: Vec<u8>, val: Vec<u8>| Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key,
            val: Some(val),
        };
        let mut rows: HashMap<&[u8], (u64, HashSet<u64>)> = HashMap::new();
        for m in &self.marks {
            let row = rows
                .entry(&m.row)
                .or_insert_with(|| read_row(store, &m.row).unwrap_or_default());
            row.0 = m.version;
            if let Some(only) = &m.only {
                row.1.retain(|mark| only.contains(mark));
            }
            row.1.extend(&m.add);
        }
        let mut batch: Vec<Operation> = rows
            .into_iter()
            .map(|(key, (version, marks))| {
                let val = std::iter::once(version).chain(marks);
                put(key.to_vec(), val.flat_map(u64::to_le_bytes).collect())
            })
            .collect();
        batch.extend(
            self.drives
                .iter()
                .map(|d| put(self.row(&format!("d/{d}")), Vec::new())),
        );
        if let Some(since) = self.since {
            batch.push(put(self.row(SINCE), since.to_le_bytes().to_vec()));
        }
        store.kv.apply_batch(&batch)
    }
}

impl News {
    /// What is new, oldest first, as JSON `{token, agent, items: [{id, kind,
    /// open, drive, class_url, place, actor, actor_name, text, count, at,
    /// task?, comment?, inbox?}]}`:
    ///
    /// - one item for a conversation (`message`) or chat room (`chat`), with
    ///   its newest line as `text` and how many are new as `count`;
    /// - one for each `mention`, `reply` or `comment` addressed to the person
    ///   (a comment on something they made), `announcement` and `task`.
    ///
    /// `id` stays the same for the same conversation, chat, comment or task,
    /// `open` is what a tap shows and `place` its name ("" for a DM), `task`
    /// the task that is opened, `comment` the comment on it to show, `inbox` the
    /// Notification to mark read.
    /// `actor_name` is "" when this device cannot tell who it was. Hand
    /// `token` to [`Self::acknowledge`] once shown.
    pub async fn list(&self, from: Sources<'_>, clock: Clock) -> AtomicResult<Json> {
        let mut look = Look::new(from, clock, true).await?;
        look.everything().await?;
        self.record(&mut look, from).await;
        let agent = look.me.clone();
        let mut items = look.items;
        items.sort_by_key(|i| i["at"].as_i64());
        items.drain(..items.len().saturating_sub(MAX_ITEMS));

        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let key = |i: &Json| (i["id"].clone(), i["at"].clone());
        items.retain(|i| {
            !pending
                .seen
                .values()
                .any(|l| clock.now - l.at < SHOWING_MS && l.items.contains(&key(i)))
        });
        pending.last += 1;
        let token = pending.last;
        pending.seen.retain(|t, _| t + MAX_PENDING > token);
        let listed = Listed {
            at: clock.now,
            items: items.iter().map(key).collect(),
            seen: look.seen,
        };
        pending.seen.insert(token, listed);
        Ok(json!({ "token": token, "agent": agent, "items": items }))
    }

    /// The items of `token` were shown. Does nothing for one that is not
    /// waiting.
    pub fn acknowledge(&self, store: &Db, token: u64) -> AtomicResult<()> {
        let listed = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.seen.remove(&token)
        };
        match listed {
            Some(listed) => self.save(store, &listed.seen),
            None => Ok(()),
        }
    }

    /// Everything here now counts as told: the person has the app open.
    pub async fn skip(&self, from: Sources<'_>, clock: Clock) -> AtomicResult<()> {
        let mut look = Look::new(from, clock, false).await?;
        look.everything().await?;
        self.record(&mut look, from).await;
        self.save(from.node.db(), &look.seen)
    }

    /// Writes what `look` found for the Inbox. Failing is no reason not to tell
    /// it.
    async fn record(&self, look: &mut Look<'_>, from: Sources<'_>) {
        let found = std::mem::take(&mut look.found);
        if found.is_empty() {
            return;
        }
        let _one = self.recording.lock().await;
        match notifications::record(from.node, from.pusher, found).await {
            Ok(written) => look.link(&written),
            Err(e) => tracing::warn!("[news] not put in the Inbox: {e}"),
        }
    }

    /// Puts what a server says was shared with the person (`answer`, the body of
    /// `GET /shared-with-me`) in their Inbox, from where a look tells it.
    pub async fn record_shares(&self, from: Sources<'_>, answer: &str) -> AtomicResult<()> {
        let shares: Shares = serde_json::from_str(answer)?;
        let mut found = shares::news_of(from.node.db(), shares).await?;
        for share in &mut found {
            share.actor_name = agent_name(
                from.node.db(),
                from.profiles.get(&share.actor),
                &share.actor,
            )
            .await;
        }
        let _one = self.recording.lock().await;
        notifications::record(from.node, from.pusher, found).await?;
        Ok(())
    }

    fn save(&self, store: &Db, seen: &Seen) -> AtomicResult<()> {
        let _one = self.writing.lock().unwrap_or_else(|e| e.into_inner());
        seen.save(store)
    }
}

/// Where a look reads, and how what it finds gets into the Inbox.
#[derive(Clone, Copy)]
pub struct Sources<'a> {
    pub node: &'a AtomicNode,
    pub pusher: &'a dyn LocalWritePusher,
    pub conversations: &'a Conversations,
    pub chat_rooms: &'a ChatRooms,
    pub profiles: &'a AgentProfiles,
}

/// A Notification in the Inbox, by the event it is about.
struct Recorded {
    subject: String,
    read: bool,
    at: i64,
    /// Its mark in the row of the Inbox.
    mark: u64,
}

/// One pass over the store.
struct Look<'a> {
    store: &'a Db,
    conversations: &'a Conversations,
    chat_rooms: &'a ChatRooms,
    profiles: &'a AgentProfiles,
    clock: Clock,
    me: String,
    /// The first look of this agent here: nothing is news yet.
    is_first: bool,
    /// See [`SINCE`].
    since: i64,
    /// Whether anything is told, or only marked.
    tell: bool,
    blocked: BlockList,
    drives: HashMap<String, Standing>,
    inbox: Vec<Json>,
    recorded: HashMap<String, Recorded>,
    seen: Seen,
    items: Vec<Json>,
    /// The comments and chat lines that each of `items` tells, by its `id`.
    lines: HashMap<String, Vec<String>>,
    /// What goes in the Inbox.
    found: Vec<Found>,
    /// When it stops waiting for the server; see [`ASK_FOR`].
    ask_until: OnceLock<Instant>,
}

impl<'a> Look<'a> {
    async fn new(from: Sources<'a>, clock: Clock, tell: bool) -> AtomicResult<Look<'a>> {
        let store = from.node.db();
        let me = store.get_default_agent()?.subject.to_string();
        let mut seen = Seen::of(&me);
        let since = store
            .kv
            .get(Tree::PluginMeta, &seen.row(SINCE))?
            .and_then(|row| Some(i64::from_le_bytes(row.try_into().ok()?)));
        if since.is_none() {
            seen.since = Some(clock.now);
        }
        Ok(Look {
            store,
            conversations: from.conversations,
            chat_rooms: from.chat_rooms,
            profiles: from.profiles,
            clock,
            me,
            is_first: since.is_none(),
            since: since.unwrap_or(clock.now),
            tell: tell && since.is_some(),
            blocked: BlockList::read(store).await,
            drives: HashMap::new(),
            inbox: Vec::new(),
            recorded: HashMap::new(),
            seen,
            items: Vec::new(),
            lines: HashMap::new(),
            found: Vec::new(),
            ask_until: OnceLock::new(),
        })
    }

    async fn everything(&mut self) -> AtomicResult<()> {
        // Every drive here, so that the first thing said in one is new.
        let drives = Query::new_prop_val(urls::IS_A, urls::DRIVE);
        for drive in self.store.query(&drives).await?.subjects {
            self.standing(drive.as_str()).await;
        }
        self.inbox = notifications::inbox_items(self.store).await?;
        for n in &self.inbox {
            let event = event_id(n);
            let recorded = Recorded {
                subject: n["subject"].as_str().unwrap_or_default().to_string(),
                read: n["read"] == true,
                at: n["occurred_at"].as_i64().unwrap_or(0),
                mark: hash(&event),
            };
            // A task by its subject: the newest time it was assigned.
            let key = match given_task(n) {
                Some(task) => id(&task),
                None => event,
            };
            if self.recorded.get(&key).is_none_or(|r| r.at < recorded.at) {
                self.recorded.insert(key, recorded);
            }
        }
        // The tasks first: a comment that was assigned is told as the task.
        self.tasks().await?;
        self.logs().await?;
        self.sealed().await?;
        self.inbox().await
    }

    async fn standing(&mut self, drive: &str) -> Standing {
        let drive = id(drive);
        if let Some(known) = self.drives.get(&drive) {
            return *known;
        }
        let standing = self.find_standing(&drive).await;
        if standing == Standing::Fresh {
            self.seen.drives.push(drive.clone());
        }
        self.drives.insert(drive, standing);
        standing
    }

    async fn find_standing(&self, drive: &str) -> Standing {
        let marker = self.seen.row(&format!("d/{drive}"));
        if matches!(self.store.kv.get(Tree::PluginMeta, &marker), Ok(Some(_))) {
            return Standing::Known;
        }
        let subject = Subject::from(drive);
        // Something shared on its own, out of a drive this device has not.
        let Some(root) = row_resource(self.store, &subject).await else {
            return Standing::Known;
        };
        if first_transfer::is_unfinished(self.store, drive) || drive_sync::is_arriving(drive) {
            return Standing::Waiting;
        }
        let mut children = Query::new_prop_val(urls::PARENT, drive);
        children.limit = Some(1);
        let is_empty = self
            .store
            .query(&children)
            .await
            .is_ok_and(|found| found.subjects.is_empty());
        // Its own resource arrives before what is in it.
        if is_empty && !self.is_me(&creator_of(self.store, &root)) {
            return Standing::Waiting;
        }
        Standing::Fresh
    }

    fn is_me(&self, agent: &str) -> bool {
        same_agent(agent, &self.me)
    }

    /// Whether something `author` did can be told now.
    fn counts(&self, author: &str, at: i64) -> bool {
        self.tell && self.is_news(author, at)
    }

    /// Whether something `author` did is news, told or not.
    fn is_news(&self, author: &str, at: i64) -> bool {
        !self.is_first
            && at >= self.since
            && !author.is_empty()
            && !self.is_me(author)
            && !self.blocked.contains(author)
    }

    /// Whether only this person can write `place`, in `drive`: the Welcome
    /// drive that came with the app, whose lines have made-up authors.
    async fn is_alone(&self, drive: &str, place: Option<&Resource>) -> bool {
        if !matches!(Outbox::drive_server(self.store, drive), Ok(None)) {
            return false;
        }
        let Some(root) = row_resource(self.store, &Subject::from(drive)).await else {
            return false;
        };
        // One thing in it can be shared on its own.
        let shared = |r: &Resource| {
            [urls::READ, urls::WRITE]
                .iter()
                .flat_map(|p| r.get_subjects(p))
                .any(|agent| !self.is_me(&agent))
        };
        !shared(&root) && !place.is_some_and(shared)
    }

    /// The Notification about the event `source`; `Err` when it was read.
    fn recorded(&self, source: &str) -> Result<Option<&str>, ()> {
        match self.recorded.get(&source_id(source)) {
            Some(n) if n.read => Err(()),
            Some(n) => Ok(Some(&n.subject)),
            None => Ok(None),
        }
    }

    /// The answer to a question to the server; `None` when the time for all of
    /// them is up.
    async fn ask<T>(&self, answer: impl std::future::Future<Output = Option<T>>) -> Option<T> {
        let until = *self.ask_until.get_or_init(|| Instant::now() + ASK_FOR);
        tokio::time::timeout_at(until, answer).await.ok().flatten()
    }

    /// The name of an agent, waiting briefly for the server when this device
    /// does not hold them; "" when nobody knows.
    async fn name(&self, agent: &str) -> String {
        agent_name(self.store, self.ask(self.profiles.get(agent)), agent).await
    }

    // ── Tasks ────────────────────────────────────────────────────────────

    async fn tasks(&mut self) -> AtomicResult<()> {
        let row = self.seen.row("t");
        let (_, told) = read_row(self.store, &row).unwrap_or_default();
        let assigned = tasks::assigned_subjects(self.store, &self.me).await?;
        let all: HashSet<u64> = assigned.iter().map(|s| hash(&id(s))).collect();
        let mut new = Vec::new();
        for subject in assigned {
            if told.contains(&hash(&id(&subject))) {
                continue;
            }
            let task = row_resource(self.store, &Subject::from(subject.as_str())).await;
            let Some(task) = task else { continue };
            // The index can lag a change that unassigned it.
            if !tasks::is_assigned_to(&task, &self.me) {
                continue;
            }
            let drive = drive_of(&task);
            let standing = self.standing(&drive).await;
            if standing == Standing::Waiting {
                continue;
            }
            let told = !self.is_alone(&drive, Some(&task)).await;
            new.push((subject, told.then_some((task, standing))));
        }
        let add: Vec<u64> = new.iter().map(|(s, _)| hash(&id(s))).collect();
        if !add.is_empty() || told.iter().any(|t| !all.contains(t)) {
            self.seen.marks.push(Marks {
                row,
                version: 0,
                add,
                only: Some(all),
            });
        }
        new.retain(|(_, task)| task.is_some());
        if !self.tell || new.is_empty() {
            return Ok(());
        }

        let (_, inbox_told) = read_row(self.store, &self.seen.row("n")).unwrap_or_default();
        // Open, with the title and the page a tap shows, as My tasks has them.
        let open = tasks::my_tasks(self.store, &self.me, self.clock).await?;
        for row in open {
            let subject = row["subject"].as_str().unwrap_or_default();
            let Some((_, Some((task, standing)))) = new.iter().find(|(s, _)| id(s) == id(subject))
            else {
                continue;
            };
            if !row["onboarding"].is_null() {
                continue;
            }
            let (who, given) = self.assigned_by(task).await;
            // Not known when: it came with everything else in the drive.
            if given.is_none() && *standing == Standing::Fresh {
                continue;
            }
            let at = given.unwrap_or(self.clock.now);
            let who = who.unwrap_or_default();
            if self.is_old_task(at) || self.is_me(&who) || self.blocked.contains(&who) {
                continue;
            }
            // A comment's task is about the entry; the notifier names that.
            let about = text(task, urls::ABOUT);
            let source = if about.contains('#') { &about } else { subject };
            // One of an earlier time it was assigned says nothing about now.
            let recorded = self
                .recorded
                .get(&source_id(source))
                .filter(|r| r.at + 1000 > given.unwrap_or(0));
            // Read, or told before the task itself was here.
            if recorded.is_some_and(|r| r.read || inbox_told.contains(&r.mark)) {
                continue;
            }
            let inbox = recorded.map(|r| r.subject.clone());
            let item = json!({
                "id": id(subject),
                "kind": "task",
                "open": row["open"],
                "task": subject,
                "drive": row["drive"],
                "class_url": if row["open"] == subject { row["class_url"].clone() } else { json!("") },
                "place": "",
                "actor": who,
                "actor_name": self.name(&who).await,
                "text": row["title"],
                "count": 1,
                "at": at,
                "inbox": inbox,
            });
            self.items.push(item);
        }
        Ok(())
    }

    /// Whether a task given at `at`, in whole seconds rounded down, is older than
    /// [`SINCE`].
    fn is_old_task(&self, at: i64) -> bool {
        at + 1000 <= self.since
    }

    /// Who gave `task` to the person, and when (ms).
    ///
    /// The assignee list says in which change they were added, and that change is
    /// one of:
    /// - the one that made the task, or one of the same editing session: its
    ///   creator's;
    /// - one whose signed commit this device keeps (its own, or a peer sync's);
    /// - one the server still knows the signer of. A server's sync sends state
    ///   without signers, so this is asked.
    ///
    /// What is left is unsure: `None`, also for a task they made. It is then told
    /// without a name: a missed task is worse than one the person gave themselves
    /// on another device.
    async fn assigned_by(&self, task: &Resource) -> (Option<String>, Option<i64>) {
        let subject = task.get_subject().to_string();
        let creator = creator_of(self.store, task);
        let change = {
            let snapshot = self.store.get_loro_snapshot(task.get_subject());
            let doc = snapshot.and_then(|s| crate::loro::AtomicLoroDoc::from_snapshot(&s).ok());
            doc.and_then(|doc| assigning_change(&doc, &self.me))
        };
        let Some(Assigning {
            at,
            token,
            by_creator,
        }) = change
        else {
            return (None, None);
        };
        let at = (at > 0).then_some(at);
        // Not told, so nobody has to be asked.
        if at.is_some_and(|at| self.is_old_task(at)) {
            return (None, at);
        }
        if by_creator && !creator.is_empty() {
            return (Some(creator), at);
        }
        let Some(token) = token else {
            return (None, at);
        };
        let kept = crate::envelopes::attribute_history(self.store, &subject)
            .await
            .ok()
            .and_then(|h| {
                h.attributions
                    .into_iter()
                    .find(|a| a.verified && a.tokens.contains(&token))
            })
            .map(|a| a.signer);
        let signer = match kept {
            Some(signer) => Some(signer),
            None => self.ask(self.profiles.signer_of(&subject, &token)).await,
        };
        (signer, at)
    }

    // ── Chat rooms and comments ──────────────────────────────────────────

    async fn logs(&mut self) -> AtomicResult<()> {
        let query = Query::new_prop_val(urls::IS_A, urls::CHAT_LOG);
        let pages = self.store.query(&query).await?.subjects;
        let mut places: HashMap<String, Option<Resource>> = HashMap::new();
        let mut rooms: HashMap<String, Vec<Line>> = HashMap::new();
        let mut answered: HashMap<String, i64> = HashMap::new();
        for page in &pages {
            let Some(resource) = row_resource(self.store, page).await else {
                continue;
            };
            let about = text(&resource, urls::ABOUT);
            let is_comment = !about.is_empty();
            let place = if is_comment {
                about
            } else {
                text(&resource, urls::PARENT)
            };
            if !places.contains_key(&place) {
                let held = row_resource(self.store, &Subject::from(place.as_str())).await;
                places.insert(place.clone(), held);
            }
            let held = places[&place].as_ref();
            if !is_comment {
                match held {
                    // What it is a chat of has not arrived.
                    None => continue,
                    Some(chat) if chat.has_class(AI_CHAT) => continue,
                    Some(_) => {}
                }
            }
            let page_id = id(page.as_str());
            let row = self.seen.row(&format!("p/{page_id}"));
            let version = version_of(self.store, &page_id);
            let (told_version, told) = read_row(self.store, &row).unwrap_or_default();
            if version == told_version && version != 0 {
                continue;
            }
            let drive = drive_of(&resource);
            let standing = self.standing(&drive).await;
            if standing == Standing::Waiting {
                continue;
            }
            let Some(doc) = page_doc(self.store, page.as_str()) else {
                continue;
            };
            let entries = doc.entries();
            let new: Vec<&String> = entries
                .keys()
                .filter(|key| !told.contains(&hash(key)))
                .collect();
            self.seen
                .mark(row, version, new.iter().map(|key| hash(key)).collect());
            if self.is_first || new.is_empty() || self.is_alone(&drive, held).await {
                continue;
            }
            if crate::trash::is_in_trash(self.store, held.unwrap_or(&resource)) {
                continue;
            }
            for key in new {
                let entry = &entries[key];
                let Some(line) = entry_json(page.as_str(), key, entry)
                    .and_then(|(at, json)| line_of_entry(&json, at))
                else {
                    continue;
                };
                if line.event {
                    continue;
                }
                if self.is_me(&line.author) {
                    let last = answered.entry(place.clone()).or_default();
                    *last = (*last).max(line.created_at);
                    continue;
                }
                if !self.is_news(&line.author, line.created_at) {
                    continue;
                }
                let is_my_task = crate::chat_log::entry_task(entry).is_some_and(|task| {
                    self.seen
                        .has(self.store, &self.seen.row("t"), hash(&id(task)))
                });
                if is_my_task {
                    continue;
                }
                let named = mentions(&line.text).iter().any(|who| self.is_me(who));
                let is_fresh = standing == Standing::Fresh;
                let in_room = !is_comment && held.is_some_and(is_room);
                if in_room && is_fresh && !named {
                    continue;
                }
                let kind = if named {
                    Some("mention")
                } else if answered_author(self.store, &entries, &line)
                    .await
                    .is_some_and(|who| self.is_me(&who))
                {
                    Some("reply")
                } else if is_comment && held.is_some_and(|r| self.is_me(&creator_of(self.store, r)))
                {
                    Some("comment")
                } else {
                    None
                };
                if let Some(kind) = kind.filter(|k| !self.server_records(k, &drive)) {
                    self.found.push(Found {
                        source: line.id.clone(),
                        about: place.clone(),
                        place: held.map(title_of).unwrap_or_default(),
                        kind,
                        actor: line.author.clone(),
                        actor_name: String::new(),
                        text: line.text.clone(),
                        at: line.created_at,
                    });
                }
                if !self.tell {
                    continue;
                }
                if in_room && !(is_fresh && named) {
                    rooms.entry(place.clone()).or_default().push(line);
                    continue;
                }
                let Some(kind) = kind else { continue };
                self.lines.insert(line.id.clone(), vec![line.id.clone()]);
                let lines = [line];
                let item = self
                    .item(kind, &lines[0].id, &place, held, &drive, &lines)
                    .await;
                self.items.extend(item);
            }
        }
        // Not what the person had on the screen or wrote something after, nor
        // what is in the Inbox already.
        let mut found = std::mem::take(&mut self.found);
        found.retain(|n| {
            let last = answered.get(&n.about).copied().unwrap_or(0);
            n.at > last
                && !self.chat_rooms.was_shown(&n.source)
                && !self.recorded.contains_key(&source_id(&n.source))
        });
        for n in &mut found {
            n.actor_name = self.name(&n.actor).await;
        }
        self.found = found;
        for (room, mut lines) in rooms {
            // Answering there, on any device, is reading it.
            let last = answered.get(&room).copied().unwrap_or(0);
            lines.retain(|l| l.created_at > last);
            lines.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
            let held = places[&room].as_ref();
            let drive = held.map(drive_of).unwrap_or_default();
            let ids = lines.iter().map(|l| l.id.clone()).collect();
            self.lines.insert(id(&room), ids);
            let item = self
                .item("chat", &id(&room), &room, held, &drive, &lines)
                .await;
            self.items.extend(item);
        }
        Ok(())
    }

    /// Whether the server writes a Notification of `kind` for something in
    /// `drive` ([`crate::notify`]): it does for a mention, when the private drive
    /// is on it too. It keeps the unread ones about one thing in one
    /// Notification, so one per mention of our own would show beside it.
    fn server_records(&self, kind: &str, drive: &str) -> bool {
        let server = |drive: &str| Outbox::drive_server(self.store, drive).ok().flatten();
        let home = self.store.private_drive_subject().unwrap_or_default();
        kind == "mention" && server(&home).is_some_and(|home| server(drive) == Some(home))
    }

    /// Has each item name the newest Notification that was just `written` (by
    /// source) for one of its lines, to mark read with it.
    fn link(&mut self, written: &HashMap<String, String>) {
        for item in &mut self.items {
            let lines = item["id"].as_str().and_then(|id| self.lines.get(id));
            let newest = lines.and_then(|l| l.iter().rev().find_map(|line| written.get(line)));
            if let Some(n) = newest {
                item["inbox"] = json!(n);
            }
        }
    }

    /// The item for `lines` (oldest first) at `place`; none when each was read
    /// in the Inbox.
    async fn item(
        &self,
        kind: &str,
        id: &str,
        place: &str,
        held: Option<&Resource>,
        drive: &str,
        lines: &[Line],
    ) -> Option<Json> {
        let mut inbox = None;
        let mut count = 0;
        let mut newest = None;
        for line in lines {
            if let Ok(recorded) = self.recorded(&line.id) {
                inbox = recorded.or(inbox);
                count += 1;
                newest = Some(line);
            }
        }
        let newest = newest?;
        Some(json!({
            "id": id,
            "comment": notifications::comment_on(self.store, place, &newest.id).await,
            "kind": kind,
            "open": place,
            "drive": drive,
            "class_url": held.map(first_class).unwrap_or_default(),
            "place": held.map(title_of).unwrap_or_default(),
            "actor": newest.author,
            "actor_name": self.name(&newest.author).await,
            "text": shown(&newest.text),
            "count": count,
            "at": newest.created_at,
            "inbox": inbox,
        }))
    }

    // ── Conversations ────────────────────────────────────────────────────

    async fn sealed(&mut self) -> AtomicResult<()> {
        for conversation in held_conversations(self.store, &self.me).await {
            let row = self.seen.row(&format!("c/{}", id(&conversation)));
            let (_, told) = read_row(self.store, &row).unwrap_or_default();
            let messages = message_subjects(self.store, &conversation, None).await?;
            let new: Vec<Subject> = messages
                .into_iter()
                .filter(|m| !told.contains(&hash(&id(m.as_str()))))
                .collect();
            if new.is_empty() {
                continue;
            }
            let marks = new.iter().map(|m| hash(&id(m.as_str()))).collect();
            if !self.tell {
                self.seen.mark(row, 0, marks);
                continue;
            }
            let read = self
                .conversations
                .read_these(self.store, &conversation, &new)
                .await?;
            // The key has not arrived: look again when it has.
            let Some(lines) = read else { continue };
            self.seen.mark(row, 0, marks);

            let mine = lines.iter().rposition(|l| l["mine"] == true);
            let news: Vec<&Json> = lines[mine.map_or(0, |i| i + 1)..]
                .iter()
                .filter(|l| {
                    l["text"].is_string()
                        && self.counts(
                            l["author"].as_str().unwrap_or_default(),
                            l["c"].as_i64().unwrap_or(0),
                        )
                })
                .collect();
            let Some(newest) = news.last() else { continue };
            let subject = Subject::from(conversation.as_str());
            let Some(resource) = row_resource(self.store, &subject).await else {
                continue;
            };
            let author = newest["author"].as_str().unwrap_or_default();
            // First, so that a title has the name too.
            let actor_name = self.name(author).await;
            let others = members_of(&resource);
            let is_group = others.iter().filter(|m| !self.is_me(m)).count() > 1;
            let place = if is_group {
                self.conversations
                    .title(self.store, &resource, &self.me)
                    .await
            } else {
                String::new()
            };
            let item = json!({
                "id": id(&conversation),
                "kind": "message",
                "open": conversation,
                "drive": conversation,
                "class_url": urls::CONVERSATION,
                "place": place,
                "actor": author,
                "actor_name": actor_name,
                "text": shown(newest["text"].as_str().unwrap_or_default()),
                "count": news.len(),
                "at": newest["c"],
            });
            self.items.push(item);
        }
        Ok(())
    }

    // ── The Inbox ────────────────────────────────────────────────────────

    /// What the server or the web app recorded and nothing above found: a
    /// mention in a document, or something in a drive this device has not.
    async fn inbox(&mut self) -> AtomicResult<()> {
        let home = self.store.private_drive_subject().unwrap_or_default();
        let standing = self.standing(&home).await;
        if standing == Standing::Waiting {
            return Ok(());
        }
        let row = self.seen.row("n");
        let (_, told) = read_row(self.store, &row).unwrap_or_default();
        let mut add = Vec::new();
        for n in std::mem::take(&mut self.inbox) {
            let event = event_id(&n);
            if told.contains(&hash(&event)) {
                continue;
            }
            add.push(hash(&event));
            let field = |name: &str| n[name].as_str().unwrap_or_default().to_string();
            let kind = field("kind");
            let is_task = kind == "assigned";
            let source = given_task(&n).unwrap_or_else(|| field("source"));
            // The same event, found above now or before. One that this device
            // gets later is marked here.
            let (row, mark) = match source.split_once('#') {
                Some((page, key)) => (self.seen.row(&format!("p/{}", id(page))), hash(key)),
                None if is_task => (self.seen.row("t"), hash(&id(&source))),
                None => (self.seen.row("n"), hash(&event)),
            };
            let known = self.seen.has(self.store, &row, mark);
            if !known && source.contains('#') {
                self.seen.mark(row, 0, vec![mark]);
            }
            let at = n["occurred_at"].as_i64().unwrap_or(0);
            let tells = !known
                && standing == Standing::Known
                && n["read"] != true
                && INBOX_KINDS.contains(&kind.as_str())
                && self.counts(&field("actor"), at);
            if !tells {
                continue;
            }
            let about = field("about");
            let held = row_resource(self.store, &Subject::from(about.as_str())).await;
            if held
                .as_ref()
                .is_some_and(|r| crate::trash::is_in_trash(self.store, r))
            {
                continue;
            }
            let title = held.as_ref().map(title_of).unwrap_or_default();
            // The body of a plain task only says who gave it, which is told
            // already. One in a comment or a document has its text there.
            let line = if !is_task || source.contains('#') {
                shown(&field("body"))
            } else if title.is_empty() {
                // The Notification got here before the task did.
                assigned_title(&field("title"))
            } else {
                title.clone()
            };
            let actor = field("actor");
            let item = json!({
                "id": if is_task { id(&source) } else { event },
                "kind": if is_task { "task" } else { &kind },
                "open": about,
                "drive": held.as_ref().map(drive_of).unwrap_or_default(),
                "class_url": held.as_ref().map(first_class).unwrap_or_default(),
                "place": if is_task { "" } else { &title },
                "actor": actor,
                "actor_name": self.name(&actor).await,
                "text": if is_task && line.is_empty() { &title } else { &line },
                "count": 1,
                "at": at,
                "comment": notifications::comment_on(self.store, &about, &field("source")).await,
                "inbox": n["subject"],
            });
            self.items.push(item);
        }
        if !add.is_empty() {
            let row = self.seen.row("n");
            self.seen.mark(row, 0, add);
        }
        Ok(())
    }
}

/// The name of `agent`, from `asked` when this device does not hold them.
async fn agent_name(
    store: &Db,
    asked: impl std::future::Future<Output = Option<String>>,
    agent: &str,
) -> String {
    if agent.is_empty() {
        return String::new();
    }
    let held = row_resource(store, &Subject::from(agent)).await;
    match held.map(|r| name_of(&r)).filter(|n| !n.is_empty()) {
        Some(name) => name,
        None => asked
            .await
            .and_then(|json| name_from_json_ad(&json))
            .unwrap_or_default(),
    }
}

/// The name of the task in the title of its Notification, as
/// [`crate::notify`] writes it.
fn assigned_title(title: &str) -> String {
    let name = ["Assigned to you: ", "Aan jou toegewezen: "]
        .iter()
        .find_map(|before| title.strip_prefix(before));
    shown(name.unwrap_or(title))
}

/// Whether the source of a Notification names nothing: there is none, or it is
/// the `<about>#<kind>-<time>` that [`crate::notify`] makes up.
fn has_no_source(n: &Json) -> bool {
    let field = |name: &str| n[name].as_str().unwrap_or_default();
    let source = field("source");
    source == field("subject")
        || source
            .strip_prefix(field("about"))
            .and_then(|rest| rest.strip_prefix('#')?.strip_prefix(field("kind")))
            .and_then(|rest| rest.strip_prefix('-'))
            .is_some_and(|time| time.parse::<i64>().is_ok())
}

/// The task that `n` says was assigned; `None` for one in a comment or a
/// document, which has a source of its own.
fn given_task(n: &Json) -> Option<String> {
    (n["kind"] == "assigned" && has_no_source(n))
        .then(|| n["about"].as_str().unwrap_or_default().to_string())
}

/// The event a Notification is about. One without a source is updated in place
/// for the next event of its kind, so its time is part of it.
fn event_id(n: &Json) -> String {
    let source = source_id(n["source"].as_str().unwrap_or_default());
    if has_no_source(n) {
        format!("{source}@{}", n["occurred_at"])
    } else {
        source
    }
}

fn shown(line: &str) -> String {
    tasks::text_snippet(line, TEXT_MAX)
}

fn text(resource: &Resource, property: &str) -> String {
    tasks::text(resource, property)
}

fn drive_of(resource: &Resource) -> String {
    resource
        .get_drive()
        .map(|d| d.to_string())
        .unwrap_or_default()
}

/// Whether every line in the chat of `place` is news for who is in it. In
/// another chat, and in comments, only a line addressed to someone is.
pub(super) fn is_room(place: &Resource) -> bool {
    place.has_class(urls::CHATROOM) || place.has_class("https://atomicdata.dev/classes/Meeting")
}

/// Who wrote what `line` replies to. It names an entry by its key, mostly of
/// the same page, or by its page and key.
pub(super) async fn answered_author(
    store: &Db,
    entries: &crate::chat_log::Entries,
    line: &Line,
) -> Option<String> {
    let to = line.reply_to.as_deref()?;
    let key = to.rsplit('#').next().unwrap_or(to);
    let author =
        |entry: &loro::LoroValue| crate::chat_log::Entry::from_loro(entry).map(|e| e.author);
    if let Some(found) = entries.get(key).and_then(author) {
        return Some(found);
    }
    match to.rsplit_once('#') {
        Some((page, key)) => {
            page_doc(store, page).and_then(|doc| doc.entries().get(key).and_then(author))
        }
        None => row_resource(store, &Subject::from(to))
            .await
            .map(|r| creator_of(store, &r)),
    }
}

pub(super) fn creator_of(store: &Db, resource: &Resource) -> String {
    resource
        .get(urls::CREATED_BY)
        .map(|v| v.to_string())
        .ok()
        .or_else(|| resource.genesis_signer_in(store))
        .unwrap_or_default()
}

/// The version a page is at, as one number; 0 when it cannot be read.
fn version_of(store: &Db, page: &str) -> u64 {
    let Some(vv) = crate::db::version_vectors::read(&*store.kv, page.as_bytes()) else {
        return 0;
    };
    let mut peers: Vec<_> = vv.into_iter().collect();
    peers.sort();
    hash(&format!("{peers:?}"))
}

/// The change that added someone to the assignees.
pub(super) struct Assigning {
    pub(super) at: i64,
    /// Its message, by which a signed commit names it.
    token: Option<String>,
    /// Made in the session that made the task.
    pub(super) by_creator: bool,
}

pub(super) fn assigning_change(doc: &crate::loro::AtomicLoroDoc, me: &str) -> Option<Assigning> {
    let properties = doc.doc().get_map("properties");
    let assignees = properties.get(ASSIGNEES)?.into_container().ok()?;
    let assignees = assignees.into_list().ok()?;
    let loro::LoroValue::List(names) = assignees.get_value() else {
        return None;
    };
    let mine = names
        .iter()
        .position(|n| matches!(n, loro::LoroValue::String(s) if same_agent(s, me)))?;
    let change = doc.doc().get_change(assignees.get_id_at(mine)?)?;
    let first = doc.doc().get_change(loro::ID::new(change.id.peer, 0));
    let by_creator = first.is_some_and(|c| c.lamport == 0);
    Some(Assigning {
        at: crate::loro::normalize_change_timestamp_ms(change.timestamp),
        token: change.message.map(|m| m.to_string()),
        by_creator,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        agents::Agent,
        chat_log::Entry,
        commit::{CommitBuilder, CommitOpts},
        host::{
            blocked::block_person,
            comments::post_comment,
            conversations::{send_message, tests::new_talk},
            test_support::{at, Device},
            NoPush,
        },
        Commit, Value,
    };

    /// A device with a hosted-like shared drive and somebody else in it.
    struct Phone {
        d: Device,
        news: News,
        conversations: Conversations,
        chat_rooms: ChatRooms,
        profiles: AgentProfiles,
        me: String,
        other: Agent,
        /// Shared with `other`.
        drive: String,
    }

    fn now() -> i64 {
        crate::utils::now()
    }

    impl Phone {
        /// Already looked at once, so what comes next is new.
        async fn new() -> Self {
            let phone = Self::unseen().await;
            phone.look().await;
            tokio::time::sleep(std::time::Duration::from_millis(3)).await;
            phone
        }

        async fn unseen() -> Self {
            let d = Device::new().await;
            let me = d.store.get_default_agent().unwrap().subject.to_string();
            let other = Agent::new(Some("Alice")).unwrap();
            d.store
                .add_resource(&other.to_resource().unwrap())
                .await
                .unwrap();
            let profiles = AgentProfiles::none();
            let phone = Phone {
                news: News::default(),
                conversations: Conversations::new(profiles.clone()),
                chat_rooms: ChatRooms::new(profiles.clone()),
                profiles,
                me,
                other,
                drive: String::new(),
                d,
            };
            let drive = phone.shared_drive("Home").await;
            Phone { drive, ..phone }
        }

        fn alice(&self) -> String {
            self.other.subject.to_string()
        }

        /// A resource `signer` made, as a sync delivers it.
        async fn made_by(&self, signer: &Agent, props: Vec<(&str, Value)>) -> String {
            let mut builder = CommitBuilder::new("placeholder".into());
            for (property, value) in props {
                builder.set(property.into(), value);
            }
            let commit = Commit::create_did(builder, signer, &self.d.store)
                .await
                .unwrap();
            let subject = commit.subject.to_string();
            let opts = CommitOpts {
                update_index: true,
                ..CommitOpts::no_validations_no_index()
            };
            self.d.store.apply_commit(commit, &opts).await.unwrap();
            subject
        }

        async fn shared_drive(&self, name: &str) -> String {
            let both = vec![self.me.clone().into(), self.alice().into()];
            let me = self.d.store.get_default_agent().unwrap();
            let props = vec![
                (urls::IS_A, Value::ResourceArray(vec![urls::DRIVE.into()])),
                (urls::NAME, Value::String(name.into())),
                (urls::WRITE, Value::ResourceArray(both)),
            ];
            self.made_by(&me, props).await
        }

        async fn room(&self, name: &str) -> String {
            self.d
                .store
                .create_resource(urls::CHATROOM, &self.drive, name, None)
                .await
                .unwrap()
        }

        async fn document(&self, name: &str) -> String {
            self.d
                .store
                .create_resource(urls::DOCUMENT_V2, &self.drive, name, None)
                .await
                .unwrap()
        }

        async fn task_by(&self, signer: &Agent, name: &str, assignees: &[&str]) -> String {
            let assignees = assignees.iter().map(|a| (*a).into()).collect();
            let props = vec![
                (
                    urls::IS_A,
                    Value::ResourceArray(vec![urls::DOCUMENT_V2.into()]),
                ),
                (urls::PARENT, Value::AtomicUrl(self.drive.as_str().into())),
                (urls::NAME, Value::String(name.into())),
                (ASSIGNEES, Value::ResourceArray(assignees)),
            ];
            self.made_by(signer, props).await
        }

        /// A change without a signer, as a server sends them, gives `task` to me.
        async fn given_by_someone(&self, task: &str) {
            let store = &self.d.store;
            let snapshot = store.get_loro_snapshot(&task.into()).unwrap();
            let doc = crate::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
            let assignees = Value::ResourceArray(vec![self.me.clone().into()]);
            doc.set_property(ASSIGNEES, &assignees).unwrap();
            doc.commit_with_message(task);
            crate::sync::ws_apply::apply_state_update(store, task, &doc.export_snapshot())
                .await
                .unwrap();
        }

        fn sources(&self) -> Sources<'_> {
            Sources {
                node: &self.d.node,
                pusher: &NoPush,
                conversations: &self.conversations,
                chat_rooms: &self.chat_rooms,
                profiles: &self.profiles,
            }
        }

        /// Looks with the app in front.
        async fn skip(&self) {
            self.news.skip(self.sources(), at(now())).await.unwrap();
        }

        /// `[(kind, title, body)]` of the Inbox, newest first.
        async fn inbox(&self) -> Vec<(String, String, String)> {
            let list = notifications::list_notifications(&self.d.store, 100)
                .await
                .unwrap();
            let field = |n: &Json, f: &str| n[f].as_str().unwrap().to_string();
            list.iter()
                .map(|n| (field(n, "kind"), field(n, "title"), field(n, "body")))
                .collect()
        }

        /// How many Notifications there are, copies included.
        async fn notification_count(&self) -> usize {
            let all = Query::new_prop_val(urls::IS_A, notifications::NOTIFICATION);
            self.d.store.query(&all).await.unwrap().subjects.len()
        }

        /// Alice's plan with a question of mine, and her answer as it arrives.
        async fn answered_question(&self, key: &str) -> String {
            let plan = self.task_by(&self.other, "Party plan", &[]).await;
            let drive = Some(self.drive.as_str());
            let question = post_comment(&self.d.node, &NoPush, &plan, drive, "Why?", None, None)
                .await
                .unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(3)).await;
            let mut reply = Entry::new(self.alice(), "Because", now());
            reply.reply_to = Some(question);
            let lines = [(key, reply)];
            self.d.receive_page(&self.drive, Some(&plan), &lines).await;
            plan
        }

        /// The comment `key` as an Inbox names it.
        async fn comment(&self, about: &str, key: &str) -> String {
            let about = Query::new_prop_val(urls::ABOUT, about);
            let pages = self.d.store.query(&about).await.unwrap().subjects;
            let page = pages.iter().find(|p| {
                page_doc(&self.d.store, p.as_str())
                    .is_some_and(|doc| doc.entries().contains_key(key))
            });
            format!("{}#{key}", page.unwrap())
        }

        async fn list(&self) -> (u64, Vec<Json>) {
            self.list_at(now()).await
        }

        async fn list_at(&self, now: i64) -> (u64, Vec<Json>) {
            let list = self.news.list(self.sources(), at(now)).await.unwrap();
            assert_eq!(list["agent"], self.me.as_str());
            let items = list["items"].as_array().unwrap().clone();
            (list["token"].as_u64().unwrap(), items)
        }

        /// List and acknowledge.
        async fn look(&self) -> Vec<Json> {
            let (token, items) = self.list().await;
            self.news.acknowledge(&self.d.store, token).unwrap();
            items
        }
    }

    fn texts(items: &[Json]) -> Vec<&str> {
        items.iter().map(|i| i["text"].as_str().unwrap()).collect()
    }

    #[tokio::test]
    async fn a_chat_is_one_item_with_its_newest_line_until_acknowledged() {
        let p = Phone::new().await;
        let room = p.room("Groceries").await;
        let (alice, t) = (p.alice(), now());
        let lines = [
            ("a", Entry::new(&alice, "Milk?", t + 1)),
            ("b", Entry::new(&alice, "And bread", t + 2)),
        ];
        p.d.receive_page(&room, None, &lines).await;

        // Shown but not acknowledged: told again, but not to a second look that
        // runs at the same time.
        assert_eq!(p.list().await.1.len(), 1);
        assert_eq!(p.list().await.1.len(), 0);
        let (token, items) = p.list_at(now() + SHOWING_MS).await;
        p.news.acknowledge(&p.d.store, token).unwrap();
        assert_eq!(items.len(), 1, "{items:?}");
        let item = &items[0];
        assert_eq!(item["kind"], "chat");
        assert_eq!(item["open"], room.as_str());
        assert_eq!(item["drive"], p.drive.as_str());
        assert_eq!(item["place"], "Groceries");
        assert_eq!(item["actor_name"], "Alice");
        assert_eq!(item["text"], "And bread");
        assert_eq!(item["count"], 2);
        assert_eq!(p.look().await, Vec::<Json>::new());

        // An older line that arrives later is still new.
        let late = [("c", Entry::new(&alice, "Eggs", t))];
        p.d.receive_page(&room, None, &late).await;
        assert_eq!(texts(&p.look().await), ["Eggs"]);
    }

    #[tokio::test]
    async fn my_lines_blocked_people_events_and_answered_chats_are_not_news() {
        let p = Phone::new().await;
        let room = p.room("Chat").await;
        let (alice, t) = (p.alice(), now());
        let mut event = Entry::new(&alice, "renamed", t + 5);
        event.kinds = Some(urls::FOLLOW_EVENT.into());
        let lines = [
            ("a", Entry::new(&alice, "Hello?", t + 1)),
            // Written on another device of mine.
            ("b", Entry::new(&p.me, "Hi", t + 2)),
        ];
        p.d.receive_page(&room, None, &lines).await;
        p.d.receive_page(&room, None, &[("e", event)]).await;
        assert_eq!(p.look().await, Vec::<Json>::new());

        block_person(&p.d.node, &NoPush, &alice, t).await.unwrap();
        let more = [("c", Entry::new(&alice, "Hello!", t + 9))];
        p.d.receive_page(&room, None, &more).await;
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    #[tokio::test]
    async fn what_was_there_before_the_first_look_is_not_news() {
        let p = Phone::unseen().await;
        let room = p.room("Chat").await;
        let me = p.me.clone();
        let line = [("a", Entry::new(p.alice(), "Old", now()))];
        p.d.receive_page(&room, None, &line).await;
        p.task_by(&p.other, "Old task", &[&me]).await;
        new_talk(&p.d, "Bob").await.say_as_other(&p.d, "Old").await;
        assert_eq!(p.look().await, Vec::<Json>::new());
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    /// Somebody shares a drive with something for me in it, and all of it
    /// arrives before the first look.
    #[tokio::test]
    async fn of_a_drive_that_arrives_whole_only_what_is_for_me_is_news() {
        let mut p = Phone::new().await;
        p.drive = p.shared_drive("Work").await;
        let room = p.room("Standup").await;
        let (me, alice, t) = (p.me.clone(), p.alice(), now());
        let named = format!(r#"Welcome [@id="{me}" label="Me"]"#);
        let lines = [
            ("a", Entry::new(&alice, "Hello", t)),
            ("b", Entry::new(&alice, &named, t + 1)),
        ];
        p.d.receive_page(&room, None, &lines).await;
        let plan = p.task_by(&p.other, "Plan", &[]).await;
        let comment = format!(r#"Read this [@id="{me}" label="Me"]"#);
        let lines = [
            ("c", Entry::new(&alice, "Draft", t)),
            ("d", Entry::new(&alice, &comment, t + 2)),
        ];
        p.d.receive_page(&p.drive, Some(&plan), &lines).await;
        p.task_by(&p.other, "Buy milk", &[&me]).await;

        let items = p.look().await;
        let mut told = texts(&items);
        told.sort();
        assert_eq!(
            told,
            ["Buy milk", "Read this @Me", "Welcome @Me"],
            "{items:?}"
        );
        assert_eq!(p.look().await, Vec::<Json>::new());

        let line = [("e", Entry::new(&alice, "New", now()))];
        p.d.receive_page(&room, None, &line).await;
        assert_eq!(texts(&p.look().await), ["New"]);
    }

    /// On a new phone the drives arrive after the first look, with everything
    /// that was said and given in them before it.
    #[tokio::test]
    async fn signing_in_on_a_new_phone_replays_nothing() {
        let mut p = Phone::unseen().await;
        // The first look is later than all that follows was made.
        let first = now() + 60_000;
        let (token, items) = p.list_at(first).await;
        p.news.acknowledge(&p.d.store, token).unwrap();
        assert_eq!(items, Vec::<Json>::new());

        p.drive = p.shared_drive("Work").await;
        let room = p.room("Standup").await;
        let (me, alice, t) = (p.me.clone(), p.alice(), now());
        let named = format!(r#"Hello [@id="{me}" label="Me"]"#);
        let line = |key, at| [(key, Entry::new(&alice, &named, at))];
        p.d.receive_page(&room, None, &line("a", t)).await;
        let task = p.task_by(&p.other, "Buy milk", &[&me]).await;
        p.d.receive_page(&p.drive, Some(&task), &line("b", t)).await;
        let inbox = notifications::tests::inbox(&p.d).await;
        record_assigned(&p, &inbox, &task, t, false).await;
        new_talk(&p.d, "Bob").await.say_as_other(&p.d, "Old").await;
        let (token, items) = p.list_at(first + 1000).await;
        p.news.acknowledge(&p.d.store, token).unwrap();
        assert_eq!(items, Vec::<Json>::new());

        p.d.receive_page(&room, None, &line("c", first + 2000))
            .await;
        assert_eq!(p.list_at(first + 3000).await.1.len(), 1);
    }

    #[tokio::test]
    async fn what_is_in_the_trash_is_silent() {
        let p = Phone::new().await;
        let (alice, t) = (p.alice(), now() + 1);
        let room = p.room("Chat").await;
        let doc = p.document("Plan").await;
        let inbox = notifications::tests::inbox(&p.d).await;
        for thing in [&room, &doc] {
            assert!(crate::trash::trash(&p.d.store, thing, &p.drive)
                .await
                .unwrap());
        }
        let line = |key| [(key, Entry::new(&alice, "Hi", t))];
        p.d.receive_page(&room, None, &line("a")).await;
        p.d.receive_page(&p.drive, Some(&doc), &line("b")).await;
        // A mention in the document itself is in the Inbox only.
        let source = "did:ad:elsewhere#x";
        notifications::tests::record(&p.d, &inbox, "mention", source, &doc, &alice, t, false).await;
        assert_eq!(p.look().await, Vec::<Json>::new());
        assert_eq!(p.notification_count().await, 1, "nothing was added");
    }

    /// A server that never answers who gave a task.
    struct Hangs;

    #[async_trait::async_trait]
    impl crate::host::AgentProfileFetcher for Hangs {
        async fn fetch_agent_resource(&self, _agent: &str) -> Option<String> {
            std::future::pending().await
        }
        async fn fetch_history_attribution(&self, _subject: &str) -> Option<String> {
            std::future::pending().await
        }
    }

    #[tokio::test]
    async fn slow_lookups_do_not_hold_up_the_look() {
        let mut p = Phone::new().await;
        p.profiles = AgentProfiles::new(std::sync::Arc::new(Hangs));
        let myself = p.d.store.get_default_agent().unwrap();
        for n in 0..5 {
            let task = p.task_by(&myself, &format!("Task {n}"), &[]).await;
            p.given_by_someone(&task).await;
        }
        let started = std::time::Instant::now();
        assert_eq!(p.look().await.len(), 5);
        // One after the other would be ten seconds.
        assert!(started.elapsed() < ASK_FOR * 2);
    }

    #[tokio::test]
    async fn only_comments_addressed_to_me_are_news() {
        let p = Phone::new().await;
        let (alice, t) = (p.alice(), now() + 1);
        let mine = p.document("My plan").await;
        let theirs = p.task_by(&p.other, "Their plan", &[]).await;
        let in_drive = Some(p.drive.as_str());
        let question = post_comment(&p.d.node, &NoPush, &theirs, in_drive, "Why?", None, None)
            .await
            .unwrap();

        let mention = format!(r#"Ask [@id="{}" label="Me"]"#, p.me);
        let mut reply = Entry::new(&alice, "Because", t);
        reply.reply_to = Some(question);
        let lines = [
            ("other", Entry::new(&alice, "Not for you", t)),
            ("mention", Entry::new(&alice, &mention, t + 1)),
            ("reply", reply),
        ];
        p.d.receive_page(&p.drive, Some(&theirs), &lines).await;
        let line = [("c", Entry::new(&alice, "Nice", t + 2))];
        p.d.receive_page(&p.drive, Some(&mine), &line).await;

        let items = p.look().await;
        let kinds: Vec<_> = items.iter().map(|i| i["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["reply", "mention", "comment"], "{items:?}");
        assert_eq!(texts(&items), ["Because", "Ask @Me", "Nice"]);
        assert_eq!(items[1]["open"], theirs.as_str());
        assert_eq!(items[2]["place"], "My plan");
    }

    #[tokio::test]
    async fn direct_messages_are_news_until_answered() {
        let p = Phone::new().await;
        let talk = new_talk(&p.d, "Bob").await;
        talk.say_as_other(&p.d, "Hi").await;
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
        talk.say_as_other(&p.d, "Are you there?").await;
        let items = p.look().await;
        assert_eq!(items.len(), 1, "{items:?}");
        assert_eq!(items[0]["kind"], "message");
        assert_eq!(items[0]["open"], talk.conversation.as_str());
        assert_eq!(items[0]["actor_name"], "Bob");
        assert_eq!(items[0]["place"], "");
        assert_eq!(items[0]["text"], "Are you there?");
        assert_eq!(items[0]["count"], 2);
        assert_eq!(p.look().await, Vec::<Json>::new());

        talk.say_as_other(&p.d, "Hello?").await;
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
        send_message(&p.d.node, &NoPush, &talk.conversation, "Yes")
            .await
            .unwrap();
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    #[tokio::test]
    async fn a_task_somebody_gave_me_is_news_and_my_own_is_not() {
        let p = Phone::new().await;
        let me = p.me.clone();
        let given = p.task_by(&p.other, "Buy milk", &[&me]).await;
        let myself = p.d.store.get_default_agent().unwrap();
        p.task_by(&myself, "My own", &[&me]).await;
        p.task_by(&p.other, "Not mine", &[&p.alice()]).await;
        let items = p.look().await;
        assert_eq!(texts(&items), ["Buy milk"], "{items:?}");
        assert_eq!(items[0]["kind"], "task");
        assert_eq!(items[0]["task"], given.as_str());
        assert_eq!(items[0]["actor_name"], "Alice");
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    /// Alice made it, but I put my own name on it.
    #[tokio::test]
    async fn taking_someone_elses_task_is_not_news() {
        let p = Phone::new().await;
        let task = p.task_by(&p.other, "Buy milk", &[]).await;
        let mut resource = p.d.store.get_resource(&task.as_str().into()).await.unwrap();
        let assignees = Value::ResourceArray(vec![p.me.clone().into()]);
        resource.set_unsafe(ASSIGNEES.into(), assignees).unwrap();
        p.d.node.save_locally(&mut resource).await.unwrap();
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    /// I made it; a change without a signer, as a server sends them, gives it
    /// to me. It may be somebody else's.
    #[tokio::test]
    async fn my_task_that_an_unknown_person_gives_me_is_news() {
        let p = Phone::new().await;
        let myself = p.d.store.get_default_agent().unwrap();
        let task = p.task_by(&myself, "Buy milk", &[]).await;
        p.given_by_someone(&task).await;
        let items = p.look().await;
        assert_eq!(texts(&items), ["Buy milk"]);
        assert_eq!(items[0]["actor_name"], "");
    }

    #[tokio::test]
    async fn done_trashed_and_returned_tasks() {
        let p = Phone::new().await;
        let me = p.me.clone();
        let done = p.task_by(&p.other, "Done", &[&me]).await;
        tasks::set_done(&p.d.node, &NoPush, &done, true, at(now()))
            .await
            .unwrap();
        assert_eq!(p.look().await, Vec::<Json>::new());
        // Opened again by me: known already.
        tasks::set_done(&p.d.node, &NoPush, &done, false, at(now()))
            .await
            .unwrap();
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    #[tokio::test]
    async fn one_event_with_a_notification_in_the_inbox_is_one_item() {
        let p = Phone::new().await;
        let (alice, t) = (p.alice(), now() + 1);
        let doc = p.document("Plan").await;
        let text = format!(r#"[@id="{}" label="Me"] look"#, p.me);
        let line = [("k", Entry::new(&alice, &text, t))];
        p.d.receive_page(&p.drive, Some(&doc), &line).await;
        let page =
            p.d.store
                .query(&Query::new_prop_val(urls::ABOUT, &doc))
                .await
                .unwrap()
                .subjects[0]
                .to_string();
        let inbox = notifications::tests::inbox(&p.d).await;
        let notify = |source: String, read: bool| {
            let (d, inbox, doc, alice) = (&p.d, inbox.clone(), doc.clone(), alice.clone());
            async move {
                let kind = "mention";
                notifications::tests::record(d, &inbox, kind, &source, &doc, &alice, t, read).await
            }
        };
        let recorded = notify(format!("{page}#k"), false).await;
        let items = p.look().await;
        assert_eq!(items.len(), 1, "{items:?}");
        assert_eq!(items[0]["inbox"], recorded.as_str());
        assert_eq!(items[0]["open"], doc.as_str());

        // Something only the server saw, once; and one read elsewhere.
        notify("did:ad:elsewhere#x".into(), false).await;
        notify("did:ad:elsewhere#y".into(), true).await;
        assert_eq!(p.look().await.len(), 1);
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    /// Records the Notification that the server makes of a task: its source is
    /// made up, see `crate::notify`.
    async fn record_assigned(p: &Phone, inbox: &str, task: &str, at: i64, read: bool) -> String {
        let source = format!("{task}#assigned-{at}");
        let alice = p.alice();
        let n =
            notifications::tests::record(&p.d, inbox, "assigned", &source, task, &alice, at, read)
                .await;
        let mut n = p.d.store.get_resource(&n.into()).await.unwrap();
        for (property, text) in [
            (urls::NAME, "Assigned to you: Buy milk"),
            (urls::DESCRIPTION, "By Alice"),
        ] {
            n.set_unsafe(property.into(), Value::String(text.into()))
                .unwrap();
        }
        n.save_locally(&p.d.store).await.unwrap();
        n.get_subject().to_string()
    }

    #[tokio::test]
    async fn a_task_known_from_the_inbox_only_is_told_by_its_name() {
        let p = Phone::new().await;
        let inbox = notifications::tests::inbox(&p.d).await;
        // Its Notification arrived before the task.
        record_assigned(&p, &inbox, "did:ad:elsewhere", now(), false).await;
        let items = p.look().await;
        assert_eq!(items.len(), 1, "{items:?}");
        assert_eq!(items[0]["kind"], "task");
        assert_eq!(items[0]["text"], "Buy milk");
        assert_eq!(items[0]["id"], id("did:ad:elsewhere"));
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    #[tokio::test]
    async fn a_task_and_its_notification_are_one_item() {
        let p = Phone::new().await;
        let inbox = notifications::tests::inbox(&p.d).await;
        let me = p.me.clone();
        // Both here.
        let task = p.task_by(&p.other, "Buy milk", &[&me]).await;
        let n = record_assigned(&p, &inbox, &task, now(), false).await;
        let items = p.look().await;
        assert_eq!(items.len(), 1, "{items:?}");
        assert_eq!(items[0]["inbox"], n.as_str());
        assert_eq!(p.look().await, Vec::<Json>::new());

        // The Notification later than the task.
        let task = p.task_by(&p.other, "Later", &[&me]).await;
        assert_eq!(p.look().await.len(), 1);
        record_assigned(&p, &inbox, &task, now(), false).await;
        assert_eq!(p.look().await, Vec::<Json>::new());

        // Read on another device.
        let task = p.task_by(&p.other, "Read", &[&me]).await;
        record_assigned(&p, &inbox, &task, now(), true).await;
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    #[tokio::test]
    async fn a_drive_only_i_can_write_is_silent() {
        let p = Phone::new().await;
        // The private drive: no server, no other members.
        let room =
            p.d.store
                .create_resource(urls::CHATROOM, &p.d.drive, "Welcome", None)
                .await
                .unwrap();
        let line = [("a", Entry::new(p.alice(), "Hi!", now() + 1))];
        p.d.receive_page(&room, None, &line).await;
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    #[tokio::test]
    async fn skipping_counts_as_told() {
        let p = Phone::new().await;
        let room = p.room("Chat").await;
        let line = [("a", Entry::new(p.alice(), "Hi", now() + 1))];
        p.d.receive_page(&room, None, &line).await;
        new_talk(&p.d, "Bob").await.say_as_other(&p.d, "Hi").await;
        p.skip().await;
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    #[tokio::test]
    async fn an_answer_to_my_comment_goes_in_the_inbox_once() {
        let p = Phone::new().await;
        // There is no Inbox yet.
        let plan = p.answered_question("a").await;
        let items = p.look().await;
        assert_eq!(items.len(), 1, "{items:?}");
        let expected = [(
            "reply".to_string(),
            "Alice replied to you in Party plan".to_string(),
            "Because".to_string(),
        )];
        assert_eq!(p.inbox().await, expected);

        let list = notifications::list_notifications(&p.d.store, 10)
            .await
            .unwrap();
        let source = p.comment(&plan, "a").await;
        assert_eq!(list[0]["about"], plan.as_str());
        assert_eq!(list[0]["source"], source.as_str());
        assert_eq!(list[0]["comment"], source.as_str());
        assert_eq!(list[0]["actor"], p.alice().as_str());
        assert_eq!(list[0]["read"], false);
        // The system notification reads it, and opens the same comment.
        assert_eq!(items[0]["inbox"], list[0]["subject"]);
        assert_eq!(items[0]["comment"], source.as_str());

        // What was written is no news, and is not written again.
        assert_eq!(p.look().await, Vec::<Json>::new());
        p.skip().await;
        assert_eq!(p.notification_count().await, 1);
    }

    /// Two looks at the same time, and one that was never acknowledged.
    #[tokio::test]
    async fn looks_that_find_the_same_write_one_notification() {
        let p = Phone::new().await;
        p.answered_question("a").await;
        tokio::join!(p.list(), p.skip());
        p.list().await;
        assert_eq!(p.notification_count().await, 1);
    }

    #[tokio::test]
    async fn with_the_app_open_an_answer_goes_in_the_inbox_too() {
        let p = Phone::new().await;
        p.answered_question("a").await;
        p.skip().await;
        assert_eq!(p.inbox().await.len(), 1);
        assert_eq!(p.look().await, Vec::<Json>::new());
    }

    #[tokio::test]
    async fn what_another_device_or_the_web_app_recorded_is_not_recorded_again() {
        let p = Phone::new().await;
        let inbox = notifications::tests::inbox(&p.d).await;
        let plan = p.answered_question("a").await;
        // In the older spelling, and read there.
        let source = crate::identifiers::to_legacy_scheme(&p.comment(&plan, "a").await);
        let (alice, at) = (p.alice(), now());
        let read = true;
        notifications::tests::record(&p.d, &inbox, "reply", &source, &plan, &alice, at, read).await;
        assert_eq!(p.look().await, Vec::<Json>::new());
        assert_eq!(p.notification_count().await, 1);

        // Or the other way round: theirs arrives after ours.
        let plan = p.answered_question("b").await;
        p.look().await;
        let source = crate::identifiers::to_legacy_scheme(&p.comment(&plan, "b").await);
        notifications::tests::record(&p.d, &inbox, "reply", &source, &plan, &alice, at, read).await;
        assert_eq!(p.look().await, Vec::<Json>::new());
        assert_eq!(p.notification_count().await, 3);
        let list = notifications::list_notifications(&p.d.store, 10)
            .await
            .unwrap();
        assert_eq!(list.len(), 2, "{list:?}");
        assert!(list.iter().all(|n| n["read"] == true));
        // The page looks the comment up in the current spelling.
        let comments = list.iter().map(|n| n["comment"].as_str().unwrap());
        assert!(comments.into_iter().all(|c| c.starts_with("atomic:")));
    }

    #[tokio::test]
    async fn a_mention_is_left_to_the_server_that_writes_it() {
        let p = Phone::new().await;
        let doc = p.document("Plan").await;
        let text = format!(r#"[@ id="{}" label="Rik Test"] look"#, p.me);
        let say = |key: &'static str| {
            let line = [(key, Entry::new(p.alice(), &text, now() + 1))];
            let (p, doc) = (&p, doc.clone());
            async move { p.d.receive_page(&p.drive, Some(&doc), &line).await }
        };
        // The private drive is on no server: nobody else writes it.
        say("a").await;
        assert_eq!(p.look().await.len(), 1);
        let expected = (
            "mention".to_string(),
            "Alice mentioned you in Plan".to_string(),
            "@Rik Test look".to_string(),
        );
        assert_eq!(p.inbox().await, [expected]);

        // Both drives on one server.
        let home = p.d.store.private_drive_subject().unwrap();
        for (drive, server) in [(&home, "https://a.test"), (&p.drive, "https://b.test")] {
            Outbox::confirm_server(&p.d.store, drive, server, true)
                .await
                .unwrap();
        }
        say("b").await;
        assert_eq!(p.look().await.len(), 1);
        assert_eq!(p.notification_count().await, 2);
        Outbox::confirm_server(&p.d.store, &p.drive, "https://a.test", true)
            .await
            .unwrap();
        say("c").await;
        assert_eq!(p.look().await.len(), 1);
        assert_eq!(p.notification_count().await, 2);
        // It writes no answers.
        p.answered_question("d").await;
        p.look().await;
        assert_eq!(p.notification_count().await, 3);
    }

    #[tokio::test]
    async fn muted_blocked_and_answered_lines_stay_out_of_the_inbox() {
        let p = Phone::new().await;
        let inbox = notifications::tests::inbox(&p.d).await;
        let mut settings =
            p.d.store
                .get_resource(&inbox.as_str().into())
                .await
                .unwrap();
        settings
            .set_unsafe(
                crate::notify::MUTED_KINDS.into(),
                Value::Json(json!(["reply"])),
            )
            .unwrap();
        p.d.node.save_locally(&mut settings).await.unwrap();
        p.answered_question("a").await;
        p.look().await;
        assert_eq!(p.notification_count().await, 0);

        // Answered on another device before this one looked.
        let mine = p.document("My plan").await;
        let t = now() + 1;
        let lines = [
            ("b", Entry::new(p.alice(), "Nice", t)),
            ("c", Entry::new(&p.me, "Thanks", t + 1)),
        ];
        p.d.receive_page(&p.drive, Some(&mine), &lines).await;
        p.look().await;
        assert_eq!(p.notification_count().await, 0);

        block_person(&p.d.node, &NoPush, &p.alice(), now())
            .await
            .unwrap();
        let line = [("d", Entry::new(p.alice(), "Hello?", t + 2))];
        p.d.receive_page(&p.drive, Some(&mine), &line).await;
        p.look().await;
        assert_eq!(p.notification_count().await, 0);
    }

    #[tokio::test]
    async fn of_a_chat_only_what_is_for_me_and_was_not_on_the_screen_is_recorded() {
        let p = Phone::new().await;
        let room = p.room("Party chat").await;
        let named = format!(r#"[@ id="{}" label="Me"] cake?"#, p.me);
        let line = [("a", Entry::new(p.alice(), &named, now() + 1))];
        p.d.receive_page(&room, None, &line).await;
        // The chat is open.
        let read = p.chat_rooms.read_page(&p.d.store, &room, None, 10).await;
        assert_eq!(read.unwrap()["messages"].as_array().unwrap().len(), 1);
        p.skip().await;
        assert_eq!(p.notification_count().await, 0);

        let t = now() + 1;
        let lines = [
            ("b", Entry::new(p.alice(), &named, t)),
            ("c", Entry::new(p.alice(), "Or pie", t + 1)),
        ];
        p.d.receive_page(&room, None, &lines).await;
        let items = p.look().await;
        assert_eq!(items.len(), 1, "{items:?}");
        assert_eq!(items[0]["count"], 2);
        assert!(items[0]["comment"].is_null());
        let kinds: Vec<_> = p.inbox().await.into_iter().map(|n| (n.0, n.2)).collect();
        assert_eq!(kinds, [("mention".to_string(), "@Me cake?".to_string())]);
        let list = notifications::list_notifications(&p.d.store, 10)
            .await
            .unwrap();
        assert!(list[0].get("comment").is_none());
    }

    // ── Shares ───────────────────────────────────────────────────────────

    impl Phone {
        /// The server says that Alice shared `target` at `at`.
        async fn hears_of_share(&self, target: &str, name: &str, at: i64) {
            let share = json!({
                "subject": target, "name": name, "by": self.alice(), "at": at,
                "commit": format!("atomic:commit:{}", hash(&format!("{target}{at}"))),
            });
            let answer = json!({ "shares": [share] }).to_string();
            self.news
                .record_shares(self.sources(), &answer)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn a_share_is_told_once_and_is_on_no_list() {
        let p = Phone::new().await;
        let t = now() + 1;
        for _ in 0..2 {
            p.hears_of_share("atomic:household", "Household", t).await;
        }
        let (token, items) = p.list_at(t + 1).await;
        let [item] = &items[..] else {
            panic!("{items:?}")
        };
        assert_eq!(item["kind"], ACCESS_GRANTED);
        assert_eq!(item["open"], "atomic:household");
        assert_eq!(item["text"], "Household");
        assert_eq!(item["actor"], p.alice());
        assert!(item["inbox"].is_string());
        p.news.acknowledge(&p.d.store, token).unwrap();
        p.hears_of_share("atomic:household", "Household", t).await;
        assert_eq!(p.look().await, Vec::<Json>::new());

        let [(kind, title, body)] = &p.inbox().await[..] else {
            panic!("one notification")
        };
        assert_eq!(kind, ACCESS_GRANTED);
        assert!(title.ends_with(" shared Household with you"), "{title}");
        assert_eq!(body, "", "the title says it");
        for list in [urls::SHARED_WITH_ME, urls::DRIVES] {
            let listed = super::super::lists::private_drive_list(&p.d.store, list)
                .await
                .unwrap();
            assert!(!listed.contains(&"atomic:household".to_string()), "{list}");
        }
    }

    #[tokio::test]
    async fn a_share_from_before_this_phone_is_only_in_the_list() {
        let p = Phone::new().await;
        p.hears_of_share("atomic:household", "", now() - 60_000)
            .await;
        assert_eq!(p.look().await, Vec::<Json>::new());
        let inbox = p.inbox().await;
        assert_eq!(inbox.len(), 1);
        assert!(inbox[0].1.ends_with(" shared an item with you"));
    }

    #[tokio::test]
    async fn a_share_that_is_listed_or_by_someone_blocked_is_not_told() {
        let p = Phone::new().await;
        let lists = &super::super::lists::list_shared;
        // An invite that was accepted, or a notification opened elsewhere.
        lists(&p.d.node, &NoPush, &p.drive).await.unwrap();
        p.hears_of_share(&p.drive, "Work", now() + 1).await;
        assert_eq!(p.notification_count().await, 0);

        block_person(&p.d.node, &NoPush, &p.alice(), now())
            .await
            .unwrap();
        p.hears_of_share("atomic:household", "Household", now() + 1)
            .await;
        assert_eq!(p.notification_count().await, 0);
    }
}
