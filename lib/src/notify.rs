//! The server notifier: who is told what, delivered into their Inbox.
//!
//! The person's own apps record chat, comment and reply Notifications
//! (`host::notifications`), but only while one of them is open and only for
//! what that app happens to see. This module is the server side of
//! `planning/notifications.md`: the node that holds the data decides who is
//! told, writes the Notification into the recipient's Inbox (which syncs to
//! every device like any other resource), and hands each delivery to the
//! channels that reach someone whose apps are closed: push and e-mail. Those
//! channels are the caller's (`atomic-server`'s `notifier`), so this module
//! sends nothing over the network.
//!
//! What a person hears about is data in their own private drive, next to the
//! Inbox:
//!
//! - **`Follow`** (a child of the Inbox): `about` a resource, folder or drive,
//!   with a `followLevel` (`everything`, `newItems`, `changes` or `muted`) and optionally
//!   `followClasses` / `followProperties` to narrow it ("only meetings", "only
//!   when the date changes"). A follow covers everything below `about`; the
//!   nearest one wins, so a muted folder inside a followed drive is quiet.
//! - **Preferences on the Inbox**: `notifyEmail` (the address, for servers that
//!   do not know it from an account), `emailFrequency` (`instant`, `daily` or
//!   `off`), `mutedNotificationKinds`, `notifyLanguage`.
//! - **`PushRegistration`** (a child of the Inbox): one per device, with the
//!   `pushEndpoint` URL its push distributor gave it.
//!
//! **`assigned`**: when an agent is added to a row's `task/v1/assignees` by
//! someone else, that agent is told, follow or not. The notifier watches the
//! drives an Inbox owner shares with someone (read or write rights naming
//! more than one agent) and compares the list right before and right after
//! each commit that touched it, read from the row's Loro history, so only an
//! agent the commit added hears about it, and the one who signed that commit
//! is the one named. A change that arrives as a replica (peer sync) carries
//! no commit and is told by the node that took the commit. A drive's events
//! are logged from the commit that shares it (`drive_events`), so the first
//! round on it still sees an assignment or mention made right after an
//! invite; for follows, that backlog is old. What the log holds from before
//! the drive was shared (an installation may have enabled it earlier) is old
//! for every kind. A comment (a chat log entry) is assigned through a task
//! resource `about` the entry (`<page>#<key>`); its notification is about
//! what the comment is on, with the entry as `notificationSource` and the
//! message as text, so it opens like a mention. A checklist item of a
//! document is assigned through a task resource `about` the document, which
//! the item points at with its `task` attribute; its notification is about
//! the document, with the task as `notificationSource` and the item's text as
//! body ("Bert assigned you something in Plan").
//!
//! **`mention`**: when a chat or comment entry (a `ChatLog` page's
//! `entries`, see `chat_log`) gains an `[@ id="<agent>" label="..."]` mention,
//! that agent is told, follow or not, if they can read the message and what it
//! is about. Like `assigned`, the entries right before and right after the
//! commit are compared, so editing a message only tells someone it newly
//! names. An entry that points at its task (`task`, written with the message
//! when it is sent as an assignment) does not mention the task's assignees:
//! they are told once, as `assigned`.
//!
//! A person `@`-mentioned in a document body (an `atomic-data-resource(-inline)`
//! node whose `subject` is an agent) is told the same way: the body right
//! before and right after the commit is compared, and each mention the
//! commit adds tells that person, wherever in the document it is (moving or
//! editing around one tells nobody). The notification is about the
//! document, with the line around the new mention as body. A mention on a
//! checklist item assigned to that person is told once, as `assigned`.
//! The body is only read after a commit that wrote such a node
//! (`DriveEvent::resource_nodes`), not after every keystroke.
//!
//! For these two kinds someone without an Inbox yet gets one in their private
//! drive (`personalDrive`), when this server holds that drive: their app only
//! makes one when it first records a notification itself.
//!
//! An **`Announcement`** is the explicit kind: someone who may write next to a
//! resource tells chosen `recipients` about it ("the new version of this
//! document is up", "action needed"), whether or not they follow anything.
//!
//! Rules that hold for every kind:
//!
//! - Nobody hears about their own changes.
//! - A recipient is only told about what they can read now
//!   ([`hierarchy::check_read`]), so a title never leaks.
//! - The owner of an Inbox is the one agent that may read and write the
//!   drive it is in; Inboxes in a shared drive are ignored, so nobody can
//!   sign someone else up, and nobody else reads their Notifications.
//! - Mail and push go to addresses the owner set in the Inbox of their
//!   private drive: the one derived from their key, before an older one they
//!   made and their agent names. An Inbox elsewhere still fills, when it is
//!   their only one.
//! - Edits are batched: changes to one resource for one recipient wait until
//!   it has been quiet for [`Notifier::quiet_ms`] (at most
//!   [`Notifier::max_wait_ms`] after the first) and become one Notification
//!   ("3 changes"). An unread Notification about the same thing and kind is
//!   updated instead of joined by a second one.
//!
//! The notifier reads each followed drive's event stream
//! (`db::drive_events`) with its own checkpoint, so a restart neither repeats
//! nor loses an event; its queue lives in `Tree::PluginMeta` too.

use std::collections::{BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::{
    agents::ForAgent,
    db::{drive_events::DriveEvent, trees::Tree},
    errors::AtomicResult,
    hierarchy,
    host::notifications::{
        unnamed, without_ids, ACTOR, INBOX, NOTIFICATION, NOTIFICATION_KIND, NOTIFICATION_SOURCE,
        OCCURRED_AT, READ_AT,
    },
    identifiers::identifier_kind,
    storelike::Query,
    subject::DidKind,
    urls, Db, Resource, Storelike, Subject, Value,
};

pub const INBOX_CLASS: &str = "https://atomicdata.dev/classes/Inbox";
pub const FOLLOW: &str = "https://atomicdata.dev/classes/Follow";
pub const FOLLOW_LEVEL: &str = "https://atomicdata.dev/properties/followLevel";
pub const FOLLOW_CLASSES: &str = "https://atomicdata.dev/properties/followClasses";
pub const FOLLOW_PROPERTIES: &str = "https://atomicdata.dev/properties/followProperties";
pub const ANNOUNCEMENT: &str = "https://atomicdata.dev/classes/Announcement";
pub const RECIPIENTS: &str = "https://atomicdata.dev/properties/recipients";
pub const ACTION_REQUIRED: &str = "https://atomicdata.dev/properties/actionRequired";
pub const NOTIFICATION_COUNT: &str = "https://atomicdata.dev/properties/notificationCount";
pub const CHANGED_PROPERTIES: &str = "https://atomicdata.dev/properties/changedProperties";
pub const NOTIFY_EMAIL: &str = "https://atomicdata.dev/properties/notifyEmail";
pub const EMAIL_FREQUENCY: &str = "https://atomicdata.dev/properties/emailFrequency";
pub const MUTED_KINDS: &str = "https://atomicdata.dev/properties/mutedNotificationKinds";
pub const NOTIFY_LANGUAGE: &str = "https://atomicdata.dev/properties/notifyLanguage";
pub const PUSH_REGISTRATION: &str = "https://atomicdata.dev/classes/PushRegistration";
pub const PUSH_ENDPOINT: &str = "https://atomicdata.dev/properties/pushEndpoint";
/// The shared task vocabulary's Agents responsible for a row
/// (`lib/defaults/tasks.json`), defined with the rest of `task/v1` in
/// `host/tasks.rs`.
pub use crate::host::tasks::ASSIGNEES;

/// The notifier's name as a consumer of drive events.
pub const CONSUMER: &str = "notifier";

/// Classes whose changes never notify: the notifier's own bookkeeping and
/// the person's settings.
const QUIET_CLASSES: [&str; 6] = [
    INBOX_CLASS,
    NOTIFICATION,
    FOLLOW,
    PUSH_REGISTRATION,
    ANNOUNCEMENT,
    urls::COMMIT,
];

const QUEUE_PREFIX: &str = "notify-queue/v1/";
const DIGEST_PREFIX: &str = "notify-digest/v1/";
const SENT_PREFIX: &str = "notify-sent/v1/";
const DIGEST_DAY_KEY: &str = "notify-digest-day/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Level {
    Everything,
    NewItems,
    /// Only changes, not new items: "tell me when a decision is filled in".
    Changes,
    Muted,
}

impl Level {
    fn parse(s: &str) -> Level {
        match s {
            "newItems" | "new-items" | "new" => Level::NewItems,
            "changes" => Level::Changes,
            "muted" | "none" => Level::Muted,
            _ => Level::Everything,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Frequency {
    Instant,
    Daily,
    Off,
}

/// How an Inbox's owner wants to be reached.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Prefs {
    pub email: Option<String>,
    pub email_frequency: Frequency,
    pub muted_kinds: Vec<String>,
    pub push_endpoints: Vec<String>,
    /// `nl` or `en`; texts the notifier writes itself.
    pub language: String,
}

/// The drive an Inbox is in, as its owner sees it. The last one goes first
/// when someone has several.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum InboxDrive {
    /// Not their private drive. The Inbox still fills, but sends nothing out.
    Other,
    /// An older private drive: they made it and their agent names it.
    Named,
    /// The private drive derived from their key.
    Derived,
}

impl InboxDrive {
    pub fn is_private(self) -> bool {
        self != InboxDrive::Other
    }
}

/// An Inbox the notifier may deliver to, and whose it is.
#[derive(Debug, Clone)]
pub struct Owner {
    pub agent: String,
    pub inbox: String,
    pub drive: InboxDrive,
    pub prefs: Prefs,
}

#[derive(Debug, Clone)]
struct FollowRow {
    agent: String,
    about: String,
    level: Level,
    classes: Vec<String>,
    properties: Vec<String>,
}

/// A chat log entry that was assigned, as an `assigned` notification names it.
pub(crate) struct Comment {
    /// What the comment is on (or the chat it is in): what the notification opens.
    pub(crate) about: String,
    /// `<page>#<entry key>`.
    pub(crate) entry: String,
    /// The message, without mention markup.
    pub(crate) text: String,
}

/// A checklist item of a document that was assigned (`/assign` in the
/// document), as an `assigned` notification names it.
pub(crate) struct DocItem {
    /// The document: what the notification opens, and must be readable.
    pub(crate) document: Resource,
    /// The item's first line, when the document already points at the task.
    pub(crate) text: String,
}

/// One event waiting to be delivered, merged with the ones after it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Queued {
    agent: String,
    about: String,
    kind: String,
    first_at: i64,
    last_at: i64,
    count: i64,
    actors: Vec<String>,
    props: BTreeSet<String>,
    /// For announcements: the Announcement.
    source: Option<String>,
    action_required: bool,
    title: Option<String>,
    body: Option<String>,
    /// The task of a document's checklist item: set on an `assigned` about
    /// that item, and on a `mention` in an item whose task was not stored
    /// yet, which the item's `assigned` then replaces for its assignees.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    item: Option<String>,
}

/// One Notification written, for the push and e-mail channels.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Delivery {
    pub agent: String,
    /// The Notification in the Inbox (empty for a digest).
    pub notification: String,
    /// `created`, `changed`, `assigned`, `mention`, `announcement` or
    /// `digest`.
    pub kind: String,
    pub title: String,
    pub body: String,
    /// What to open.
    pub about: String,
    pub action_required: bool,
    pub count: i64,
    /// Where the owner wants it pushed.
    pub push_endpoints: Vec<String>,
    /// The address to mail now; None when not wanted now (off, daily, unknown).
    pub email: Option<String>,
    pub language: String,
}

/// The rules, over one store. Holds no state between [`Notifier::tick`]s
/// other than what is in the store.
pub struct Notifier {
    pub store: Db,
    /// Changes wait until the resource has been quiet this long.
    pub quiet_ms: i64,
    /// But never longer than this after the first change.
    pub max_wait_ms: i64,
    /// The UTC hour at which daily digests go out.
    pub digest_hour_utc: u32,
}

fn text(r: &Resource, prop: &str) -> Option<String> {
    let s = r.get(prop).ok()?.to_string();
    (!s.is_empty()).then_some(s)
}

fn subjects(r: &Resource, prop: &str) -> Vec<String> {
    r.get_subjects(prop)
}

fn canonicalize_scheme(s: &str) -> String {
    crate::identifiers::canonicalize_scheme(s)
}

fn pure(s: &str) -> String {
    Subject::from(s.to_string()).pure_id()
}

fn classes_of(r: &Resource) -> Vec<String> {
    subjects(r, urls::IS_A)
}

pub(crate) fn strings(r: &Resource, prop: &str) -> Vec<String> {
    match r.get(prop) {
        Ok(Value::Json(serde_json::Value::Array(items))) => items
            .iter()
            .filter_map(|i| i.as_str().map(str::to_string))
            .collect(),
        Ok(Value::ResourceArray(_)) => subjects(r, prop),
        Ok(v) => v
            .to_string()
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        Err(_) => Vec::new(),
    }
}

/// The agent that signed the last commit on `resource`, when the store keeps
/// that commit.
pub async fn last_signer(store: &Db, resource: &Resource) -> Option<String> {
    let commit = resource.get(urls::LAST_COMMIT).ok()?.to_string();
    let commit = store.get_resource(&Subject::from(commit)).await.ok()?;
    text(&commit, urls::SIGNER)
}

/// The top of `resource`'s parent chain: its drive.
async fn drive_of(store: &Db, resource: &Resource) -> Option<String> {
    if let Some(d) = resource.get_drive() {
        return Some(d.pure_id());
    }
    let parent = text(resource, urls::PARENT);
    match store.event_ancestors(parent.as_deref()).await {
        Some(mut chain) => chain
            .pop()
            .or_else(|| Some(pure(&resource.get_subject().to_string()))),
        None => None,
    }
}

async fn can_read(store: &Db, resource: &Resource, agent: &str) -> bool {
    hierarchy::check_read(
        store,
        resource,
        &ForAgent::AgentSubject(Subject::from(agent.to_string())),
    )
    .await
    .is_ok()
}

/// The `id`s of the `[@ id="..." label="..."]` mentions in a message, in
/// order (the markup the chat composer writes, `formatMention` in
/// `browser/data-browser/src/helpers/chatMention.ts`).
pub fn mentioned_ids(text: &str) -> Vec<String> {
    mention_spans(text)
        .into_iter()
        .map(|(_, id, _)| id)
        .collect()
}

/// `(id, label)` of every mention in `text`, and their byte ranges.
fn mention_spans(text: &str) -> Vec<(std::ops::Range<usize>, String, String)> {
    let attr = |inner: &str, name: &str| -> Option<String> {
        let needle = format!("{name}=\"");
        let mut from = 0;
        while let Some(i) = inner[from..].find(&needle) {
            let at = from + i;
            // `id=` must not be the tail of another attribute (`data-id=`).
            let starts = at == 0 || inner[..at].ends_with(char::is_whitespace);
            let value = &inner[at + needle.len()..];
            if starts {
                let end = value.find('"')?;
                return Some(value[..end].replace("&quot;", "\""));
            }
            from = at + needle.len();
        }
        None
    };
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(i) = text[from..].find("[@") {
        let start = from + i;
        let Some(len) = text[start..].find(']') else {
            break;
        };
        let inner = &text[start + 2..start + len];
        from = start + len + 1;
        if let (Some(id), Some(label)) = (attr(inner, "id"), attr(inner, "label")) {
            out.push((start..from, id, label));
        }
    }
    out
}

/// The message as a person reads it: each mention as `@label`, and one space
/// after it. The composer puts one behind a picked name (`insertMention`) and
/// many people type another; HTML shows those as one too.
pub(crate) fn plain_text(text: &str) -> String {
    let mut out = String::new();
    let mut last = 0;
    for (range, _, label) in mention_spans(text) {
        out.push_str(&text[last..range.start]);
        out.push('@');
        out.push_str(&label);
        last = range.end;
        let rest = &text[last..];
        let next = rest.trim_start_matches(' ');
        let spaces = rest.len() - next.len();
        if spaces > 1 && !next.is_empty() && !next.starts_with(['\r', '\n']) {
            last += spaces - 1;
        }
    }
    out.push_str(&text[last..]);
    out
}

/// The body of a document resource as loro-prosemirror JSON (Null if none).
fn body_of(r: &Resource) -> serde_json::Value {
    r.build_state_doc()
        .map(|state| crate::document_text::body_json(state.doc()))
        .unwrap_or(serde_json::Value::Null)
}

/// A task subject in one spelling, to compare (`atomic:` or `did:ad:`).
fn task_key(task: &str) -> String {
    canonicalize_scheme(&pure(task))
}

/// The comment a task resource stands for: one `about` a chat log entry
/// (`<page>#<entry key>`, see `chat_log`), made when someone assigns a
/// comment, since an entry cannot hold assignees itself.
pub(crate) async fn comment_of(store: &Db, task: &Resource) -> Option<Comment> {
    let entry = text(task, urls::ABOUT)?;
    let (page, key) = entry.split_once('#')?;
    let page = store
        .get_resource(&Subject::from(page.to_string()))
        .await
        .ok()?;
    if !classes_of(&page).iter().any(|c| c == urls::CHAT_LOG) {
        return None;
    }
    let message = page
        .build_state_doc()
        .ok()?
        .get_entry(key)
        .as_ref()
        .and_then(crate::chat_log::entry_text)
        .map(plain_text)
        .unwrap_or_default();
    let about = text(&page, urls::ABOUT)
        .or_else(|| text(&page, urls::PARENT))
        .map(|s| pure(&s))?;
    Some(Comment {
        about,
        entry: format!("{}#{key}", pure(&page.get_subject().to_string())),
        text: message,
    })
}

/// The document item a task resource stands for: one `about` a
/// document (made when someone assigns a checklist item there), which the
/// item points back at with its `task` attribute. The item's text is
/// empty when the document does not point at the task (yet).
pub(crate) async fn doc_item_of(store: &Db, task: &Resource, subject: &str) -> Option<DocItem> {
    // Classless, like a comment's task: an assigned Message about a
    // document is not one of its items.
    if !classes_of(task).is_empty() {
        return None;
    }
    let about = text(task, urls::ABOUT)?;
    if about.contains('#') {
        return None;
    }
    let document = store
        .get_resource(&Subject::from(about.clone()))
        .await
        .ok()?;
    if !classes_of(&document).iter().any(|c| c == urls::DOCUMENT_V2) {
        return None;
    }
    let want = task_key(subject);
    let text = crate::document_text::task_item_text(&body_of(&document), &|t| task_key(t) == want)
        .unwrap_or_default();
    Some(DocItem { document, text })
}

/// How long a mention in an item whose task is not stored yet waits for the
/// task: the editor saves the task right after the document.
const PENDING_TASK_MS: i64 = 60_000;

/// What a text calls `r`, None when it has no name. Never its subject.
fn name_of(r: &Resource) -> Option<String> {
    text(r, urls::NAME)
        .or_else(|| text(r, urls::SHORTNAME))
        .or_else(|| text(r, urls::DESCRIPTION).map(|d| d.chars().take(60).collect()))
}

impl Notifier {
    pub fn new(store: Db) -> Self {
        Notifier {
            store,
            quiet_ms: 10 * 60 * 1000,
            max_wait_ms: 60 * 60 * 1000,
            digest_hour_utc: 6,
        }
    }

    async fn query_class(&self, class: &str) -> Vec<Resource> {
        let mut q = Query::new_class(class);
        q.include_nested = true;
        q.for_agent = ForAgent::Sudo;
        let Ok(found) = self.store.query(&q).await else {
            return Vec::new();
        };
        let mut out = found.resources;
        if out.is_empty() {
            for s in found.subjects {
                if let Ok(r) = self.store.get_resource(&s).await {
                    out.push(r);
                }
            }
        }
        out
    }

    /// Every Inbox this store holds that has one clear owner, by Inbox.
    pub async fn owners(&self) -> HashMap<String, Owner> {
        let mut out = HashMap::new();
        for inbox in self.query_class(INBOX_CLASS).await {
            let Some(agent) = self.owner_of(&inbox).await else {
                continue;
            };
            let owner = self.owner_from(&inbox, agent).await;
            out.insert(owner.inbox.clone(), owner);
        }
        for reg in self.query_class(PUSH_REGISTRATION).await {
            let Some(parent) = text(&reg, urls::PARENT) else {
                continue;
            };
            if let (Some(owner), Some(endpoint)) =
                (out.get_mut(&pure(&parent)), text(&reg, PUSH_ENDPOINT))
            {
                if owner.drive.is_private()
                    && self.private_destination(reg.get_subject(), &owner.agent)
                    && self.set_by(&reg, &owner.agent).await
                    && !owner.prefs.push_endpoints.contains(&endpoint)
                {
                    owner.prefs.push_endpoints.push(endpoint);
                }
            }
        }
        out
    }

    /// `agent` as the owner of `inbox`, with the preferences stored on it. The
    /// devices are resources of their own: [`Self::owners`] adds those.
    async fn owner_from(&self, inbox: &Resource, agent: String) -> Owner {
        let drive = self.inbox_drive(inbox, &agent).await;
        let email = match text(inbox, NOTIFY_EMAIL) {
            Some(email) if drive.is_private() && self.set_by(inbox, &agent).await => Some(email),
            _ => None,
        };
        let email_frequency = match text(inbox, EMAIL_FREQUENCY).as_deref() {
            Some("daily") => Frequency::Daily,
            Some("off") => Frequency::Off,
            _ => Frequency::Instant,
        };
        Owner {
            agent,
            inbox: pure(&inbox.get_subject().to_string()),
            drive,
            prefs: Prefs {
                email,
                email_frequency,
                muted_kinds: strings(inbox, MUTED_KINDS),
                push_endpoints: Vec::new(),
                language: text(inbox, NOTIFY_LANGUAGE).unwrap_or_else(|| "en".into()),
            },
        }
    }

    /// The one agent that may read and write the drive `inbox` is in. A drive
    /// that others read or write is not anyone's private drive.
    pub(crate) async fn owner_of(&self, inbox: &Resource) -> Option<String> {
        let drive = drive_of(&self.store, inbox).await?;
        let drive = self
            .store
            .get_resource_shallow(&Subject::from(drive))
            .ok()?;
        let writers = drive.get(urls::WRITE).ok()?.to_subjects(None).ok()?;
        let [owner] = writers.as_slice() else {
            return None;
        };
        let agent = crate::agents::migrate_legacy_agent_subject(owner);
        if !crate::identifiers::is_agent_id(&agent)
            || !self.private_destination(inbox.get_subject(), &agent)
        {
            return None;
        }
        Some(
            self.store
                .normalize_subject(&Subject::from(agent))
                .to_string(),
        )
    }

    /// Which drive of `agent` the Inbox `inbox` is in.
    async fn inbox_drive(&self, inbox: &Resource, agent: &str) -> InboxDrive {
        // By its parents: `drive` on a resource is what its author says.
        let parent = text(inbox, urls::PARENT);
        let Some(drive) = self
            .store
            .event_ancestors(parent.as_deref())
            .await
            .and_then(|mut chain| chain.pop())
        else {
            return InboxDrive::Other;
        };
        let Ok(row) = self
            .store
            .get_resource_shallow(&Subject::from(drive.clone()))
        else {
            return InboxDrive::Other;
        };
        let is_agent = |by: Option<String>| by.is_some_and(|by| self.agent_id(&by) == agent);
        if is_agent(row.private_drive_owner()) {
            return InboxDrive::Derived;
        }
        if !is_agent(row.genesis_signer_in(&self.store)) {
            return InboxDrive::Other;
        }
        let Ok(profile) = self
            .store
            .get_resource(&Subject::from(agent.to_string()))
            .await
        else {
            return InboxDrive::Other;
        };
        match text(&profile, urls::PRIVATE_DRIVE) {
            Some(d) if canonicalize_scheme(&pure(&d)) == canonicalize_scheme(&drive) => {
                InboxDrive::Named
            }
            _ => InboxDrive::Other,
        }
    }

    /// Whether `agent` set what `resource`, in their private drive, says now:
    /// they or this server ([`ensure_inbox`]) signed the last commit kept of
    /// it or, when it was synced without commits, its creation.
    async fn set_by(&self, resource: &Resource, agent: &str) -> bool {
        let kept =
            crate::envelopes::envelopes_checked(&self.store, resource.get_subject().as_str());
        if kept.newest_unreadable {
            return false;
        }
        let signer = match kept.rows.last() {
            Some(row) => {
                let Ok(commit) = crate::Commit::from_json_ad(&row.json) else {
                    return false;
                };
                if commit.validate_kept_signature(&self.store).await.is_err() {
                    return false;
                }
                Some(commit.signer.to_string())
            }
            None => resource.genesis_signer_in(&self.store),
        };
        let Some(signer) = signer.map(|s| self.agent_id(&s)) else {
            return false;
        };
        signer == agent
            || self
                .store
                .get_default_agent()
                .is_ok_and(|a| self.agent_id(a.subject.as_str()) == signer)
    }

    /// Rights are additive through both parent and drive. Every reachable ACL
    /// must be local and readable, including intermediate folders and the leaf.
    fn private_destination(&self, destination: &Subject, owner: &str) -> bool {
        let identity = |s: &str| {
            self.store.normalize_subject(&Subject::from(
                crate::agents::migrate_legacy_agent_subject(s),
            ))
        };
        let owner = identity(owner);
        let mut saw_owner_write = false;
        let mut pending = vec![destination.clone()];
        let mut seen = HashSet::new();
        while let Some(subject) = pending.pop() {
            let subject = self.store.normalize_subject(&subject);
            if !seen.insert(subject.pure_id()) {
                continue;
            }
            if seen.len() > 256 {
                return false;
            }
            let Ok(row) = self.store.get_resource_shallow(&subject) else {
                return false;
            };
            if crate::identifiers::is_agent_id(identity(subject.as_str()).as_str())
                || subject.as_str() == urls::PUBLIC_AGENT
                || row.get(urls::SUBJECT).is_ok()
            {
                return false;
            }
            for prop in [urls::READ, urls::WRITE, urls::APPEND] {
                if let Ok(value) = row.get(prop) {
                    let Ok(grants) = value.to_subjects(None) else {
                        return false;
                    };
                    if grants.iter().any(|g| identity(g) != owner) {
                        return false;
                    }
                    if prop == urls::WRITE && !grants.is_empty() {
                        saw_owner_write = true;
                    }
                }
            }
            for prop in [urls::PARENT, urls::DRIVE_PROP] {
                if let Ok(value) = row.get(prop) {
                    pending.push(Subject::from(value.to_string()));
                }
            }
        }
        saw_owner_write
    }

    async fn follows(&self, owners: &HashMap<String, Owner>) -> Vec<FollowRow> {
        let mut out = Vec::new();
        for f in self.query_class(FOLLOW).await {
            let Some(owner) = text(&f, urls::PARENT).and_then(|p| owners.get(&pure(&p))) else {
                continue;
            };
            let Some(about) = text(&f, urls::ABOUT) else {
                continue;
            };
            out.push(FollowRow {
                agent: owner.agent.clone(),
                about: pure(&about),
                level: Level::parse(&text(&f, FOLLOW_LEVEL).unwrap_or_default()),
                classes: subjects(&f, FOLLOW_CLASSES),
                properties: subjects(&f, FOLLOW_PROPERTIES),
            });
        }
        out
    }

    /// One round: read new events and announcements, queue what concerns
    /// someone, and deliver what is due. Returns the deliveries, for the
    /// channels.
    pub async fn tick(&self, now: i64) -> AtomicResult<Vec<Delivery>> {
        let owners = self.owners().await;
        // One Inbox per person, by the drive it is in (see [`InboxDrive`]).
        let mut ranked: Vec<&Owner> = owners.values().collect();
        ranked.sort_by(|a, b| (a.drive, &b.inbox).cmp(&(b.drive, &a.inbox)));
        let mut by_agent: HashMap<String, Owner> = ranked
            .into_iter()
            .map(|o| (o.agent.clone(), o.clone()))
            .collect();
        let follows = self.follows(&owners).await;

        // The drives to watch: those holding something followed, and those
        // where someone can be given a task.
        let mut followed: BTreeSet<String> = BTreeSet::new();
        for f in &follows {
            if let Ok(r) = self
                .store
                .get_resource(&Subject::from(f.about.clone()))
                .await
            {
                if let Some(d) = drive_of(&self.store, &r).await {
                    followed.insert(d);
                }
            }
        }
        let mut drives = followed.clone();
        drives.extend(self.shared_drives().await);
        for drive in &drives {
            let is_followed = followed.contains(drive);
            self.store.enable_drive_events(drive)?;
            // The first round for a drive: what happened before is old for
            // follows. A mention or an assignment since the drive was shared
            // (its events are logged from then, see `drive_events`) still
            // counts; anything before that is old for every kind, since a
            // drive may have been logged long before (an installation).
            let old_until = if self.store.event_checkpoint(drive, CONSUMER) == 0 {
                self.store
                    .ack_events(drive, CONSUMER, self.shared_since(drive) - 1)?;
                self.store.last_event_seq(drive)
            } else {
                0
            };
            loop {
                let from = self.store.event_checkpoint(drive, CONSUMER);
                let batch = self.store.drive_events(drive, from, 200);
                let Some(last) = batch.last().map(|e| e.seq) else {
                    break;
                };
                for event in &batch {
                    let followed = is_followed && event.seq > old_until;
                    self.handle_event(event, &follows, &mut by_agent, followed)
                        .await?;
                }
                self.store.ack_events(drive, CONSUMER, last)?;
                if batch.len() < 200 {
                    break;
                }
            }
        }

        self.queue_announcements(now, &by_agent).await?;
        self.deliver_due(now, &by_agent).await
    }

    async fn handle_event(
        &self,
        event: &DriveEvent,
        follows: &[FollowRow],
        owners: &mut HashMap<String, Owner>,
        followed: bool,
    ) -> AtomicResult<()> {
        if event.destroyed
            || event
                .classes
                .iter()
                .any(|c| QUIET_CLASSES.contains(&c.as_str()))
        {
            return Ok(());
        }
        if event.props.contains(ASSIGNEES) {
            self.handle_assignment(event, owners).await?;
        }
        if event.classes.iter().any(|c| c == urls::CHAT_LOG) {
            self.handle_mentions(event, owners).await?;
        }
        if event.resource_nodes && event.classes.iter().any(|c| c == urls::DOCUMENT_V2) {
            self.handle_doc_mentions(event, owners).await?;
        }
        // A drive watched only for assignments (shared, nothing followed in
        // it) costs one event row per commit and this check: every other
        // event stops here, before the parent walk and resource reads below.
        if !followed {
            return Ok(());
        }
        let subject = pure(&event.subject);
        let ancestors = self
            .store
            .event_ancestors(event.parent.as_deref())
            .await
            .unwrap_or_default();
        // Nearest first: the resource itself, then its parents.
        let chain: Vec<&String> = std::iter::once(&subject).chain(ancestors.iter()).collect();
        let created = event.props.contains(urls::IS_A) || event.props.contains(urls::PARENT);

        // Per agent, the nearest follows: several at the same level can each
        // say what they are about ("meetings", "documents").
        let mut nearest: HashMap<&str, (usize, Vec<&FollowRow>)> = HashMap::new();
        for f in follows {
            if let Some(depth) = chain.iter().position(|c| **c == f.about) {
                let entry = nearest
                    .entry(f.agent.as_str())
                    .or_insert((depth, Vec::new()));
                if depth < entry.0 {
                    *entry = (depth, Vec::new());
                }
                if depth == entry.0 {
                    entry.1.push(f);
                }
            }
        }
        if nearest.is_empty() {
            return Ok(());
        }
        let Ok(resource) = self
            .store
            .get_resource(&Subject::from(subject.clone()))
            .await
        else {
            return Ok(());
        };
        let actor = match &event.signer {
            Some(signer) => Some(signer.clone()),
            None => last_signer(&self.store, &resource).await,
        };
        if let Some(a) = &actor {
            if self.is_node_identity(&self.agent_id(a), owners).await {
                return Ok(());
            }
        }

        for (agent, (depth, rows)) in nearest {
            if actor.as_deref() == Some(agent) {
                continue;
            }
            // Muted here silences the rest at this level and everything above.
            if rows.iter().any(|f| f.level == Level::Muted) {
                continue;
            }
            let matches = |f: &&FollowRow| -> Option<&'static str> {
                let kind = match (f.level, created) {
                    (Level::Muted, _) | (Level::Changes, true) => return None,
                    (_, true) => "created",
                    (Level::NewItems, false) => return None,
                    (Level::Everything | Level::Changes, false) => "changed",
                };
                // A follow on the thing itself is not about "new items" in it.
                if kind == "created" && depth == 0 {
                    return None;
                }
                if !f.classes.is_empty() && !event.classes.iter().any(|c| f.classes.contains(c)) {
                    return None;
                }
                if kind == "changed"
                    && !f.properties.is_empty()
                    && !event.props.iter().any(|p| f.properties.contains(p))
                {
                    return None;
                }
                Some(kind)
            };
            let Some(kind) = rows.iter().find_map(matches) else {
                continue;
            };
            let Some(owner) = owners.get(agent) else {
                continue;
            };
            if owner.prefs.muted_kinds.iter().any(|k| k == kind) {
                continue;
            }
            if !can_read(&self.store, &resource, agent).await {
                continue;
            }
            self.enqueue(Queued {
                agent: agent.to_string(),
                about: subject.clone(),
                kind: kind.into(),
                first_at: event.at_ms,
                last_at: event.at_ms,
                count: 1,
                actors: actor.clone().into_iter().collect(),
                props: event.props.clone(),
                source: None,
                action_required: false,
                title: None,
                body: None,
                item: None,
            })?;
        }
        Ok(())
    }

    /// Whether `actor` (an `agent_id`) is this node's own identity: the
    /// store's default agent, which signs imports, plugins and template
    /// setup on a hosted server. Nobody hears about what it does. A desktop
    /// node adopts the signed-in person as its default agent instead; they
    /// own an Inbox or a private drive (one only they can read and write),
    /// and their changes notify others like anyone's.
    async fn is_node_identity(&self, actor: &str, owners: &HashMap<String, Owner>) -> bool {
        let Ok(default) = self.store.get_default_agent() else {
            return false;
        };
        if self.agent_id(&default.subject.to_string()) != actor || owners.contains_key(actor) {
            return false;
        }
        let Ok(agent) = self
            .store
            .get_resource(&Subject::from(actor.to_string()))
            .await
        else {
            return true;
        };
        match text(&agent, urls::PRIVATE_DRIVE) {
            Some(drive) => !self.private_destination(&Subject::from(pure(&drive)), actor),
            None => true,
        }
    }

    /// How the notifier spells an agent, so the assignees of a row compare
    /// with Inbox owners.
    fn agent_id(&self, agent: &str) -> String {
        self.store
            .normalize_subject(&Subject::from(crate::agents::migrate_legacy_agent_subject(
                agent,
            )))
            .to_string()
    }

    /// The `seq` of the last commit in `drive`'s log that changed its rights
    /// (the one that shared it), or one past the log when none did: the drive
    /// was shared before its log reaches back.
    fn shared_since(&self, drive: &str) -> u64 {
        let mut since = None;
        let mut after = 0;
        loop {
            let batch = self.store.drive_events(drive, after, 1000);
            let Some(last) = batch.last().map(|e| e.seq) else {
                break;
            };
            for e in &batch {
                if pure(&e.subject) == pure(drive)
                    && (e.props.contains(urls::READ) || e.props.contains(urls::WRITE))
                {
                    since = Some(e.seq);
                }
            }
            after = last;
        }
        since.unwrap_or(after + 1)
    }

    /// Drives shared by more than one agent: someone there can give another a
    /// task or mention them. A drive only its owner uses has nobody to tell.
    /// Whether the one told has an Inbox is settled when they are told
    /// ([`Self::owner_for`]), since they may not have one yet.
    async fn shared_drives(&self) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        for drive in self.query_class(urls::DRIVE).await {
            let mut members = HashSet::new();
            for prop in [urls::READ, urls::WRITE] {
                for agent in subjects(&drive, prop) {
                    members.insert(self.agent_id(&agent));
                }
            }
            members.remove(&self.agent_id(urls::PUBLIC_AGENT));
            if members.len() > 1 {
                out.insert(pure(&drive.get_subject().to_string()));
            }
        }
        out
    }

    /// Tells every agent this event's commit added to `assignees`, other
    /// than the one who signed it. Not batched: being given a task is not an
    /// edit.
    async fn handle_assignment(
        &self,
        event: &DriveEvent,
        owners: &mut HashMap<String, Owner>,
    ) -> AtomicResult<()> {
        // Both lists come from the row's history at this commit, not from
        // what the notifier saw before: a row assigned before its drive was
        // watched, or edited again before this round, still compares right.
        let (Some((before, after)), Some(signer)) = (event.states(&self.store), &event.signer)
        else {
            return Ok(());
        };
        let actor = self.agent_id(signer);
        if self.is_node_identity(&actor, owners).await {
            return Ok(());
        }
        let assignees = |r: &Resource| -> Vec<String> {
            subjects(r, ASSIGNEES)
                .iter()
                .map(|a| self.agent_id(a))
                .collect()
        };
        let before = assignees(&before);
        let added: Vec<String> = assignees(&after)
            .into_iter()
            .filter(|a| !before.contains(a) && *a != actor)
            .collect();
        if added.is_empty() {
            return Ok(());
        }
        let subject = pure(&event.subject);
        let Ok(resource) = self
            .store
            .get_resource(&Subject::from(subject.clone()))
            .await
        else {
            return Ok(());
        };
        // A comment's task: the notification is about the comment. A
        // document item's task: about the document, naming the item.
        let comment = comment_of(&self.store, &resource).await;
        let doc_item = match comment {
            Some(_) => None,
            None => doc_item_of(&self.store, &resource, &subject).await,
        };
        let about = comment
            .as_ref()
            .map(|c| c.about.clone())
            .or_else(|| {
                doc_item
                    .as_ref()
                    .map(|d| pure(&d.document.get_subject().to_string()))
            })
            .unwrap_or_else(|| subject.clone());
        let mut readable = vec![resource];
        if let Some(c) = &comment {
            match self
                .store
                .get_resource(&Subject::from(c.about.clone()))
                .await
            {
                Ok(r) => readable.push(r),
                Err(_) => return Ok(()),
            }
        }
        if let Some(d) = &doc_item {
            readable.push(d.document.clone());
        }
        for agent in added {
            if doc_item.is_some() {
                self.drop_pending_mention(&agent, &about, &subject)?;
            }
            // Read rights first: only someone who can see the row (and what
            // a comment is on) gets an Inbox.
            let mut can = true;
            for r in &readable {
                can &= can_read(&self.store, r, &agent).await;
            }
            if !can {
                continue;
            }
            let Some(owner) = self.owner_for(&agent, owners).await else {
                continue;
            };
            if owner.prefs.muted_kinds.iter().any(|k| k == "assigned") {
                continue;
            }
            self.enqueue(Queued {
                agent,
                about: about.clone(),
                kind: "assigned".into(),
                first_at: event.at_ms,
                // Due on the next delivery, like an announcement.
                last_at: event.at_ms - self.quiet_ms,
                count: 1,
                actors: vec![actor.clone()],
                props: BTreeSet::new(),
                // A comment's entry id, or a document item's task.
                source: comment
                    .as_ref()
                    .map(|c| c.entry.clone())
                    .or_else(|| doc_item.as_ref().map(|_| subject.clone())),
                action_required: false,
                title: None,
                body: comment
                    .as_ref()
                    .map(|c| c.text.clone())
                    .or_else(|| doc_item.as_ref().map(|d| d.text.clone())),
                item: doc_item.as_ref().map(|_| task_key(&subject)),
            })?;
        }
        Ok(())
    }

    /// Drops the queued `mention` of `agent` about `about` that waits for
    /// `task` (see [`Queued::item`]): its `assigned` tells them instead.
    fn drop_pending_mention(&self, agent: &str, about: &str, task: &str) -> AtomicResult<()> {
        let key = Self::queue_key(agent, about, "mention");
        if let Some(bytes) = self.store.kv.get(Tree::PluginMeta, &key)? {
            let pending = serde_json::from_slice::<Queued>(&bytes)
                .is_ok_and(|q| q.item.is_some_and(|i| i == task_key(task)));
            if pending {
                self.store.kv.remove(Tree::PluginMeta, &key)?;
            }
        }
        Ok(())
    }

    /// Tells every agent that an entry this commit added or edited newly
    /// mentions, other than its author. Not batched, like an assignment.
    async fn handle_mentions(
        &self,
        event: &DriveEvent,
        owners: &mut HashMap<String, Owner>,
    ) -> AtomicResult<()> {
        let (Some((before, after)), Some(signer)) = (event.states(&self.store), &event.signer)
        else {
            return Ok(());
        };
        let actor = self.agent_id(signer);
        if self.is_node_identity(&actor, owners).await {
            return Ok(());
        }
        let (Ok(before_doc), Ok(after_doc)) = (before.build_state_doc(), after.build_state_doc())
        else {
            return Ok(());
        };
        let changes = crate::chat_log::diff_entries(&before_doc.entries(), &after_doc.entries());
        let mentioned = |entry: &Option<loro::LoroValue>| -> Vec<String> {
            entry
                .as_ref()
                .and_then(crate::chat_log::entry_text)
                .map(|t| mentioned_ids(t).iter().map(|a| self.agent_id(a)).collect())
                .unwrap_or_default()
        };
        let page = pure(&event.subject);
        // A comment is about the commented resource; a chat message about its chat.
        let about = text(&after, urls::ABOUT)
            .or_else(|| text(&after, urls::PARENT))
            .map(|s| pure(&s))
            .unwrap_or_else(|| page.clone());
        let mut readable: Vec<Resource> = Vec::new();
        for s in BTreeSet::from([page.clone(), about.clone()]) {
            match self.store.get_resource(&Subject::from(s)).await {
                Ok(r) => readable.push(r),
                Err(_) => return Ok(()),
            }
        }
        for change in changes {
            let Some(message) = change.after.as_ref().and_then(crate::chat_log::entry_text) else {
                continue;
            };
            let already = mentioned(&change.before);
            // An entry sent as an assignment (`/assign @Anna` in the
            // composer) points at its task in the same commit, and the task
            // was saved first: its assignees hear about it as `assigned`,
            // not a second time as a mention.
            let assigned = match change.after.as_ref().and_then(crate::chat_log::entry_task) {
                Some(task) => self.assignees_of(task).await,
                None => Vec::new(),
            };
            let mut told = HashSet::new();
            for agent in mentioned(&change.after) {
                if agent == actor
                    || already.contains(&agent)
                    || assigned.contains(&agent)
                    || !told.insert(agent.clone())
                {
                    continue;
                }
                let mut can = true;
                for r in &readable {
                    can &= can_read(&self.store, r, &agent).await;
                }
                if !can {
                    continue;
                }
                let Some(owner) = self.owner_for(&agent, owners).await else {
                    continue;
                };
                if owner.prefs.muted_kinds.iter().any(|k| k == "mention") {
                    continue;
                }
                self.enqueue(Queued {
                    agent,
                    about: about.clone(),
                    kind: "mention".into(),
                    first_at: event.at_ms,
                    // Due on the next delivery, like an assignment.
                    last_at: event.at_ms - self.quiet_ms,
                    count: 1,
                    actors: vec![actor.clone()],
                    props: BTreeSet::new(),
                    source: Some(format!("{page}#{}", change.key)),
                    action_required: false,
                    title: None,
                    body: Some(plain_text(message)),
                    item: None,
                })?;
            }
        }
        Ok(())
    }

    /// Tells every agent a document commit adds a mention of (an `@` person
    /// in the body), other than its author. Like a comment mention, the body
    /// right before and right after the commit is compared: someone is told
    /// when they are mentioned more often than before, so moving or editing
    /// around a mention tells nobody again.
    ///
    /// Cost: this loads the document's Loro snapshot, forks it twice and
    /// walks both bodies, which for a long document is real work on a busy
    /// node (node1 runs the notifier for every shared drive). Only commits
    /// that wrote an `@` resource node pay it (`DriveEvent::resource_nodes`,
    /// read from the commit's own ops), not every keystroke.
    async fn handle_doc_mentions(
        &self,
        event: &DriveEvent,
        owners: &mut HashMap<String, Owner>,
    ) -> AtomicResult<()> {
        let (Some((before, after)), Some(signer)) = (event.states(&self.store), &event.signer)
        else {
            return Ok(());
        };
        let actor = self.agent_id(signer);
        if self.is_node_identity(&actor, owners).await {
            return Ok(());
        }
        let (before_root, after_root) = (body_of(&before), body_of(&after));
        // The lines each agent was mentioned on before the commit.
        let mut old: HashMap<String, Vec<&serde_json::Value>> = HashMap::new();
        for m in crate::document_text::resource_mentions(&before_root) {
            old.entry(self.agent_id(&m.subject))
                .or_default()
                .push(m.line);
        }
        let mut by_agent: Vec<(String, Vec<_>)> = Vec::new();
        for m in crate::document_text::resource_mentions(&after_root) {
            let agent = self.agent_id(&m.subject);
            match by_agent.iter_mut().find(|(a, _)| *a == agent) {
                Some((_, list)) => list.push(m),
                None => by_agent.push((agent, vec![m])),
            }
        }
        let document = pure(&event.subject);
        let Ok(resource) = self
            .store
            .get_resource(&Subject::from(document.clone()))
            .await
        else {
            return Ok(());
        };
        for (agent, mentions) in by_agent {
            // Per mention, like comments: told when the commit added a
            // mention of them anywhere, not when it moved or edited one.
            let mut was = old.remove(&agent).unwrap_or_default();
            if agent == actor || mentions.len() <= was.len() {
                continue;
            }
            // Only people: an `@` document or row tells nobody.
            if !self.is_agent(&agent).await {
                continue;
            }
            // The new one: the first on a line they were not on before.
            let Some(mention) = mentions
                .iter()
                .find(|m| match was.iter().position(|l| *l == m.line) {
                    Some(i) => {
                        was.swap_remove(i);
                        false
                    }
                    None => true,
                })
                .or(mentions.last())
            else {
                continue;
            };
            // On an assigned item (`/assign` on the line the mention is in):
            // its assignees hear it once, as `assigned`. The editor saves
            // the document before the task, so the mention in an item this
            // commit gave a task that is not stored yet waits for the task
            // ([`Queued::item`]), which drops it for the assignees only.
            let mut pending = None;
            if let Some(task) = &mention.task {
                let stored = self
                    .store
                    .get_resource(&Subject::from(task.clone()))
                    .await
                    .is_ok();
                if stored {
                    if self.assignees_of(task).await.contains(&agent) {
                        continue;
                    }
                } else {
                    let want = task_key(task);
                    let had = crate::document_text::task_item_text(&before_root, &|t| {
                        task_key(t) == want
                    });
                    if had.is_none() {
                        pending = Some(want);
                    }
                }
            }
            if !can_read(&self.store, &resource, &agent).await {
                continue;
            }
            let Some(owner) = self.owner_for(&agent, owners).await else {
                continue;
            };
            if owner.prefs.muted_kinds.iter().any(|k| k == "mention") {
                continue;
            }
            // The line around the mention, with each `@` as its name.
            let (someone, item) = unnamed(&owner.prefs.language);
            let mut labels = HashMap::new();
            for m in crate::document_text::resource_mentions(mention.line) {
                if let std::collections::hash_map::Entry::Vacant(slot) = labels.entry(m.subject) {
                    let name = self.label(slot.key()).await;
                    // An `@` can also name a page.
                    let fallback = match identifier_kind(slot.key()) {
                        Some(DidKind::Agent) => someone,
                        _ => item,
                    };
                    slot.insert(name.unwrap_or_else(|| fallback.into()));
                }
            }
            let line = crate::document_text::line_text(
                mention.line,
                &|s| labels.get(s).cloned().unwrap_or_default(),
                280,
            );
            self.enqueue(Queued {
                agent,
                about: document.clone(),
                kind: "mention".into(),
                first_at: event.at_ms,
                // Due on the next delivery, like a comment mention, or once
                // the task had time to arrive.
                last_at: event.at_ms - self.quiet_ms
                    + if pending.is_some() {
                        PENDING_TASK_MS
                    } else {
                        0
                    },
                count: 1,
                actors: vec![actor.clone()],
                props: BTreeSet::new(),
                // No locator for a line of a document: it opens the document.
                source: None,
                action_required: false,
                title: None,
                body: Some(line),
                item: pending,
            })?;
        }
        Ok(())
    }

    /// Whether `agent` (as [`Self::agent_id`] spells it) is an Agent: an
    /// agent DID, or a stored resource of class Agent (an older URL agent).
    async fn is_agent(&self, agent: &str) -> bool {
        if crate::identifiers::is_agent_id(agent) {
            return true;
        }
        match self
            .store
            .get_resource(&Subject::from(agent.to_string()))
            .await
        {
            Ok(r) => classes_of(&r).iter().any(|c| c == urls::AGENT),
            Err(_) => false,
        }
    }

    /// The assignees of task resource `task`, spelled as [`Self::agent_id`]
    /// does; none when it is not stored here.
    async fn assignees_of(&self, task: &str) -> Vec<String> {
        match self
            .store
            .get_resource(&Subject::from(task.to_string()))
            .await
        {
            Ok(r) => subjects(&r, ASSIGNEES)
                .iter()
                .map(|a| self.agent_id(a))
                .collect(),
            Err(_) => Vec::new(),
        }
    }

    /// The Inbox owner `agent` is, giving them an Inbox in their private drive
    /// (`personalDrive`) when this server holds that drive and they have none
    /// yet: the client only makes one when it first records a notification,
    /// and being mentioned or given a task should not wait for that.
    /// An Inbox elsewhere is only used for someone without a private drive here.
    async fn owner_for(&self, agent: &str, owners: &mut HashMap<String, Owner>) -> Option<Owner> {
        if let Some(owner) = owners.get(agent).filter(|o| o.drive.is_private()) {
            return Some(owner.clone());
        }
        let known = owners.get(agent).cloned();
        let Some(owner) = self.private_owner(agent).await else {
            return known;
        };
        // The same one, with what they asked for.
        if let Some(known) = known.filter(|k| k.inbox == owner.inbox) {
            return Some(known);
        }
        owners.insert(agent.to_string(), owner.clone());
        Some(owner)
    }

    async fn private_owner(&self, agent: &str) -> Option<Owner> {
        let resource = self
            .store
            .get_resource(&Subject::from(agent.to_string()))
            .await
            .ok()?;
        let drive = pure(&text(&resource, urls::PRIVATE_DRIVE)?);
        let shallow = self
            .store
            .get_resource_shallow(&Subject::from(drive.clone()))
            .ok()?;
        let writers = subjects(&shallow, urls::WRITE);
        let [writer] = writers.as_slice() else {
            return None;
        };
        if self.agent_id(writer) != agent
            || !self.private_destination(&Subject::from(drive.clone()), agent)
        {
            return None;
        }
        let inbox = ensure_inbox(&self.store, &drive).await.ok()?;
        let inbox = self.store.get_resource(&Subject::from(inbox)).await.ok()?;
        if self.owner_of(&inbox).await.as_deref() != Some(agent) {
            return None;
        }
        Some(self.owner_from(&inbox, agent.to_string()).await)
    }

    fn queue_key(agent: &str, about: &str, kind: &str) -> Vec<u8> {
        format!("{QUEUE_PREFIX}{agent}\u{1f}{about}\u{1f}{kind}").into_bytes()
    }

    fn enqueue(&self, item: Queued) -> AtomicResult<()> {
        let key = Self::queue_key(&item.agent, &item.about, &item.kind);
        let merged = match self.store.kv.get(Tree::PluginMeta, &key)? {
            Some(bytes) => match serde_json::from_slice::<Queued>(&bytes) {
                Ok(mut q) => {
                    q.last_at = q.last_at.max(item.last_at);
                    q.first_at = q.first_at.min(item.first_at);
                    q.count += item.count;
                    for a in item.actors {
                        q.actors.retain(|x| x != &a);
                        q.actors.push(a);
                    }
                    q.props.extend(item.props);
                    // A mention waits for a task only while every part of
                    // it does; an `assigned` stays about a document item.
                    if q.kind == "mention" && q.item != item.item {
                        q.item = None;
                    }
                    // The latest message, for a mention.
                    if item.body.is_some() {
                        q.body = item.body;
                    }
                    q
                }
                Err(_) => item,
            },
            None => item,
        };
        self.store
            .kv
            .insert(Tree::PluginMeta, &key, &serde_json::to_vec(&merged)?)?;
        Ok(())
    }

    /// Announcements not yet delivered: each recipient that can read it and
    /// what it is about is told once.
    async fn queue_announcements(
        &self,
        now: i64,
        owners: &HashMap<String, Owner>,
    ) -> AtomicResult<()> {
        for a in self.query_class(ANNOUNCEMENT).await {
            let subject = pure(&a.get_subject().to_string());
            let sent_key = format!("{SENT_PREFIX}{subject}").into_bytes();
            if self.store.kv.get(Tree::PluginMeta, &sent_key)?.is_some() {
                continue;
            }
            let actor = last_signer(&self.store, &a).await;
            let about = text(&a, urls::ABOUT).map(|s| pure(&s));
            let about_resource = match &about {
                Some(s) => self
                    .store
                    .get_resource(&Subject::from(s.clone()))
                    .await
                    .ok(),
                None => None,
            };
            // Only someone who may write where the announcement is, may send it.
            if let Some(actor) = &actor {
                let ok = hierarchy::check_write(
                    &self.store,
                    &a,
                    &ForAgent::AgentSubject(Subject::from(actor.clone())),
                )
                .await
                .is_ok();
                if !ok {
                    self.store
                        .kv
                        .insert(Tree::PluginMeta, &sent_key, b"refused")?;
                    continue;
                }
            }
            let action_required = a
                .get(ACTION_REQUIRED)
                .ok()
                .and_then(|v| v.to_bool().ok())
                .unwrap_or(false);
            for agent in subjects(&a, RECIPIENTS) {
                if actor.as_deref() == Some(agent.as_str()) || !owners.contains_key(&agent) {
                    continue;
                }
                if owners[&agent]
                    .prefs
                    .muted_kinds
                    .iter()
                    .any(|k| k == "announcement")
                {
                    continue;
                }
                if !can_read(&self.store, &a, &agent).await {
                    continue;
                }
                if let Some(r) = &about_resource {
                    if !can_read(&self.store, r, &agent).await {
                        continue;
                    }
                }
                let item = Queued {
                    agent: agent.clone(),
                    about: about.clone().unwrap_or_else(|| subject.clone()),
                    kind: "announcement".into(),
                    first_at: now,
                    // Announcements are not batched: due right away.
                    last_at: now - self.quiet_ms,
                    count: 1,
                    actors: actor.clone().into_iter().collect(),
                    props: BTreeSet::new(),
                    source: Some(subject.clone()),
                    action_required,
                    title: text(&a, urls::NAME),
                    body: text(&a, urls::DESCRIPTION),
                    item: None,
                };
                // One per announcement, never merged with another.
                let key = format!("{QUEUE_PREFIX}{agent}\u{1f}{subject}\u{1f}announcement");
                self.store.kv.insert(
                    Tree::PluginMeta,
                    key.as_bytes(),
                    &serde_json::to_vec(&item)?,
                )?;
            }
            self.store.kv.insert(Tree::PluginMeta, &sent_key, b"1")?;
        }
        Ok(())
    }

    async fn deliver_due(
        &self,
        now: i64,
        owners: &HashMap<String, Owner>,
    ) -> AtomicResult<Vec<Delivery>> {
        let mut due = Vec::new();
        for row in self
            .store
            .kv
            .scan_prefix(Tree::PluginMeta, QUEUE_PREFIX.as_bytes())
        {
            let (key, val) = row?;
            let Ok(q) = serde_json::from_slice::<Queued>(&val) else {
                self.store.kv.remove(Tree::PluginMeta, &key)?;
                continue;
            };
            if now - q.last_at >= self.quiet_ms || now - q.first_at >= self.max_wait_ms {
                due.push((key, q));
            }
        }
        let mut out = Vec::new();
        for (key, q) in due {
            self.store.kv.remove(Tree::PluginMeta, &key)?;
            let Some(owner) = owners.get(&q.agent) else {
                continue;
            };
            if let Some(d) = self.write_notification(owner, &q, now).await? {
                out.push(d);
            }
        }
        out.extend(self.digests(now, owners).await?);
        Ok(out)
    }

    /// The name of `subject`, None when this store does not know it.
    async fn label(&self, subject: &str) -> Option<String> {
        let r = self
            .store
            .get_resource(&Subject::from(subject.to_string()))
            .await
            .ok()?;
        name_of(&r)
    }

    async fn texts(&self, owner: &Owner, q: &Queued) -> (String, String) {
        let nl = owner.prefs.language.starts_with("nl");
        let (someone, item) = unnamed(&owner.prefs.language);
        let mut names = Vec::new();
        for a in q.actors.iter().rev().take(2) {
            names.push(self.label(a).await.unwrap_or_else(|| someone.into()));
        }
        let who = match names.len() {
            0 => String::new(),
            1 => names[0].clone(),
            _ => format!(
                "{} {} {}",
                names[0],
                if nl { "en" } else { "and" },
                names[1]
            ),
        };
        let what = self.label(&q.about).await.unwrap_or_else(|| item.into());
        let title = match q.kind.as_str() {
            "announcement" => {
                let t = q.title.clone().unwrap_or_else(|| what.clone());
                if q.action_required {
                    format!("{}: {t}", if nl { "Actie nodig" } else { "Action needed" })
                } else {
                    t
                }
            }
            "mention" if nl => format!("Genoemd in {what}"),
            "mention" => format!("Mentioned in {what}"),
            // A document item: who, and in which document.
            "assigned" if q.item.is_some() => match (who.is_empty(), nl) {
                (false, true) => format!("{who} heeft je iets toegewezen in {what}"),
                (false, false) => format!("{who} assigned you something in {what}"),
                (true, true) => format!("Aan jou toegewezen in {what}"),
                (true, false) => format!("Assigned to you in {what}"),
            },
            "assigned" if nl && q.source.is_some() => {
                format!("Aan jou toegewezen: opmerking bij {what}")
            }
            "assigned" if q.source.is_some() => format!("Assigned to you: comment on {what}"),
            "assigned" if nl => format!("Aan jou toegewezen: {what}"),
            "assigned" => format!("Assigned to you: {what}"),
            "created" if nl => format!("Nieuw: {what}"),
            "created" => format!("New: {what}"),
            _ if nl => format!("Gewijzigd: {what}"),
            _ => format!("Changed: {what}"),
        };
        let body = match q.kind.as_str() {
            "announcement" => {
                let mut b = q.body.clone().unwrap_or_default();
                if !who.is_empty() {
                    let by = if nl { "Van" } else { "From" };
                    b = if b.is_empty() {
                        format!("{by} {who}")
                    } else {
                        format!("{b}\n\n{by} {who}")
                    };
                }
                b
            }
            "mention" => {
                let message = q.body.clone().unwrap_or_default();
                if who.is_empty() {
                    message
                } else {
                    format!("{who}: {message}")
                }
            }
            // A document item: what it says.
            "assigned" if q.item.is_some() => q.body.clone().unwrap_or_default(),
            // A comment: who assigned it and what it says, like a mention.
            "assigned" if q.source.is_some() => {
                let message = q.body.clone().unwrap_or_default();
                if who.is_empty() {
                    message
                } else {
                    format!("{who}: {message}")
                }
            }
            "assigned" => {
                if who.is_empty() {
                    String::new()
                } else if nl {
                    format!("Door {who}")
                } else {
                    format!("By {who}")
                }
            }
            "created" => {
                if who.is_empty() {
                    String::new()
                } else if nl {
                    format!("Toegevoegd door {who}")
                } else {
                    format!("Added by {who}")
                }
            }
            _ => {
                let mut labels = Vec::new();
                for p in &q.props {
                    if [urls::LAST_COMMIT, urls::LORO_UPDATE].contains(&p.as_str()) {
                        continue;
                    }
                    labels.extend(self.label(p).await);
                }
                let changes = if q.count == 1 {
                    if nl {
                        "1 wijziging".to_string()
                    } else {
                        "1 change".to_string()
                    }
                } else if nl {
                    format!("{} wijzigingen", q.count)
                } else {
                    format!("{} changes", q.count)
                };
                let mut b = if who.is_empty() {
                    changes
                } else if nl {
                    format!("{changes} door {who}")
                } else {
                    format!("{changes} by {who}")
                };
                if !labels.is_empty() {
                    b.push_str(&format!(" ({})", labels.join(", ")));
                }
                b
            }
        };
        (title, body)
    }

    /// The unread Notification in this Inbox about the same thing and kind.
    async fn unread_for(&self, inbox: &str, about: &str, kind: &str) -> Option<Resource> {
        let members = self
            .store
            .query(&Query::new_prop_val(urls::PARENT, inbox))
            .await
            .ok()?;
        for s in members.subjects {
            let Ok(n) = self.store.get_resource(&s).await else {
                continue;
            };
            if classes_of(&n).iter().any(|c| c == NOTIFICATION)
                && n.get(READ_AT).is_err()
                && text(&n, urls::ABOUT).map(|a| pure(&a)).as_deref() == Some(about)
                && text(&n, NOTIFICATION_KIND).as_deref() == Some(kind)
            {
                return Some(n);
            }
        }
        None
    }

    async fn write_notification(
        &self,
        owner: &Owner,
        q: &Queued,
        now: i64,
    ) -> AtomicResult<Option<Delivery>> {
        // Rights can change while it waits.
        if let Ok(r) = self
            .store
            .get_resource(&Subject::from(q.about.clone()))
            .await
        {
            if !can_read(&self.store, &r, &owner.agent).await {
                return Ok(None);
            }
        }
        let existing = if q.kind == "announcement" {
            None
        } else {
            self.unread_for(&owner.inbox, &q.about, &q.kind).await
        };
        let mut q = q.clone();
        if let Some(n) = &existing {
            let before = n
                .get(NOTIFICATION_COUNT)
                .ok()
                .and_then(|v| v.to_int().ok())
                .unwrap_or(1);
            q.count += before;
            q.props.extend(subjects(n, CHANGED_PROPERTIES));
            let mut actors = vec![];
            if let Some(a) = text(n, ACTOR) {
                actors.push(a);
            }
            for a in &q.actors {
                if !actors.contains(a) {
                    actors.push(a.clone());
                }
            }
            q.actors = actors;
        }
        let (title, body) = self.texts(owner, &q).await;
        let mut props: Vec<(&str, Value)> = vec![
            (urls::DESCRIPTION, Value::String(body.clone())),
            (urls::ABOUT, Value::AtomicUrl(q.about.clone().into())),
            (NOTIFICATION_KIND, Value::String(q.kind.clone())),
            (OCCURRED_AT, Value::Timestamp(q.last_at.max(q.first_at))),
            (NOTIFICATION_COUNT, Value::Integer(q.count)),
        ];
        if let Some(a) = q.actors.last() {
            props.push((ACTOR, Value::AtomicUrl(a.clone().into())));
        }
        if q.action_required {
            props.push((ACTION_REQUIRED, Value::Boolean(true)));
        }
        let changed: Vec<String> = q
            .props
            .iter()
            .filter(|p| ![urls::LAST_COMMIT, urls::LORO_UPDATE].contains(&p.as_str()))
            .cloned()
            .collect();
        if !changed.is_empty() {
            props.push((
                CHANGED_PROPERTIES,
                Value::ResourceArray(changed.iter().map(|p| p.clone().into()).collect()),
            ));
        }
        let inbox = Subject::from(owner.inbox.clone());
        if !self.private_destination(&inbox, &owner.agent)
            || existing
                .as_ref()
                .is_some_and(|n| !self.private_destination(n.get_subject(), &owner.agent))
        {
            return Ok(None);
        }
        let subject = match existing {
            Some(mut n) => {
                n.set_unsafe(urls::NAME.into(), Value::String(title.clone()))?;
                for (p, v) in props {
                    n.set_unsafe(p.into(), v)?;
                }
                n.save_locally(&self.store).await?;
                n.get_subject().to_string()
            }
            None => {
                let source = q
                    .source
                    .clone()
                    .unwrap_or_else(|| format!("{}#{}-{}", q.about, q.kind, q.first_at));
                props.push((NOTIFICATION_SOURCE, Value::AtomicUrl(source.into())));
                self.store
                    .create_resource(NOTIFICATION, &owner.inbox, &title, Some(props))
                    .await?
            }
        };

        let email = match owner.prefs.email_frequency {
            Frequency::Instant => owner.prefs.email.clone(),
            Frequency::Daily => {
                let key = format!("{DIGEST_PREFIX}{}\u{1f}{subject}", owner.agent);
                self.store
                    .kv
                    .insert(Tree::PluginMeta, key.as_bytes(), b"1")?;
                None
            }
            Frequency::Off => None,
        };
        let _ = now;
        Ok(Some(Delivery {
            agent: owner.agent.clone(),
            notification: subject,
            kind: q.kind.clone(),
            title,
            body,
            about: q.about.clone(),
            action_required: q.action_required,
            count: q.count,
            push_endpoints: owner.prefs.push_endpoints.clone(),
            email,
            language: owner.prefs.language.clone(),
        }))
    }

    /// Once a day after [`Self::digest_hour_utc`]: one mail per person with
    /// daily mail, listing what is still unread.
    async fn digests(
        &self,
        now: i64,
        owners: &HashMap<String, Owner>,
    ) -> AtomicResult<Vec<Delivery>> {
        let day = now / 86_400_000;
        let hour = ((now % 86_400_000) / 3_600_000) as u32;
        let last_day: i64 = self
            .store
            .kv
            .get(Tree::PluginMeta, DIGEST_DAY_KEY.as_bytes())?
            .and_then(|b| String::from_utf8(b).ok()?.parse().ok())
            .unwrap_or(-1);
        if hour < self.digest_hour_utc || last_day >= day {
            return Ok(Vec::new());
        }
        self.store.kv.insert(
            Tree::PluginMeta,
            DIGEST_DAY_KEY.as_bytes(),
            day.to_string().as_bytes(),
        )?;

        let mut per_agent: HashMap<String, Vec<String>> = HashMap::new();
        let mut keys = Vec::new();
        for row in self
            .store
            .kv
            .scan_prefix(Tree::PluginMeta, DIGEST_PREFIX.as_bytes())
        {
            let (key, _) = row?;
            let rest = String::from_utf8_lossy(&key[DIGEST_PREFIX.len()..]).to_string();
            if let Some((agent, n)) = rest.split_once('\u{1f}') {
                per_agent.entry(agent.into()).or_default().push(n.into());
            }
            keys.push(key);
        }
        for key in keys {
            self.store.kv.remove(Tree::PluginMeta, &key)?;
        }
        let mut out = Vec::new();
        for (agent, notifications) in per_agent {
            let Some(owner) = owners.get(&agent) else {
                continue;
            };
            let Some(email) = owner.prefs.email.clone() else {
                continue;
            };
            let mut lines = Vec::new();
            let mut seen = HashSet::new();
            for n in notifications {
                let Ok(r) = self.store.get_resource(&Subject::from(n.clone())).await else {
                    continue;
                };
                if r.get(READ_AT).is_ok()
                    || !seen.insert(n)
                    || text(&r, urls::PARENT).map(|p| pure(&p)).as_deref()
                        != Some(owner.inbox.as_str())
                    || !self.private_destination(r.get_subject(), &owner.agent)
                {
                    continue;
                }
                // One stored before ids were kept out of these texts.
                let (someone, item) = unnamed(&owner.prefs.language);
                let actor = text(&r, ACTOR).unwrap_or_default();
                let name = self.label(&actor).await;
                let actor = (actor.as_str(), name.as_deref().unwrap_or(someone));
                lines.push(format!(
                    "- {}{}",
                    without_ids(
                        &name_of(&r).unwrap_or_else(|| item.into()),
                        actor,
                        someone,
                        Some(item)
                    ),
                    text(&r, urls::DESCRIPTION)
                        .map(|d| format!(": {}", without_ids(&d, actor, someone, None)))
                        .unwrap_or_default()
                ));
            }
            if lines.is_empty() {
                continue;
            }
            let nl = owner.prefs.language.starts_with("nl");
            out.push(Delivery {
                agent: agent.clone(),
                notification: String::new(),
                kind: "digest".into(),
                title: if nl {
                    format!("{} nieuwe meldingen", lines.len())
                } else {
                    format!("{} new notifications", lines.len())
                },
                body: lines.join("\n"),
                about: owner.inbox.clone(),
                action_required: false,
                count: lines.len() as i64,
                push_endpoints: Vec::new(),
                email: Some(email),
                language: owner.prefs.language.clone(),
            });
        }
        Ok(out)
    }
}

/// The Inbox of the private drive `drive`, created when missing (as the web
/// app's `getOrCreateInbox` does), for tests and for clients that call in.
///
/// An Inbox that the drive names counts, also when it is not here: a device that
/// was offline sends the drive before what is in it.
pub async fn ensure_inbox(store: &Db, drive: &str) -> AtomicResult<String> {
    let named = store.get_resource(&Subject::from(drive)).await?;
    if let Some(inbox) = subjects(&named, INBOX).into_iter().next() {
        return Ok(inbox);
    }
    let (inbox, _) = crate::standard_slots::get_or_create_location(
        store,
        drive,
        INBOX,
        &crate::standard_slots::INBOX,
    )
    .await?;
    Ok(inbox)
}

#[cfg(test)]
mod tests;
