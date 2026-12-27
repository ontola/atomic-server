//! What an Installation may do is changed only by a person: held to on the
//! commit that is applied, whichever way it arrives.

use serde_json::json;

use crate::{
    agents::{Agent, ForAgent},
    app_rights::INSTALLATION_PROPERTIES,
    client::commit_to_wire_json,
    db::app_agent::{AppAgent, AppAgentKey},
    sync::{
        engine::{import_sync_push, ingest_commit_json, CommitIngestOpts},
        protocol::{self, error_code},
        ws_apply::passed_on,
    },
    urls, Db, Resource, Storelike, Value,
};

struct Fixture {
    db: Db,
    person: Agent,
    drive: String,
    app: Agent,
    installation: String,
}

fn subjects(all: &[&str]) -> Value {
    Value::ResourceArray(all.iter().map(|s| (*s).into()).collect())
}

/// Another value than the fixture has.
fn other_value(f: &Fixture, property: &str) -> Value {
    match property {
        urls::GRANTS | urls::CALL_SCOPE => Value::Json(json!(["storage", "other"])),
        urls::READ_SCOPE | urls::WRITE_SCOPE => subjects(&[&f.drive]),
        urls::INSTALLATION_STATUS => Value::String("paused".into()),
        urls::IS_A => subjects(&[urls::FOLDER]),
        urls::WRITE => subjects(&[&f.app.subject.to_string()]),
        urls::READ | urls::APPEND => subjects(&[urls::PUBLIC_AGENT]),
        _ => Value::String("another".into()),
    }
}

/// An Installation in a drive whose `write` names the Installation's agent, so
/// that the agent has every right the hierarchy can give it.
async fn fixture(name: &str) -> Fixture {
    let db = Db::init_temp(&format!("app_rights_{name}")).await.unwrap();
    db.set_node_key([3u8; crate::vault::keys::KEK_LEN]);
    let (person, drive) = db.setup("Alice").await.unwrap();
    let app = Agent::new(Some("The app")).unwrap();

    let mut root = db.get_resource(&drive.as_str().into()).await.unwrap();
    root.set_unsafe(
        urls::WRITE.into(),
        subjects(&[&person.subject.to_string(), &app.subject.to_string()]),
    )
    .unwrap();
    root.save(&db).await.unwrap();

    let mut resource = Resource::new("did:ad:placeholder".into());
    for (property, value) in [
        (urls::IS_A, subjects(&[urls::INSTALLATION])),
        (urls::PARENT, Value::AtomicUrl(drive.as_str().into())),
        (urls::NAME, Value::String("Counter".into())),
        (urls::RELEASE_PROP, Value::String("blake3:one".into())),
        (urls::RELEASE_ID, Value::String("blake3:one".into())),
        (urls::INSTALLATION_STATUS, Value::String("active".into())),
        (urls::GRANTS, Value::Json(json!(["storage"]))),
        (urls::CALL_SCOPE, Value::Json(json!(["a:b/c@1"]))),
        (urls::READ_SCOPE, subjects(&[urls::FOLDER])),
        (urls::WRITE_SCOPE, subjects(&[urls::FOLDER])),
        (urls::READ, subjects(&[&person.subject.to_string()])),
        (urls::WRITE, subjects(&[&person.subject.to_string()])),
        (urls::APPEND, subjects(&[&person.subject.to_string()])),
        (
            urls::PLUGIN_AGENT,
            Value::AtomicUrl("did:ad:agent:someone".into()),
        ),
    ] {
        resource.set_unsafe(property.into(), value).unwrap();
    }
    resource.save_as_genesis(&db).await.unwrap();
    let installation = resource.get_subject().to_string();
    db.set_app_agent(
        &AppAgentKey::new(&drive, &installation),
        &AppAgent::new(app.subject.to_string(), app.build_secret().unwrap(), 0),
    )
    .unwrap();

    Fixture {
        db,
        person,
        drive,
        app,
        installation,
    }
}

/// A change to the Installation, or `None` for its deletion.
type Change<'a> = Option<&'a (dyn Fn(&mut Resource) + Sync)>;

async fn signed(f: &Fixture, signer: &Agent, change: Change<'_>) -> String {
    signed_for(f, signer, &f.installation, change).await
}

async fn signed_for(f: &Fixture, signer: &Agent, subject: &str, change: Change<'_>) -> String {
    let mut resource = f.db.get_resource(&subject.into()).await.unwrap();
    let commit = match change {
        Some(change) => {
            change(&mut resource);
            resource.sign_pending(signer, &f.db).await.unwrap().unwrap()
        }
        None => resource.sign_destroy_pending(signer, &f.db).await.unwrap(),
    };
    commit_to_wire_json(&commit, &f.db).await.unwrap()
}

/// The stored value, as text.
async fn stored(f: &Fixture, property: &str) -> Option<String> {
    f.db.get_resource(&f.installation.as_str().into())
        .await
        .ok()?
        .get(property)
        .ok()
        .map(|v| v.to_string())
}

fn every_field() -> impl Iterator<Item = &'static str> {
    INSTALLATION_PROPERTIES
        .into_iter()
        .chain([urls::IS_A, urls::READ, urls::WRITE, urls::APPEND])
}

/// `/commit` and the server's websocket (`hub`), and a peer.
fn doors() -> [(&'static str, CommitIngestOpts); 2] {
    [
        ("hub", CommitIngestOpts::hub(None, None)),
        ("peer", CommitIngestOpts::peer()),
    ]
}

#[tokio::test]
async fn a_commit_of_its_agent_does_not_change_what_an_installation_may_do() {
    let f = fixture("commit").await;
    let mut let_through = Vec::new();
    for (door, opts) in doors() {
        for property in every_field() {
            let value = other_value(&f, property);
            let set = |r: &mut Resource| {
                r.set_unsafe(property.into(), value.clone()).unwrap();
            };
            let remove = |r: &mut Resource| r.remove_propval(property).unwrap();
            let changes: [(&str, Change<'_>); 2] = [("set", Some(&set)), ("remove", Some(&remove))];
            for (what, change) in changes {
                let before = stored(&f, property).await;
                let json = signed(&f, &f.app, change).await;
                match ingest_commit_json(&f.db, &json, &opts).await {
                    Ok(_) => let_through.push(format!("{door} {what} {property}")),
                    Err(e) => {
                        // Some cannot be removed by anyone.
                        assert!(
                            e.code == error_code::UNAUTHORIZED_WRITE
                                || e.to_string().contains("Is required in class"),
                            "{e}"
                        );
                        assert_eq!(stored(&f, property).await, before);
                    }
                }
            }
        }
    }
    assert!(let_through.is_empty(), "let through: {let_through:#?}");
}

#[tokio::test]
async fn a_commit_of_its_agent_does_not_delete_or_move_an_installation() {
    let f = fixture("commit_destroy").await;
    let elsewhere =
        f.db.create_resource(urls::FOLDER, &f.drive, "Elsewhere", None)
            .await
            .unwrap();
    let mut let_through = Vec::new();
    for (door, opts) in doors() {
        let to = |r: &mut Resource| {
            r.set_unsafe(
                urls::PARENT.into(),
                Value::AtomicUrl(elsewhere.as_str().into()),
            )
            .unwrap();
        };
        let json = signed(&f, &f.app, Some(&to)).await;
        if ingest_commit_json(&f.db, &json, &opts).await.is_ok() {
            let_through.push(format!("{door} move"));
        }
    }
    // The drive holds it.
    for subject in [&f.installation, &f.drive] {
        for (door, opts) in doors() {
            if f.db.get_resource(&subject.as_str().into()).await.is_err() {
                break;
            }
            let json = signed_for(&f, &f.app, subject, None).await;
            if ingest_commit_json(&f.db, &json, &opts).await.is_ok() {
                let_through.push(format!("{door} destroy {subject}"));
            }
        }
    }
    assert!(let_through.is_empty(), "let through: {let_through:#?}");
}

/// The same properties, changed by the person: all of them can be, and so can
/// the rest of the Installation by its agent.
#[tokio::test]
async fn a_person_changes_what_an_installation_may_do() {
    let f = fixture("person").await;
    for (door, opts) in doors() {
        for property in every_field() {
            let was = stored(&f, property).await;
            let value = other_value(&f, property);
            let set = |r: &mut Resource| {
                r.set_unsafe(property.into(), value.clone()).unwrap();
            };
            // Required by the class.
            let required = [
                urls::RELEASE_PROP,
                urls::RELEASE_ID,
                urls::INSTALLATION_STATUS,
                urls::IS_A,
            ];
            let back = f.db.get_resource(&f.installation.as_str().into()).await;
            let back = back.unwrap().get(property).ok().cloned();
            let restore = |r: &mut Resource| match &back {
                Some(value) => {
                    r.set_unsafe(property.into(), value.clone()).unwrap();
                }
                None => r.remove_propval(property).unwrap(),
            };
            let remove = |r: &mut Resource| r.remove_propval(property).unwrap();
            let mut changes: Vec<Change<'_>> = vec![Some(&set)];
            if !required.contains(&property) {
                changes.push(Some(&remove));
            }
            changes.push(Some(&restore));
            for change in changes {
                let json = signed(&f, &f.person, change).await;
                ingest_commit_json(&f.db, &json, &opts)
                    .await
                    .unwrap_or_else(|e| panic!("{door} {property}: {e}"));
            }
            assert_eq!(stored(&f, property).await.is_some(), was.is_some());
        }
        let rename = |r: &mut Resource| {
            r.set_unsafe(urls::DESCRIPTION.into(), Value::Markdown(door.into()))
                .unwrap();
        };
        let json = signed(&f, &f.app, Some(&rename)).await;
        ingest_commit_json(&f.db, &json, &opts).await.unwrap();
        assert_eq!(
            stored(&f, urls::DESCRIPTION).await.as_deref(),
            Some(door),
            "the rest is its own"
        );
    }
    let json = signed(&f, &f.person, None).await;
    ingest_commit_json(&f.db, &json, &CommitIngestOpts::peer())
        .await
        .unwrap();
}

/// A commit that this node applied before is accepted again, whatever it did,
/// and so is state in which such a commit is history.
#[tokio::test]
async fn history_from_before_the_rule_still_arrives() {
    let f = fixture("history").await;
    let key = AppAgentKey::new(&f.drive, &f.installation);
    let identity = AppAgent::new(f.app.subject.to_string(), f.app.build_secret().unwrap(), 0);
    let pause = |r: &mut Resource| {
        r.set_unsafe(
            urls::INSTALLATION_STATUS.into(),
            Value::String("paused".into()),
        )
        .unwrap();
    };
    let old = signed(&f, &f.app, Some(&pause)).await;
    let before = f.db.get_loro_snapshot_bytes(&f.installation).unwrap();

    // Applied where nobody knows the agent, as every node did.
    f.db.forget_app_agent(&key).unwrap();
    ingest_commit_json(&f.db, &old, &CommitIngestOpts::peer())
        .await
        .unwrap();
    f.db.set_app_agent(&key, &identity).unwrap();
    assert_ne!(
        before,
        f.db.get_loro_snapshot_bytes(&f.installation).unwrap()
    );

    for (_, opts) in doors() {
        ingest_commit_json(&f.db, &old, &opts).await.unwrap();
    }
    let state = f.db.get_loro_snapshot_bytes(&f.installation).unwrap();
    push(&f, &f.person, &state).await;
    assert_eq!(
        stored(&f, urls::INSTALLATION_STATUS).await.as_deref(),
        Some("paused")
    );
}

/// A deletion an app's agent signed is passed on by whoever may delete it, and
/// not by the agent.
#[tokio::test]
async fn a_deletion_from_before_the_rule_is_passed_on() {
    let f = fixture("passed_on").await;
    let deletion = signed(&f, &f.app, None).await;
    let stranger = Agent::new(Some("Stranger")).unwrap();
    let apply = |by: ForAgent| async {
        let opts = CommitIngestOpts::peer();
        passed_on(by, ingest_commit_json(&f.db, &deletion, &opts)).await
    };
    for by in [&f.app, &stranger] {
        apply(ForAgent::from(by)).await.unwrap_err();
    }
    apply(ForAgent::from(&f.person)).await.unwrap();
    assert!(stored(&f, urls::NAME).await.is_none());
}

/// However the signer is written, and also once its identity was replaced or
/// revoked.
#[tokio::test]
async fn an_agent_stays_the_agent_of_its_app() {
    let f = fixture("agent_names").await;
    let installation = crate::Subject::from(f.installation.as_str()).pure_id();
    let agent = f.app.subject.to_string();
    let key = f.app.public_key.clone();
    let apps = |agent: &str| f.db.apps_of_agent(agent).unwrap();
    for name in [
        agent.clone(),
        format!("did:ad:agent:{key}"),
        format!("atomic:agent:{key}"),
        format!("https://example.com/agents/{key}"),
    ] {
        assert_eq!(apps(&name), std::slice::from_ref(&installation), "{name}");
    }
    assert!(apps(&f.person.subject.to_string()).is_empty());

    let own = AppAgentKey::new(&f.drive, &f.installation);
    let next = Agent::new(Some("Its next one")).unwrap();
    let identity = AppAgent::new(next.subject.to_string(), next.build_secret().unwrap(), 0);
    f.db.set_app_agent(&own, &identity).unwrap();
    f.db.set_app_agent(&own, &identity).unwrap();
    f.db.delete_app_agent(&own).unwrap();
    f.db.delete_app_agent(&own).unwrap();
    for name in [agent, next.subject.to_string()] {
        assert_eq!(apps(&name), std::slice::from_ref(&installation), "{name}");
    }
}

/// On a node that holds no key for the app, its own resource names the agent.
#[tokio::test]
async fn an_installation_that_names_its_agent_is_known_without_its_key() {
    let f = fixture("named_agent").await;
    let names = |r: &mut Resource| {
        r.set_unsafe(
            urls::PLUGIN_AGENT.into(),
            Value::AtomicUrl(f.app.subject.clone()),
        )
        .unwrap();
    };
    let json = signed(&f, &f.person, Some(&names)).await;
    ingest_commit_json(&f.db, &json, &CommitIngestOpts::peer())
        .await
        .unwrap();
    f.db.forget_app_agent(&AppAgentKey::new(&f.drive, &f.installation))
        .unwrap();
    let value = other_value(&f, urls::GRANTS);
    let set = |r: &mut Resource| {
        r.set_unsafe(urls::GRANTS.into(), value.clone()).unwrap();
    };
    let json = signed(&f, &f.app, Some(&set)).await;
    ingest_commit_json(&f.db, &json, &CommitIngestOpts::peer())
        .await
        .unwrap_err();
}

/// State without a commit is what the agent of the connection brings.
#[tokio::test]
async fn state_its_agent_pushes_does_not_change_what_an_installation_may_do() {
    let f = fixture("push").await;
    let mut let_through = Vec::new();
    for property in every_field() {
        let snapshot = f.db.get_loro_snapshot_bytes(&f.installation).unwrap();
        let doc = crate::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
        doc.use_fresh_peer().unwrap();
        doc.set_property(property, &other_value(&f, property))
            .unwrap();
        doc.commit_with_message("elsewhere");
        let before = stored(&f, property).await;
        push(&f, &f.app, &doc.export_snapshot()).await;
        if stored(&f, property).await != before {
            let_through.push(property);
        }
        push(&f, &f.person, &doc.export_snapshot()).await;
        assert_ne!(
            stored(&f, property).await,
            before,
            "a person's {property} arrives"
        );
    }
    assert!(let_through.is_empty(), "let through: {let_through:#?}");
}

async fn push(f: &Fixture, by: &Agent, bytes: &[u8]) {
    push_of(f, by, &f.installation, bytes).await
}

async fn push_of(f: &Fixture, by: &Agent, subject: &str, bytes: &[u8]) {
    let frame = protocol::encode_sync_push(&f.drive, &[(subject, bytes)], true);
    let push = protocol::decode_sync_push(&frame[1..]).unwrap();
    import_sync_push(&push, &f.db, &ForAgent::from(by), false)
        .await
        .unwrap();
}

async fn commit_as(
    f: &Fixture,
    signer: &Agent,
    subject: &str,
    change: Change<'_>,
) -> Result<(), String> {
    let json = signed_for(f, signer, subject, change).await;
    ingest_commit_json(&f.db, &json, &CommitIngestOpts::peer())
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// `property` of `subject` set to `value`, signed by `signer`.
async fn set_as(
    f: &Fixture,
    signer: &Agent,
    subject: &str,
    property: &str,
    value: Value,
) -> Result<(), String> {
    let set = |r: &mut Resource| {
        r.set_unsafe(property.into(), value.clone()).unwrap();
    };
    commit_as(f, signer, subject, Some(&set)).await
}

/// Somebody who may write the drive, next to the ones the fixture has.
async fn colleague(f: &Fixture) -> Agent {
    let colleague = Agent::new(Some("Colleague")).unwrap();
    let all = [&f.person, &f.app, &colleague].map(|a| a.subject.to_string());
    let all = subjects(&all.each_ref().map(String::as_str));
    set_as(f, &f.person, &f.drive, urls::WRITE, all)
        .await
        .unwrap();
    colleague
}

fn forget_key(f: &Fixture) {
    f.db.forget_app_agent(&AppAgentKey::new(&f.drive, &f.installation))
        .unwrap();
}

/// Whoever is named as its agent: the key this node holds says who that is.
#[tokio::test]
async fn a_person_named_as_the_agent_stays_a_person() {
    let named = |agent: &Agent| Value::AtomicUrl(agent.subject.clone());
    let paused = || Value::String("paused".into());
    // With the key, without it, and without it on a node of somebody else.
    for node in ["with_key", "without_key", "elsewhere"] {
        let f = fixture(&format!("named_{node}")).await;
        let colleague = colleague(&f).await;
        set_as(
            &f,
            &colleague,
            &f.installation,
            urls::PLUGIN_AGENT,
            named(&f.person),
        )
        .await
        .unwrap();
        if node != "with_key" {
            forget_key(&f);
        }
        if node == "elsewhere" {
            f.db.set_default_agent(Agent::new(Some("Node")).unwrap());
        }
        let status = urls::INSTALLATION_STATUS;
        set_as(&f, &f.person, &f.installation, status, paused())
            .await
            .unwrap_or_else(|e| panic!("{node}: {e}"));
        let undo = |r: &mut Resource| r.remove_propval(urls::PLUGIN_AGENT).unwrap();
        commit_as(&f, &f.person, &f.installation, Some(&undo))
            .await
            .unwrap_or_else(|e| panic!("{node}: {e}"));
        set_as(
            &f,
            &colleague,
            &f.installation,
            urls::PLUGIN_AGENT,
            named(&f.person),
        )
        .await
        .unwrap();
        commit_as(&f, &f.person, &f.installation, None)
            .await
            .unwrap_or_else(|e| panic!("{node}: {e}"));
    }
}

/// On a node without the key: the maker of the drive, of an Installation that
/// somebody else made, and the other way round.
#[tokio::test]
async fn the_maker_of_a_drive_or_an_installation_is_a_person() {
    let f = fixture("makers").await;
    let colleague = colleague(&f).await;
    let mut theirs = Resource::new("did:ad:placeholder".into());
    for (property, value) in [
        (urls::IS_A, subjects(&[urls::INSTALLATION])),
        (urls::PARENT, Value::AtomicUrl(f.drive.as_str().into())),
        (urls::NAME, Value::String("Theirs".into())),
        (urls::RELEASE_PROP, Value::String("blake3:one".into())),
        (urls::RELEASE_ID, Value::String("blake3:one".into())),
        (urls::INSTALLATION_STATUS, Value::String("active".into())),
    ] {
        theirs.set_unsafe(property.into(), value).unwrap();
    }
    theirs
        .save_as_genesis_signed_by(&colleague, &f.db)
        .await
        .unwrap();
    let theirs = theirs.get_subject().to_string();
    f.db.set_default_agent(Agent::new(Some("Node")).unwrap());
    let status = |s: &str| Value::String(s.into());
    for who in [&f.person, &colleague] {
        let name = Value::AtomicUrl(who.subject.clone());
        set_as(&f, &f.person, &theirs, urls::PLUGIN_AGENT, name)
            .await
            .unwrap();
        for value in ["paused", "active"] {
            set_as(&f, who, &theirs, urls::INSTALLATION_STATUS, status(value))
                .await
                .unwrap();
        }
    }
    // Something else than an Installation names no agent.
    let page =
        f.db.create_resource(urls::FOLDER, &f.drive, "Page", None)
            .await
            .unwrap();
    let name = Value::AtomicUrl(colleague.subject.clone());
    set_as(&f, &f.person, &page, urls::PLUGIN_AGENT, name)
        .await
        .unwrap();
    let write = subjects(&[&colleague.subject.to_string()]);
    set_as(&f, &colleague, &page, urls::WRITE, write)
        .await
        .unwrap();
}

/// Who may do what on a resource goes for what is in it.
#[tokio::test]
async fn the_rights_on_what_holds_an_app_are_a_persons() {
    let f = fixture("holds").await;
    let folder =
        f.db.create_resource(urls::FOLDER, &f.drive, "Folder", None)
            .await
            .unwrap();
    let nested =
        f.db.create_resource(urls::FOLDER, &folder, "An app", None)
            .await
            .unwrap();
    f.db.set_app_agent(
        &AppAgentKey::new(&f.drive, &nested),
        &AppAgent::new(f.app.subject.to_string(), f.app.build_secret().unwrap(), 0),
    )
    .unwrap();
    let fresh = Agent::new(Some("Another key")).unwrap();
    let all = [&f.person, &f.app, &fresh].map(|a| a.subject.to_string());
    let more = subjects(&all.each_ref().map(String::as_str));

    let mut let_through = Vec::new();
    for subject in [&f.drive, &folder] {
        for property in [urls::WRITE, urls::READ, urls::APPEND] {
            for (door, opts) in doors() {
                let set = |r: &mut Resource| {
                    r.set_unsafe(property.into(), more.clone()).unwrap();
                };
                let json = signed_for(&f, &f.app, subject, Some(&set)).await;
                if ingest_commit_json(&f.db, &json, &opts).await.is_ok() {
                    let_through.push(format!("{door} {property} {subject}"));
                }
            }
        }
    }
    // The folder is not here: the app's own `drive` says where it is.
    let key = crate::Subject::from(folder.as_str()).pure_id();
    let tree = crate::db::trees::Tree::Resources;
    let row = f.db.kv.get(tree, key.as_bytes()).unwrap().unwrap();
    forget_key(&f);
    f.db.kv.remove(tree, key.as_bytes()).unwrap();
    if set_as(&f, &f.app, &f.drive, urls::WRITE, more.clone())
        .await
        .is_ok()
    {
        let_through.push("through a folder that is not here".into());
    }
    f.db.kv.insert(tree, key.as_bytes(), &row).unwrap();
    assert!(let_through.is_empty(), "let through: {let_through:#?}");

    // Other data of the same resource, and rights elsewhere, are as they were.
    let name = Value::String("Renamed".into());
    set_as(&f, &f.app, &f.drive, urls::NAME, name)
        .await
        .unwrap();
    let elsewhere =
        f.db.create_resource(urls::FOLDER, &f.drive, "Elsewhere", None)
            .await
            .unwrap();
    set_as(&f, &f.app, &elsewhere, urls::WRITE, more.clone())
        .await
        .unwrap();
    for subject in [&f.drive, &folder] {
        for property in [urls::WRITE, urls::READ, urls::APPEND] {
            set_as(&f, &f.person, subject, property, more.clone())
                .await
                .unwrap();
        }
    }
}

/// The same for a drive in which something else is installed.
#[tokio::test]
async fn the_rights_on_a_drive_with_another_app_are_a_persons() {
    let f = fixture("other_drive").await;
    let other = f.db.create_drive("Other").await.unwrap();
    let theirs =
        f.db.create_resource(urls::FOLDER, &other, "Another app", None)
            .await
            .unwrap();
    let agent = Agent::new(Some("Its agent")).unwrap();
    f.db.set_app_agent(
        &AppAgentKey::new(&other, &theirs),
        &AppAgent::new(agent.subject.to_string(), agent.build_secret().unwrap(), 0),
    )
    .unwrap();
    let both = [&f.person, &f.app].map(|a| a.subject.to_string());
    let both = subjects(&both.each_ref().map(String::as_str));
    set_as(&f, &f.person, &other, urls::WRITE, both)
        .await
        .unwrap();
    let only = subjects(&[&f.app.subject.to_string()]);
    set_as(&f, &f.app, &other, urls::WRITE, only)
        .await
        .unwrap_err();
    commit_as(&f, &f.app, &other, None).await.unwrap_err();
}

/// The same for state that comes without a commit.
#[tokio::test]
async fn state_its_agent_pushes_does_not_change_the_rights_on_its_drive() {
    let f = fixture("push_drive").await;
    let snapshot = f.db.get_loro_snapshot_bytes(&f.drive).unwrap();
    let doc = crate::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
    doc.use_fresh_peer().unwrap();
    let only = subjects(&[&f.person.subject.to_string()]);
    doc.set_property(urls::WRITE, &only).unwrap();
    doc.commit_with_message("elsewhere");
    let writers = || async {
        let drive = f.db.get_resource(&f.drive.as_str().into()).await.unwrap();
        drive.get_subjects(urls::WRITE).len()
    };
    let before = writers().await;
    push_of(&f, &f.app, &f.drive, &doc.export_snapshot()).await;
    assert_eq!(writers().await, before);
    push_of(&f, &f.person, &f.drive, &doc.export_snapshot()).await;
    assert_eq!(writers().await, 1);
}

/// Asking whether the signer is an app reads nothing for a person.
#[tokio::test]
async fn a_persons_commit_reads_nothing_extra() {
    let f = fixture("reads").await;
    let agents = [&f.person, &f.app].map(|a| a.subject.to_string());
    let writers = subjects(&agents.each_ref().map(String::as_str));
    let mut reads = Vec::new();
    for app_known in [true, false] {
        if !app_known {
            forget_key(&f);
        }
        let set = |r: &mut Resource| {
            r.set_unsafe(urls::WRITE.into(), writers.clone()).unwrap();
        };
        let json = signed_for(&f, &f.person, &f.drive, Some(&set)).await;
        f.db.reset_fetch_counters();
        ingest_commit_json(&f.db, &json, &CommitIngestOpts::peer())
            .await
            .unwrap();
        reads.push((
            f.db.get_resource_call_count(),
            f.db.get_resource_shallow_call_count(),
        ));
    }
    assert_eq!(reads[0], reads[1]);
}

/// A property of the Installation that this node cannot look up may say where
/// it came from. Its agent leaves the ones that are there, and adds its own.
#[tokio::test]
async fn a_property_this_node_does_not_hold() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    let f = fixture("unknown_term").await;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let requests = Arc::new(AtomicUsize::new(0));
    let counted = requests.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            drop(stream);
            counted.fetch_add(1, Ordering::SeqCst);
        }
    });
    let text = |s: &str| Value::String(s.into());
    for property in [
        format!("http://{address}/term"),
        "atomic:termnotheldhere".into(),
    ] {
        // One that is new here is its own.
        set_as(&f, &f.app, &f.installation, &property, text("one"))
            .await
            .unwrap();
        let other = set_as(&f, &f.app, &f.installation, &property, text("two")).await;
        assert!(other.is_err(), "{property}");
        let remove = |r: &mut Resource| r.remove_propval(&property).unwrap();
        commit_as(&f, &f.app, &f.installation, Some(&remove))
            .await
            .unwrap_err();
        // The rest of a commit that leaves it alone is not held up by it.
        set_as(&f, &f.app, &f.installation, urls::DESCRIPTION, text("mine"))
            .await
            .unwrap();
        set_as(&f, &f.person, &f.installation, &property, text("two"))
            .await
            .unwrap();
        // And neither is a resource that is only in the drive.
        set_as(&f, &f.app, &f.drive, &property, text("one"))
            .await
            .unwrap();
        set_as(&f, &f.app, &f.drive, &property, text("two"))
            .await
            .unwrap();
    }
    assert_eq!(requests.load(Ordering::SeqCst), 0);
}

/// Without its key too, its agent does not pass on its own deletion.
#[tokio::test]
async fn a_named_agent_does_not_pass_on_a_deletion() {
    let f = fixture("named_passed_on").await;
    let name = Value::AtomicUrl(f.app.subject.clone());
    set_as(&f, &f.person, &f.installation, urls::PLUGIN_AGENT, name)
        .await
        .unwrap();
    forget_key(&f);
    let deletion = signed(&f, &f.app, None).await;
    let opts = CommitIngestOpts::peer();
    for (by, may) in [(&f.app, false), (&f.person, true)] {
        let applied = passed_on(
            ForAgent::from(by),
            ingest_commit_json(&f.db, &deletion, &opts),
        );
        assert_eq!(applied.await.is_ok(), may);
    }
}

/// Another Installation under `parent`, with a key on this node.
async fn install_under(f: &Fixture, parent: &str) -> String {
    let mut resource = Resource::new("did:ad:placeholder".into());
    for (property, value) in [
        (urls::IS_A, subjects(&[urls::INSTALLATION])),
        (urls::PARENT, Value::AtomicUrl(parent.into())),
        (urls::NAME, Value::String("Other".into())),
        (urls::RELEASE_PROP, Value::String("blake3:two".into())),
        (urls::RELEASE_ID, Value::String("blake3:two".into())),
        (urls::INSTALLATION_STATUS, Value::String("active".into())),
        (urls::GRANTS, Value::Json(json!(["storage"]))),
    ] {
        resource.set_unsafe(property.into(), value).unwrap();
    }
    resource.save_as_genesis(&f.db).await.unwrap();
    let installation = resource.get_subject().to_string();
    give_key(f, &installation);
    installation
}

fn give_key(f: &Fixture, app: &str) {
    let agent = Agent::new(Some("Its agent")).unwrap();
    f.db.set_app_agent(
        &AppAgentKey::new(&f.drive, app),
        &AppAgent::new(agent.subject.to_string(), agent.build_secret().unwrap(), 0),
    )
    .unwrap();
}

async fn folder_in(f: &Fixture, parent: &str) -> String {
    f.db.create_resource(urls::FOLDER, parent, "Folder", None)
        .await
        .unwrap()
}

/// What holds another app is the person's as much as that app is: who may do
/// what with it, where it is, and whether it is there.
#[tokio::test]
async fn a_folder_with_another_app_is_a_persons() {
    let f = fixture("folder_other").await;
    let folder = folder_in(&f, &f.drive).await;
    let nested = folder_in(&f, &folder).await;
    let other = install_under(&f, &nested).await;
    // One that is no Installation, as the assistant makes them.
    let holds_page = folder_in(&f, &f.drive).await;
    let page = folder_in(&f, &holds_page).await;
    give_key(&f, &page);
    let elsewhere = folder_in(&f, &f.drive).await;
    let fresh = Agent::new(Some("Another key")).unwrap();
    let all = [&f.person, &f.app, &fresh].map(|a| a.subject.to_string());
    let more = subjects(&all.each_ref().map(String::as_str));
    let changes = [
        (urls::WRITE, more.clone()),
        (urls::READ, more.clone()),
        (urls::APPEND, more.clone()),
        (urls::PARENT, Value::AtomicUrl(elsewhere.as_str().into())),
    ];

    let mut let_through = Vec::new();
    for (door, opts) in doors() {
        for subject in [&folder, &nested, &holds_page, &page] {
            for (property, value) in &changes {
                let set = |r: &mut Resource| {
                    r.set_unsafe((*property).into(), value.clone()).unwrap();
                };
                let json = signed_for(&f, &f.app, subject, Some(&set)).await;
                if ingest_commit_json(&f.db, &json, &opts).await.is_ok() {
                    let_through.push(format!("{door} {property} {subject}"));
                }
            }
        }
        for subject in [&page, &holds_page, &nested, &folder] {
            if f.db.get_resource(&subject.as_str().into()).await.is_err() {
                continue;
            }
            let json = signed_for(&f, &f.app, subject, None).await;
            if ingest_commit_json(&f.db, &json, &opts).await.is_ok() {
                let_through.push(format!("{door} destroy {subject}"));
            }
        }
    }
    assert!(let_through.is_empty(), "let through: {let_through:#?}");
    let grants = Value::Json(json!(["storage", "other"]));
    set_as(&f, &fresh, &other, urls::GRANTS, grants)
        .await
        .unwrap_err();
    // Nor by state, or by inviting someone.
    let snapshot = f.db.get_loro_snapshot_bytes(&folder).unwrap();
    let doc = crate::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
    doc.use_fresh_peer().unwrap();
    doc.set_property(urls::WRITE, &more).unwrap();
    doc.commit_with_message("elsewhere");
    push_of(&f, &f.app, &folder, &doc.export_snapshot()).await;
    let now = f.db.get_resource(&folder.as_str().into()).await.unwrap();
    assert!(now.get(urls::WRITE).is_err());
    let app = f.app.subject.to_string();
    f.db.refuse_app_invite(&app, &folder.as_str().into())
        .await
        .unwrap_err();
    f.db.refuse_app_invite(&app, &elsewhere.as_str().into())
        .await
        .unwrap_err();

    // The rest of it, and a folder without an app, are as they were.
    let name = Value::String("Renamed".into());
    set_as(&f, &f.app, &folder, urls::NAME, name).await.unwrap();
    set_as(&f, &f.app, &elsewhere, urls::WRITE, more.clone())
        .await
        .unwrap();
    commit_as(&f, &f.app, &elsewhere, None).await.unwrap();
    // The person does all of it.
    let elsewhere = folder_in(&f, &f.drive).await;
    for (property, value) in changes {
        let value = match property {
            urls::PARENT => Value::AtomicUrl(elsewhere.as_str().into()),
            _ => value,
        };
        set_as(&f, &f.person, &folder, property, value)
            .await
            .unwrap();
    }
    commit_as(&f, &f.person, &folder, None).await.unwrap();
}

/// What an app made in its own data it also cleans up, an app included.
#[tokio::test]
async fn an_app_cleans_up_its_own_data_with_an_app_in_it() {
    let f = fixture("own_data").await;
    let folder = folder_in(&f, &f.installation).await;
    let page = folder_in(&f, &folder).await;
    give_key(&f, &page);
    let other = install_under(&f, &folder).await;
    // Next to one that is not in its data.
    let theirs = folder_in(&f, &f.drive).await;
    install_under(&f, &theirs).await;

    let write = subjects(&[&f.app.subject.to_string()]);
    set_as(&f, &f.app, &folder, urls::WRITE, write)
        .await
        .unwrap();
    commit_as(&f, &f.app, &page, None).await.unwrap();
    // An Installation itself stays the person's, wherever it is.
    commit_as(&f, &f.app, &other, None).await.unwrap_err();
    commit_as(&f, &f.app, &folder, None).await.unwrap();
    commit_as(&f, &f.app, &theirs, None).await.unwrap_err();
}

/// An app that writes data, or cleans up its own, pays nothing for the other
/// apps in the drive. For the rest each place is read once.
#[tokio::test]
async fn the_other_apps_in_a_drive_cost_an_ordinary_commit_nothing() {
    const MORE: usize = 20;
    let f = fixture("cost").await;
    let shared = folder_in(&f, &f.drive).await;
    let mut counts: Vec<[usize; 4]> = Vec::new();
    for others in [0, MORE] {
        for _ in 0..others {
            let app = folder_in(&f, &shared).await;
            give_key(&f, &app);
        }
        let own = folder_in(&f, &f.installation).await;
        let elsewhere = folder_in(&f, &f.drive).await;
        // So that reading the names of the apps is not counted.
        f.db.apps_of_agent("did:ad:agent:nobody").unwrap();
        let name = |r: &mut Resource| {
            r.set_unsafe(urls::NAME.into(), Value::String(format!("{others}")))
                .unwrap();
        };
        let mut reads = Vec::new();
        for (subject, change) in [
            (&own, Some(&name as &(dyn Fn(&mut Resource) + Sync))),
            (&elsewhere, Some(&name)),
            (&own, None),
            (&elsewhere, None),
        ] {
            let json = signed_for(&f, &f.app, subject, change).await;
            f.db.reset_fetch_counters();
            ingest_commit_json(&f.db, &json, &CommitIngestOpts::peer())
                .await
                .unwrap();
            reads.push(f.db.get_resource_call_count() + f.db.get_resource_shallow_call_count());
        }
        counts.push(reads.try_into().unwrap());
    }
    let [alone, among] = counts[..] else {
        unreachable!()
    };
    assert_eq!(alone[..3], among[..3]);
    // Each app, what they share (a folder and the drive), and once where
    // the deleted resource is.
    assert!(
        among[3] <= alone[3] + MORE + 3,
        "{alone:?} became {among:?}"
    );
}
