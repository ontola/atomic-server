use super::*;
use crate::{agents::Agent, commit::CommitBuilder, Commit};

const MEETING: &str = "https://example.test/classes/Meeting";
const START: &str = "https://example.test/properties/start";
const ROOM: &str = "https://example.test/properties/room";

struct World {
    store: Db,
    anna: Agent,
    bert: Agent,
    /// Anna's private drive, and its Inbox.
    anna_drive: String,
    inbox: String,
    /// Shared: Anna and Bert read, Bert writes.
    council: String,
}

async fn create_as(
    store: &Db,
    agent: &Agent,
    class: &str,
    parent: Option<&str>,
    name: &str,
    props: Vec<(&str, Value)>,
) -> String {
    let mut builder = CommitBuilder::new("placeholder".into());
    builder.set(urls::IS_A.into(), Value::ResourceArray(vec![class.into()]));
    builder.set(urls::NAME.into(), Value::String(name.into()));
    if let Some(p) = parent {
        builder.set(urls::PARENT.into(), Value::AtomicUrl(p.into()));
    }
    for (p, v) in props {
        builder.set(p.into(), v);
    }
    let commit = Commit::create_did(builder, agent, store).await.unwrap();
    let subject = commit.subject.to_string();
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };
    store.apply_commit(commit, &opts).await.unwrap();
    subject
}

async fn edit_as(store: &Db, agent: &Agent, subject: &str, prop: &str, value: Value) {
    let mut r = store
        .get_resource(&Subject::from(subject.to_string()))
        .await
        .unwrap();
    r.set_unsafe(prop.into(), value).unwrap();
    r.save_as(agent, store).await.unwrap();
}

fn agents(list: &[&Agent]) -> Value {
    Value::ResourceArray(list.iter().map(|a| a.subject.to_string().into()).collect())
}

impl World {
    async fn new() -> World {
        let store = Db::init_redb(None).await.unwrap();
        store.setup("Server").await.unwrap();
        let anna = Agent::new(Some("Anna")).unwrap();
        let bert = Agent::new(Some("Bert")).unwrap();
        for a in [&anna, &bert] {
            store.add_resource(&a.to_resource().unwrap()).await.unwrap();
        }
        let anna_drive = store.ensure_private_drive_for(&anna).await.unwrap();
        let inbox = create_as(
            &store,
            &anna,
            INBOX_CLASS,
            Some(&anna_drive),
            "Inbox",
            vec![(NOTIFY_EMAIL, Value::String("anna@example.test".into()))],
        )
        .await;
        let council = create_as(
            &store,
            &bert,
            urls::DRIVE,
            None,
            "Council",
            vec![
                (urls::WRITE, agents(&[&bert])),
                (urls::READ, agents(&[&anna, &bert])),
            ],
        )
        .await;
        World {
            store,
            anna,
            bert,
            anna_drive,
            inbox,
            council,
        }
    }

    async fn follow(&self, about: &str, level: &str, extra: Vec<(&str, Value)>) -> String {
        let mut props = vec![
            (urls::ABOUT, Value::AtomicUrl(about.into())),
            (FOLLOW_LEVEL, Value::String(level.into())),
        ];
        props.extend(extra);
        create_as(
            &self.store,
            &self.anna,
            FOLLOW,
            Some(&self.inbox),
            "Follow",
            props,
        )
        .await
    }

    fn notifier(&self) -> Notifier {
        let mut n = Notifier::new(self.store.clone());
        n.quiet_ms = 1_000;
        n.max_wait_ms = 10_000;
        // No digest in these tests unless asked.
        n.digest_hour_utc = 24;
        n
    }

    async fn inbox_items(&self) -> Vec<Resource> {
        let found = self
            .store
            .query(&Query::new_prop_val(urls::PARENT, &self.inbox))
            .await
            .unwrap();
        let mut out = Vec::new();
        for s in found.subjects {
            let r = self.store.get_resource(&s).await.unwrap();
            if classes_of(&r).iter().any(|c| c == NOTIFICATION) {
                out.push(r);
            }
        }
        out
    }
}

fn later() -> i64 {
    crate::utils::now() + 60_000
}

#[tokio::test]
async fn notifier_requires_private_inbox_and_intermediate_folders() {
    let w = World::new().await;
    let folder = create_as(
        &w.store,
        &w.anna,
        urls::FOLDER,
        Some(&w.anna_drive),
        "Personal",
        vec![],
    )
    .await;
    let nested = create_as(
        &w.store,
        &w.anna,
        INBOX_CLASS,
        Some(&folder),
        "Inbox",
        vec![],
    )
    .await;
    let notifier = w.notifier();
    assert!(notifier.owners().await.contains_key(&pure(&nested)));
    edit_as(&w.store, &w.anna, &folder, urls::READ, agents(&[&w.bert])).await;
    edit_as(&w.store, &w.anna, &w.inbox, urls::WRITE, agents(&[&w.bert])).await;
    assert!(notifier.owners().await.is_empty());
}

#[tokio::test]
async fn pending_delivery_rechecks_the_inbox_and_the_existing_notification() {
    let w = World::new().await;
    let notifier = w.notifier();
    let owner = notifier.owners().await.remove(&pure(&w.inbox)).unwrap();
    let q = Queued {
        agent: owner.agent.clone(),
        about: pure(&w.anna_drive),
        kind: "updated".into(),
        first_at: 1,
        last_at: 1,
        count: 1,
        actors: vec![],
        props: Default::default(),
        source: None,
        action_required: false,
        title: None,
        body: None,
        item: None,
    };
    let accepted = notifier
        .write_notification(&owner, &q, later())
        .await
        .unwrap()
        .unwrap();
    edit_as(
        &w.store,
        &w.anna,
        &accepted.notification,
        urls::READ,
        agents(&[&w.bert]),
    )
    .await;
    assert!(notifier
        .write_notification(&owner, &q, later())
        .await
        .unwrap()
        .is_none());
    edit_as(&w.store, &w.anna, &w.inbox, urls::READ, agents(&[&w.bert])).await;
    let other = Queued {
        kind: "created".into(),
        ..q
    };
    assert!(notifier
        .write_notification(&owner, &other, later())
        .await
        .unwrap()
        .is_none());
    assert_eq!(w.inbox_items().await.len(), 1);
}

#[tokio::test]
async fn the_inbox_owner_is_the_only_writer_of_its_drive() {
    let w = World::new().await;
    let owners = w.notifier().owners().await;
    let owner = owners.get(&pure(&w.inbox)).expect("Anna's inbox is found");
    assert_eq!(owner.agent, w.anna.subject.to_string());
    assert_eq!(owner.prefs.email.as_deref(), Some("anna@example.test"));
    assert_eq!(owner.prefs.email_frequency, Frequency::Instant);

    // An Inbox in a drive that others read is nobody's.
    create_as(
        &w.store,
        &w.bert,
        INBOX_CLASS,
        Some(&w.council),
        "Fake",
        vec![],
    )
    .await;
    let owners = w.notifier().owners().await;
    assert_eq!(owners.len(), 1, "{owners:?}");
}

#[tokio::test]
async fn a_new_meeting_in_a_followed_drive_is_one_notification() {
    let w = World::new().await;
    w.follow(&w.council, "newItems", vec![]).await;
    let n = w.notifier();
    // The first round only starts watching.
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());

    let meeting = create_as(
        &w.store,
        &w.bert,
        MEETING,
        Some(&w.council),
        "Raadsvergadering",
        vec![(START, Value::Timestamp(1_000))],
    )
    .await;

    let deliveries = n.tick(later()).await.unwrap();
    assert_eq!(deliveries.len(), 1, "{deliveries:?}");
    let d = &deliveries[0];
    assert_eq!(d.agent, w.anna.subject.to_string());
    assert_eq!(d.kind, "created");
    assert_eq!(pure(&d.about), pure(&meeting));
    assert_eq!(d.title, "New: Raadsvergadering");
    assert_eq!(d.email.as_deref(), Some("anna@example.test"));

    let items = w.inbox_items().await;
    assert_eq!(items.len(), 1);
    assert_eq!(
        text(&items[0], ACTOR).as_deref(),
        Some(w.bert.subject.to_string().as_str())
    );

    // Nothing more to say.
    assert!(n.tick(later()).await.unwrap().is_empty());
}

#[tokio::test]
async fn edits_are_batched_and_filtered_by_property() {
    let w = World::new().await;
    let meeting = create_as(
        &w.store,
        &w.bert,
        MEETING,
        Some(&w.council),
        "Commissie",
        vec![],
    )
    .await;
    w.follow(
        &w.council,
        "everything",
        vec![
            (FOLLOW_CLASSES, Value::ResourceArray(vec![MEETING.into()])),
            (FOLLOW_PROPERTIES, Value::ResourceArray(vec![START.into()])),
        ],
    )
    .await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    edit_as(
        &w.store,
        &w.bert,
        &meeting,
        ROOM,
        Value::String("Zaal 2".into()),
    )
    .await;
    assert!(
        n.tick(later()).await.unwrap().is_empty(),
        "a room change is not a date change"
    );

    edit_as(&w.store, &w.bert, &meeting, START, Value::Timestamp(5)).await;
    edit_as(&w.store, &w.bert, &meeting, START, Value::Timestamp(6)).await;
    // Still busy: not yet.
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());
    let deliveries = n.tick(later()).await.unwrap();
    assert_eq!(deliveries.len(), 1, "{deliveries:?}");
    assert_eq!(deliveries[0].kind, "changed");
    assert_eq!(deliveries[0].count, 2);

    // More while unread: the same Notification grows.
    edit_as(&w.store, &w.bert, &meeting, START, Value::Timestamp(7)).await;
    let again = n.tick(later() + 60_000).await.unwrap();
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].notification, deliveries[0].notification);
    assert_eq!(again[0].count, 3);
    assert_eq!(w.inbox_items().await.len(), 1);
}

#[tokio::test]
async fn own_changes_muted_folders_and_unreadable_things_are_quiet() {
    let w = World::new().await;
    // Anna writes in her own drive, which she follows: nothing.
    w.follow(&w.anna_drive, "everything", vec![]).await;
    w.follow(&w.council, "newItems", vec![]).await;
    let secret = create_as(
        &w.store,
        &w.bert,
        urls::FOLDER,
        Some(&w.council),
        "Besloten",
        vec![],
    )
    .await;
    w.follow(&secret, "muted", vec![]).await;
    let closed = create_as(
        &w.store,
        &w.bert,
        urls::DRIVE,
        None,
        "Geheim",
        vec![
            (urls::WRITE, agents(&[&w.bert])),
            (urls::READ, agents(&[&w.bert])),
        ],
    )
    .await;
    w.follow(&closed, "newItems", vec![]).await;

    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    create_as(
        &w.store,
        &w.anna,
        urls::FOLDER,
        Some(&w.anna_drive),
        "Mine",
        vec![],
    )
    .await;
    create_as(
        &w.store,
        &w.bert,
        urls::FOLDER,
        Some(&secret),
        "Muted child",
        vec![],
    )
    .await;
    create_as(
        &w.store,
        &w.bert,
        urls::FOLDER,
        Some(&closed),
        "Unreadable",
        vec![],
    )
    .await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    assert!(w.inbox_items().await.is_empty());
}

#[tokio::test]
async fn an_announcement_reaches_its_recipients_once() {
    let w = World::new().await;
    let doc = create_as(
        &w.store,
        &w.bert,
        urls::FOLDER,
        Some(&w.council),
        "Begroting",
        vec![],
    )
    .await;
    let n = w.notifier();
    create_as(
        &w.store,
        &w.bert,
        ANNOUNCEMENT,
        Some(&w.council),
        "Nieuwe versie begroting",
        vec![
            (urls::ABOUT, Value::AtomicUrl(doc.as_str().into())),
            (RECIPIENTS, agents(&[&w.anna, &w.bert])),
            (ACTION_REQUIRED, Value::Boolean(true)),
            (
                urls::DESCRIPTION,
                Value::String("Graag voor vrijdag lezen.".into()),
            ),
        ],
    )
    .await;
    let deliveries = n.tick(crate::utils::now()).await.unwrap();
    assert_eq!(deliveries.len(), 1, "only Anna; Bert sent it");
    assert_eq!(deliveries[0].kind, "announcement");
    assert!(deliveries[0].action_required);
    assert_eq!(
        deliveries[0].title,
        "Action needed: Nieuwe versie begroting"
    );
    assert!(deliveries[0].body.starts_with("Graag voor vrijdag lezen."));
    assert!(n.tick(later()).await.unwrap().is_empty(), "once");
}

#[tokio::test]
async fn daily_mail_collects_unread_notifications() {
    let w = World::new().await;
    edit_as(
        &w.store,
        &w.anna,
        &w.inbox,
        EMAIL_FREQUENCY,
        Value::String("daily".into()),
    )
    .await;
    edit_as(
        &w.store,
        &w.anna,
        &w.inbox,
        NOTIFY_LANGUAGE,
        Value::String("nl".into()),
    )
    .await;
    w.follow(&w.council, "newItems", vec![]).await;
    let mut n = w.notifier();
    n.digest_hour_utc = 0;
    n.tick(crate::utils::now()).await.unwrap();
    create_as(&w.store, &w.bert, MEETING, Some(&w.council), "Raad", vec![]).await;
    create_as(
        &w.store,
        &w.bert,
        MEETING,
        Some(&w.council),
        "Commissie",
        vec![],
    )
    .await;

    let deliveries = n.tick(later()).await.unwrap();
    let instant: Vec<_> = deliveries.iter().filter(|d| d.kind == "created").collect();
    assert_eq!(instant.len(), 2);
    assert!(instant.iter().all(|d| d.email.is_none()), "mail waits");
    assert!(instant.iter().any(|d| d.title == "Nieuw: Raad"));

    // Next day: one digest.
    let tomorrow = later() + 86_400_000;
    let digest: Vec<_> = n
        .tick(tomorrow)
        .await
        .unwrap()
        .into_iter()
        .filter(|d| d.kind == "digest")
        .collect();
    assert_eq!(digest.len(), 1, "{digest:?}");
    assert_eq!(digest[0].title, "2 nieuwe meldingen");
    assert_eq!(digest[0].email.as_deref(), Some("anna@example.test"));
}

#[tokio::test]
async fn push_registrations_are_listed_on_the_owner() {
    let w = World::new().await;
    create_as(
        &w.store,
        &w.anna,
        PUSH_REGISTRATION,
        Some(&w.inbox),
        "Tablet",
        vec![(
            PUSH_ENDPOINT,
            Value::String("https://push.example.test/up/abc".into()),
        )],
    )
    .await;
    let owners = w.notifier().owners().await;
    assert_eq!(
        owners[&pure(&w.inbox)].prefs.push_endpoints,
        vec!["https://push.example.test/up/abc".to_string()]
    );
}

#[tokio::test]
async fn two_follows_on_one_drive_each_narrow_their_own_kind() {
    let w = World::new().await;
    const DOC: &str = "https://example.test/classes/Doc";
    w.follow(
        &w.council,
        "everything",
        vec![
            (FOLLOW_CLASSES, Value::ResourceArray(vec![MEETING.into()])),
            (FOLLOW_PROPERTIES, Value::ResourceArray(vec![START.into()])),
        ],
    )
    .await;
    w.follow(
        &w.council,
        "everything",
        vec![(FOLLOW_CLASSES, Value::ResourceArray(vec![DOC.into()]))],
    )
    .await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    let meeting = create_as(&w.store, &w.bert, MEETING, Some(&w.council), "Raad", vec![]).await;
    let doc = create_as(
        &w.store,
        &w.bert,
        DOC,
        Some(&w.council),
        "Begroting",
        vec![],
    )
    .await;
    assert_eq!(n.tick(later()).await.unwrap().len(), 2, "both are new");

    edit_as(
        &w.store,
        &w.bert,
        &meeting,
        ROOM,
        Value::String("Zaal".into()),
    )
    .await;
    edit_as(&w.store, &w.bert, &doc, ROOM, Value::String("v2".into())).await;
    let changed = n.tick(later() + 60_000).await.unwrap();
    assert_eq!(changed.len(), 1, "{changed:?}");
    assert_eq!(pure(&changed[0].about), pure(&doc));
}

#[tokio::test]
async fn the_changes_level_skips_new_items() {
    let w = World::new().await;
    w.follow(&w.council, "changes", vec![]).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    let m = create_as(&w.store, &w.bert, MEETING, Some(&w.council), "Raad", vec![]).await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    edit_as(&w.store, &w.bert, &m, START, Value::Timestamp(9)).await;
    let d = n.tick(later() + 60_000).await.unwrap();
    assert_eq!(d.len(), 1);
    assert_eq!(d[0].kind, "changed");
}

const TASK: &str = "https://example.test/classes/Task";

#[tokio::test]
async fn a_new_assignee_is_told_once_without_following_anything() {
    let w = World::new().await;
    let n = w.notifier();
    // The first round only starts watching the drive Anna shares with Bert.
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());

    let task = create_as(
        &w.store,
        &w.bert,
        TASK,
        Some(&w.council),
        "Fix the roof",
        vec![(ASSIGNEES, agents(&[&w.anna]))],
    )
    .await;

    let deliveries = n.tick(crate::utils::now()).await.unwrap();
    assert_eq!(deliveries.len(), 1, "{deliveries:?}");
    let d = &deliveries[0];
    assert_eq!(d.agent, w.anna.subject.to_string());
    assert_eq!(d.kind, "assigned");
    assert_eq!(pure(&d.about), pure(&task));
    assert_eq!(d.title, "Assigned to you: Fix the roof");
    assert_eq!(d.body, "By Bert");
    let items = w.inbox_items().await;
    assert_eq!(items.len(), 1);
    assert_eq!(
        text(&items[0], NOTIFICATION_KIND).as_deref(),
        Some("assigned")
    );

    // Other edits, and adding someone else, say nothing more to Anna.
    edit_as(
        &w.store,
        &w.bert,
        &task,
        urls::NAME,
        Value::String("Fix the roof today".into()),
    )
    .await;
    edit_as(
        &w.store,
        &w.bert,
        &task,
        ASSIGNEES,
        agents(&[&w.anna, &w.bert]),
    )
    .await;
    assert!(n.tick(later()).await.unwrap().is_empty());

    // Taken off and put back on: told again.
    edit_as(&w.store, &w.bert, &task, ASSIGNEES, agents(&[&w.bert])).await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    edit_as(&w.store, &w.bert, &task, ASSIGNEES, agents(&[&w.anna])).await;
    let again = n.tick(later()).await.unwrap();
    assert_eq!(again.len(), 1, "{again:?}");
    assert_eq!(again[0].kind, "assigned");
}

#[tokio::test]
async fn desktop_owner_handing_off_a_task_notifies_only_the_new_assignee() {
    let w = World::new().await;
    // The embedded node adopts the signed-in person as its default agent.
    sign_in_on_desktop(&w, &w.bert).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    let task = create_as(
        &w.store,
        &w.bert,
        TASK,
        Some(&w.council),
        "Prepare the agenda",
        vec![(ASSIGNEES, agents(&[&w.bert]))],
    )
    .await;
    assert!(n.tick(later()).await.unwrap().is_empty());

    edit_as(&w.store, &w.bert, &task, ASSIGNEES, agents(&[&w.anna])).await;
    let deliveries = n.tick(later()).await.unwrap();
    assert_eq!(deliveries.len(), 1);
    assert_eq!(deliveries[0].agent, w.anna.subject.to_string());
    assert_eq!(deliveries[0].kind, "assigned");
    assert_eq!(pure(&deliveries[0].about), pure(&task));
    assert_eq!(w.inbox_items().await.len(), 1);
    assert!(n.tick(later() + 60_000).await.unwrap().is_empty());
}

/// A desktop node: `agent` signs in, gets a private drive and becomes the
/// node's default agent.
async fn sign_in_on_desktop(w: &World, agent: &Agent) {
    let own = vec![
        (urls::WRITE, agents(&[agent])),
        (urls::READ, agents(&[agent])),
    ];
    let private = create_as(&w.store, agent, urls::DRIVE, None, "Private", own).await;
    edit_as(
        &w.store,
        agent,
        &agent.subject.to_string(),
        urls::PRIVATE_DRIVE,
        Value::AtomicUrl(private.into()),
    )
    .await;
    w.store.set_default_agent(agent.clone());
}

#[tokio::test]
async fn what_the_server_agent_does_is_quiet() {
    let w = World::new().await;
    // The hosted server's own agent (imports, plugins, template setup), made
    // the way `atomic-server` makes it: no private drive.
    let server = w.store.create_agent(Some("server")).await.unwrap();
    w.store.set_default_agent(server.clone());
    let shared = create_as(
        &w.store,
        &server,
        urls::DRIVE,
        None,
        "Imported",
        vec![
            (urls::WRITE, agents(&[&server, &w.anna])),
            (urls::READ, agents(&[&server, &w.anna])),
        ],
    )
    .await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    create_as(
        &w.store,
        &server,
        TASK,
        Some(&shared),
        "Imported task",
        vec![(ASSIGNEES, agents(&[&w.anna]))],
    )
    .await;
    let (page, page_doc) = comment_page(&w, &server, &shared, &shared).await;
    put_comment(
        &w,
        &server,
        &page,
        &page_doc,
        "k1",
        &mention(&w.anna, "Anna"),
    )
    .await;
    let d = n.tick(later()).await.unwrap();
    assert!(d.is_empty(), "{d:?}");
    assert!(w.inbox_items().await.is_empty());

    // An assignment by a person still tells Anna.
    create_as(
        &w.store,
        &w.bert,
        TASK,
        Some(&w.council),
        "By a person",
        vec![(ASSIGNEES, agents(&[&w.anna]))],
    )
    .await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, w.anna.subject.to_string());
}

#[tokio::test]
async fn a_desktop_owner_mentioning_someone_notifies_them() {
    let w = World::new().await;
    sign_in_on_desktop(&w, &w.bert).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    let (page, page_doc) = comment_page(&w, &w.bert, &w.council, &w.council).await;
    put_comment(
        &w,
        &w.bert,
        &page,
        &page_doc,
        "k1",
        &mention(&w.anna, "Anna"),
    )
    .await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, w.anna.subject.to_string());
    assert_eq!(d[0].kind, "mention");
}

#[tokio::test]
async fn own_and_muted_assignments_are_quiet() {
    let w = World::new().await;
    let team = create_as(
        &w.store,
        &w.bert,
        urls::DRIVE,
        None,
        "Team",
        vec![
            (urls::WRITE, agents(&[&w.anna, &w.bert])),
            (urls::READ, agents(&[&w.anna, &w.bert])),
        ],
    )
    .await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    // Anna takes a task herself.
    create_as(
        &w.store,
        &w.anna,
        TASK,
        Some(&team),
        "Mine",
        vec![(ASSIGNEES, agents(&[&w.anna]))],
    )
    .await;
    assert!(n.tick(later()).await.unwrap().is_empty());

    // Anna does not want to hear about assignments.
    edit_as(
        &w.store,
        &w.anna,
        &w.inbox,
        MUTED_KINDS,
        Value::Json(serde_json::json!(["assigned"])),
    )
    .await;
    create_as(
        &w.store,
        &w.bert,
        TASK,
        Some(&team),
        "Yours",
        vec![(ASSIGNEES, agents(&[&w.anna]))],
    )
    .await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    assert!(w.inbox_items().await.is_empty());
}

/// Someone with a private drive and an Inbox of their own, so the notifier
/// tells them things.
async fn person(store: &Db, name: &str) -> Agent {
    let agent = Agent::new(Some(name)).unwrap();
    store
        .add_resource(&agent.to_resource().unwrap())
        .await
        .unwrap();
    let drive = create_as(
        store,
        &agent,
        urls::DRIVE,
        None,
        name,
        vec![
            (urls::WRITE, agents(&[&agent])),
            (urls::READ, agents(&[&agent])),
        ],
    )
    .await;
    create_as(store, &agent, INBOX_CLASS, Some(&drive), "Inbox", vec![]).await;
    agent
}

async fn team(w: &World, members: &[&Agent]) -> String {
    create_as(
        &w.store,
        &w.bert,
        urls::DRIVE,
        None,
        "Team",
        vec![
            (urls::WRITE, agents(members)),
            (urls::READ, agents(members)),
        ],
    )
    .await
}

#[tokio::test]
async fn adding_someone_to_an_assigned_row_tells_only_them() {
    let w = World::new().await;
    let carol = person(&w.store, "Carol").await;
    let team = team(&w, &[&w.anna, &w.bert, &carol]).await;
    // Anna is assigned before the notifier's first round on this drive. The
    // drive is logged since it was shared, so she is still told, once.
    let task = create_as(
        &w.store,
        &w.bert,
        TASK,
        Some(&team),
        "Paint the shed",
        vec![(ASSIGNEES, agents(&[&w.anna]))],
    )
    .await;
    let n = w.notifier();
    let first = n.tick(crate::utils::now()).await.unwrap();
    assert_eq!(first.len(), 1, "{first:?}");
    assert_eq!(first[0].agent, w.anna.subject.to_string());

    edit_as(
        &w.store,
        &w.bert,
        &task,
        ASSIGNEES,
        agents(&[&w.anna, &carol]),
    )
    .await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, carol.subject.to_string());
    assert_eq!(d[0].kind, "assigned");
    assert_eq!(w.inbox_items().await.len(), 1, "Anna was already on it");
}

#[tokio::test]
async fn an_assignee_who_edits_the_row_before_the_round_is_still_told() {
    let w = World::new().await;
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    let task = create_as(
        &w.store,
        &w.bert,
        TASK,
        Some(&team),
        "Order paint",
        vec![(ASSIGNEES, agents(&[&w.anna]))],
    )
    .await;
    // Anna edits the row (and touches the list) before the next round: the
    // assignment is still Bert's.
    edit_as(
        &w.store,
        &w.anna,
        &task,
        urls::NAME,
        Value::String("Order blue paint".into()),
    )
    .await;
    edit_as(
        &w.store,
        &w.anna,
        &task,
        ASSIGNEES,
        agents(&[&w.anna, &w.bert]),
    )
    .await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, w.anna.subject.to_string());
    assert_eq!(d[0].kind, "assigned");
    assert_eq!(d[0].body, "By Bert");
}

/// A comment thread on `about` in `drive`: a `ChatLog` page, and the client's
/// copy of its Loro document (kept between calls for a stable peer).
async fn comment_page(
    w: &World,
    agent: &Agent,
    drive: &str,
    about: &str,
) -> (Subject, crate::loro::AtomicLoroDoc) {
    let page = create_as(
        &w.store,
        agent,
        urls::CHAT_LOG,
        Some(drive),
        "Comments",
        vec![(urls::ABOUT, Value::AtomicUrl(about.into()))],
    )
    .await;
    let page = Subject::from(page);
    let doc = w
        .store
        .get_resource(&page)
        .await
        .unwrap()
        .build_state_doc()
        .unwrap();
    (page, doc)
}

/// Writes entry `key` of `page` as one signed commit, like the chat composer.
async fn put_comment(
    w: &World,
    agent: &Agent,
    page: &Subject,
    doc: &crate::loro::AtomicLoroDoc,
    key: &str,
    text: &str,
) {
    let resource = w.store.get_resource(page).await.unwrap();
    let vv = doc.oplog_vv();
    let entry = crate::chat_log::Entry::new(agent.subject.to_string(), text, crate::utils::now());
    doc.put_entry(key, &entry).unwrap();
    doc.commit();
    let mut builder = CommitBuilder::new(page.clone());
    builder.set_loro_update(doc.export_updates_since(&vv));
    let commit = builder.sign(agent, &w.store, &resource).await.unwrap();
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };
    w.store.apply_commit(commit, &opts).await.unwrap();
}

fn mention(agent: &Agent, label: &str) -> String {
    format!("[@ id=\"{}\" label=\"{label}\"]", agent.subject)
}

#[test]
fn mentions_are_read_from_the_composer_markup() {
    let text = "[@ id=\"did:ad:agent:a\" label=\"Anna\"] and [@ data-id=\"x\" id=\"did:ad:agent:b\" label=\"B &quot;Bo&quot;\"], see [link](x) [@ label=\"no id\"]";
    assert_eq!(
        mentioned_ids(text),
        vec!["did:ad:agent:a".to_string(), "did:ad:agent:b".to_string()]
    );
    assert_eq!(
        plain_text(text),
        "@Anna and @B \"Bo\", see [link](x) [@ label=\"no id\"]"
    );
}

#[test]
fn one_space_shows_after_a_mention() {
    // The composer puts a space behind a picked name; people type their own.
    let anna = "[@ id=\"did:ad:agent:a\" label=\"Anna\"]";
    for (after, shown) in [
        ("  hoi  daar", " hoi  daar"),
        ("   hoi", " hoi"),
        (" hoi", " hoi"),
        (", hoi", ", hoi"),
        // Line breaks and what is indented on purpose stay.
        ("  \n    code", "  \n    code"),
        ("\n\n  - item", "\n\n  - item"),
    ] {
        assert_eq!(
            plain_text(&format!("  {anna}{after}")),
            format!("  @Anna{shown}")
        );
    }
}

#[tokio::test]
async fn a_mention_in_a_comment_tells_the_mentioned_agent_once() {
    let w = World::new().await;
    let carol = person(&w.store, "Carol").await;
    let team = team(&w, &[&w.anna, &w.bert, &carol]).await;
    let doc = create_as(&w.store, &w.bert, TASK, Some(&team), "Budget", vec![]).await;
    let n = w.notifier();
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());

    let (page, page_doc) = comment_page(&w, &w.bert, &team, &doc).await;
    let message = format!("{} hoi", mention(&w.anna, "Anna"));
    put_comment(&w, &w.bert, &page, &page_doc, "k1", &message).await;

    let d = n.tick(crate::utils::now()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, w.anna.subject.to_string());
    assert_eq!(d[0].kind, "mention");
    assert_eq!(pure(&d[0].about), pure(&doc), "opens the commented item");
    assert_eq!(d[0].title, "Mentioned in Budget");
    assert_eq!(d[0].body, "Bert: @Anna hoi");
    let items = w.inbox_items().await;
    assert_eq!(items.len(), 1);
    assert_eq!(
        text(&items[0], NOTIFICATION_KIND).as_deref(),
        Some("mention")
    );
    // The message itself, as `<page>#<entry key>`.
    let source = text(&items[0], NOTIFICATION_SOURCE).unwrap();
    assert!(source.ends_with("#k1"), "{source}");
    assert_eq!(pure(&source), pure(&page.to_string()));

    // Editing the message without a new mention tells nobody again; a new
    // mention tells only the one it adds.
    let edited = format!("{} hoi!", mention(&w.anna, "Anna"));
    put_comment(&w, &w.bert, &page, &page_doc, "k1", &edited).await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    let both = format!("{edited} {}", mention(&carol, "Carol"));
    put_comment(&w, &w.bert, &page, &page_doc, "k1", &both).await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, carol.subject.to_string());
    assert_eq!(w.inbox_items().await.len(), 1, "Anna heard once");
}

#[tokio::test]
async fn own_and_muted_mentions_are_quiet() {
    let w = World::new().await;
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    let (page, page_doc) = comment_page(&w, &w.bert, &team, &team).await;

    // Bert names himself.
    put_comment(
        &w,
        &w.bert,
        &page,
        &page_doc,
        "k1",
        &mention(&w.bert, "Bert"),
    )
    .await;
    assert!(n.tick(later()).await.unwrap().is_empty());

    // Anna does not want to hear about mentions.
    edit_as(
        &w.store,
        &w.anna,
        &w.inbox,
        MUTED_KINDS,
        Value::Json(serde_json::json!(["mention"])),
    )
    .await;
    put_comment(
        &w,
        &w.bert,
        &page,
        &page_doc,
        "k2",
        &mention(&w.anna, "Anna"),
    )
    .await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    assert!(w.inbox_items().await.is_empty());
}

#[tokio::test]
async fn a_mention_of_someone_who_cannot_read_the_comment_is_quiet() {
    let w = World::new().await;
    let carol = person(&w.store, "Carol").await;
    // Anna and Bert share this drive; Carol is not in it.
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    let (page, page_doc) = comment_page(&w, &w.bert, &team, &team).await;
    put_comment(
        &w,
        &w.bert,
        &page,
        &page_doc,
        "k1",
        &mention(&carol, "Carol"),
    )
    .await;
    assert!(n.tick(later()).await.unwrap().is_empty());
}

#[tokio::test]
async fn someone_without_an_inbox_gets_one_when_first_mentioned() {
    let w = World::new().await;
    // Dirk has a private drive on this server but no Inbox yet: no app of
    // his recorded a notification so far.
    let dirk = Agent::new(Some("Dirk")).unwrap();
    w.store
        .add_resource(&dirk.to_resource().unwrap())
        .await
        .unwrap();
    let own = |a: &Agent| vec![(urls::WRITE, agents(&[a])), (urls::READ, agents(&[a]))];
    let private = create_as(&w.store, &dirk, urls::DRIVE, None, "Dirk", own(&dirk)).await;
    edit_as(
        &w.store,
        &dirk,
        &dirk.subject.to_string(),
        urls::PRIVATE_DRIVE,
        Value::AtomicUrl(private.clone().into()),
    )
    .await;
    let team = team(&w, &[&w.anna, &w.bert, &dirk]).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    let (page, page_doc) = comment_page(&w, &w.bert, &team, &team).await;
    put_comment(&w, &w.bert, &page, &page_doc, "k1", &mention(&dirk, "Dirk")).await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, dirk.subject.to_string());
    let drive = w.store.get_resource(&Subject::from(private)).await.unwrap();
    let inbox = subjects(&drive, INBOX);
    assert_eq!(inbox.len(), 1, "the Inbox is linked from the drive");
    assert_eq!(
        text(
            &w.store
                .get_resource(&Subject::from(d[0].notification.clone()))
                .await
                .unwrap(),
            urls::PARENT
        )
        .map(|p| pure(&p)),
        Some(pure(&inbox[0]))
    );
}

#[tokio::test]
async fn a_mention_right_after_sharing_the_drive_is_not_lost() {
    let w = World::new().await;
    let solo = create_as(
        &w.store,
        &w.bert,
        urls::DRIVE,
        None,
        "Solo",
        vec![
            (urls::WRITE, agents(&[&w.bert])),
            (urls::READ, agents(&[&w.bert])),
        ],
    )
    .await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    // Bert invites Anna and mentions her before the notifier's next round.
    edit_as(
        &w.store,
        &w.bert,
        &solo,
        urls::READ,
        agents(&[&w.anna, &w.bert]),
    )
    .await;
    let (page, page_doc) = comment_page(&w, &w.bert, &solo, &solo).await;
    put_comment(
        &w,
        &w.bert,
        &page,
        &page_doc,
        "k1",
        &mention(&w.anna, "Anna"),
    )
    .await;

    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].kind, "mention");
}

#[tokio::test]
async fn a_logged_drive_that_gets_shared_does_not_replay_its_past() {
    let w = World::new().await;
    // Dirk has a private drive but no Inbox: telling him would make one.
    let dirk = Agent::new(Some("Dirk")).unwrap();
    w.store
        .add_resource(&dirk.to_resource().unwrap())
        .await
        .unwrap();
    let own = |a: &Agent| vec![(urls::WRITE, agents(&[a])), (urls::READ, agents(&[a]))];
    let private = create_as(&w.store, &dirk, urls::DRIVE, None, "Dirk", own(&dirk)).await;
    edit_as(
        &w.store,
        &dirk,
        &dirk.subject.to_string(),
        urls::PRIVATE_DRIVE,
        Value::AtomicUrl(private.clone().into()),
    )
    .await;
    // Bert's own drive is logged already (an app reads it), and he assigns
    // and mentions people there before he shares it.
    let solo = create_as(&w.store, &w.bert, urls::DRIVE, None, "Solo", own(&w.bert)).await;
    w.store.enable_drive_events(&solo).unwrap();
    create_as(
        &w.store,
        &w.bert,
        TASK,
        Some(&solo),
        "Old task",
        vec![(ASSIGNEES, agents(&[&w.anna, &dirk]))],
    )
    .await;
    let (page, page_doc) = comment_page(&w, &w.bert, &solo, &solo).await;
    let old = format!("{} {}", mention(&w.anna, "Anna"), mention(&dirk, "Dirk"));
    put_comment(&w, &w.bert, &page, &page_doc, "k1", &old).await;

    edit_as(
        &w.store,
        &w.bert,
        &solo,
        urls::READ,
        agents(&[&w.anna, &w.bert, &dirk]),
    )
    .await;
    put_comment(
        &w,
        &w.bert,
        &page,
        &page_doc,
        "k2",
        &mention(&w.anna, "Anna"),
    )
    .await;

    let d = w.notifier().tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, w.anna.subject.to_string());
    assert_eq!(d[0].kind, "mention");
    assert_eq!(d[0].body, "Bert: @Anna");
    let drive = w.store.get_resource(&Subject::from(private)).await.unwrap();
    assert!(subjects(&drive, INBOX).is_empty(), "no Inbox for Dirk");
}

/// What the app does when someone assigns a comment: a task resource, a child
/// of the comment's page, `about` the entry (`<page>#<key>`) and holding the
/// assignees; then the entry points at it (`task`), text unchanged.
async fn assign_comment(
    w: &World,
    agent: &Agent,
    page: &Subject,
    doc: &crate::loro::AtomicLoroDoc,
    key: &str,
    assignees: &[&Agent],
) -> String {
    let mut builder = CommitBuilder::new("placeholder".into());
    builder.set(
        urls::PARENT.into(),
        Value::AtomicUrl(page.to_string().into()),
    );
    builder.set(
        urls::ABOUT.into(),
        Value::AtomicUrl(format!("{page}#{key}").into()),
    );
    builder.set(ASSIGNEES.into(), agents(assignees));
    let commit = Commit::create_did(builder, agent, &w.store).await.unwrap();
    let task = commit.subject.to_string();
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };
    w.store.apply_commit(commit, &opts).await.unwrap();

    let resource = w.store.get_resource(page).await.unwrap();
    let vv = doc.oplog_vv();
    let old = doc.get_entry(key).unwrap();
    let mut entry = crate::chat_log::Entry::new(
        crate::chat_log::entry_author(&old).unwrap(),
        crate::chat_log::entry_text(&old).unwrap(),
        crate::chat_log::entry_created_at(&old).unwrap(),
    );
    entry.extra.insert("task".into(), task.as_str().into());
    doc.put_entry(key, &entry).unwrap();
    doc.commit();
    let mut builder = CommitBuilder::new(page.clone());
    builder.set_loro_update(doc.export_updates_since(&vv));
    let commit = builder.sign(agent, &w.store, &resource).await.unwrap();
    w.store.apply_commit(commit, &opts).await.unwrap();
    task
}

#[tokio::test]
async fn an_assigned_comment_tells_the_assignee_about_the_comment() {
    let w = World::new().await;
    let carol = person(&w.store, "Carol").await;
    let team = team(&w, &[&w.anna, &w.bert, &carol]).await;
    let item = create_as(&w.store, &w.bert, TASK, Some(&team), "Budget", vec![]).await;
    let n = w.notifier();
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());

    let (page, page_doc) = comment_page(&w, &w.bert, &team, &item).await;
    let message = format!("{} check the numbers", mention(&w.anna, "Anna"));
    put_comment(&w, &w.bert, &page, &page_doc, "k1", &message).await;
    let d = n.tick(crate::utils::now()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].kind, "mention");

    // Bert assigns the comment to Anna: told as an assignment, about the
    // comment, and not mentioned a second time by the entry's new link.
    assign_comment(&w, &w.bert, &page, &page_doc, "k1", &[&w.anna]).await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, w.anna.subject.to_string());
    assert_eq!(d[0].kind, "assigned");
    assert_eq!(pure(&d[0].about), pure(&item), "opens the commented item");
    assert_eq!(d[0].title, "Assigned to you: comment on Budget");
    assert_eq!(d[0].body, "Bert: @Anna check the numbers");
    let assigned: Vec<Resource> = w
        .inbox_items()
        .await
        .into_iter()
        .filter(|r| text(r, NOTIFICATION_KIND).as_deref() == Some("assigned"))
        .collect();
    assert_eq!(assigned.len(), 1);
    let source = text(&assigned[0], NOTIFICATION_SOURCE).unwrap();
    assert!(source.ends_with("#k1"), "{source}");
    assert_eq!(pure(&source), pure(&page.to_string()));
}

#[tokio::test]
async fn taking_a_comment_yourself_is_quiet() {
    let w = World::new().await;
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    let (page, page_doc) = comment_page(&w, &w.bert, &team, &team).await;
    put_comment(&w, &w.bert, &page, &page_doc, "k1", "Who takes this?").await;
    assert!(n.tick(later()).await.unwrap().is_empty());

    // Anna takes it herself: nobody is told. Then Bert adds himself too.
    let task = assign_comment(&w, &w.anna, &page, &page_doc, "k1", &[&w.anna]).await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    edit_as(
        &w.store,
        &w.anna,
        &task,
        ASSIGNEES,
        agents(&[&w.anna, &w.bert]),
    )
    .await;
    // Bert has no Inbox in this world; Anna, who did it, hears nothing.
    assert!(n.tick(later()).await.unwrap().is_empty());
    assert!(w.inbox_items().await.is_empty());
}

/// What the composer does for `/assign @Anna tomorrow check this`: the task
/// first (`about` the entry key it is about to use, the assignees and due
/// date in it), then the entry, with its mentions and its `task` link in one
/// commit.
#[tokio::test]
async fn a_comment_sent_as_an_assignment_tells_the_assignee_once() {
    let w = World::new().await;
    let carol = person(&w.store, "Carol").await;
    let team = team(&w, &[&w.anna, &w.bert, &carol]).await;
    let item = create_as(&w.store, &w.bert, TASK, Some(&team), "Budget", vec![]).await;
    let n = w.notifier();
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());
    let (page, page_doc) = comment_page(&w, &w.bert, &team, &item).await;

    let mut builder = CommitBuilder::new("placeholder".into());
    builder.set(
        urls::PARENT.into(),
        Value::AtomicUrl(page.to_string().into()),
    );
    builder.set(
        urls::ABOUT.into(),
        Value::AtomicUrl(format!("{page}#k1").into()),
    );
    builder.set(ASSIGNEES.into(), agents(&[&w.anna]));
    let commit = Commit::create_did(builder, &w.bert, &w.store)
        .await
        .unwrap();
    let task = commit.subject.to_string();
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };
    w.store.apply_commit(commit, &opts).await.unwrap();

    // Anna is assigned and mentioned, Carol only mentioned.
    let message = format!(
        "{} check this, {} fyi",
        mention(&w.anna, "Anna"),
        mention(&carol, "Carol")
    );
    let resource = w.store.get_resource(&page).await.unwrap();
    let vv = page_doc.oplog_vv();
    let mut entry =
        crate::chat_log::Entry::new(w.bert.subject.to_string(), message, crate::utils::now());
    entry.extra.insert("task".into(), task.as_str().into());
    page_doc.put_entry("k1", &entry).unwrap();
    page_doc.commit();
    let mut builder = CommitBuilder::new(page.clone());
    builder.set_loro_update(page_doc.export_updates_since(&vv));
    let commit = builder.sign(&w.bert, &w.store, &resource).await.unwrap();
    w.store.apply_commit(commit, &opts).await.unwrap();

    let mut d = n.tick(crate::utils::now()).await.unwrap();
    d.sort_by(|a, b| a.kind.cmp(&b.kind));
    let got: Vec<(String, String)> = d
        .iter()
        .map(|d| (d.agent.clone(), d.kind.clone()))
        .collect();
    assert_eq!(
        got,
        vec![
            (w.anna.subject.to_string(), "assigned".to_string()),
            (carol.subject.to_string(), "mention".to_string()),
        ],
        "{d:?}"
    );
    assert_eq!(d[0].title, "Assigned to you: comment on Budget");
    assert_eq!(d[0].body, "Bert: @Anna check this, @Carol fyi");
    let kinds: Vec<Option<String>> = w
        .inbox_items()
        .await
        .iter()
        .map(|r| text(r, NOTIFICATION_KIND))
        .collect();
    assert_eq!(kinds, vec![Some("assigned".to_string())], "Anna's Inbox");
}

/// Sets attribute `key` of the first `taskItem` in a document body.
fn set_task_item_attr(map: &loro::LoroMap, key: &str, value: &str) -> bool {
    use loro::{Container, ValueOrContainer};
    let is_item = matches!(
        map.get("nodeName"),
        Some(ValueOrContainer::Value(v)) if v.as_string().map(|s| s.as_str()) == Some("taskItem")
    );
    if is_item {
        if let Some(ValueOrContainer::Container(Container::Map(attrs))) = map.get("attributes") {
            attrs.insert(key, value).unwrap();
            return true;
        }
    }
    let Some(ValueOrContainer::Container(Container::List(children))) = map.get("children") else {
        return false;
    };
    for i in 0..children.len() {
        if let Some(ValueOrContainer::Container(Container::Map(child))) = children.get(i) {
            if set_task_item_attr(&child, key, value) {
                return true;
            }
        }
    }
    false
}

/// What the document editor does for `/assign`: the task's subject is known
/// before it is saved, the item points at it and the document is saved,
/// then the task is saved with its assignees and `about` the document.
async fn assign_doc_item(
    w: &World,
    agent: &Agent,
    document: &str,
    body: &str,
    assignees: &[&Agent],
    legacy_spelling: bool,
) -> String {
    let mut builder = CommitBuilder::new("placeholder".into());
    builder.set(urls::PARENT.into(), Value::AtomicUrl(document.into()));
    builder.set(urls::ABOUT.into(), Value::AtomicUrl(document.into()));
    builder.set(ASSIGNEES.into(), agents(assignees));
    let task_commit = Commit::create_did(builder, agent, &w.store).await.unwrap();
    let task = task_commit.subject.to_string();
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };

    let subject = Subject::from(document.to_string());
    let resource = w.store.get_resource(&subject).await.unwrap();
    let doc = resource.build_state_doc().unwrap();
    let vv = doc.oplog_vv();
    crate::document_markdown::write_document_text(doc.doc(), body).unwrap();
    // The app writes the subject as it has it, in either spelling.
    let attr = if legacy_spelling {
        crate::identifiers::to_legacy_scheme(&task)
    } else {
        crate::identifiers::canonicalize_scheme(&task)
    };
    assert!(set_task_item_attr(&doc.doc().get_map("doc"), "task", &attr));
    doc.commit();
    let mut builder = CommitBuilder::new(subject);
    builder.set_loro_update(doc.export_updates_since(&vv));
    let commit = builder.sign(agent, &w.store, &resource).await.unwrap();
    w.store.apply_commit(commit, &opts).await.unwrap();

    w.store.apply_commit(task_commit, &opts).await.unwrap();
    task
}

#[tokio::test]
async fn an_assigned_document_item_names_the_document_and_the_item() {
    let w = World::new().await;
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let document = create_as(
        &w.store,
        &w.bert,
        urls::DOCUMENT_V2,
        Some(&team),
        "Plan",
        vec![],
    )
    .await;
    let n = w.notifier();
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());

    let task = assign_doc_item(
        &w,
        &w.bert,
        &document,
        "Intro\n\n- [ ] Call the plumber\n- [ ] Not this one",
        &[&w.anna],
        false,
    )
    .await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, w.anna.subject.to_string());
    assert_eq!(d[0].kind, "assigned");
    assert_eq!(pure(&d[0].about), pure(&document), "opens the document");
    assert_eq!(d[0].title, "Bert assigned you something in Plan");
    assert_eq!(d[0].body, "Call the plumber");
    let items = w.inbox_items().await;
    assert_eq!(items.len(), 1);
    assert_eq!(
        text(&items[0], NOTIFICATION_SOURCE).map(|s| pure(&s)),
        Some(pure(&task)),
        "the task is the source, so the app opens the item"
    );
}

#[tokio::test]
async fn a_person_and_a_document_without_a_name_are_not_told_by_id() {
    let w = World::new().await;
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let document = create_as(
        &w.store,
        &w.bert,
        urls::DOCUMENT_V2,
        Some(&team),
        "",
        vec![],
    )
    .await;
    w.store.remove_resource(&w.bert.subject).await.unwrap();
    let n = w.notifier();
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());

    assign_doc_item(&w, &w.bert, &document, "- [ ] One", &[&w.anna], false).await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].title, "Someone assigned you something in an item");

    let owner = n.owners().await.remove(&pure(&w.inbox)).unwrap();
    let mut q = Queued {
        agent: owner.agent.clone(),
        about: pure(&document),
        kind: "changed".into(),
        first_at: 1,
        last_at: 1,
        count: 1,
        actors: vec![w.bert.subject.to_string()],
        // A property this server does not hold.
        props: [format!("atomic:prop:{}", "a".repeat(43))].into(),
        source: None,
        action_required: false,
        title: None,
        body: None,
        item: None,
    };
    assert_eq!(
        n.texts(&owner, &q).await,
        ("Changed: an item".into(), "1 change by Someone".into())
    );
    q.kind = "created".into();
    let mut owner = owner;
    owner.prefs.language = "nl".into();
    assert_eq!(
        n.texts(&owner, &q).await,
        ("Nieuw: een item".into(), "Toegevoegd door Iemand".into())
    );
}

#[tokio::test]
async fn an_assigned_document_item_in_dutch() {
    let w = World::new().await;
    edit_as(
        &w.store,
        &w.anna,
        &w.inbox,
        NOTIFY_LANGUAGE,
        Value::String("nl".into()),
    )
    .await;
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let document = create_as(
        &w.store,
        &w.bert,
        urls::DOCUMENT_V2,
        Some(&team),
        "Plan",
        vec![],
    )
    .await;
    let n = w.notifier();
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());

    assign_doc_item(
        &w,
        &w.bert,
        &document,
        "- [ ] Bel de loodgieter",
        &[&w.anna],
        true,
    )
    .await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].title, "Bert heeft je iets toegewezen in Plan");
    assert_eq!(d[0].body, "Bel de loodgieter");
}

#[tokio::test]
async fn taking_a_document_item_yourself_is_quiet() {
    let w = World::new().await;
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let document = create_as(
        &w.store,
        &w.anna,
        urls::DOCUMENT_V2,
        Some(&team),
        "Plan",
        vec![],
    )
    .await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    assign_doc_item(&w, &w.anna, &document, "- [ ] Mine", &[&w.anna], false).await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    assert!(w.inbox_items().await.is_empty());
}

/// One piece of a line in a document body: text, or an `@` resource.
enum Part<'a> {
    Text(&'a str),
    At(&'a str),
}

/// Appends a line to the body of `document` as `agent`, in one signed commit,
/// like the editor: a paragraph, or (with `task`) an assigned checklist item.
async fn add_doc_line(
    w: &World,
    agent: &Agent,
    document: &str,
    parts: &[Part<'_>],
    task: Option<&str>,
) {
    use loro::{LoroList, LoroMap, LoroText};
    fn node(parent: &LoroList, name: &str, attrs: &[(&str, &str)]) -> LoroList {
        let map = parent.push_container(LoroMap::new()).unwrap();
        map.insert("nodeName", name).unwrap();
        let a = map.insert_container("attributes", LoroMap::new()).unwrap();
        for (k, v) in attrs {
            a.insert(k, *v).unwrap();
        }
        map.insert_container("children", LoroList::new()).unwrap()
    }
    let subject = Subject::from(document.to_string());
    let resource = w.store.get_resource(&subject).await.unwrap();
    let state = resource.build_state_doc().unwrap();
    let vv = state.oplog_vv();
    let root = state.doc().get_map("doc");
    let children = match root.get("children") {
        Some(loro::ValueOrContainer::Container(loro::Container::List(list))) => list,
        _ => {
            root.insert("nodeName", "doc").unwrap();
            root.insert_container("attributes", LoroMap::new()).unwrap();
            root.insert_container("children", LoroList::new()).unwrap()
        }
    };
    let line_parent = match task {
        Some(task) => {
            let list = node(&children, "taskList", &[]);
            node(&list, "taskItem", &[("checked", "false"), ("task", task)])
        }
        None => children,
    };
    let paragraph = node(&line_parent, "paragraph", &[]);
    for part in parts {
        match part {
            Part::Text(t) => {
                let text = paragraph.push_container(LoroText::new()).unwrap();
                text.insert(0, t).unwrap();
            }
            Part::At(s) => {
                node(&paragraph, "atomic-data-resource-inline", &[("subject", s)]);
            }
        }
    }
    state.commit();
    let mut builder = CommitBuilder::new(subject);
    builder.set_loro_update(state.export_updates_since(&vv));
    let commit = builder.sign(agent, &w.store, &resource).await.unwrap();
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };
    w.store.apply_commit(commit, &opts).await.unwrap();
}

async fn shared_document(w: &World, members: &[&Agent], name: &str) -> String {
    let team = team(w, members).await;
    create_as(
        &w.store,
        &w.bert,
        urls::DOCUMENT_V2,
        Some(&team),
        name,
        vec![],
    )
    .await
}

#[tokio::test]
async fn a_mention_in_a_document_tells_the_person_once() {
    let w = World::new().await;
    let carol = person(&w.store, "Carol").await;
    let document = shared_document(&w, &[&w.anna, &w.bert, &carol], "Plan").await;
    let n = w.notifier();
    assert!(n.tick(crate::utils::now()).await.unwrap().is_empty());

    let anna = w.anna.subject.to_string();
    add_doc_line(
        &w,
        &w.bert,
        &document,
        &[
            Part::Text("Can "),
            Part::At(&anna),
            Part::Text("  check the   numbers? "),
        ],
        None,
    )
    .await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, anna);
    assert_eq!(d[0].kind, "mention");
    assert_eq!(pure(&d[0].about), pure(&document), "opens the document");
    assert_eq!(d[0].title, "Mentioned in Plan");
    assert_eq!(d[0].body, "Bert: Can @Anna check the numbers?");
    let items = w.inbox_items().await;
    assert_eq!(items.len(), 1);
    assert_eq!(
        text(&items[0], NOTIFICATION_KIND).as_deref(),
        Some("mention")
    );
    // No line to point at: the notifier's own `<about>#mention-<time>`, so
    // the app opens the document.
    let source = text(&items[0], NOTIFICATION_SOURCE).unwrap();
    assert!(source.contains("#mention-"), "{source}");

    // An edit that mentions nobody new tells nobody; a new mention tells
    // only the one it adds.
    add_doc_line(&w, &w.bert, &document, &[Part::Text("More text")], None).await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    let carol_id = carol.subject.to_string();
    add_doc_line(&w, &w.bert, &document, &[Part::At(&carol_id)], None).await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, carol_id);
    assert_eq!(d[0].body, "Bert: @Carol");
    assert_eq!(w.inbox_items().await.len(), 1, "Anna heard once");

    // Per mention, like comments: Anna mentioned again in another section
    // hears about that line (her unread notification counts it).
    add_doc_line(
        &w,
        &w.bert,
        &document,
        &[Part::Text("Section two: "), Part::At(&anna)],
        None,
    )
    .await;
    let d = n.tick(later()).await.unwrap();
    assert_eq!(d.len(), 1, "{d:?}");
    assert_eq!(d[0].agent, anna);
    assert_eq!(d[0].body, "Bert: Section two: @Anna");
}

#[tokio::test]
async fn a_document_edit_without_resource_nodes_is_not_read() {
    let w = World::new().await;
    let document = shared_document(&w, &[&w.anna, &w.bert], "Plan").await;
    add_doc_line(&w, &w.bert, &document, &[Part::Text("Just text")], None).await;
    let anna = w.anna.subject.to_string();
    add_doc_line(&w, &w.bert, &document, &[Part::At(&anna)], None).await;
    let drive = drive_of(
        &w.store,
        &w.store
            .get_resource(&Subject::from(document.clone()))
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    let flags: Vec<bool> = w
        .store
        .drive_events(&drive, 0, 100)
        .iter()
        .filter(|e| pure(&e.subject) == pure(&document))
        .map(|e| e.resource_nodes)
        .collect();
    // Created, the text line, the line with the mention.
    assert_eq!(flags, vec![false, false, true]);
}

#[tokio::test]
async fn own_muted_unreadable_and_non_agent_mentions_in_a_document_are_quiet() {
    let w = World::new().await;
    let carol = person(&w.store, "Carol").await;
    // Carol is not in this drive.
    let document = shared_document(&w, &[&w.anna, &w.bert], "Plan").await;
    let other = create_as(
        &w.store,
        &w.bert,
        urls::DOCUMENT_V2,
        Some(&document),
        "Other doc",
        vec![],
    )
    .await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    let bert = w.bert.subject.to_string();
    let carol_id = carol.subject.to_string();
    add_doc_line(&w, &w.bert, &document, &[Part::At(&bert)], None).await;
    add_doc_line(&w, &w.bert, &document, &[Part::At(&other)], None).await;
    add_doc_line(&w, &w.bert, &document, &[Part::At(&carol_id)], None).await;
    assert!(n.tick(later()).await.unwrap().is_empty());

    edit_as(
        &w.store,
        &w.anna,
        &w.inbox,
        MUTED_KINDS,
        Value::Json(serde_json::json!(["mention"])),
    )
    .await;
    let anna = w.anna.subject.to_string();
    add_doc_line(&w, &w.bert, &document, &[Part::At(&anna)], None).await;
    assert!(n.tick(later()).await.unwrap().is_empty());
    assert!(w.inbox_items().await.is_empty());
}

/// `/assign` on a line that mentions the assignee, saved in one commit (the
/// editor saves the document before the task): only `assigned`. Someone else
/// mentioned on that line still hears about the mention.
#[tokio::test]
async fn a_mention_on_a_line_assigned_to_them_is_only_an_assignment() {
    let w = World::new().await;
    let carol = person(&w.store, "Carol").await;
    let document = shared_document(&w, &[&w.anna, &w.bert, &carol], "Plan").await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    let mut builder = CommitBuilder::new("placeholder".into());
    builder.set(
        urls::PARENT.into(),
        Value::AtomicUrl(document.clone().into()),
    );
    builder.set(
        urls::ABOUT.into(),
        Value::AtomicUrl(document.clone().into()),
    );
    builder.set(ASSIGNEES.into(), agents(&[&w.anna]));
    let task_commit = Commit::create_did(builder, &w.bert, &w.store)
        .await
        .unwrap();
    let task = task_commit.subject.to_string();
    let anna = w.anna.subject.to_string();
    let carol_id = carol.subject.to_string();
    add_doc_line(
        &w,
        &w.bert,
        &document,
        &[
            Part::At(&anna),
            Part::Text(" call the plumber with "),
            Part::At(&carol_id),
        ],
        Some(&task),
    )
    .await;
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };
    w.store.apply_commit(task_commit, &opts).await.unwrap();

    let mut d = n.tick(later()).await.unwrap();
    d.sort_by(|a, b| a.kind.cmp(&b.kind));
    let got: Vec<(String, String)> = d
        .iter()
        .map(|d| (d.agent.clone(), d.kind.clone()))
        .collect();
    assert_eq!(
        got,
        vec![
            (anna.clone(), "assigned".to_string()),
            (carol_id.clone(), "mention".to_string()),
        ],
        "{d:?}"
    );
    assert_eq!(d[0].body, "call the plumber with");
    assert_eq!(d[1].body, "Bert: @Anna call the plumber with @Carol");
}

/// The task of a document item, readable by Anna (in the team drive), about
/// a document only Bert can read: no title or item text reaches her.
#[tokio::test]
async fn an_item_of_a_document_they_cannot_read_is_quiet() {
    let w = World::new().await;
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let private = create_as(
        &w.store,
        &w.bert,
        urls::DRIVE,
        None,
        "Bert's",
        vec![
            (urls::WRITE, agents(&[&w.bert])),
            (urls::READ, agents(&[&w.bert])),
        ],
    )
    .await;
    let document = create_as(
        &w.store,
        &w.bert,
        urls::DOCUMENT_V2,
        Some(&private),
        "Secret plan",
        vec![],
    )
    .await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    // Classless, like the editor's: in the team drive, about the document.
    let mut builder = CommitBuilder::new("placeholder".into());
    builder.set(urls::PARENT.into(), Value::AtomicUrl(team.into()));
    builder.set(urls::ABOUT.into(), Value::AtomicUrl(document.into()));
    builder.set(ASSIGNEES.into(), agents(&[&w.anna]));
    let commit = Commit::create_did(builder, &w.bert, &w.store)
        .await
        .unwrap();
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };
    w.store.apply_commit(commit, &opts).await.unwrap();
    assert!(n.tick(later()).await.unwrap().is_empty());
    assert!(w.inbox_items().await.is_empty());
}

/// The editor saves the document, then the task. When the notifier's round
/// falls between the two, a mention in the item waits for the task: its
/// assignee is told once, as `assigned`; anyone else mentioned there still
/// hears about the mention.
#[tokio::test]
async fn a_mention_in_an_item_whose_task_comes_later_skips_only_the_assignee() {
    let w = World::new().await;
    let carol = person(&w.store, "Carol").await;
    let document = shared_document(&w, &[&w.anna, &w.bert, &carol], "Plan").await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();

    let mut builder = CommitBuilder::new("placeholder".into());
    builder.set(
        urls::PARENT.into(),
        Value::AtomicUrl(document.clone().into()),
    );
    builder.set(
        urls::ABOUT.into(),
        Value::AtomicUrl(document.clone().into()),
    );
    builder.set(ASSIGNEES.into(), agents(&[&w.anna]));
    let task_commit = Commit::create_did(builder, &w.bert, &w.store)
        .await
        .unwrap();
    let task = task_commit.subject.to_string();
    let anna = w.anna.subject.to_string();
    let carol_id = carol.subject.to_string();
    add_doc_line(
        &w,
        &w.bert,
        &document,
        &[Part::At(&anna), Part::Text(" and "), Part::At(&carol_id)],
        Some(&crate::identifiers::to_legacy_scheme(&task)),
    )
    .await;
    assert!(
        n.tick(crate::utils::now()).await.unwrap().is_empty(),
        "waiting for the task"
    );
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };
    w.store.apply_commit(task_commit, &opts).await.unwrap();

    let mut d = n.tick(later()).await.unwrap();
    d.sort_by(|a, b| a.kind.cmp(&b.kind));
    let got: Vec<(String, String)> = d
        .iter()
        .map(|d| (d.agent.clone(), d.kind.clone()))
        .collect();
    assert_eq!(
        got,
        vec![
            (anna.clone(), "assigned".to_string()),
            (carol_id.clone(), "mention".to_string()),
        ],
        "{d:?}"
    );
    assert_eq!(d[1].body, "Bert: @Anna and @Carol");
}

/// Bert makes a drive with an Inbox that mails and pushes to him and follows
/// the council, then gives the drive to `to`. Returns the drive and the Inbox.
async fn given_away(w: &World, to: &Agent) -> (String, String) {
    let drive = create_as(
        &w.store,
        &w.bert,
        urls::DRIVE,
        None,
        "For you",
        vec![
            (urls::WRITE, agents(&[&w.bert])),
            (urls::READ, agents(&[&w.bert])),
        ],
    )
    .await;
    let inbox = create_as(
        &w.store,
        &w.bert,
        INBOX_CLASS,
        Some(&drive),
        "Inbox",
        vec![(NOTIFY_EMAIL, Value::String("bert@example.test".into()))],
    )
    .await;
    push_as(w, &w.bert, &inbox, "https://push.example.test/up/bert").await;
    let follow = vec![
        (urls::ABOUT, Value::AtomicUrl(w.council.as_str().into())),
        (FOLLOW_LEVEL, Value::String("everything".into())),
    ];
    create_as(&w.store, &w.bert, FOLLOW, Some(&inbox), "Follow", follow).await;
    edit_as(&w.store, &w.bert, &drive, urls::READ, agents(&[to])).await;
    edit_as(&w.store, &w.bert, &drive, urls::WRITE, agents(&[to])).await;
    (drive, inbox)
}

/// `agent` names `drive` as their private drive.
async fn name_drive(w: &World, agent: &Agent, drive: &str) {
    let named = Value::AtomicUrl(drive.into());
    let profile = agent.subject.as_str();
    edit_as(&w.store, agent, profile, urls::PRIVATE_DRIVE, named).await;
}

/// A drive Anna made herself and her agent names, as older accounts have.
async fn older_drive(w: &World) -> String {
    let own = vec![
        (urls::WRITE, agents(&[&w.anna])),
        (urls::READ, agents(&[&w.anna])),
    ];
    let drive = create_as(&w.store, &w.anna, urls::DRIVE, None, "Older", own).await;
    name_drive(w, &w.anna, &drive).await;
    drive
}

async fn push_as(w: &World, by: &Agent, inbox: &str, endpoint: &str) {
    let props = vec![(PUSH_ENDPOINT, Value::String(endpoint.into()))];
    create_as(&w.store, by, PUSH_REGISTRATION, Some(inbox), "Phone", props).await;
}

#[tokio::test]
async fn an_inbox_from_someone_else_fills_and_sends_nothing_out() {
    let w = World::new().await;
    let carl = person(&w.store, "Carl").await;
    let team = team(&w, &[&w.anna, &carl]).await;
    given_away(&w, &carl).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    let row = create_as(&w.store, &w.anna, MEETING, Some(&team), "Secret", vec![]).await;
    edit_as(&w.store, &w.anna, &row, ASSIGNEES, agents(&[&carl])).await;
    let told: Vec<_> = n.tick(later()).await.unwrap();
    assert!(told.iter().any(|d| d.kind == "assigned"), "{told:?}");
    for d in &told {
        assert_eq!(d.email, None, "{d:?}");
        assert!(d.push_endpoints.is_empty(), "{d:?}");
    }

    // Carl's app keeps his address in his private drive.
    let home = w.store.ensure_private_drive_for(&carl).await.unwrap();
    let mail = vec![(NOTIFY_EMAIL, Value::String("carl@example.test".into()))];
    let inbox = create_as(&w.store, &carl, INBOX_CLASS, Some(&home), "Inbox", mail).await;
    push_as(&w, &carl, &inbox, "https://push.example.test/up/carl").await;
    let owner = n.owners().await.remove(&pure(&inbox)).unwrap();
    assert_eq!(owner.prefs.email.as_deref(), Some("carl@example.test"));
    assert_eq!(
        owner.prefs.push_endpoints,
        vec!["https://push.example.test/up/carl".to_string()]
    );
}

/// Writes `props` on `subject` the way a peer's sync does: without a commit.
async fn sync_as(w: &World, by: &Agent, drive: &str, subject: &str, props: &[(&str, Value)]) {
    use crate::sync::{engine, protocol};
    let pure = Subject::from(subject).pure_id();
    let doc = w
        .store
        .get_resource(&Subject::from(subject))
        .await
        .unwrap()
        .build_state_doc()
        .unwrap();
    for (p, v) in props {
        doc.set_property(p, v).unwrap();
    }
    let bytes = doc.export_snapshot();
    for frame in protocol::encode_sync_push_chunks(drive, &[(pure.as_str(), &bytes[..])]) {
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let taken = engine::import_sync_push(&push, &w.store, &ForAgent::from(by), false).await;
        assert_eq!(taken.ok().map(|t| t.0), Some(1));
    }
}

/// An Inbox and a device that were folders first, in a drive two people
/// wrote, which is not a private drive once it has one writer.
#[tokio::test]
async fn only_the_private_drive_sends_out() {
    for (made_by_anna, synced) in [(false, true), (false, false), (true, false)] {
        let w = World::new().await;
        let maker = if made_by_anna { &w.anna } else { &w.bert };
        let both = vec![
            (urls::WRITE, agents(&[&w.anna, &w.bert])),
            (urls::READ, agents(&[&w.anna, &w.bert])),
        ];
        let drive = create_as(&w.store, maker, urls::DRIVE, None, "Ours", both).await;
        let inbox = create_as(&w.store, &w.anna, urls::FOLDER, Some(&drive), "A", vec![]).await;
        let device = create_as(&w.store, &w.anna, urls::FOLDER, Some(&inbox), "B", vec![]).await;
        let class = |c: &str| (urls::IS_A, Value::ResourceArray(vec![c.into()]));
        let text = |s: &str| Value::String(s.into());
        for (subject, props) in [
            (
                &inbox,
                [
                    class(INBOX_CLASS),
                    (NOTIFY_EMAIL, text("bert@example.test")),
                ],
            ),
            (
                &device,
                [
                    class(PUSH_REGISTRATION),
                    (PUSH_ENDPOINT, text("https://push.example.test/up/bert")),
                ],
            ),
        ] {
            if synced {
                sync_as(&w, &w.bert, &drive, subject, &props).await;
            } else {
                for (p, v) in props.into_iter().rev() {
                    edit_as(&w.store, &w.bert, subject, p, v).await;
                }
                edit_as(&w.store, &w.anna, subject, urls::NAME, text("Old papers")).await;
            }
        }
        edit_as(&w.store, &w.bert, &drive, urls::READ, agents(&[&w.anna])).await;
        edit_as(&w.store, &w.bert, &drive, urls::WRITE, agents(&[&w.anna])).await;
        let owners = w.notifier().owners().await;
        let given = &owners[&pure(&inbox)];
        let row = w
            .store
            .get_resource(&Subject::from(inbox.as_str()))
            .await
            .unwrap();
        assert!(w.notifier().set_by(&row, &w.anna.subject.to_string()).await);
        assert_eq!(given.agent, w.anna.subject.to_string());
        assert_eq!(given.prefs.email, None, "{made_by_anna} {synced}");
        assert!(given.prefs.push_endpoints.is_empty());
        assert_eq!(given.drive, InboxDrive::Other);
        assert_eq!(owners[&pure(&w.inbox)].drive, InboxDrive::Derived);
    }
}

#[tokio::test]
async fn an_own_inbox_goes_before_one_that_was_given() {
    let w = World::new().await;
    let dirk = Agent::new(Some("Dirk")).unwrap();
    w.store
        .add_resource(&dirk.to_resource().unwrap())
        .await
        .unwrap();
    // Several, since a map has no order.
    for _ in 0..4 {
        given_away(&w, &w.anna).await;
        given_away(&w, &dirk).await;
    }
    let team = team(&w, &[&w.anna, &w.bert, &dirk]).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    let row = create_as(&w.store, &w.bert, MEETING, Some(&team), "Plan", vec![]).await;
    edit_as(&w.store, &w.bert, &row, ASSIGNEES, agents(&[&w.anna])).await;
    let told = n.tick(later()).await.unwrap();
    let [told] = told.as_slice() else {
        panic!("{told:?}");
    };
    assert_eq!(told.email.as_deref(), Some("anna@example.test"));
    assert_eq!(w.inbox_items().await.len(), 1);

    // Dirk has a private drive without an Inbox: he gets one there.
    let own = vec![
        (urls::WRITE, agents(&[&dirk])),
        (urls::READ, agents(&[&dirk])),
    ];
    let private = create_as(&w.store, &dirk, urls::DRIVE, None, "Dirk", own).await;
    edit_as(
        &w.store,
        &dirk,
        dirk.subject.as_str(),
        urls::PRIVATE_DRIVE,
        Value::AtomicUrl(private.as_str().into()),
    )
    .await;
    let row = create_as(&w.store, &w.bert, MEETING, Some(&team), "Next", vec![]).await;
    edit_as(&w.store, &w.bert, &row, ASSIGNEES, agents(&[&dirk])).await;
    let told = n.tick(later() + 60_000).await.unwrap();
    assert_eq!(told.len(), 1, "{told:?}");
    let drive = w.store.get_resource(&Subject::from(private)).await.unwrap();
    let inbox = subjects(&drive, INBOX);
    let owners = n.owners().await;
    assert_eq!(owners[&pure(&inbox[0])].drive, InboxDrive::Named);
    let written = w
        .store
        .get_resource(&Subject::from(told[0].notification.clone()))
        .await
        .unwrap();
    assert_eq!(
        text(&written, urls::PARENT).map(|p| pure(&p)),
        Some(pure(&inbox[0]))
    );
}

/// A device that was offline sends the drive before the Inbox it made.
#[tokio::test]
async fn an_inbox_that_has_not_arrived_yet_is_not_replaced() {
    let w = World::new().await;
    let drive = older_drive(&w).await;
    let on_its_way = "atomic:inboxThatIsNotHereYet";
    let link = Value::AtomicUrl(on_its_way.into());
    edit_as(&w.store, &w.anna, &drive, INBOX, link).await;
    assert_eq!(ensure_inbox(&w.store, &drive).await.unwrap(), on_its_way);
    let drive = w.store.get_resource(&drive.into()).await.unwrap();
    assert_eq!(drive.get(INBOX).unwrap().to_string(), on_its_way);
}

#[tokio::test]
async fn addresses_in_an_inbox_the_server_made_keep_working() {
    let w = World::new().await;
    let drive = older_drive(&w).await;
    let inbox = ensure_inbox(&w.store, &drive).await.unwrap();
    let mail = |a: &str| Value::String(a.into());
    let server = w.store.get_default_agent().unwrap();
    edit_as(&w.store, &server, &inbox, NOTIFY_EMAIL, mail("a@x.test")).await;
    let n = w.notifier();
    let email = |owners: HashMap<String, Owner>| owners[&pure(&inbox)].prefs.email.clone();
    assert_eq!(email(n.owners().await).as_deref(), Some("a@x.test"));
    edit_as(&w.store, &w.anna, &inbox, NOTIFY_EMAIL, mail("b@x.test")).await;
    assert_eq!(email(n.owners().await).as_deref(), Some("b@x.test"));

    // A device somebody else registered is not Anna's.
    push_as(&w, &w.bert, &inbox, "https://push.example.test/up/bert").await;
    let owners = n.owners().await;
    assert!(owners[&pure(&inbox)].prefs.push_endpoints.is_empty());

    // As a synced copy has it: no commits kept, the creation says who.
    let anna = &w.inbox;
    let prefix = Subject::from(anna.clone()).pure_id();
    for row in w.store.kv.scan_prefix(Tree::Envelopes, prefix.as_bytes()) {
        w.store.kv.remove(Tree::Envelopes, &row.unwrap().0).unwrap();
    }
    let owners = n.owners().await;
    assert_eq!(
        owners[&pure(anna)].prefs.email.as_deref(),
        Some("anna@example.test")
    );
}

#[tokio::test]
async fn the_derived_private_drive_goes_before_an_older_one() {
    let w = World::new().await;
    let older = older_drive(&w).await;
    // Several, since the lowest id wins between equals.
    for _ in 0..8 {
        let mail = vec![(NOTIFY_EMAIL, Value::String("older@example.test".into()))];
        create_as(&w.store, &w.anna, INBOX_CLASS, Some(&older), "Inbox", mail).await;
    }
    let team = team(&w, &[&w.anna, &w.bert]).await;
    let n = w.notifier();
    n.tick(crate::utils::now()).await.unwrap();
    let row = create_as(&w.store, &w.bert, MEETING, Some(&team), "Plan", vec![]).await;
    edit_as(&w.store, &w.bert, &row, ASSIGNEES, agents(&[&w.anna])).await;
    let told = n.tick(later()).await.unwrap();
    let [told] = told.as_slice() else {
        panic!("{told:?}");
    };
    assert_eq!(told.email.as_deref(), Some("anna@example.test"));
    assert_eq!(w.inbox_items().await.len(), 1);
}

/// What an Inbox says about how to reach its owner, without the address.
async fn set_preferences(w: &World, by: &Agent, inbox: &str) {
    let text = |s: &str| Value::String(s.into());
    let muted = Value::Json(serde_json::json!(["comment"]));
    for (p, v) in [
        (EMAIL_FREQUENCY, text("daily")),
        (NOTIFY_LANGUAGE, text("nl")),
        (MUTED_KINDS, muted),
    ] {
        edit_as(&w.store, by, inbox, p, v).await;
    }
}

#[tokio::test]
async fn the_inbox_of_the_named_drive_keeps_its_preferences() {
    let w = World::new().await;
    let n = w.notifier();
    let kept = |owner: &Owner| {
        assert_eq!(owner.prefs.email_frequency, Frequency::Daily);
        assert_eq!(owner.prefs.language, "nl");
        assert_eq!(owner.prefs.muted_kinds, vec!["comment".to_string()]);
    };

    // Her own older drive: private, so its address counts.
    let older = older_drive(&w).await;
    let inbox = ensure_inbox(&w.store, &older).await.unwrap();
    let mail = Value::String("older@example.test".into());
    edit_as(&w.store, &w.anna, &inbox, NOTIFY_EMAIL, mail).await;
    set_preferences(&w, &w.anna, &inbox).await;
    let owner = n.private_owner(w.anna.subject.as_str()).await.unwrap();
    assert_eq!(owner.inbox, pure(&inbox));
    assert_eq!(owner.drive, InboxDrive::Named);
    assert_eq!(owner.prefs.email.as_deref(), Some("older@example.test"));
    kept(&owner);

    // A drive somebody else made: it fills, and its address does not count.
    let dirk = person(&w.store, "Dirk").await;
    let (drive, inbox) = given_away(&w, &dirk).await;
    let link = Value::AtomicUrl(inbox.as_str().into());
    edit_as(&w.store, &dirk, &drive, INBOX, link).await;
    set_preferences(&w, &dirk, &inbox).await;
    name_drive(&w, &dirk, &drive).await;
    let owner = n.private_owner(dirk.subject.as_str()).await.unwrap();
    assert_eq!(owner.inbox, pure(&inbox));
    assert_eq!(owner.drive, InboxDrive::Other);
    assert_eq!(owner.prefs.email, None);
    kept(&owner);
}

#[tokio::test]
async fn a_known_owner_keeps_their_devices() {
    let w = World::new().await;
    older_drive(&w).await;
    push_as(&w, &w.anna, &w.inbox, "https://push.example.test/up/anna").await;
    let n = w.notifier();
    let anna = w.anna.subject.to_string();
    let mut owners = HashMap::from([(
        anna.clone(),
        n.owners().await.remove(&pure(&w.inbox)).unwrap(),
    )]);
    let owner = n.owner_for(&anna, &mut owners).await.unwrap();
    assert_eq!(owner.inbox, pure(&w.inbox));
    assert_eq!(owner.prefs.push_endpoints.len(), 1);
    assert_eq!(owners[&anna].prefs.push_endpoints.len(), 1);
}
