//! The Inbox of the person's private drive: the `Notification`s the web app
//! records there (`browser/data-browser/src/helpers/notifications/inbox.ts`),
//! read from the local store only, and marked read the way the web app does
//! (a `readAt` timestamp on the Notification).
//!
//! The private drive points to its Inbox with `notifications:inbox`; every
//! Notification is a child of that Inbox. Two devices can record the same
//! event, so a list shows one item per `notificationSource` (read when any
//! copy is), as the web app's list does.
//!
//! This device records too, what it finds itself: [`record`].

use super::{
    blocked::BlockList,
    create,
    rows::{agent_picture, row_resource},
    shares::ACCESS_GRANTED,
    LocalWritePusher,
};
use crate::{
    errors::AtomicResult,
    identifiers::{canonicalize_scheme, identifier_body},
    notify::{plain_text, strings, MUTED_KINDS, NOTIFY_LANGUAGE},
    runtime::AtomicNode,
    storelike::Query,
    urls, Db, Storelike, Subject, Value,
};
use regex::{Captures, Regex};
use serde_json::{json, Value as Json};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

/// `notifications:inbox`: on the private drive, the Inbox.
pub const INBOX: &str = "https://atomicdata.dev/properties/inbox";
/// The class of a Notification.
pub const NOTIFICATION: &str = "https://atomicdata.dev/classes/Notification";
/// The resource that caused the Notification (a Message).
pub const NOTIFICATION_SOURCE: &str = "https://atomicdata.dev/properties/notificationSource";
/// `chat`, `comment`, `reply`, [`ACCESS_GRANTED`] or one of [`crate::notify`].
pub const NOTIFICATION_KIND: &str = "https://atomicdata.dev/properties/notificationKind";
/// The agent who did the thing.
pub const ACTOR: &str = "https://atomicdata.dev/properties/actor";
/// When it happened (ms).
pub const OCCURRED_AT: &str = "https://atomicdata.dev/properties/occurredAt";
/// When the recipient read it (ms); absent while unread.
pub const READ_AT: &str = "https://atomicdata.dev/properties/readAt";

struct Item {
    subject: String,
    json: Json,
    read: bool,
    occurred_at: i64,
}

fn text(resource: &crate::Resource, property: &str) -> String {
    resource
        .get(property)
        .map(|v| v.to_string())
        .unwrap_or_default()
}

/// An Atomic identifier in running text. A `:` or `.` after it is punctuation,
/// not part of the id. Only agent ids may be short: the others need the length
/// of a real id, so a word after `atomic:` stays. The web app's twin is
/// `browser/data-browser/src/helpers/notifications/withoutIds.ts`.
static ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:atomic|did:ad):(?:(agent:)[A-Za-z0-9_+/-]+|(?:[a-z]+:)?[A-Za-z0-9_+/-]{20,})={0,2}(?:[?#][A-Za-z0-9_%&=:+/.-]*[A-Za-z0-9_=/-])?",
    )
    .unwrap()
});

/// What a notification in `language` calls a person and a thing without a
/// name.
pub(crate) fn unnamed(language: &str) -> (&'static str, &'static str) {
    if language.starts_with("nl") {
        ("Iemand", "een item")
    } else {
        ("Someone", "an item")
    }
}

/// `text` with the bare id of `actor` (subject, name) replaced by their name,
/// every other bare agent id by `someone`, and every other bare id by `item`
/// (kept when None). Ids inside a URL, a mention (`[@id="..."]`) or a Markdown
/// link are not shown, so they stay.
pub(crate) fn without_ids(
    text: &str,
    actor: (&str, &str),
    someone: &str,
    item: Option<&str>,
) -> String {
    ID.replace_all(text, |found: &Captures| {
        let id = &found[0];
        let before = &text[..found.get(0).unwrap().start()];
        if before.ends_with("](")
            || before.ends_with(|c: char| c.is_ascii_alphanumeric() || "_/\"".contains(c))
        {
            id
        } else if found.get(1).is_none() {
            item.unwrap_or(id)
        } else if identifier_body(id) == identifier_body(actor.0) {
            actor.1
        } else {
            someone
        }
        .to_string()
    })
    .into_owned()
}

/// The notifications of the person's Inbox, newest first, one per source, as
/// `[{subject, title, body, about, kind, actor, source, occurred_at, read,
/// comment?}]` (`title` is the Notification's `name`, `body` its
/// `description`, `about` what to open, "" when absent, `comment` the comment
/// on it to show, see [`comment_on`]). A bare id in a stored title or body, and
/// a mention, is shown as a name. What someone this person blocked did is left
/// out. Empty when there is no Inbox on this device.
pub async fn list_notifications(store: &Db, limit: usize) -> AtomicResult<Vec<Json>> {
    let mut list = inbox_items(store).await?;
    list.truncate(limit);
    for n in &mut list {
        let field = |name: &str| n[name].as_str().unwrap_or_default();
        if let Some(comment) = comment_on(store, field("about"), field("source")).await {
            n["comment"] = json!(comment);
        }
        // Its body is the name of the thing, which the title has too.
        if n["kind"] == ACCESS_GRANTED {
            n["body"] = json!("");
        }
    }
    Ok(list)
}

/// `source` when it is a comment on `about` (an entry of a `ChatLog` page about
/// it), and not a line of the chat `about` or the thing itself. In the spelling
/// the web page finds it by. The web app's `opensComments` decides the same.
pub(super) async fn comment_on(store: &Db, about: &str, source: &str) -> Option<String> {
    let (page, _) = source.split_once('#')?;
    let page = row_resource(store, &Subject::from(page)).await?;
    let on = text(&page, urls::ABOUT);
    (!on.is_empty() && source_id(&on) == source_id(about)).then(|| source_id(source))
}

/// `<page>#<key>` or a subject, in one spelling.
pub(super) fn source_id(source: &str) -> String {
    let id = |subject: &str| canonicalize_scheme(&Subject::from(subject).pure_id());
    match source.split_once('#') {
        Some((page, key)) => format!("{}#{key}", id(page)),
        None => id(source),
    }
}

/// All of [`list_notifications`], without `comment`.
pub(super) async fn inbox_items(store: &Db) -> AtomicResult<Vec<Json>> {
    let Some(inbox) = super::lists::private_drive_list_one(store, INBOX).await? else {
        return Ok(Vec::new());
    };
    let members = store
        .query(&Query::new_prop_val(urls::PARENT, &inbox))
        .await?;

    let language = row_resource(store, &Subject::from(inbox.as_str()))
        .await
        .map(|r| text(&r, NOTIFY_LANGUAGE))
        .unwrap_or_default();
    let (someone, item) = unnamed(&language);
    let blocked = BlockList::read(store).await;
    let mut by_source: HashMap<String, Item> = HashMap::new();
    for subject in &members.subjects {
        let Some(n) = row_resource(store, &Subject::from(subject.as_str())).await else {
            continue;
        };
        let is_notification = n
            .get(urls::IS_A)
            .ok()
            .and_then(|v| v.to_subjects(None).ok())
            .is_some_and(|classes| classes.iter().any(|c| c == NOTIFICATION));
        if !is_notification {
            continue;
        }
        let subject = subject.to_string();
        let source = {
            let s = text(&n, NOTIFICATION_SOURCE);
            if s.is_empty() {
                subject.clone()
            } else {
                s
            }
        };
        let occurred_at = n
            .get(OCCURRED_AT)
            .ok()
            .and_then(|v| v.to_int().ok())
            .unwrap_or(0);
        let read = n.get(READ_AT).is_ok();
        let actor = text(&n, ACTOR);
        if blocked.contains(&actor) {
            continue;
        }
        let actor_picture = if actor.is_empty() {
            None
        } else {
            agent_picture(store, &actor).await
        };
        let name = actor_picture
            .as_ref()
            .and_then(|p| p["name"].as_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(someone);
        let named = (actor.as_str(), name);
        let mut json = json!({
            "subject": subject,
            "title": without_ids(&text(&n, urls::NAME), named, someone, Some(item)),
            "body": without_ids(
                &plain_text(&text(&n, urls::DESCRIPTION)), named, someone, None),
            "about": text(&n, urls::ABOUT),
            "kind": text(&n, NOTIFICATION_KIND),
            "actor": actor,
            "source": source,
            "occurred_at": occurred_at,
            "read": read,
        });
        if let Some(p) = actor_picture {
            json["actor_picture"] = p;
        }
        let item = Item {
            json,
            subject,
            read,
            occurred_at,
        };
        // A read copy wins over an unread one; otherwise the newest.
        let source = source_id(&source);
        match by_source.get(&source) {
            Some(seen) if (seen.read, seen.occurred_at) >= (item.read, item.occurred_at) => {}
            _ => {
                by_source.insert(source, item);
            }
        }
    }

    let mut items: Vec<Item> = by_source.into_values().collect();
    items.sort_by(|a, b| {
        b.occurred_at
            .cmp(&a.occurred_at)
            .then_with(|| a.subject.cmp(&b.subject))
    });
    Ok(items.into_iter().map(|i| i.json).collect())
}

/// How many characters of a message a Notification keeps, as the web app does.
const BODY_MAX: usize = 140;

/// Something addressed to the person that this device found.
pub(super) struct Found {
    /// The comment or chat line (`<page>#<key>`).
    pub source: String,
    /// What it is a comment on, or the chat it is in.
    pub about: String,
    /// The name of `about`, "" when it has none.
    pub place: String,
    /// `mention`, `reply`, `comment` or [`ACCESS_GRANTED`].
    pub kind: &'static str,
    pub actor: String,
    /// "" when unknown.
    pub actor_name: String,
    pub text: String,
    pub at: i64,
}

/// Put what this device found in the person's Inbox, as the web app does while
/// it is open (`recordNotification` in `inbox.ts`): the same properties and,
/// above all, the same source. One that has a Notification already, by this
/// device or another, is left alone, and two devices that did not know of each
/// other are one item in every list (see the module docs). A kind the person
/// muted is left out. The Inbox is made when the private drive has none.
///
/// Gives the Notification of each source it wrote. Nothing is written while the
/// private drive, or the Inbox it names, is not on this device.
pub(super) async fn record(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    found: Vec<Found>,
) -> AtomicResult<HashMap<String, String>> {
    let mut written = HashMap::new();
    let store = node.db();
    let home = store.private_drive_subject()?;
    if found.is_empty() || !store.has_stored_resource(&Subject::from(home.as_str())) {
        return Ok(written);
    }
    let inbox = match super::lists::private_drive_list_one(store, INBOX).await? {
        Some(inbox) => inbox,
        None => {
            let slot = &crate::standard_slots::INBOX;
            super::location(node, pusher, &home, INBOX, slot).await?
        }
    };
    let Some(settings) = row_resource(store, &Subject::from(inbox.as_str())).await else {
        return Ok(written);
    };
    let muted = strings(&settings, MUTED_KINDS);
    let language = text(&settings, NOTIFY_LANGUAGE);
    let (someone, item) = unnamed(&language);
    let or = |name: &str, fallback: &str| match name.trim() {
        "" => fallback.to_string(),
        name => name.to_string(),
    };

    let mut there: HashSet<String> = sources(store, &inbox).await?;
    let agent = store.get_default_agent()?;
    for n in found {
        if muted.iter().any(|kind| kind == n.kind) || !there.insert(source_id(&n.source)) {
            continue;
        }
        let (who, place) = (or(&n.actor_name, someone), or(&n.place, item));
        let title = headline(n.kind, &who, &place, &language);
        let mut body = plain_text(&n.text);
        if body.chars().count() > BODY_MAX {
            body = body.chars().take(BODY_MAX).chain(['…']).collect();
        }
        let mut builder = create::child_builder(&inbox, NOTIFICATION);
        for (property, value) in [
            (urls::NAME, Value::String(title)),
            (urls::DESCRIPTION, Value::String(body)),
            (urls::ABOUT, Value::AtomicUrl(n.about.into())),
            (
                NOTIFICATION_SOURCE,
                Value::AtomicUrl(n.source.as_str().into()),
            ),
            (NOTIFICATION_KIND, Value::String(n.kind.into())),
            (ACTOR, Value::AtomicUrl(n.actor.into())),
            (OCCURRED_AT, Value::Timestamp(n.at)),
        ] {
            builder.set(property.into(), value);
        }
        // One that fails does not keep the others from being written and linked.
        match create::create_and_push(node, pusher, &agent, builder).await {
            Ok(subject) => {
                written.insert(n.source, subject);
            }
            Err(e) => tracing::warn!("[notifications] not recorded: {e}"),
        }
    }
    Ok(written)
}

/// The web app's `notificationHeadline`. Its list writes its own from the
/// properties; this is what other clients show.
fn headline(kind: &str, who: &str, place: &str, language: &str) -> String {
    let nl = language.starts_with("nl");
    match kind {
        "mention" if nl => format!("{who} heeft je genoemd in {place}"),
        "mention" => format!("{who} mentioned you in {place}"),
        "reply" if nl => format!("{who} heeft op je gereageerd in {place}"),
        "reply" => format!("{who} replied to you in {place}"),
        ACCESS_GRANTED if nl => format!("{who} heeft {place} met je gedeeld"),
        ACCESS_GRANTED => format!("{who} shared {place} with you"),
        _ if nl => format!("{who} heeft een opmerking geplaatst bij {place}"),
        _ => format!("{who} commented on {place}"),
    }
}

/// What the Notifications in `inbox` are about, each as [`source_id`].
async fn sources(store: &Db, inbox: &str) -> AtomicResult<HashSet<String>> {
    let members = store
        .query(&Query::new_prop_val(urls::PARENT, inbox))
        .await?;
    let mut out = HashSet::new();
    for subject in &members.subjects {
        if let Some(n) = row_resource(store, subject).await {
            out.insert(source_id(&text(&n, NOTIFICATION_SOURCE)));
        }
    }
    Ok(out)
}

/// What the Notification `subject` says was shared with the person; `None` for
/// one about something else.
pub async fn shared_by(store: &Db, subject: &str) -> Option<String> {
    let n = row_resource(store, &Subject::from(subject)).await?;
    (text(&n, NOTIFICATION_KIND) == ACCESS_GRANTED).then(|| text(&n, urls::ABOUT))
}

/// Mark the Notification `subject` read (`readAt` = now), and every other
/// copy of the same source in the Inbox, so the item stays read on every
/// device. Already read ones are left alone. Returns how many were written.
pub async fn mark_notification_read(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    now: i64,
) -> AtomicResult<usize> {
    let store = node.db();
    let source = {
        let n = store.get_resource(&Subject::from(subject)).await?;
        text(&n, NOTIFICATION_SOURCE)
    };
    let mut targets = vec![subject.to_string()];
    if !source.is_empty() {
        for other in list_copies(store, &source).await? {
            if !targets.contains(&other) {
                targets.push(other);
            }
        }
    }
    let mut written = 0;
    for target in targets {
        let mut n = store.get_resource(&Subject::from(target.as_str())).await?;
        if n.get(READ_AT).is_ok() {
            continue;
        }
        n.set_unsafe(READ_AT.into(), Value::Timestamp(now))?;
        super::save_and_push(node, pusher, &mut n).await?;
        written += 1;
    }
    Ok(written)
}

/// The Notifications in the Inbox recorded for `source`.
async fn list_copies(store: &Db, source: &str) -> AtomicResult<Vec<String>> {
    let Some(inbox) = super::lists::private_drive_list_one(store, INBOX).await? else {
        return Ok(Vec::new());
    };
    let members = store
        .query(&Query::new_prop_val(urls::PARENT, &inbox))
        .await?;
    let mut out = Vec::new();
    for subject in &members.subjects {
        if let Some(n) = row_resource(store, &Subject::from(subject.as_str())).await {
            if source_id(&text(&n, NOTIFICATION_SOURCE)) == source_id(source) {
                out.push(subject.to_string());
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::host::{test_support::Device, NoPush};

    pub async fn inbox(d: &Device) -> String {
        let inbox = d
            .store
            .create_resource(
                "https://atomicdata.dev/classes/Inbox",
                &d.drive,
                "Inbox",
                None,
            )
            .await
            .unwrap();
        let mut drive = d
            .store
            .get_resource(&Subject::from(d.drive.as_str()))
            .await
            .unwrap();
        drive
            .set_unsafe(INBOX.into(), Value::AtomicUrl(inbox.as_str().into()))
            .unwrap();
        d.node.save_locally(&mut drive).await.unwrap();
        inbox
    }

    /// A Notification of `kind` about `about`.
    #[allow(clippy::too_many_arguments)]
    pub async fn record(
        d: &Device,
        inbox: &str,
        kind: &str,
        source: &str,
        about: &str,
        actor: &str,
        at: i64,
        read: bool,
    ) -> String {
        let mut props = vec![
            (urls::ABOUT, Value::AtomicUrl(about.into())),
            (NOTIFICATION_SOURCE, Value::AtomicUrl(source.into())),
            (NOTIFICATION_KIND, Value::String(kind.into())),
            (ACTOR, Value::AtomicUrl(actor.into())),
            (OCCURRED_AT, Value::Timestamp(at)),
        ];
        if read {
            props.push((READ_AT, Value::Timestamp(at + 1)));
        }
        d.store
            .create_resource(NOTIFICATION, inbox, "Title", Some(props))
            .await
            .unwrap()
    }

    async fn notify(
        d: &Device,
        inbox: &str,
        title: &str,
        source: &str,
        at: i64,
        read: bool,
    ) -> String {
        let mut props = vec![
            (
                urls::ABOUT,
                Value::AtomicUrl("https://example.test/chat".into()),
            ),
            (urls::DESCRIPTION, Value::String("Hello there".into())),
            (NOTIFICATION_SOURCE, Value::AtomicUrl(source.into())),
            (NOTIFICATION_KIND, Value::String("chat".into())),
            (ACTOR, Value::AtomicUrl("https://example.test/agent".into())),
            (OCCURRED_AT, Value::Timestamp(at)),
        ];
        if read {
            props.push((READ_AT, Value::Timestamp(at + 1)));
        }
        d.store
            .create_resource(NOTIFICATION, inbox, title, Some(props))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn no_inbox_is_an_empty_list() {
        let d = Device::new().await;
        assert!(list_notifications(&d.store, 10).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn notifications_are_listed_newest_first_with_their_read_state() {
        let d = Device::new().await;
        let inbox = inbox(&d).await;
        let old = notify(&d, &inbox, "Old", "https://example.test/m1", 1_000, true).await;
        let new = notify(&d, &inbox, "New", "https://example.test/m2", 9_000, false).await;
        // Not a notification: left out.
        d.store
            .create_resource(urls::FOLDER, &inbox, "Stray", None)
            .await
            .unwrap();

        let list = list_notifications(&d.store, 10).await.unwrap();
        assert_eq!(list.len(), 2, "{list:?}");
        assert_eq!(list[0]["subject"], new);
        assert_eq!(list[0]["title"], "New");
        assert_eq!(list[0]["body"], "Hello there");
        assert_eq!(list[0]["about"], "https://example.test/chat");
        assert_eq!(list[0]["kind"], "chat");
        assert_eq!(list[0]["occurred_at"], 9_000);
        assert_eq!(list[0]["read"], false);
        assert_eq!(list[1]["subject"], old);
        assert_eq!(list[1]["read"], true);

        assert_eq!(list_notifications(&d.store, 1).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_notification_carries_the_actors_picture_when_the_device_holds_it() {
        let d = Device::new().await;
        let inbox = inbox(&d).await;
        let actor = crate::agents::Agent::new(Some("Dora")).unwrap();
        d.store
            .add_resource(&actor.to_resource().unwrap())
            .await
            .unwrap();
        let file = d
            .new_picture("https://example.test/download/dora.png")
            .await;
        d.set_icon(&actor.subject.to_string(), &file).await;
        let n = d
            .store
            .create_resource(
                NOTIFICATION,
                &inbox,
                "Dora wrote",
                Some(vec![(
                    ACTOR,
                    Value::AtomicUrl(actor.subject.to_string().as_str().into()),
                )]),
            )
            .await
            .unwrap();
        // The default actor of `notify` is an agent this device does not hold.
        notify(&d, &inbox, "Stranger", "https://example.test/m", 5, false).await;

        let list = list_notifications(&d.store, 10).await.unwrap();
        let row = |s: &str| list.iter().find(|r| r["subject"] == s).unwrap();
        assert_eq!(row(&n)["actor_picture"]["name"], "Dora");
        assert_eq!(row(&n)["actor_picture"]["icon_file"], file.as_str());
        assert_eq!(
            row(&n)["actor_picture"]["image_url"],
            "https://example.test/download/dora.png"
        );
        assert!(list
            .iter()
            .any(|r| r["title"] == "Stranger" && r.get("actor_picture").is_none()));
    }

    #[test]
    fn a_bare_id_becomes_a_name() {
        let ada = "atomic:agent:QmfpRIBnx7+/_-Zk0VqYt5oWc3uJd8sLhEa1GiNb2M4=";
        let bob = "did:ad:agent:BoblRIBnx7Zk0VqYt5oWc3uJd8sLhEa1GiNb2M4aaaa=";
        let thing = format!("atomic:{}x==", "aB3_-".repeat(17));
        let title = |t: &str| without_ids(t, (ada, "Ada"), "Someone", Some("an item"));

        assert_eq!(
            title(&format!("{ada} and {bob} commented on {thing}")),
            "Ada and Someone commented on an item"
        );
        let legacy = crate::identifiers::to_legacy_scheme(ada);
        assert_eq!(
            title(&format!("{legacy}: hi ({thing}).")),
            "Ada: hi (an item)."
        );
        assert_eq!(
            title(&format!("{thing}?drive={thing}: {thing}#k1")),
            "an item: an item"
        );
        // A body keeps ids that are not an agent's.
        assert_eq!(
            without_ids(&format!("{bob}: {thing}"), (ada, "Ada"), "Someone", None),
            format!("Someone: {thing}")
        );
        for same in [
            "The atomic:place launch".to_string(),
            format!("https://atomic.place/{thing}"),
            format!("[@id=\"{ada}\" label=\"Ada\"] hi"),
            format!("[Ada]({ada})"),
        ] {
            assert_eq!(title(&same), same);
        }
    }

    #[tokio::test]
    async fn a_stored_id_is_listed_as_a_name() {
        let d = Device::new().await;
        let inbox = inbox(&d).await;
        let dora = crate::agents::Agent::new(Some("Dora")).unwrap();
        d.store
            .add_resource(&dora.to_resource().unwrap())
            .await
            .unwrap();
        // Not on this device.
        let stranger = crate::agents::Agent::new(None).unwrap();
        for actor in [&dora, &stranger] {
            let actor = actor.subject.to_string();
            d.store
                .create_resource(
                    NOTIFICATION,
                    &inbox,
                    &format!("{actor} assigned you something in {}", d.drive),
                    Some(vec![
                        (urls::DESCRIPTION, Value::String(format!("{actor}: hi"))),
                        (ACTOR, Value::AtomicUrl(actor.as_str().into())),
                    ]),
                )
                .await
                .unwrap();
        }

        let list = list_notifications(&d.store, 10).await.unwrap();
        for name in ["Dora", "Someone"] {
            assert!(
                list.iter().any(|n| {
                    n["title"] == format!("{name} assigned you something in an item")
                        && n["body"] == format!("{name}: hi")
                }),
                "{name}: {list:?}"
            );
        }
    }

    #[tokio::test]
    async fn what_a_blocked_person_did_is_not_listed() {
        let d = Device::new().await;
        let inbox = inbox(&d).await;
        let bob = crate::agents::Agent::new(Some("Bob")).unwrap();
        let bob = bob.subject.to_string();
        d.store
            .create_resource(
                NOTIFICATION,
                &inbox,
                "Bob wrote",
                Some(vec![(ACTOR, Value::AtomicUrl(bob.as_str().into()))]),
            )
            .await
            .unwrap();
        notify(&d, &inbox, "Other", "https://example.test/m", 5, false).await;
        assert_eq!(list_notifications(&d.store, 10).await.unwrap().len(), 2);

        super::super::blocked::block_person(&d.node, &NoPush, &bob, 1)
            .await
            .unwrap();
        let list = list_notifications(&d.store, 10).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["title"], "Other");
    }

    #[tokio::test]
    async fn two_copies_of_one_source_are_one_item_read_if_either_is() {
        let d = Device::new().await;
        let inbox = inbox(&d).await;
        let source = "https://example.test/m1";
        notify(&d, &inbox, "Copy a", source, 1_000, false).await;
        let read = notify(&d, &inbox, "Copy b", source, 2_000, true).await;
        let list = list_notifications(&d.store, 10).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["subject"], read);
        assert_eq!(list[0]["read"], true);
    }

    #[tokio::test]
    async fn marking_read_sets_read_at_on_every_copy() {
        let d = Device::new().await;
        let inbox = inbox(&d).await;
        let source = "https://example.test/m1";
        let a = notify(&d, &inbox, "Copy a", source, 1_000, false).await;
        let b = notify(&d, &inbox, "Copy b", source, 2_000, false).await;
        let other = notify(&d, &inbox, "Other", "https://example.test/m2", 3_000, false).await;

        let n = mark_notification_read(&d.node, &NoPush, &a, 5_000)
            .await
            .unwrap();
        assert_eq!(n, 2);
        for s in [&a, &b] {
            let r = d
                .store
                .get_resource(&Subject::from(s.as_str()))
                .await
                .unwrap();
            assert_eq!(r.get(READ_AT).unwrap().to_int().unwrap(), 5_000);
        }
        let list = list_notifications(&d.store, 10).await.unwrap();
        let find = |s: &str| list.iter().find(|n| n["subject"] == s).cloned();
        assert_eq!(find(&other).unwrap()["read"], false);
        assert_eq!(list.iter().filter(|n| n["read"] == true).count(), 1);

        // Again: nothing left to write.
        assert_eq!(
            mark_notification_read(&d.node, &NoPush, &a, 6_000)
                .await
                .unwrap(),
            0
        );
    }
}
