//! What slots promise across devices, agents and transports. The hashes and
//! the seed itself are tested in `slot.rs`.

use crate::{
    agents::{Agent, ForAgent},
    commit::{Commit, CommitBuilder, CommitOpts},
    errors::{AtomicError, AtomicResult},
    slot::{self, ensure_slot_if, SlotSeed},
    sync::{engine, protocol, tombstones},
    urls, Db, Resource, Storelike, Value,
};

/// A list property that the default store knows.
const LIST: &str = urls::RECOMMENDS;

fn seed(origin: &str) -> SlotSeed {
    SlotSeed::new(
        origin,
        "tasks",
        "Tasks",
        &[urls::FOLDER],
        vec![(LIST, Value::ResourceArray(vec![]))],
    )
    .unwrap()
}

fn rights() -> CommitOpts {
    CommitOpts {
        validate_signature: true,
        validate_rights: true,
        validate_loro_causality: true,
        update_index: true,
        ..CommitOpts::no_validations_no_index()
    }
}

/// A drive with `owner` as its default agent.
pub(crate) async fn drive_of(name: &str) -> (Db, Agent, String) {
    let db = Db::init_temp(name).await.unwrap();
    let (owner, drive) = db.setup("Owner").await.unwrap();
    (db, owner, drive)
}

pub(crate) async fn grant(db: &Db, subject: &str, right: &str, agent: &Agent) {
    let mut r = db.get_resource(&subject.into()).await.unwrap();
    let mut agents = r.get_subjects(right);
    agents.push(agent.subject.to_string());
    r.set_unsafe(right.into(), agents.into()).unwrap();
    db.add_resource_opts(&r, false, true, true).await.unwrap();
}

/// A device of `agent` that holds what `from` holds of the drive.
pub(crate) async fn device(name: &str, agent: &Agent, from: &Db, drive: &str) -> Db {
    let db = Db::init_temp(name).await.unwrap();
    let secret = agent.build_secret().unwrap();
    db.set_default_agent(Agent::from_secret(&secret).unwrap());
    let copy = from.get_loro_snapshot_bytes(drive).unwrap();
    db.persist_replicated_loro_snapshot(drive, copy, None)
        .await
        .unwrap();
    db
}

async fn make(db: &Db, drive: &str) -> String {
    ensure_slot_if(db, &seed(drive), None, true)
        .await
        .unwrap()
        .unwrap()
}

async fn genesis(db: &Db, seed: &SlotSeed, drive: &str, agent: &Agent, at: i64) -> Commit {
    Commit::create_slot(seed, drive, agent, at, db)
        .await
        .unwrap()
}

/// Sign a genesis for a slot whose document `edit` may change first.
async fn odd_genesis(
    db: &Db,
    seed: &SlotSeed,
    drive: &str,
    agent: &Agent,
    edit: impl FnOnce(&crate::loro::AtomicLoroDoc),
) -> Commit {
    let now = crate::utils::now();
    let doc = seed
        .build_marked_doc(drive, agent.subject.as_str(), now)
        .unwrap();
    edit(&doc);
    doc.commit();
    raw_genesis(db, &seed.id().unwrap(), agent, doc.export_all_updates()).await
}

async fn raw_genesis(db: &Db, id: &str, agent: &Agent, update: Vec<u8>) -> Commit {
    let mut b = CommitBuilder::new(id.into());
    b.is_genesis = true;
    b.set_loro_update(update);
    b.sign(agent, db, &Resource::new(id.into())).await.unwrap()
}

async fn edit(db: &Db, agent: &Agent, id: &str, prop: &str, value: Value) -> Commit {
    let mut b = CommitBuilder::new(id.into());
    b.set(prop.into(), value);
    let r = db.get_resource(&id.into()).await.unwrap();
    b.sign(agent, db, &r).await.unwrap()
}

async fn destroy(db: &Db, agent: &Agent, id: &str) -> Commit {
    let mut b = CommitBuilder::new(id.into());
    b.destroy(true);
    let r = db.get_resource(&id.into()).await.unwrap();
    b.sign(agent, db, &r).await.unwrap()
}

/// Add to the list the way an app does, and save. Gives the signed commit.
async fn add(db: &Db, id: &str, item: &str) -> Commit {
    let mut r = db.get_resource(&id.into()).await.unwrap();
    r.push(LIST, item.into(), true).unwrap();
    r.save_locally(db).await.unwrap().commit
}

async fn value(db: &Db, id: &str, prop: &str) -> String {
    let r = db.get_resource(&id.into()).await.unwrap();
    r.get(prop).map(|v| v.to_string()).unwrap_or_default()
}

async fn list(db: &Db, id: &str) -> Vec<String> {
    let mut items = db
        .get_resource(&id.into())
        .await
        .unwrap()
        .get_subjects(LIST);
    items.sort();
    items
}

/// Everything a reader sees of the slot, creation metadata included.
async fn shown(db: &Db, id: &str) -> Vec<String> {
    let r = db.get_resource(&id.into()).await.unwrap();
    let mut out: Vec<String> = r
        .get_propvals()
        .iter()
        .filter(|(prop, _)| ![urls::LORO_UPDATE, urls::LAST_COMMIT].contains(&prop.as_str()))
        .map(|(prop, value)| format!("{prop}={value}"))
        .collect();
    out.sort();
    out
}

pub(crate) async fn hub(db: &Db, commit: &Commit) -> AtomicResult<()> {
    let json = commit.into_resource(db).await?.to_json_ad(None)?;
    let opts = engine::CommitIngestOpts::hub(None, None);
    engine::ingest_commit_json(db, &json, &opts)
        .await
        .map(|_| ())
}

/// One reconcile that `client` starts with `server`, both ways, as the
/// WebSocket and the peer link run it.
pub(crate) async fn reconcile(client: &Db, server: &Db, drive: &str, agent: &Agent) {
    let who = ForAgent::AgentSubject(agent.subject.clone());
    let subjects = engine::collect_drive_subjects(client, &drive.into()).await;
    let vvs = engine::build_drive_vvs(client, &subjects);
    let hash = engine::compute_drive_hash_v2(&vvs);
    let frames = engine::handle_sync_vv_reconcile(
        drive,
        &hash,
        2,
        || vvs,
        None,
        server,
        &who,
        engine::WireScheme::CANONICAL,
        false,
    )
    .await;
    for frame in frames {
        match frame[0] {
            protocol::tag::SYNC_PUSH => {
                let push = protocol::decode_sync_push(&frame[1..]).unwrap();
                engine::import_sync_push(&push, client, &ForAgent::Sudo, false)
                    .await
                    .unwrap();
            }
            protocol::tag::SYNC_DIFF => {
                let diff = protocol::decode_sync_diff(&frame[1..]).unwrap();
                for json in diff.remove_commits.values() {
                    let opts = engine::CommitIngestOpts::peer();
                    let _ = engine::ingest_commit_json(client, json, &opts).await;
                }
                let entries: Vec<_> = diff
                    .pull
                    .iter()
                    .filter_map(|s| Some((s.as_str(), client.get_loro_snapshot_bytes(s)?)))
                    .collect();
                let refs: Vec<_> = entries.iter().map(|(s, b)| (*s, b.as_slice())).collect();
                if refs.is_empty() {
                    continue;
                }
                let frame = protocol::encode_sync_push(drive, &refs, true);
                let push = protocol::decode_sync_push(&frame[1..]).unwrap();
                engine::import_sync_push(&push, server, &who, false)
                    .await
                    .unwrap();
            }
            _ => {}
        }
    }
}

#[tokio::test]
async fn minting_is_off_by_default() {
    let (db, _, drive) = drive_of("slot_switch").await;
    let made = slot::ensure_slot(&db, &seed(&drive), None).await.unwrap();
    assert_eq!(made, None);
    let id = seed(&drive).id().unwrap();
    assert!(db.get_resource(&id.as_str().into()).await.is_err());
}

#[tokio::test]
async fn ensure_finds_what_is_there_before_it_makes_anything() {
    let (db, owner, drive) = drive_of("slot_ensure").await;
    let id = make(&db, &drive).await;
    assert_eq!(id, seed(&drive).id().unwrap());
    assert_eq!(make(&db, &drive).await, id);
    assert_eq!(value(&db, &id, urls::NAME).await, "Tasks");
    assert_eq!(value(&db, &id, urls::DRIVE_PROP).await, drive);
    assert_eq!(
        value(&db, &id, urls::CREATED_BY).await,
        owner.subject.to_string()
    );
    // Found with the switch off too: only making is behind it.
    let found = slot::ensure_slot(&db, &seed(&drive), None).await.unwrap();
    assert_eq!(found, Some(id.clone()));

    // An older drive already points at its folder.
    let old = db
        .create_resource(urls::FOLDER, &drive, "Trash", None)
        .await
        .unwrap();
    let mut root = db.get_resource(&drive.as_str().into()).await.unwrap();
    root.set_unsafe(
        urls::TRASH_FOLDER.into(),
        Value::AtomicUrl(old.as_str().into()),
    )
    .unwrap();
    db.add_resource_opts(&root, false, true, true)
        .await
        .unwrap();
    let found = ensure_slot_if(&db, &seed(&drive), Some(urls::TRASH_FOLDER), true)
        .await
        .unwrap();
    assert_eq!(found, Some(old.clone()));
    // Not when that folder was destroyed.
    let gone = destroy(&db, &owner, &old).await;
    db.apply_commit(gone, &rights()).await.unwrap();
    let found = ensure_slot_if(&db, &seed(&drive), Some(urls::TRASH_FOLDER), true)
        .await
        .unwrap();
    assert_eq!(found, Some(id));

    // A new slot is written where apps that only know the pointer look.
    let comments = SlotSeed::new(&drive, "comments", "Comments", &[urls::FOLDER], vec![]).unwrap();
    let made = ensure_slot_if(&db, &comments, Some(urls::TRASH_FOLDER), true)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(value(&db, &drive, urls::TRASH_FOLDER).await, made);
}

#[tokio::test]
async fn a_slot_in_the_trash_is_put_back_when_it_is_needed() {
    let (db, _, drive) = drive_of("slot_trash").await;
    let id = make(&db, &drive).await;
    assert!(crate::trash::trash(&db, &id, &drive).await.unwrap());
    assert_ne!(value(&db, &id, urls::PARENT).await, drive);
    assert_eq!(make(&db, &drive).await, id);
    assert_eq!(value(&db, &id, urls::PARENT).await, drive);
    assert_eq!(value(&db, &id, urls::TRASHED_FROM).await, "");
}

/// Peer to peer: two devices of one agent make the same slot while apart, each
/// adds something, and then meet. Whoever starts the sync.
#[tokio::test]
async fn two_devices_that_made_the_same_slot_keep_what_both_added() {
    for first in ["a", "b"] {
        let (a, owner, drive) = drive_of(&format!("slot_p2p_{first}_a")).await;
        let b = device(&format!("slot_p2p_{first}_b"), &owner, &a, &drive).await;
        let id = make(&a, &drive).await;
        assert_eq!(make(&b, &drive).await, id);
        add(&a, &id, "https://example.com/from-a").await;
        add(&b, &id, "https://example.com/from-b").await;

        let (client, server) = if first == "a" { (&a, &b) } else { (&b, &a) };
        reconcile(client, server, &drive, &owner).await;
        reconcile(client, server, &drive, &owner).await;

        for db in [&a, &b] {
            assert_eq!(
                list(db, &id).await,
                ["https://example.com/from-a", "https://example.com/from-b"]
            );
        }
        assert_eq!(shown(&a, &id).await, shown(&b, &id).await);
    }
}

/// The same with a server between them, which gets the signed commits in either
/// order, and with two agents that share the drive.
#[tokio::test]
async fn two_agents_that_made_the_same_slot_meet_at_a_server() {
    for order in ["ab", "ba"] {
        let (server, alice, drive) = drive_of(&format!("slot_hub_{order}_s")).await;
        let bob = Agent::new(Some("bob")).unwrap();
        grant(&server, &drive, urls::WRITE, &bob).await;
        let a = device(&format!("slot_hub_{order}_a"), &alice, &server, &drive).await;
        let b = device(&format!("slot_hub_{order}_b"), &bob, &server, &drive).await;

        let now = crate::utils::now();
        let mut sent = Vec::new();
        for (db, agent, at) in [(&a, &alice, now - 5_000), (&b, &bob, now - 9_000)] {
            let c = genesis(db, &seed(&drive), &drive, agent, at).await;
            let id = c.subject.to_string();
            db.apply_commit(c.clone(), &rights()).await.unwrap();
            let item = format!("https://example.com/{at}");
            sent.push(vec![c, add(db, &id, &item).await]);
        }
        if order == "ba" {
            sent.reverse();
        }
        for commit in sent.iter().flatten() {
            hub(&server, commit).await.unwrap();
        }
        reconcile(&a, &server, &drive, &alice).await;
        reconcile(&b, &server, &drive, &bob).await;

        let id = seed(&drive).id().unwrap();
        for db in [&server, &a, &b] {
            assert_eq!(list(db, &id).await.len(), 2, "{order}");
            // The one who made it first, whoever arrived first.
            assert_eq!(
                value(db, &id, urls::CREATED_BY).await,
                bob.subject.to_string()
            );
            assert_eq!(
                value(db, &id, urls::CREATED_AT).await,
                (now - 9_000).to_string()
            );
        }
        assert_eq!(shown(&server, &id).await, shown(&a, &id).await);
        assert_eq!(shown(&server, &id).await, shown(&b, &id).await);
        // The index follows the oldest maker too.
        let mut q = crate::storelike::Query::new_prop_val(urls::CREATED_BY, bob.subject.as_str());
        q.drive = Some(drive.as_str().into());
        let found = server.query(&q).await.unwrap().subjects;
        assert!(found.iter().any(|s| s.as_str() == id), "{found:?}");
    }
}

#[tokio::test]
async fn making_a_slot_needs_append_on_its_origin() {
    let (db, owner, drive) = drive_of("slot_append").await;
    let appender = Agent::new(Some("appender")).unwrap();
    let stranger = Agent::new(Some("stranger")).unwrap();
    grant(&db, &drive, urls::APPEND, &appender).await;
    let now = crate::utils::now();
    let id = seed(&drive).id().unwrap();

    let c = genesis(&db, &seed(&drive), &drive, &stranger, now).await;
    hub(&db, &c).await.expect_err("a stranger may not make it");
    assert!(db.get_resource(&id.as_str().into()).await.is_err());

    let c = genesis(&db, &seed(&drive), &drive, &appender, now).await;
    hub(&db, &c).await.unwrap();
    // Making a folder that belongs to everyone does not make it yours.
    assert_eq!(value(&db, &id, urls::WRITE).await, "");
    let c = edit(
        &db,
        &appender,
        &id,
        urls::NAME,
        Value::String("Mine".into()),
    )
    .await;
    hub(&db, &c).await.expect_err("append is not write");

    // The other makers need no more than append either.
    let c = genesis(&db, &seed(&drive), &drive, &owner, now).await;
    hub(&db, &c).await.unwrap();
    let c = genesis(&db, &seed(&drive), &drive, &stranger, now).await;
    hub(&db, &c)
        .await
        .expect_err("nor may a stranger repeat it");
}

#[tokio::test]
async fn a_first_genesis_may_not_hand_out_rights() {
    let (db, owner, drive) = drive_of("slot_grants").await;
    let appender = Agent::new(Some("appender")).unwrap();
    grant(&db, &drive, urls::APPEND, &appender).await;
    let me = |agent: &Agent| Value::from(vec![agent.subject.to_string()]);

    let c = odd_genesis(&db, &seed(&drive), &drive, &appender, |doc| {
        doc.set_property(urls::WRITE, &me(&appender)).unwrap()
    })
    .await;
    hub(&db, &c).await.expect_err("append may not become write");

    let c = odd_genesis(&db, &seed(&drive), &drive, &owner, |doc| {
        doc.set_property(urls::WRITE, &me(&owner)).unwrap()
    })
    .await;
    hub(&db, &c).await.unwrap();
}

/// The repeat genesis is not a way around write rights, here and after the slot
/// was moved to where the signer may not write.
#[tokio::test]
async fn a_repeat_genesis_cannot_change_a_slot_without_write() {
    let (db, owner, drive) = drive_of("slot_repeat").await;
    let appender = Agent::new(Some("appender")).unwrap();
    let writer = Agent::new(Some("writer")).unwrap();
    grant(&db, &drive, urls::APPEND, &appender).await;
    grant(&db, &drive, urls::WRITE, &writer).await;
    let id = make(&db, &drive).await;
    // Longer than ours, so its values would win.
    let other_seed = SlotSeed::new(
        &drive,
        "tasks",
        "Taken over",
        &[urls::FOLDER, urls::DRIVE],
        vec![(urls::DESCRIPTION, Value::Markdown("x".into()))],
    )
    .unwrap();
    let attempts = |agent: Agent| {
        let (db, drive, other_seed) = (db.clone(), drive.clone(), other_seed.clone());
        async move {
            let now = crate::utils::now();
            vec![
                odd_genesis(&db, &seed(&drive), &drive, &agent, |doc| {
                    doc.set_property(urls::NAME, &Value::String("Taken over".into()))
                        .unwrap()
                })
                .await,
                odd_genesis(&db, &seed(&drive), &drive, &agent, |doc| {
                    let me = Value::from(vec![agent.subject.to_string()]);
                    doc.set_property(urls::WRITE, &me).unwrap()
                })
                .await,
                genesis(&db, &other_seed, &drive, &agent, now).await,
            ]
        }
    };

    let before = shown(&db, &id).await;
    for commit in attempts(appender.clone()).await {
        hub(&db, &commit).await.expect_err("needs write");
        assert_eq!(shown(&db, &id).await, before);
    }

    // To another drive, that the writer of the first one may not write to.
    let elsewhere = db.create_drive("Elsewhere").await.unwrap();
    let c = edit(
        &db,
        &owner,
        &id,
        urls::PARENT,
        Value::AtomicUrl(elsewhere.as_str().into()),
    )
    .await;
    hub(&db, &c).await.unwrap();
    let before = shown(&db, &id).await;
    for commit in attempts(writer.clone()).await {
        hub(&db, &commit).await.expect_err("may not write there");
        assert_eq!(shown(&db, &id).await, before);
    }
    // The bare repeat is fine, and changes nothing.
    let c = genesis(&db, &seed(&drive), &drive, &writer, crate::utils::now()).await;
    hub(&db, &c).await.unwrap();
    assert_eq!(shown(&db, &id).await, before);
}

#[tokio::test]
async fn a_rename_and_a_move_survive_a_later_genesis() {
    let (db, owner, drive) = drive_of("slot_rename").await;
    let id = make(&db, &drive).await;
    let folder = db
        .create_resource(urls::FOLDER, &drive, "Folder", None)
        .await
        .unwrap();
    for (prop, value) in [
        (urls::NAME, Value::String("Taken".into())),
        (urls::PARENT, Value::AtomicUrl(folder.as_str().into())),
    ] {
        let c = edit(&db, &owner, &id, prop, value).await;
        hub(&db, &c).await.unwrap();
    }

    let longer = SlotSeed::new(
        &drive,
        "tasks",
        "Tasks",
        &[urls::FOLDER],
        vec![
            (LIST, Value::ResourceArray(vec![urls::NAME.into()])),
            (urls::DESCRIPTION, Value::Markdown("What to do".into())),
        ],
    )
    .unwrap();
    // The same seed, and the longer one of a later release.
    for seed in [seed(&drive), longer] {
        let c = genesis(&db, &seed, &drive, &owner, crate::utils::now()).await;
        hub(&db, &c).await.unwrap();
        assert_eq!(value(&db, &id, urls::NAME).await, "Taken");
        assert_eq!(value(&db, &id, urls::PARENT).await, folder);
    }
    assert_eq!(value(&db, &id, urls::DESCRIPTION).await, "What to do");
}

#[tokio::test]
async fn origin_and_key_cannot_change() {
    let (db, owner, drive) = drive_of("slot_identity").await;
    let id = make(&db, &drive).await;
    let other = db.create_drive("Other").await.unwrap();
    for (prop, value) in [
        (urls::SLOT_ORIGIN, Value::AtomicUrl(other.as_str().into())),
        (urls::SLOT_KEY, Value::String("trash".into())),
    ] {
        let c = edit(&db, &owner, &id, prop, value).await;
        hub(&db, &c).await.unwrap_err();

        let mut b = CommitBuilder::new(id.as_str().into());
        b.remove(prop.into());
        let r = db.get_resource(&id.as_str().into()).await.unwrap();
        let c = b.sign(&owner, &db, &r).await.unwrap();
        hub(&db, &c).await.unwrap_err();
    }
    assert_eq!(value(&db, &id, urls::SLOT_ORIGIN).await, drive);

    // Nor through state that a peer pushes.
    let doc = db
        .get_resource(&id.as_str().into())
        .await
        .unwrap()
        .build_state_doc()
        .unwrap();
    doc.set_property(urls::SLOT_KEY, &Value::String("trash".into()))
        .unwrap();
    doc.commit();
    let bytes = doc.export_all_updates();
    let frame = protocol::encode_sync_push(&drive, &[(id.as_str(), &bytes)], true);
    let push = protocol::decode_sync_push(&frame[1..]).unwrap();
    engine::import_sync_push(&push, &db, &ForAgent::Sudo, false)
        .await
        .unwrap();
    assert_eq!(value(&db, &id, urls::SLOT_KEY).await, "tasks");
}

#[tokio::test]
async fn only_the_canonical_seed_starts_a_slot() {
    let (db, owner, drive) = drive_of("slot_canonical").await;
    let seed = seed(&drive);
    let id = seed.id().unwrap();
    let now = crate::utils::now();
    let agent = owner.subject.as_str();

    // Another slot's seed, or no seed at all.
    let other = SlotSeed::new(&drive, "trash", "Tasks", &[urls::FOLDER], vec![]).unwrap();
    let doc = other.build_marked_doc(&drive, agent, now).unwrap();
    let c = raw_genesis(&db, &id, &owner, doc.export_all_updates()).await;
    hub(&db, &c).await.unwrap_err();
    let mut b = CommitBuilder::new(id.as_str().into());
    b.is_genesis = true;
    b.set(
        urls::SLOT_ORIGIN.into(),
        Value::AtomicUrl(drive.as_str().into()),
    );
    b.set(urls::SLOT_KEY.into(), Value::String("tasks".into()));
    b.set(urls::PARENT.into(), Value::AtomicUrl(drive.as_str().into()));
    let c = b
        .sign(&owner, &db, &Resource::new(id.clone()))
        .await
        .unwrap();
    hub(&db, &c).await.unwrap_err();

    // Other operations under the peer of the seed: no other device could merge
    // with it any more.
    let forged = crate::loro::AtomicLoroDoc::new();
    forged.set_peer_id(seed.peer_id().unwrap()).unwrap();
    for (prop, value) in [
        (urls::SLOT_KEY, Value::String("tasks".into())),
        (urls::SLOT_ORIGIN, Value::AtomicUrl(drive.as_str().into())),
        (urls::PARENT, Value::AtomicUrl(drive.as_str().into())),
        (urls::NAME, Value::String("Tasks".into())),
        (urls::IS_A, Value::from(vec![urls::FOLDER.to_string()])),
        (LIST, Value::ResourceArray(vec![])),
    ] {
        forged.set_property(prop, &value).unwrap();
    }
    forged
        .doc()
        .commit_with(loro::CommitOptions::new().timestamp(0));
    forged.use_fresh_peer().unwrap();
    forged
        .set_property(urls::DRIVE_PROP, &Value::AtomicUrl(drive.as_str().into()))
        .unwrap();
    forged
        .doc()
        .commit_with(loro::CommitOptions::new().timestamp(now).commit_msg(agent));
    let c = raw_genesis(&db, &id, &owner, forged.export_all_updates()).await;
    let err = hub(&db, &c).await.unwrap_err();
    assert!(err.to_string().contains("canonical"), "{err}");

    // Somebody else's mark, or none.
    let doc = seed
        .build_marked_doc(&drive, "atomic:agent:other", now)
        .unwrap();
    let c = raw_genesis(&db, &id, &owner, doc.export_all_updates()).await;
    hub(&db, &c).await.unwrap_err();
    let doc = seed.build_doc().unwrap();
    let c = raw_genesis(&db, &id, &owner, doc.export_all_updates()).await;
    hub(&db, &c).await.unwrap_err();

    assert!(db.get_resource(&id.as_str().into()).await.is_err());
}

#[tokio::test]
async fn a_destroyed_slot_comes_back_only_when_it_is_made_again() {
    let (db, owner, drive) = drive_of("slot_destroy").await;
    let id = seed(&drive).id().unwrap();
    let first = genesis(&db, &seed(&drive), &drive, &owner, crate::utils::now()).await;
    hub(&db, &first).await.unwrap();
    let copy = db.get_loro_snapshot_bytes(&id).unwrap();
    let gone = destroy(&db, &owner, &id).await;
    hub(&db, &gone).await.unwrap();
    let refused =
        |e: AtomicError| assert_eq!(e.code, protocol::error_code::GENESIS_BEFORE_DESTROY, "{e}");

    refused(hub(&db, &first).await.unwrap_err());
    // Made on another device before the deletion, signed before or after it.
    let long_ago = gone.created_at - 60_000;
    let stale = genesis(&db, &seed(&drive), &drive, &owner, long_ago).await;
    refused(hub(&db, &stale).await.unwrap_err());
    let doc = seed(&drive)
        .build_marked_doc(&drive, owner.subject.as_str(), long_ago)
        .unwrap();
    let resigned = raw_genesis(&db, &id, &owner, doc.export_all_updates()).await;
    refused(hub(&db, &resigned).await.unwrap_err());
    // An old copy in a bulk sync.
    let push = |bytes: &[u8]| {
        let frame = protocol::encode_sync_push(&drive, &[(id.as_str(), bytes)], true);
        protocol::decode_sync_push(&frame[1..]).unwrap()
    };
    engine::import_sync_push(&push(&copy), &db, &ForAgent::Sudo, false)
        .await
        .unwrap();
    assert!(db.get_resource(&id.as_str().into()).await.is_err());
    assert!(tombstones::is_tombstoned(&db, &id));
    // And in a live update.
    let _ = crate::sync::ws_apply::apply_state_update(&db, &id, &copy).await;
    assert!(db.get_resource(&id.as_str().into()).await.is_err());

    // Made again. The old destroy cannot take it away.
    assert_eq!(make(&db, &drive).await, id);
    assert!(!tombstones::is_tombstoned(&db, &id));
    hub(&db, &gone).await.unwrap_err();
    assert_eq!(value(&db, &id, urls::NAME).await, "Tasks");
}

/// The time of a mark is held to the clock, like that of a commit.
#[tokio::test]
async fn a_slot_is_not_made_in_the_future() {
    let (db, owner, drive) = drive_of("slot_future").await;
    let writer = Agent::new(Some("writer")).unwrap();
    grant(&db, &drive, urls::WRITE, &writer).await;
    let id = make(&db, &drive).await;
    let marked = |at: i64| {
        let doc = seed(&drive)
            .build_marked_doc(&drive, writer.subject.as_str(), at)
            .unwrap();
        doc.export_all_updates()
    };
    let far = marked(crate::utils::now() + 86_400_000);

    let mut b = CommitBuilder::new(id.as_str().into());
    b.set_loro_update(far.clone());
    let r = db.get_resource(&id.as_str().into()).await.unwrap();
    let commit = b.sign(&writer, &db, &r).await.unwrap();
    let refused = hub(&db, &commit).await.unwrap_err();
    assert!(refused.message.contains("in the future"), "{refused}");

    let frame = protocol::encode_sync_push(&drive, &[(id.as_str(), &far)], true);
    let push = protocol::decode_sync_push(&frame[1..]).unwrap();
    let who = ForAgent::AgentSubject(writer.subject.clone());
    engine::import_sync_push(&push, &db, &who, false)
        .await
        .unwrap();

    // The same with a mark from before is fine, and the slot can be deleted.
    let frame = protocol::encode_sync_push(
        &drive,
        &[(id.as_str(), &marked(crate::utils::now() - 1000))],
        true,
    );
    let push = protocol::decode_sync_push(&frame[1..]).unwrap();
    let (taken, _) = engine::import_sync_push(&push, &db, &who, false)
        .await
        .unwrap();
    assert_eq!(taken, 1);
    let gone = destroy(&db, &owner, &id).await;
    assert!(gone.created_at <= crate::utils::now());
    hub(&db, &gone).await.unwrap();
    assert!(db.get_resource(&id.as_str().into()).await.is_err());
}

/// A slot that was made again reaches a device that still holds the deletion,
/// and a deletion does not take a slot that was made after it.
#[tokio::test]
async fn a_slot_made_again_replaces_the_deletion_on_the_other_device() {
    let (a, owner, drive) = drive_of("slot_again_a").await;
    let b = device("slot_again_b", &owner, &a, &drive).await;
    let id = make(&a, &drive).await;
    reconcile(&b, &a, &drive, &owner).await;
    for db in [&a, &b] {
        let gone = destroy(db, &owner, &id).await;
        db.apply_commit(gone, &rights()).await.unwrap();
    }
    make(&b, &drive).await;
    add(&b, &id, "https://example.com/new").await;
    reconcile(&b, &a, &drive, &owner).await;
    for db in [&a, &b] {
        assert_eq!(list(db, &id).await, ["https://example.com/new"]);
        assert!(!tombstones::is_tombstoned(db, &id));
    }
}

/// Deleted together with the folder it was in: there is no signed destroy for
/// the slot itself, and still an old copy stays away and a new one comes in.
#[tokio::test]
async fn a_slot_deleted_with_its_folder_follows_the_same_rule() {
    let (db, owner, drive) = drive_of("slot_cascade").await;
    let id = make(&db, &drive).await;
    let folder = db
        .create_resource(urls::FOLDER, &drive, "Folder", None)
        .await
        .unwrap();
    let c = edit(
        &db,
        &owner,
        &id,
        urls::PARENT,
        Value::AtomicUrl(folder.as_str().into()),
    )
    .await;
    hub(&db, &c).await.unwrap();
    let gone = destroy(&db, &owner, &folder).await;
    hub(&db, &gone).await.unwrap();
    assert!(db.get_resource(&id.as_str().into()).await.is_err());
    assert_eq!(tombstones::destroyed_at(&db, &id), Some(gone.created_at));

    let stale = genesis(&db, &seed(&drive), &drive, &owner, gone.created_at - 60_000).await;
    let err = hub(&db, &stale).await.unwrap_err();
    assert_eq!(err.code, protocol::error_code::GENESIS_BEFORE_DESTROY);
    assert_eq!(make(&db, &drive).await, id);
}

/// A browser is told of a deletion by its server and stores the time it was
/// told. A slot that was made again after that time is stored, whatever the
/// clock of the browser says; the copy that went is not.
#[tokio::test]
async fn a_cache_that_was_told_of_a_deletion_stores_the_next_slot() {
    let (db, owner, drive) = drive_of("slot_cache").await;
    let now = crate::utils::now();
    let id = seed(&drive).id().unwrap();
    let copy = |at: i64| {
        let agent = owner.subject.as_str();
        let doc = seed(&drive).build_marked_doc(&drive, agent, at).unwrap();
        doc.export_snapshot()
    };
    db.persist_replicated_loro_snapshot(&id, copy(now - 100_000), None)
        .await
        .unwrap();
    db.remove_resource_at(&id.as_str().into(), Some(now - 90_000))
        .await
        .unwrap();
    assert_eq!(tombstones::destroyed_at(&db, &id), Some(now - 90_000));

    let _ = db
        .persist_replicated_loro_snapshot(&id, copy(now - 100_000), None)
        .await;
    assert!(db.get_resource(&id.as_str().into()).await.is_err());
    db.persist_replicated_loro_snapshot(&id, copy(now - 80_000), None)
        .await
        .unwrap();
    assert_eq!(value(&db, &id, urls::NAME).await, "Tasks");
    assert!(!tombstones::is_tombstoned(&db, &id));
}

/// A slot's id can be computed by anyone who knows the drive. What they get for
/// it must not say whether it is there, whatever they try.
#[tokio::test]
async fn an_outsider_cannot_tell_whether_a_slot_exists() {
    let (db, owner, drive) = drive_of("slot_outsider").await;
    let outsider = Agent::new(Some("outsider")).unwrap();
    let who = ForAgent::AgentSubject(outsider.subject.clone());
    let there = make(&db, &drive).await;
    let other = |key: &str| SlotSeed::new(&drive, key, "Tasks", &[urls::FOLDER], vec![]).unwrap();
    let missing = other("missing");
    let deleted = other("deleted");
    ensure_slot_if(&db, &deleted, None, true).await.unwrap();
    let gone = destroy(&db, &owner, &deleted.id().unwrap()).await;
    hub(&db, &gone).await.unwrap();

    let now = crate::utils::now();
    let mut answers = Vec::new();
    for (id, seed) in [
        (there.clone(), seed(&drive)),
        (missing.id().unwrap(), missing.clone()),
        (deleted.id().unwrap(), deleted.clone()),
    ] {
        let mut errors: Vec<AtomicError> = Vec::new();
        for reader in [&who, &ForAgent::Public] {
            let read = db
                .get_resource_extended(&id.as_str().into(), false, reader)
                .await;
            errors.push(read.err().unwrap());
        }
        errors.push(
            hub(&db, &genesis(&db, &seed, &drive, &outsider, now).await)
                .await
                .unwrap_err(),
        );
        // Signed before the deletion of the one that is gone.
        let old = genesis(&db, &seed, &drive, &outsider, now - 60_000).await;
        errors.push(hub(&db, &old).await.unwrap_err());
        // An edit and a destroy, made on what the outsider could have built.
        let own = Resource::from_loro_snapshot(
            &id,
            seed.build_marked_doc(&drive, outsider.subject.as_str(), now)
                .unwrap()
                .export_snapshot(),
            None,
            None,
            None,
        )
        .unwrap();
        let mut b = CommitBuilder::new(id.as_str().into());
        b.set(urls::NAME.into(), Value::String("x".into()));
        let c = b.sign(&outsider, &db, &own).await.unwrap();
        errors.push(hub(&db, &c).await.unwrap_err());
        let mut b = CommitBuilder::new(id.as_str().into());
        b.destroy(true);
        let c = b.sign(&outsider, &db, &own).await.unwrap();
        errors.push(hub(&db, &c).await.unwrap_err());
        answers.push(
            errors
                .into_iter()
                .map(|e| format!("{:?} {} {}", e.error_type, e.code, e).replace(&id, "<id>"))
                .collect::<Vec<_>>(),
        );
    }
    assert_eq!(answers[0], answers[1]);
    assert_eq!(answers[2], answers[1]);
    // Nor did any of it bring the deleted one back.
    assert!(tombstones::is_tombstoned(&db, &deleted.id().unwrap()));
}

/// A slot can be the origin of another, and keeps being that when it moves.
#[tokio::test]
async fn a_slot_in_a_slot() {
    let (db, _, drive) = drive_of("slot_nested").await;
    let table = make(&db, &drive).await;
    let row = SlotSeed::new(&table, "row", "Task", &[urls::CLASS], vec![]).unwrap();
    let id = ensure_slot_if(&db, &row, None, true)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(value(&db, &id, urls::PARENT).await, table);
    assert_eq!(value(&db, &id, urls::DRIVE_PROP).await, drive);
}
