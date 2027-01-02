use super::*;
use crate::{agents::Agent, commit::CommitBuilder, Commit};

const MEETING: &str = "https://example.test/classes/Meeting";
const GROUP: &str = "https://example.test/classes/Group";
const START: &str = "https://example.test/properties/start";
const END: &str = "https://example.test/properties/end";
const ROOM: &str = "https://example.test/properties/room";
const STATUS: &str = "https://example.test/properties/status";
const LEVEL: &str = "https://example.test/properties/level";
const OF: &str = "https://example.test/properties/group";
const MEMBERS: &str = "https://example.test/properties/members";
const KIND: &str = "https://example.test/properties/kind";
const ATTENDS: &str = "https://example.test/properties/attends";

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789a";
/// 4 March 2027, 19:00 UTC.
const AT: i64 = 1_804_186_800_000;
const NOW: i64 = AT - 30 * DAY_MS;

struct World {
    store: Db,
    anna: Agent,
    bert: Agent,
    home: String,
    team: String,
    closed: String,
}

async fn create(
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

async fn edit(store: &Db, agent: &Agent, subject: &str, prop: &str, value: Value) {
    let mut r = store.get_resource(&Subject::from(subject)).await.unwrap();
    r.set_unsafe(prop.into(), value).unwrap();
    r.save_as(agent, store).await.unwrap();
}

fn agents(list: &[&Agent]) -> Value {
    Value::ResourceArray(list.iter().map(|a| a.subject.to_string().into()).collect())
}

fn links(list: &[&str]) -> Value {
    Value::ResourceArray(list.iter().map(|s| (*s).into()).collect())
}

fn mapping(extra: serde_json::Value) -> Value {
    let mut m = serde_json::json!({
        "start": START,
        "end": END,
        "location": ROOM,
        "description": urls::DESCRIPTION,
        "privateTitle": "Taken",
        "cancelled": [{"path": [STATUS], "values": ["off"]}],
    });
    for (k, v) in extra.as_object().unwrap() {
        m[k] = v.clone();
    }
    Value::Json(m)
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
        let drive = |name: &'static str, by: Agent, read: Value| {
            let store = store.clone();
            async move {
                let write = agents(&[&by]);
                create(
                    &store,
                    &by,
                    urls::DRIVE,
                    None,
                    name,
                    vec![(urls::WRITE, write), (urls::READ, read)],
                )
                .await
            }
        };
        let home = store.ensure_private_drive_for(&anna).await.unwrap();
        let team = drive("Team", bert.clone(), agents(&[&anna, &bert])).await;
        let closed = drive("Closed", bert.clone(), agents(&[&anna, &bert])).await;
        World {
            store,
            anna,
            bert,
            home,
            team,
            closed,
        }
    }

    async fn meeting(&self, drive: &str, name: &str, extra: Vec<(&str, Value)>) -> String {
        let mut props = vec![(START, Value::Timestamp(AT))];
        props.extend(extra);
        create(&self.store, &self.bert, MEETING, Some(drive), name, props).await
    }

    async fn feed_in(&self, drive: &str, by: &Agent, extra: serde_json::Value) -> String {
        let feed = create(
            &self.store,
            by,
            CALENDAR_FEED,
            Some(drive),
            "Team, Anna",
            vec![
                (FEED_TOKEN, Value::String(TOKEN.into())),
                (FEED_CLASSES, links(&[MEETING])),
                (FEED_SOURCES, links(&[&self.team])),
                (FEED_PRIVATE_SOURCES, links(&[&self.closed])),
                (CALENDAR_MAPPING, mapping(extra)),
            ],
        )
        .await;
        self.sign(by, &feed).await;
        feed
    }

    /// `by` signs the settings that `feed` has now.
    async fn sign(&self, by: &Agent, feed: &str) {
        let r = self.store.get_resource(&feed.into()).await.unwrap();
        let signature = sign(by, feed, &Settings::of(&r).unwrap()).await.unwrap();
        edit(
            &self.store,
            by,
            feed,
            FEED_SIGNATURE,
            Value::String(signature),
        )
        .await;
    }

    async fn closed(&self, feed: &str) -> bool {
        render(&self.store, feed, TOKEN, NOW).await.is_none()
    }

    async fn feed(&self, extra: serde_json::Value) -> String {
        self.feed_in(&self.home, &self.anna, extra).await
    }

    /// The calendar, with its lines unfolded.
    async fn read(&self, feed: &str) -> String {
        render(&self.store, feed, TOKEN, NOW)
            .await
            .expect("a calendar")
            .replace("\r\n ", "")
    }
}

#[tokio::test]
async fn a_change_reaches_the_calendar_and_keeps_the_event() {
    let w = World::new().await;
    let folder = create(
        &w.store,
        &w.bert,
        urls::FOLDER,
        Some(&w.team),
        "Meetings",
        vec![],
    )
    .await;
    let m = w
        .meeting(
            &folder,
            "Visit; the park, west",
            vec![
                (ROOM, Value::String("Room 1".into())),
                (urls::DESCRIPTION, Value::String("One\ntwo".into())),
            ],
        )
        .await;
    let feed = w.feed(serde_json::json!({})).await;
    let before = w.read(&feed).await;
    assert!(before.starts_with("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"));
    assert!(before.ends_with("END:VCALENDAR\r\n"));
    assert!(before.contains("X-WR-CALNAME:Team\\, Anna\r\n"));
    assert!(before.contains(&format!("UID:{}\r\n", Subject::from(m.as_str()).pure_id())));
    assert!(before.contains("DTSTART:20270304T190000Z\r\nDTEND:20270304T200000Z\r\n"));
    assert!(before.contains("SUMMARY:Visit\\; the park\\, west\r\n"));
    assert!(before.contains("LOCATION:Room 1\r\n"));
    assert!(before.contains("DESCRIPTION:One\\ntwo\r\n"));
    assert!(before.contains("STATUS:CONFIRMED\r\n"));
    // The same calendar is the same text, whenever it is asked for.
    assert_eq!(
        render(&w.store, &feed, TOKEN, NOW).await,
        render(&w.store, &feed, TOKEN, NOW + 5_000).await
    );

    edit(&w.store, &w.bert, &m, START, Value::Timestamp(AT + DAY_MS)).await;
    edit(
        &w.store,
        &w.bert,
        &m,
        END,
        Value::Timestamp(AT + DAY_MS + 1_800_000),
    )
    .await;
    let after = w.read(&feed).await;
    assert_eq!(after.matches("BEGIN:VEVENT").count(), 1);
    assert!(after.contains("DTSTART:20270305T190000Z\r\nDTEND:20270305T193000Z\r\n"));

    edit(&w.store, &w.bert, &m, STATUS, Value::String("off".into())).await;
    assert!(w.read(&feed).await.contains("STATUS:CANCELLED\r\n"));

    let mut r = w.store.get_resource(&m.as_str().into()).await.unwrap();
    r.destroy(&w.store).await.unwrap();
    assert!(!w.read(&feed).await.contains("BEGIN:VEVENT"));
}

#[tokio::test]
async fn only_the_token_of_a_private_feed_opens_it() {
    let w = World::new().await;
    w.meeting(&w.team, "Plan", vec![]).await;
    let feed = w.feed(serde_json::json!({})).await;
    let other = TOKEN.replace('0', "1");
    assert_eq!(render(&w.store, &feed, &other, NOW).await, None);
    assert_eq!(render(&w.store, &feed, "", NOW).await, None);
    assert_eq!(render(&w.store, "atomic:nothing", TOKEN, NOW).await, None);
    assert_eq!(render(&w.store, &w.home, TOKEN, NOW).await, None);

    edit(
        &w.store,
        &w.anna,
        &feed,
        FEED_TOKEN,
        Value::String(other.clone()),
    )
    .await;
    // Not before its owner signed the new token.
    assert_eq!(render(&w.store, &feed, &other, NOW).await, None);
    w.sign(&w.anna, &feed).await;
    assert_eq!(render(&w.store, &feed, TOKEN, NOW).await, None);
    assert!(render(&w.store, &feed, &other, NOW).await.is_some());
    // Too short to be a secret.
    edit(
        &w.store,
        &w.anna,
        &feed,
        FEED_TOKEN,
        Value::String("1".into()),
    )
    .await;
    w.sign(&w.anna, &feed).await;
    assert_eq!(render(&w.store, &feed, "1", NOW).await, None);

    // In a drive that others read, a feed has no owner to read as.
    let shared = w.feed_in(&w.team, &w.bert, serde_json::json!({})).await;
    assert_eq!(render(&w.store, &shared, TOKEN, NOW).await, None);
}

/// The changes that make a feed of an existing resource, signed by `by`.
async fn into_feed(w: &World, by: &Agent, subject: &str) {
    for (property, value) in [
        (FEED_TOKEN, Value::String(TOKEN.into())),
        (FEED_CLASSES, links(&[MEETING])),
        (FEED_SOURCES, links(&[&w.team])),
        (CALENDAR_MAPPING, mapping(serde_json::json!({}))),
        // Last: the class needs the others.
        (urls::IS_A, links(&[CALENDAR_FEED])),
    ] {
        edit(&w.store, by, subject, property, value).await;
    }
    w.sign(by, subject).await;
}

/// `by` gives `subject` to `to` alone.
async fn give(w: &World, by: &Agent, subject: &str, to: &Agent) {
    for property in [urls::READ, urls::WRITE] {
        edit(&w.store, by, subject, property, agents(&[to])).await;
    }
}

/// `by` lets Bert read and write `subject`, or no longer.
async fn share(w: &World, by: &Agent, subject: &str, on: bool) {
    let with = if on { vec![&w.bert] } else { vec![] };
    for property in [urls::READ, urls::WRITE] {
        edit(&w.store, by, subject, property, agents(&with)).await;
    }
}

/// A drive of `by` that Anna and Bert both write, with a folder of Anna's.
async fn shared_folder(w: &World, by: &Agent) -> (String, String) {
    let both = || agents(&[&w.anna, &w.bert]);
    let rights = vec![(urls::WRITE, both()), (urls::READ, both())];
    let drive = create(&w.store, by, urls::DRIVE, None, "Shared", rights).await;
    let class = urls::FOLDER;
    let folder = create(&w.store, &w.anna, class, Some(&drive), "Notes", vec![]).await;
    (drive, folder)
}

#[tokio::test]
async fn a_feed_opens_only_with_the_signature_of_its_owner() {
    let w = World::new().await;
    w.meeting(&w.team, "Plan", vec![]).await;
    let name = || Value::String("Mine".into());

    // In a drive that someone else made and gave away.
    let rights = vec![
        (urls::WRITE, agents(&[&w.bert])),
        (urls::READ, agents(&[&w.bert])),
    ];
    let drive = create(&w.store, &w.bert, urls::DRIVE, None, "Theirs", rights).await;
    let feed = w.feed_in(&drive, &w.bert, serde_json::json!({})).await;
    assert!(!w.closed(&feed).await);
    give(&w, &w.bert, &feed, &w.anna).await;
    give(&w, &w.bert, &drive, &w.anna).await;
    assert!(w.closed(&feed).await);
    edit(&w.store, &w.anna, &feed, urls::NAME, name()).await;
    assert!(w.closed(&feed).await);

    // A signature is for one feed.
    let own = w.feed(serde_json::json!({})).await;
    assert!(w.read(&own).await.contains("SUMMARY:Plan"));
    let r = w.store.get_resource(&own.as_str().into()).await.unwrap();
    let signature = r.get(FEED_SIGNATURE).unwrap().clone();
    edit(&w.store, &w.anna, &feed, FEED_SIGNATURE, signature).await;
    assert!(w.closed(&feed).await);

    // What it does not cover, may change.
    edit(&w.store, &w.anna, &own, urls::NAME, name()).await;
    assert!(w.read(&own).await.contains("X-WR-CALNAME:Mine"));
}

#[tokio::test]
async fn a_changed_setting_closes_a_feed_until_its_owner_signs() {
    let w = World::new().await;
    w.meeting(&w.team, "Plan", vec![]).await;
    let feed = w.feed(serde_json::json!({})).await;
    for (property, value) in [
        (FEED_SOURCES, links(&[&w.team, &w.home])),
        (FEED_PRIVATE_SOURCES, links(&[])),
        (FEED_CLASSES, links(&[MEETING, urls::DRIVE])),
        (CALENDAR_MAPPING, mapping(serde_json::json!({"end": START}))),
    ] {
        share(&w, &w.anna, &feed, true).await;
        assert!(w.closed(&feed).await, "{property}");
        edit(&w.store, &w.bert, &feed, property, value).await;
        w.sign(&w.bert, &feed).await;
        share(&w, &w.anna, &feed, false).await;
        assert!(w.closed(&feed).await, "{property}");
        w.sign(&w.anna, &feed).await;
        assert!(w.read(&feed).await.contains("SUMMARY:Plan"), "{property}");
    }

    // The order of a list is no change.
    edit(
        &w.store,
        &w.anna,
        &feed,
        FEED_SOURCES,
        links(&[&w.home, &w.team]),
    )
    .await;
    assert!(!w.closed(&feed).await);
}

/// Whoever has the rights to it, and wherever it is.
#[tokio::test]
async fn a_resource_that_others_changed_is_no_feed() {
    let w = World::new().await;
    w.meeting(&w.team, "Plan", vec![]).await;
    let mine = || Value::String("Mine".into());

    // A note in the private drive, shared for a while.
    let home = Some(w.home.as_str());
    let note = create(&w.store, &w.anna, urls::FOLDER, home, "Note", vec![]).await;
    share(&w, &w.anna, &note, true).await;
    into_feed(&w, &w.bert, &note).await;
    assert!(w.closed(&note).await);
    share(&w, &w.anna, &note, false).await;
    assert!(w.closed(&note).await);
    // Nothing else kept it closed.
    w.sign(&w.anna, &note).await;
    assert!(!w.closed(&note).await);

    // A folder in a shared drive, whoever made that.
    for maker in [&w.bert, &w.anna] {
        let (drive, folder) = shared_folder(&w, maker).await;
        into_feed(&w, &w.bert, &folder).await;
        edit(&w.store, &w.anna, &folder, urls::NAME, mine()).await;
        give(&w, maker, &drive, &w.anna).await;
        assert!(w.closed(&folder).await);

        let home = || Value::AtomicUrl(w.home.as_str().into());
        edit(&w.store, &w.anna, &folder, urls::PARENT, home()).await;
        edit(&w.store, &w.anna, &folder, urls::DRIVE_PROP, home()).await;
        assert!(w.closed(&folder).await);

        // It is hers to open.
        w.sign(&w.anna, &folder).await;
        assert!(!w.closed(&folder).await);
    }
}

/// The same, for changes that arrive by sync without their commits.
#[tokio::test]
async fn a_synced_change_makes_no_feed() {
    use crate::sync::{engine, protocol};
    let w = World::new().await;
    w.meeting(&w.team, "Plan", vec![]).await;
    let (drive, folder) = shared_folder(&w, &w.bert).await;

    // Bert's own copy of the folder, changed there.
    let pure = Subject::from(folder.as_str()).pure_id();
    let bytes = w.store.get_loro_snapshot_bytes(&pure).unwrap();
    let doc = crate::loro::AtomicLoroDoc::from_snapshot(&bytes).unwrap();
    for (property, value) in [
        (urls::IS_A, links(&[CALENDAR_FEED])),
        (FEED_TOKEN, Value::String(TOKEN.into())),
        (FEED_CLASSES, links(&[MEETING])),
        (FEED_SOURCES, links(&[&w.team])),
        (CALENDAR_MAPPING, mapping(serde_json::json!({}))),
    ] {
        doc.set_property(property, &value).unwrap();
    }
    let changed = doc.export_snapshot();
    for frame in protocol::encode_sync_push_chunks(&drive, &[(pure.as_str(), &changed[..])]) {
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        let taken =
            engine::import_sync_push(&push, &w.store, &ForAgent::from(&w.bert), false).await;
        assert!(taken.is_ok());
    }
    let stored = w.store.get_resource(&folder.as_str().into()).await.unwrap();
    assert_eq!(stored.get(FEED_TOKEN).unwrap().to_string(), TOKEN);

    w.sign(&w.bert, &folder).await;
    give(&w, &w.bert, &drive, &w.anna).await;
    assert!(w.closed(&folder).await);
}

#[tokio::test]
async fn the_agent_of_the_server_has_no_feed() {
    let w = World::new().await;
    w.meeting(&w.team, "Plan", vec![]).await;
    let server = w.store.get_default_agent().unwrap();
    let home = w.store.ensure_private_drive_for(&server).await.unwrap();
    let own = w.feed_in(&home, &server, serde_json::json!({})).await;
    assert!(w.closed(&own).await);
}

#[tokio::test]
async fn a_feed_shows_what_its_owner_may_read_now() {
    let w = World::new().await;
    w.meeting(&w.team, "Plan", vec![]).await;
    let feed = w.feed(serde_json::json!({})).await;
    assert!(w.read(&feed).await.contains("SUMMARY:Plan"));
    edit(&w.store, &w.bert, &w.team, urls::READ, agents(&[&w.bert])).await;
    assert!(!w.read(&feed).await.contains("BEGIN:VEVENT"));
}

#[tokio::test]
async fn what_is_private_leaves_only_its_time() {
    let w = World::new().await;
    let group = |kind: &'static str, drive: String| {
        let w = &w;
        async move {
            create(
                &w.store,
                &w.bert,
                GROUP,
                Some(&drive),
                kind,
                vec![(KIND, Value::String(kind.into()))],
            )
            .await
        }
    };
    let open = group("open", w.team.clone()).await;
    let inner = group("inner", w.team.clone()).await;
    let hidden = create(
        &w.store,
        &w.bert,
        urls::DRIVE,
        None,
        "Bert's",
        vec![(urls::READ, agents(&[&w.bert]))],
    )
    .await;
    let unread = group("open", hidden).await;
    let of = |g: &str| (OF, Value::AtomicUrl(g.into()));
    let room = || (ROOM, Value::String("Cellar".into()));
    w.meeting(&w.closed, "Secret drive", vec![room()]).await;
    w.meeting(
        &w.team,
        "Secret level",
        vec![room(), (LEVEL, Value::String("high".into()))],
    )
    .await;
    w.meeting(&w.team, "Secret group", vec![room(), of(&inner)])
        .await;
    // The rule cannot be checked, so it counts as private.
    w.meeting(&w.team, "Secret unsure", vec![room(), of(&unread)])
        .await;
    w.meeting(&w.team, "Open", vec![of(&open)]).await;

    let feed = w
        .feed(serde_json::json!({"private": [
            {"path": [LEVEL], "values": ["high"]},
            {"path": [OF, KIND], "values": ["inner"]},
        ]}))
        .await;
    let text = w.read(&feed).await;
    assert_eq!(text.matches("SUMMARY:Taken\r\n").count(), 4, "{text}");
    assert_eq!(text.matches("SUMMARY:Open\r\n").count(), 1);
    assert!(!text.contains("Secret"));
    assert!(!text.contains("Cellar"));
}

#[tokio::test]
async fn include_picks_by_membership_and_by_list() {
    let w = World::new().await;
    let me = create(&w.store, &w.bert, GROUP, Some(&w.team), "Anna", vec![]).await;
    let mine = create(
        &w.store,
        &w.bert,
        GROUP,
        Some(&w.team),
        "Mine",
        vec![(MEMBERS, links(&[&me]))],
    )
    .await;
    w.meeting(
        &w.team,
        "My group",
        vec![(OF, Value::AtomicUrl(mine.into()))],
    )
    .await;
    let signed = w.meeting(&w.team, "Signed up", vec![]).await;
    w.meeting(&w.team, "Other", vec![]).await;
    let list = create(
        &w.store,
        &w.bert,
        GROUP,
        Some(&w.team),
        "List",
        vec![(ATTENDS, links(&[&signed]))],
    )
    .await;
    let feed = w
        .feed(serde_json::json!({"include": [
            {"path": [OF, MEMBERS], "values": [me]},
            {"listedIn": list, "property": ATTENDS},
        ]}))
        .await;
    let text = w.read(&feed).await;
    assert!(text.contains("SUMMARY:My group"));
    assert!(text.contains("SUMMARY:Signed up"));
    assert!(!text.contains("SUMMARY:Other"));
}

#[test]
fn whole_days_end_the_day_after() {
    let day = |s: &str| When::Day(s.into());
    let (_, lines) = dates(&day("2028-02-28"), Some(&day("2028-02-29")), 60, NOW).unwrap();
    assert_eq!(
        lines,
        ["DTSTART;VALUE=DATE:20280228", "DTEND;VALUE=DATE:20280301"]
    );
    assert_eq!(day_start("1970-01-01"), Some(0));
    assert_eq!(day_start("tomorrow"), None);
    // Over a year ago.
    assert!(dates(&When::At(NOW - 400 * DAY_MS), None, 60, NOW).is_none());
}

/// #3384: `event-v1` keeps its start as an RFC 3339 string with its offset.
#[test]
fn a_date_time_string_with_an_offset_is_an_instant() {
    let at = |s: &str| when_of(&Value::String(s.into()));
    // 19 December 2026, 17:00 UTC.
    let utc = 1_797_699_600_000;
    assert_eq!(at("2026-12-19T18:00:00+01:00"), Some(When::At(utc)));
    assert_eq!(at("2026-12-19T17:00:00Z"), Some(When::At(utc)));
    assert_eq!(at("2026-12-19t17:00:00z"), Some(When::At(utc)));
    assert_eq!(at("2026-12-19 17:00:00Z"), Some(When::At(utc)));
    assert_eq!(at("2026-12-19T12:30:00-04:30"), Some(When::At(utc)));
    assert_eq!(at("2026-12-19T17:00:00.250Z"), Some(When::At(utc + 250)));
    assert_eq!(at("2026-12-19T17:00:00.5+00:00"), Some(When::At(utc + 500)));
    // Past midnight in UTC: the day before in the calendar.
    assert_eq!(
        at("2026-12-20T00:30:00+01:00"),
        Some(When::At(utc + 6 * 3_600_000 + 30 * 60_000))
    );
    // A date stays a whole day.
    assert_eq!(at("2026-12-19"), Some(When::Day("2026-12-19".into())));
    assert_eq!(
        when_of(&Value::Date("2026-12-19".into())),
        Some(When::Day("2026-12-19".into()))
    );
    // No offset is no instant: the reader could not know whose 18:00.
    for bad in [
        "2026-12-19T18:00:00",
        "2026-12-19T25:00:00Z",
        "2026-12-19T18:00:00+1:00",
        "2026-12-19T18:00Z",
        "2026-12-19T18:00:00+01:00 ",
        "tomorrow",
    ] {
        assert_eq!(at(bad), None, "{bad}");
    }
    let (_, lines) = dates(&at("2026-12-19T18:00:00+01:00").unwrap(), None, 60, utc).unwrap();
    assert_eq!(
        lines,
        ["DTSTART:20261219T170000Z", "DTEND:20261219T180000Z"]
    );
}

#[test]
fn long_lines_fold_and_text_cannot_add_lines() {
    let long = format!("SUMMARY:{}", "é€".repeat(80));
    let folded = fold(&long);
    assert!(folded.split("\r\n").all(|l| l.len() <= 75));
    assert_eq!(folded.replace("\r\n ", ""), long);
    assert_eq!(escape("a\r\nBEGIN:VEVENT\rb\u{7}"), "a\\nBEGIN:VEVENT\\nb");
}

/// An app that was offline sends its feed later, with the other changes. It
/// opens on the signature it carries, with or without its commits.
#[tokio::test]
async fn a_feed_that_was_synced_opens() {
    use crate::sync::{engine, protocol};
    let w = World::new().await;
    let feed = w.feed(serde_json::json!({})).await;
    let entries: Vec<(String, Vec<u8>)> = [&w.home, &feed]
        .iter()
        .map(|s| {
            let pure = Subject::from(s.as_str()).pure_id();
            let bytes = w.store.get_loro_snapshot_bytes(&pure).unwrap();
            (pure, bytes)
        })
        .collect();
    let refs: Vec<(&str, &[u8])> = entries.iter().map(|(s, b)| (s.as_str(), &b[..])).collect();
    for signed in [true, false] {
        let sink = Db::init_redb(None).await.unwrap();
        sink.setup("Other server").await.unwrap();
        sink.add_resource(&w.anna.to_resource().unwrap())
            .await
            .unwrap();
        let commits = if signed {
            crate::envelopes::for_subjects(&w.store, refs.iter().map(|(s, _)| *s))
        } else {
            HashMap::new()
        };
        for frame in protocol::encode_sync_push_chunks_with_envelopes(&w.home, &refs, &commits) {
            let push = protocol::decode_sync_push(&frame[1..]).unwrap();
            let taken =
                engine::import_sync_push(&push, &sink, &ForAgent::from(&w.anna), true).await;
            assert!(taken.is_ok());
        }
        assert!(render(&sink, &feed, TOKEN, NOW).await.is_some());
    }
}

/// The signed bytes are a format that other clients write too.
#[tokio::test]
async fn the_signed_text_stays_the_same() {
    let settings = Settings::new(
        "token".into(),
        &["did:ad:b".into(), "atomic:a?drive=x".into()],
        &[],
        &[MEETING.into()],
        serde_json::json!({"start": START, "defaultMinutes": 60}),
    );
    let text = String::from_utf8(settings.statement("did:ad:feed").unwrap()).unwrap();
    assert_eq!(
        text,
        "atomic-calendar-feed-v1\n{\"classes\":[\"https://example.test/classes/Meeting\"],\
         \"feed\":\"atomic:feed\",\"mapping\":{\"defaultMinutes\":60,\
         \"start\":\"https://example.test/properties/start\"},\"privateSources\":[],\
         \"sources\":[\"atomic:a\",\"atomic:b\"],\"token\":\"token\"}"
    );
}

/// Whoever has a key that the owner replaced opens no calendar with it.
#[tokio::test]
async fn a_replaced_key_opens_no_calendar() {
    let w = World::new().await;
    let feed = w.feed(serde_json::json!({})).await;
    assert!(!w.closed(&feed).await);
    let anna = crate::agent_log::make::Owner::of(w.anna.clone());
    w.store.set_accept_agent_logs(true);
    w.store.merge_agent_log(&anna.log(1), true).unwrap();
    assert!(w.closed(&feed).await);
    w.sign(&anna.agent(1), &feed).await;
    assert!(!w.closed(&feed).await);
}
