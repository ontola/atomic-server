//! A drive whose root the agent cannot read, with folders in it that it can
//! (#2995): what may be sent about it, and above all what may not.
use crate::agents::{Agent, ForAgent};
use crate::sync::engine::{
    compute_drive_hash_v2, drive_items_for, handle_frame, handle_frame_full,
    handle_frame_full_for_caps, WireScheme,
};
use crate::sync::protocol::{self, error_code, tag};
use crate::{urls, Db, Storelike, Value};
use std::collections::{BTreeSet, HashMap};

type Vectors = HashMap<String, HashMap<String, i32>>;

/// The board's drive. Bob may read `shared` (and so `shared_doc`), and
/// `nested`, which sits inside a folder he may not read.
struct Fixture {
    db: Db,
    alice: Agent,
    bob: Agent,
    drive: String,
    shared: String,
    shared_doc: String,
    private: String,
    private_doc: String,
    nested: String,
}

fn readers(agents: &[&Agent]) -> Value {
    Value::ResourceArray(
        agents
            .iter()
            .map(|a| a.subject.to_string().into())
            .collect(),
    )
}

async fn folder(db: &Db, parent: &str, name: &str, read: &[&Agent]) -> String {
    let props = (!read.is_empty()).then(|| vec![(urls::READ, readers(read))]);
    db.create_resource(urls::FOLDER, parent, name, props)
        .await
        .unwrap()
}

async fn set(db: &Db, subject: &str, prop: &str, value: Value) {
    let mut resource = db.get_resource(&subject.into()).await.unwrap();
    resource.set(prop.into(), value, db).await.unwrap();
    resource.save_locally(db).await.unwrap();
}

async fn fixture(name: &str) -> Fixture {
    let db = Db::init_temp(name).await.unwrap();
    let (alice, drive) = db.setup("Alice").await.unwrap();
    let bob = db.create_agent(Some("Bob")).await.unwrap();
    let shared = folder(&db, &drive, "Internal", &[&bob]).await;
    let shared_doc = folder(&db, &shared, "Minutes", &[]).await;
    let private = folder(&db, &drive, "Board", &[]).await;
    let private_doc = folder(&db, &private, "Contact request", &[]).await;
    let nested = folder(&db, &private, "Shared by the board", &[&bob]).await;
    Fixture {
        db,
        alice,
        bob,
        drive,
        shared,
        shared_doc,
        private,
        private_doc,
        nested,
    }
}

impl Fixture {
    fn bob(&self) -> ForAgent {
        ForAgent::from(&self.bob)
    }

    async fn stranger(&self) -> ForAgent {
        ForAgent::from(self.db.create_agent(Some("Eve")).await.unwrap())
    }

    fn readable(&self) -> BTreeSet<String> {
        [&self.shared, &self.shared_doc, &self.nested]
            .into_iter()
            .cloned()
            .collect()
    }

    /// `private` itself is not among them: `nested` names its parent, and is
    /// readable as it is.
    fn secrets(&self) -> [&str; 3] {
        [&self.private_doc, "Contact request", "Board"]
    }

    async fn vectors(&self, agent: &ForAgent) -> Vectors {
        drive_items_for(&self.db, &self.drive, agent)
            .await
            .unwrap()
            .into_iter()
            .map(|(s, vv)| (s, vv.into_iter().collect()))
            .collect()
    }

    async fn full_sync(&self, agent: &ForAgent, held: &Vectors) -> Vec<Vec<u8>> {
        let frame = protocol::encode_sync_sparse(&self.drive, &compute_drive_hash_v2(held), held);
        handle_frame(&frame, &self.db, &mut agent.clone()).await
    }

    async fn probe(&self, agent: &ForAgent, held: &Vectors) -> Vec<Vec<u8>> {
        let frame = protocol::encode_sync_probe_v2(&self.drive, &compute_drive_hash_v2(held));
        handle_frame(&frame, &self.db, &mut agent.clone()).await
    }
}

fn contains(frames: &[Vec<u8>], needle: &str) -> bool {
    frames
        .iter()
        .any(|f| f.windows(needle.len()).any(|w| w == needle.as_bytes()))
}

fn diff_of(frames: &[Vec<u8>]) -> protocol::DecodedSyncDiff {
    assert_eq!(frames[0][0], tag::SYNC_DIFF, "{:?}", refusal(frames));
    protocol::decode_sync_diff(&frames[0][1..]).unwrap()
}

fn pushed(frames: &[Vec<u8>]) -> BTreeSet<String> {
    frames
        .iter()
        .filter(|f| f[0] == tag::SYNC_PUSH)
        .flat_map(|f| protocol::decode_sync_push(&f[1..]).unwrap().entries)
        .map(|e| e.subject)
        .collect()
}

fn refusal(frames: &[Vec<u8>]) -> Option<String> {
    let frame = frames.iter().find(|f| f[0] == tag::ERROR)?;
    let error = protocol::decode_error(&frame[1..]).unwrap();
    assert_eq!(error.code, error_code::UNAUTHORIZED_READ);
    Some(error.message.to_string())
}

/// The whole exchange: probe, full state, then level.
#[tokio::test]
async fn readable_folders_sync_without_the_drive_root() {
    let f = fixture("partial_syncs").await;
    let bob = f.bob();

    let probe = f.probe(&bob, &Vectors::new()).await;
    assert_eq!(probe[0][0], tag::SYNC_RESEND, "{:?}", refusal(&probe));

    let answer = f.full_sync(&bob, &Vectors::new()).await;
    let diff = diff_of(&answer);
    assert_eq!(pushed(&answer), f.readable());
    assert_eq!(diff.push.into_iter().collect::<BTreeSet<_>>(), f.readable());
    assert!(diff.pull.is_empty() && diff.remove.is_empty());
    for secret in f.secrets() {
        assert!(!contains(&answer, secret), "leaked {secret}");
    }

    let held = f.vectors(&bob).await;
    assert_eq!(held.keys().cloned().collect::<BTreeSet<_>>(), f.readable());
    assert_eq!(f.probe(&bob, &held).await[0][0], tag::SYNC_OK);
    assert_eq!(f.full_sync(&bob, &held).await[0][0], tag::SYNC_OK);

    // The owner still gets everything, root included.
    let owner = f.vectors(&ForAgent::from(&f.alice)).await;
    for subject in [&f.drive, &f.private, &f.private_doc, &f.shared] {
        assert!(owner.contains_key(subject));
    }
}

/// Someone with nothing in the drive is answered exactly as for a drive that
/// does not exist here.
#[tokio::test]
async fn a_drive_with_nothing_readable_looks_like_no_drive() {
    let f = fixture("partial_nothing").await;
    // A node that takes no new drives: a first upload is no way to tell.
    f.db.set_sync_policy(std::sync::Arc::new(crate::sync::policy::OwnerPolicy::new(
        f.alice.subject.to_string(),
    )));
    let missing = "atomic:never-existed";
    let neutral = |frames: &[Vec<u8>], drive: &str| {
        assert_eq!(frames.len(), 1);
        refusal(frames)
            .expect("a refusal")
            .replace(drive, "<drive>")
    };

    for agent in [f.stranger().await, ForAgent::Public] {
        // Twice: the second answer comes from the probe cache.
        for _ in 0..2 {
            let mut who = agent.clone();
            for build in [
                (|d: &str| protocol::encode_sync_probe_v2(d, "hash")) as fn(&str) -> Vec<u8>,
                |d| protocol::encode_sync_sparse(d, "hash", &Vectors::new()),
                |d| protocol::encode_sub(d),
            ] {
                let real = handle_frame(&build(&f.drive), &f.db, &mut who).await;
                let none = handle_frame(&build(missing), &f.db, &mut who).await;
                assert_eq!(neutral(&real, &f.drive), neutral(&none, missing));
            }
        }
        assert_eq!(
            drive_items_for(&f.db, &f.drive, &agent).await.unwrap_err(),
            drive_items_for(&f.db, missing, &agent).await.unwrap_err()
        );
    }
}

/// Naming a subject, with any version vector, tells nothing about it: private,
/// destroyed and never existed all get the same silence.
#[tokio::test]
async fn naming_a_subject_reveals_nothing_about_it() {
    let f = fixture("partial_naming").await;
    let bob = f.bob();
    let destroyed = folder(&f.db, &f.private, "Withdrawn", &[]).await;
    f.db.remove_resource(&destroyed.as_str().into())
        .await
        .unwrap();
    let owner = f.vectors(&ForAgent::from(&f.alice)).await;
    let level = f.vectors(&bob).await;

    let ask = |subject: &str, vv: HashMap<String, i32>| {
        let mut held = level.clone();
        held.insert(subject.to_string(), vv);
        let (f, bob) = (&f, &bob);
        async move { f.full_sync(bob, &held).await }
    };
    let guess = HashMap::from([("1".to_string(), 1)]);
    let unknown = ask("atomic:no-such-resource", guess.clone()).await;
    assert!(diff_of(&unknown).push.is_empty());
    for (subject, vv) in [
        (&f.private_doc, guess.clone()),
        // Even the exact vector is not confirmed.
        (&f.private_doc, owner[&f.private_doc].clone()),
        (&f.drive, owner[&f.drive].clone()),
        (&destroyed, guess),
    ] {
        assert_eq!(ask(subject, vv).await, unknown, "{subject}");
    }

    // The same through a reconcile limited to the subjects named.
    let hash = compute_drive_hash_v2(&Vectors::from([(
        f.private_doc.clone(),
        owner[&f.private_doc].clone(),
    )]));
    let limited = |subject: String| {
        let (f, bob, owner, hash) = (&f, &bob, &owner, &hash);
        async move {
            crate::sync::engine::handle_sync_vv_reconcile(
                &f.drive,
                hash,
                2,
                || Vectors::from([(subject.clone(), owner[&f.private_doc].clone())]),
                Some(&[subject.clone()].into()),
                &f.db,
                bob,
                WireScheme::CANONICAL,
                false,
            )
            .await
        }
    };
    assert_eq!(
        limited(f.private_doc.clone()).await,
        limited("atomic:no-such-resource".into()).await
    );
}

/// The hash covers what Bob may read and nothing else, so a private change
/// does not show in it, also not as a different answer to the same probe.
#[tokio::test]
async fn private_changes_do_not_show_in_the_hash() {
    let f = fixture("partial_hash").await;
    let bob = f.bob();
    let held = f.vectors(&bob).await;
    assert_eq!(f.probe(&bob, &held).await[0][0], tag::SYNC_OK);

    set(&f.db, &f.private_doc, urls::NAME, Value::String("x".into())).await;
    folder(&f.db, &f.private, "New secret", &[]).await;
    assert_eq!(f.probe(&bob, &held).await[0][0], tag::SYNC_OK);

    set(&f.db, &f.shared_doc, urls::NAME, Value::String("y".into())).await;
    assert_eq!(f.probe(&bob, &held).await[0][0], tag::SYNC_RESEND);
    let answer = f.full_sync(&bob, &held).await;
    assert_eq!(pushed(&answer), [f.shared_doc.clone()].into());
}

/// Rights given or taken take effect at the next reconcile, also when the
/// earlier answer was cached.
#[tokio::test]
async fn reconcile_follows_the_rights_of_now() {
    let f = fixture("partial_revoked").await;
    let bob = f.bob();
    let held = f.vectors(&bob).await;
    assert_eq!(f.probe(&bob, &held).await[0][0], tag::SYNC_OK);

    set(&f.db, &f.shared, urls::READ, readers(&[])).await;
    set(&f.db, &f.shared_doc, urls::NAME, Value::String("z".into())).await;
    let answer = f.full_sync(&bob, &held).await;
    assert!(pushed(&answer).is_empty(), "read was taken away");
    assert!(!contains(&answer, &f.shared_doc));
    assert_eq!(
        f.vectors(&bob).await.keys().collect::<Vec<_>>(),
        [&f.nested]
    );

    set(&f.db, &f.nested, urls::READ, readers(&[])).await;
    assert!(refusal(&f.probe(&bob, &held).await).is_some());

    set(&f.db, &f.private, urls::READ, readers(&[&f.bob])).await;
    let answer = f.full_sync(&bob, &Vectors::new()).await;
    assert_eq!(pushed(&answer), [f.private, f.private_doc, f.nested].into());
}

/// Anyone may read an Agent or a hashed Property whose id they know. That does
/// not entitle them to the ids kept in a private drive.
#[tokio::test]
async fn what_is_readable_by_id_is_not_listed() {
    let f = fixture("partial_by_id").await;
    let property = |parent: String, name: &'static str| {
        let db = &f.db;
        async move {
            let id = crate::property_identity::property_id(&parent, name, urls::STRING).unwrap();
            let mut row = crate::Resource::new(id.clone());
            for (prop, value) in [
                (urls::PARENT, Value::AtomicUrl(parent.as_str().into())),
                (urls::SHORTNAME, Value::Slug(name.into())),
                (urls::DATATYPE_PROP, Value::AtomicUrl(urls::STRING.into())),
            ] {
                row.set(prop.into(), value, db).await.unwrap();
            }
            row.save_locally(db).await.unwrap();
            id
        }
    };
    let secret = property(f.private.clone(), "medical-status").await;
    let shared = property(f.shared.clone(), "meeting-date").await;

    let stranger = f.stranger().await;
    let row = f.db.get_resource(&secret.as_str().into()).await.unwrap();
    crate::hierarchy::check_read(&f.db, &row, &stranger)
        .await
        .expect("readable for who knows the id");
    assert!(drive_items_for(&f.db, &f.drive, &stranger).await.is_err());

    let answer = f.full_sync(&f.bob(), &Vectors::new()).await;
    assert!(!contains(&answer, &secret) && !contains(&answer, "medical-status"));
    assert!(contains(&answer, &shared));
}

/// `SUB` on the drive is accepted for whoever can read something in it.
#[tokio::test]
async fn sub_is_granted_for_a_partly_readable_drive() {
    let f = fixture("partial_sub").await;
    let frame = protocol::encode_sub(&f.drive);
    let out = handle_frame_full(&frame, &f.db, &mut f.bob()).await;
    assert_eq!(out.subscribe.as_deref(), Some(f.drive.as_str()));
    assert!(out.frames.is_empty());

    // Only a drive: a private folder is refused, whatever is inside it.
    let frame = protocol::encode_sub(&f.private);
    let out = handle_frame_full_for_caps(&frame, &f.db, &mut f.bob(), WireScheme::CANONICAL).await;
    assert!(out.subscribe.is_none());
    assert!(refusal(&out.frames).unwrap().ends_with("not readable"));
}

/// One walk looks at each resource a fixed number of times, however deep or
/// wide the drive is.
#[tokio::test]
async fn the_walk_stays_linear() {
    let f = fixture("partial_linear").await;
    let mut parent = f.private.clone();
    for i in 0..30 {
        parent = folder(&f.db, &parent, &format!("level {i}"), &[]).await;
    }
    let reads =
        |f: &Fixture| f.db.get_resource_shallow_call_count() + f.db.get_resource_call_count();
    let mut cost = Vec::new();
    let mut size = 37;
    for _ in 0..2 {
        for i in 0..40 {
            folder(&f.db, &parent, &format!("leaf {i}"), &[]).await;
        }
        size += 40;
        f.db.reset_fetch_counters();
        f.vectors(&f.bob()).await;
        cost.push(reads(&f));
    }
    assert!(cost[1] <= size * 3, "{cost:?} reads for {size} resources");
    assert!(cost[1] - cost[0] <= 40 * 2, "{cost:?}");
}

/// Bob's device holds neither the root nor the folder that leads to `nested`,
/// yet describes the same set as the server, so the next probe is level.
#[tokio::test]
async fn a_replica_without_the_root_reaches_level() {
    let f = fixture("partial_replica_hub").await;
    let device = Db::init_temp("partial_replica_device").await.unwrap();
    let bob = f.bob();
    for frame in f.full_sync(&bob, &Vectors::new()).await {
        if frame[0] != tag::SYNC_PUSH {
            continue;
        }
        for entry in protocol::decode_sync_push(&frame[1..]).unwrap().entries {
            crate::sync::ws_apply::apply_state_update(&device, &entry.subject, &entry.loro_bytes)
                .await
                .unwrap();
        }
    }
    let held: Vectors =
        crate::sync::engine::collect_drive_subjects(&device, &f.drive.as_str().into())
            .await
            .into_iter()
            .filter_map(|s| {
                let vv = crate::db::version_vectors::read(&*device.kv, s.as_bytes())?;
                Some((s, vv))
            })
            .collect();
    assert_eq!(held.keys().cloned().collect::<BTreeSet<_>>(), f.readable());
    assert_eq!(f.probe(&bob, &held).await[0][0], tag::SYNC_OK);
}
