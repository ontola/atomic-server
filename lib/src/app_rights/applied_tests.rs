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

    // Other data of the same resource is as it was.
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
        .unwrap_err();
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

    // The rest of it is as it was, and a folder without an app can go.
    let name = Value::String("Renamed".into());
    set_as(&f, &f.app, &folder, urls::NAME, name).await.unwrap();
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

const SHARING: [&str; 3] = [urls::WRITE, urls::READ, urls::APPEND];

fn outsiders() -> Value {
    subjects(&["did:ad:agent:outsider"])
}

async fn value_of(f: &Fixture, subject: &str, property: &str) -> Option<String> {
    let resource = f.db.get_resource(&subject.into()).await.ok()?;
    resource.get(property).ok().map(|v| v.to_string())
}

/// A first commit by the app: a folder with these values.
async fn made_by_app(f: &Fixture, parent: &str, values: &[(&str, Value)]) -> (String, String) {
    let mut resource = Resource::new("did:ad:placeholder".into());
    for (property, value) in [
        (urls::IS_A, subjects(&[urls::FOLDER])),
        (urls::PARENT, Value::AtomicUrl(parent.into())),
        (urls::NAME, Value::String("Made by the app".into())),
    ]
    .iter()
    .chain(values)
    {
        resource
            .set_unsafe(property.to_string(), value.clone())
            .unwrap();
    }
    let commit = resource.sign_genesis_pending(&f.app, &f.db).await.unwrap();
    let json = commit_to_wire_json(&commit, &f.db).await.unwrap();
    (commit.subject.to_string(), json)
}

/// Who may do what with a page is changed by a person, and by an app only in
/// its own data. The rest of a page it may write is as it was.
#[tokio::test]
async fn who_may_do_what_outside_its_own_data_is_a_persons() {
    let f = fixture("sharing").await;
    let page = folder_in(&f, &f.drive).await;
    let own = folder_in(&f, &f.installation).await;
    let nested = folder_in(&f, &own).await;
    let first = subjects(&[&f.app.subject.to_string()]);
    for property in SHARING {
        // So that removing it is a change.
        set_as(&f, &f.person, &page, property, first.clone())
            .await
            .unwrap();
        let set = |r: &mut Resource| {
            r.set_unsafe(property.into(), outsiders()).unwrap();
        };
        let remove = |r: &mut Resource| r.remove_propval(property).unwrap();
        let into_own = |r: &mut Resource| {
            r.set_unsafe(property.into(), outsiders()).unwrap();
            r.set_unsafe(urls::PARENT.into(), Value::AtomicUrl(own.as_str().into()))
                .unwrap();
        };
        for (door, opts) in doors() {
            for (what, change) in [
                ("set", &set as &(dyn Fn(&mut Resource) + Sync)),
                ("remove", &remove),
                ("set and move", &into_own),
            ] {
                let before = value_of(&f, &page, property).await;
                let json = signed_for(&f, &f.app, &page, Some(change)).await;
                let refused = ingest_commit_json(&f.db, &json, &opts)
                    .await
                    .expect_err(&format!("{door} {what} {property}"));
                assert_eq!(refused.code, error_code::UNAUTHORIZED_WRITE);
                assert_eq!(
                    refused.to_string(),
                    format!("Unauthorized. An app may not change {property} outside its own data")
                );
                assert_eq!(value_of(&f, &page, property).await, before);
            }
        }
        for subject in [&own, &nested] {
            set_as(&f, &f.app, subject, property, outsiders())
                .await
                .unwrap();
            commit_as(&f, &f.app, subject, Some(&remove)).await.unwrap();
        }
        set_as(&f, &f.person, &page, property, outsiders())
            .await
            .unwrap();
        commit_as(&f, &f.person, &page, Some(&remove))
            .await
            .unwrap();
    }
    let name = Value::String("Renamed".into());
    set_as(&f, &f.app, &page, urls::NAME, name).await.unwrap();
    commit_as(&f, &f.app, &page, None).await.unwrap();
}

/// A value sent back as it was, in whichever spelling, is no change.
#[tokio::test]
async fn rights_sent_back_as_they_were_are_no_change() {
    let f = fixture("sent_back").await;
    let page = folder_in(&f, &f.drive).await;
    let agent = f.app.subject.to_string();
    let other = match agent.strip_prefix("did:ad:") {
        Some(rest) => format!("atomic:{rest}"),
        None => agent.replacen("atomic:", "did:ad:", 1),
    };
    assert_ne!(agent, other);
    for property in SHARING {
        set_as(&f, &f.person, &page, property, subjects(&[&agent]))
            .await
            .unwrap();
    }
    for (at, spelled) in [&agent, &other].into_iter().enumerate() {
        let all = |r: &mut Resource| {
            for property in SHARING {
                r.set_unsafe(property.into(), subjects(&[spelled])).unwrap();
            }
            let place = Value::AtomicUrl(f.drive.as_str().into());
            r.set_unsafe(urls::PARENT.into(), place).unwrap();
            r.set_unsafe(urls::NAME.into(), Value::String(format!("{at}")))
                .unwrap();
        };
        commit_as(&f, &f.app, &page, Some(&all)).await.unwrap();
        assert_eq!(value_of(&f, &page, urls::NAME).await, Some(at.to_string()));
    }
}

/// An app adds rows where it may, and says who may do what with a new resource
/// only in its own data.
#[tokio::test]
async fn an_app_makes_something_outside_its_own_data_without_rights_on_it() {
    let f = fixture("creates").await;
    let table =
        f.db.create_resource(urls::FOLDER, &f.drive, "A table", None)
            .await
            .unwrap();
    for (door, opts) in doors() {
        for parent in [&table, &f.drive, &f.installation] {
            let (subject, json) = made_by_app(&f, parent, &[]).await;
            ingest_commit_json(&f.db, &json, &opts)
                .await
                .unwrap_or_else(|e| panic!("{door}: {e}"));
            assert_eq!(
                value_of(&f, &subject, urls::PARENT).await.as_ref(),
                Some(parent)
            );
            // Every node lets whoever made something write it.
            let maker = value_of(&f, &subject, urls::WRITE).await.unwrap();
            assert_eq!(maker, f.app.subject.to_string());
            // And so it says when it comes as state.
            let key = crate::Subject::from(subject.as_str()).pure_id();
            let state = f.db.get_loro_snapshot_bytes(&key).unwrap();
            for tree in [
                crate::db::trees::Tree::Resources,
                crate::db::trees::Tree::LoroSnapshots,
            ] {
                f.db.kv.remove(tree, key.as_bytes()).unwrap();
            }
            push_of(&f, &f.app, &subject, &state).await;
            assert_eq!(value_of(&f, &subject, urls::WRITE).await, Some(maker));
        }
        for property in SHARING {
            let rights = [(property, outsiders())];
            for parent in [&table, &f.drive] {
                let (subject, json) = made_by_app(&f, parent, &rights).await;
                let refused = ingest_commit_json(&f.db, &json, &opts)
                    .await
                    .expect_err(&format!("{door} {property}"));
                assert_eq!(refused.code, error_code::UNAUTHORIZED_WRITE, "{refused}");
                assert!(f.db.get_resource(&subject.into()).await.is_err());
            }
            let (subject, json) = made_by_app(&f, &f.installation, &rights).await;
            ingest_commit_json(&f.db, &json, &opts).await.unwrap();
            assert!(value_of(&f, &subject, property).await.is_some());
        }
    }
}

/// The agent's own resource is public and only signed by that agent, so it is
/// its own, wherever it is.
#[tokio::test]
async fn an_agent_publishes_its_own_resource() {
    let f = fixture("profile").await;
    let identities = folder_in(&f, &f.drive).await;
    let mut profile = f.app.to_resource().unwrap();
    profile
        .set_unsafe(
            urls::PARENT.into(),
            Value::AtomicUrl(identities.as_str().into()),
        )
        .unwrap();
    let commit = profile.sign_pending(&f.app, &f.db).await.unwrap().unwrap();
    let json = commit_to_wire_json(&commit, &f.db).await.unwrap();
    ingest_commit_json(&f.db, &json, &CommitIngestOpts::peer())
        .await
        .unwrap();
    let agent = f.app.subject.to_string();
    assert!(value_of(&f, &agent, urls::READ).await.is_some());
}

/// What a person listed in the `writeScope` of an Installation is its own data
/// for this, as for the server that writes as it.
#[tokio::test]
async fn the_write_scope_of_an_installation_is_its_own_data() {
    let f = fixture("scope").await;
    let listed = folder_in(&f, &f.drive).await;
    let below = folder_in(&f, &listed).await;
    let elsewhere = folder_in(&f, &f.drive).await;
    let scope = subjects(&[&listed]);
    set_as(&f, &f.person, &f.installation, urls::WRITE_SCOPE, scope)
        .await
        .unwrap();
    for (subject, may) in [(&listed, true), (&below, true), (&elsewhere, false)] {
        let done = set_as(&f, &f.app, subject, urls::READ, outsiders()).await;
        assert_eq!(done.is_ok(), may, "{done:?}");
    }
    let wide = Value::Json(json!(["full-drive-access"]));
    set_as(&f, &f.person, &f.installation, urls::GRANTS, wide)
        .await
        .unwrap();
    set_as(&f, &f.app, &elsewhere, urls::READ, outsiders())
        .await
        .unwrap();
    // The app itself stays the person's, and so does what it is in.
    for subject in [&f.installation, &f.drive] {
        set_as(&f, &f.app, subject, urls::READ, outsiders())
            .await
            .unwrap_err();
    }
}

/// A place that is not here is not known to be the app's own. Rights wait for
/// it, with the refusal that says so; the rest does not.
#[tokio::test]
async fn rights_wait_for_a_parent_that_is_not_here() {
    let f = fixture("no_parent").await;
    let agents = [&f.person, &f.app].map(|a| a.subject.to_string());
    let both = subjects(&agents.each_ref().map(String::as_str));
    let folder = folder_in(&f, &f.installation).await;
    let page = folder_in(&f, &folder).await;
    set_as(&f, &f.person, &page, urls::WRITE, both)
        .await
        .unwrap();
    let key = crate::Subject::from(folder.as_str()).pure_id();
    let tree = crate::db::trees::Tree::Resources;
    let row = f.db.kv.get(tree, key.as_bytes()).unwrap().unwrap();
    f.db.kv.remove(tree, key.as_bytes()).unwrap();

    let name = Value::String("Renamed".into());
    set_as(&f, &f.app, &page, urls::NAME, name).await.unwrap();
    let set = |r: &mut Resource| {
        r.set_unsafe(urls::READ.into(), outsiders()).unwrap();
    };
    let change = signed_for(&f, &f.app, &page, Some(&set)).await;
    let (_, new) = made_by_app(&f, &folder, &[(urls::READ, outsiders())]).await;
    // Without its parent nobody makes something here.
    for (_, opts) in doors() {
        for json in [&change, &new] {
            assert_waits(ingest_commit_json(&f.db, json, &opts).await);
        }
    }
    let state = elsewhere(&f, &page, &[(urls::APPEND, outsiders())]);
    push_of(&f, &f.app, &page, &state).await;
    assert_eq!(value_of(&f, &page, urls::APPEND).await, None);
    f.db.kv.insert(tree, key.as_bytes(), &row).unwrap();
    push_of(&f, &f.app, &page, &state).await;
    assert!(value_of(&f, &page, urls::APPEND).await.is_some());
    for json in [&change, &new] {
        ingest_commit_json(&f.db, json, &CommitIngestOpts::peer())
            .await
            .unwrap();
    }
}

/// Refused until a parent is here, in the words that say so everywhere.
fn assert_waits<T>(result: crate::errors::AtomicResult<T>) {
    let refused = result.map(|_| ()).unwrap_err();
    assert_eq!(refused.code, error_code::MISSING_PARENT, "{refused}");
    let text = refused.to_string();
    assert!(text.starts_with("Parent of ") && text.contains(" not found"));
    assert!(!text.contains("Unauthorized"), "{text}");
}

async fn moved_by(f: &Fixture, signer: &Agent, subject: &str, to: &str) -> String {
    let set = |r: &mut Resource| {
        r.set_unsafe(urls::PARENT.into(), Value::AtomicUrl(to.into()))
            .unwrap();
    };
    signed_for(f, signer, subject, Some(&set)).await
}

/// `subject` as another device has it after `change`: the whole state.
fn elsewhere(f: &Fixture, subject: &str, change: &[(&str, Value)]) -> Vec<u8> {
    let snapshot = f.db.get_loro_snapshot_bytes(subject).unwrap();
    let doc = crate::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
    doc.use_fresh_peer().unwrap();
    for (property, value) in change {
        doc.set_property(property, value).unwrap();
    }
    doc.commit_with_message("elsewhere");
    doc.export_snapshot()
}

/// The same for state without a commit: what the agent of the connection
/// brings. It arrives by way of somebody else.
#[tokio::test]
async fn state_its_agent_pushes_does_not_change_rights_outside_its_own_data() {
    let f = fixture("push_sharing").await;
    let page = folder_in(&f, &f.drive).await;
    let own = folder_in(&f, &f.installation).await;
    for property in SHARING {
        let state = elsewhere(&f, &page, &[(property, outsiders())]);
        push_of(&f, &f.app, &page, &state).await;
        assert_eq!(value_of(&f, &page, property).await, None);
        push_of(&f, &f.person, &page, &state).await;
        assert!(value_of(&f, &page, property).await.is_some());
        // With that known here, it says nothing new.
        let name = Value::String(format!("With {property}"));
        let state = elsewhere(&f, &page, &[(urls::NAME, name.clone())]);
        push_of(&f, &f.app, &page, &state).await;
        assert_eq!(
            value_of(&f, &page, urls::NAME).await,
            Some(name.to_string())
        );
        let state = elsewhere(&f, &own, &[(property, outsiders())]);
        push_of(&f, &f.app, &own, &state).await;
        assert!(value_of(&f, &own, property).await.is_some());
    }
}

/// New data of an app that arrives in one push, whichever comes first.
#[tokio::test]
async fn new_data_of_an_app_arrives_with_its_rights() {
    let here = fixture("push_new").await;
    let folder = folder_in(&here, &here.installation).await;
    let page = folder_in(&here, &folder).await;
    let mut entries = Vec::new();
    for subject in [&page, &folder] {
        let write = outsiders();
        set_as(&here, &here.app, subject, urls::READ, write)
            .await
            .unwrap();
        let key = crate::Subject::from(subject.as_str()).pure_id();
        entries.push((subject, here.db.get_loro_snapshot_bytes(&key).unwrap()));
        for tree in [
            crate::db::trees::Tree::Resources,
            crate::db::trees::Tree::LoroSnapshots,
        ] {
            here.db.kv.remove(tree, key.as_bytes()).unwrap();
        }
    }
    let rows: Vec<_> = entries
        .iter()
        .map(|(subject, bytes)| (subject.as_str(), bytes.as_slice()))
        .collect();
    let frame = protocol::encode_sync_push(&here.drive, &rows, true);
    let push = protocol::decode_sync_push(&frame[1..]).unwrap();
    import_sync_push(&push, &here.db, &ForAgent::from(&here.app), false)
        .await
        .unwrap();
    for subject in [&folder, &page] {
        assert!(value_of(&here, subject, urls::READ).await.is_some());
    }
}

/// A change to who may do what that was applied before the rule stays, is
/// accepted again, and reaches a node that has not seen it as state from a
/// person. The commit itself is judged where it is new.
#[tokio::test]
async fn rights_from_before_the_rule_reach_every_node() {
    let f = fixture("sharing_history").await;
    let page = folder_in(&f, &f.drive).await;
    let before = f.db.get_loro_snapshot_bytes(&page).unwrap();
    let set = |r: &mut Resource| {
        r.set_unsafe(urls::READ.into(), outsiders()).unwrap();
    };
    let old = signed_for(&f, &f.app, &page, Some(&set)).await;
    let refused = ingest_commit_json(&f.db, &old, &CommitIngestOpts::peer()).await;
    assert_eq!(refused.unwrap_err().code, error_code::UNAUTHORIZED_WRITE);
    assert_eq!(f.db.get_loro_snapshot_bytes(&page).unwrap(), before);

    // Applied where nobody knows the agent, as every node did.
    let key = AppAgentKey::new(&f.drive, &f.installation);
    let identity = AppAgent::new(f.app.subject.to_string(), f.app.build_secret().unwrap(), 0);
    forget_key(&f);
    ingest_commit_json(&f.db, &old, &CommitIngestOpts::peer())
        .await
        .unwrap();
    f.db.set_app_agent(&key, &identity).unwrap();
    for (_, opts) in doors() {
        ingest_commit_json(&f.db, &old, &opts).await.unwrap();
    }
    let state = f.db.get_loro_snapshot_bytes(&page).unwrap();

    // This node as one that has not seen it.
    let snapshots = crate::db::trees::Tree::LoroSnapshots;
    let id = crate::Subject::from(page.as_str()).pure_id();
    f.db.kv.insert(snapshots, id.as_bytes(), &before).unwrap();
    assert_eq!(value_of(&f, &page, urls::READ).await, None);

    push_of(&f, &f.app, &page, &state).await;
    assert_eq!(value_of(&f, &page, urls::READ).await, None);
    push_of(&f, &f.person, &page, &state).await;
    assert!(value_of(&f, &page, urls::READ).await.is_some());
}

/// Reads that a commit costs, by who signs it and whether it is known that an
/// app does.
#[tokio::test]
async fn a_commit_that_leaves_rights_alone_reads_nothing_extra() {
    let f = fixture("sharing_reads").await;
    let page = folder_in(&f, &f.drive).await;
    let name = |r: &mut Resource| {
        let next = format!("{}.", r.get(urls::NAME).unwrap());
        r.set_unsafe(urls::NAME.into(), Value::String(next))
            .unwrap();
    };
    let share = |r: &mut Resource| {
        let next = format!("did:ad:agent:{}", r.get_propvals().len());
        r.push(urls::READ, next.as_str().into(), true).unwrap();
    };
    let own = folder_in(&f, &f.installation).await;
    let places = [&f.drive, &own].map(|parent| folder_in(&f, parent));
    let [there, inside] = places;
    let places = [there.await, inside.await];
    let to_and_fro = |r: &mut Resource| {
        let here = r.get(urls::PARENT).unwrap().to_string();
        let next = places.iter().find(|place| **place != here).unwrap();
        r.set_unsafe(urls::PARENT.into(), Value::AtomicUrl(next.as_str().into()))
            .unwrap();
    };
    let travels = folder_in(&f, &places[1]).await;
    let mut reads = Vec::new();
    for app_known in [true, false] {
        if !app_known {
            forget_key(&f);
        }
        // So that reading the names of the apps is not counted.
        f.db.apps_of_agent("did:ad:agent:nobody").unwrap();
        let mut counted = Vec::new();
        for (signer, subject, change) in [
            (&f.app, &page, &name as &(dyn Fn(&mut Resource) + Sync)),
            (&f.person, &page, &name),
            (&f.person, &page, &share),
            // Out of the app's data and back in.
            (&f.person, &travels, &to_and_fro),
            (&f.person, &travels, &to_and_fro),
            (&f.app, &own, &name),
        ] {
            let json = signed_for(&f, signer, subject, Some(change)).await;
            f.db.reset_fetch_counters();
            ingest_commit_json(&f.db, &json, &CommitIngestOpts::peer())
                .await
                .unwrap();
            counted.push(f.db.get_resource_call_count() + f.db.get_resource_shallow_call_count());
        }
        reads.push(counted);
    }
    assert_eq!(reads[0], reads[1]);
}

/// An app does not move something of the person into its own data. Its other
/// moves are as they were.
#[tokio::test]
async fn an_app_does_not_move_a_page_into_its_own_data() {
    let f = fixture("move_in").await;
    let [here, there] = [folder_in(&f, &f.drive).await, folder_in(&f, &f.drive).await];
    let page = folder_in(&f, &here).await;
    let own = folder_in(&f, &f.installation).await;
    let nested = folder_in(&f, &own).await;
    let place = || value_of(&f, &page, urls::PARENT);

    for to in [&f.installation, &own, &nested] {
        for (door, opts) in doors() {
            let json = moved_by(&f, &f.app, &page, to).await;
            let refused = ingest_commit_json(&f.db, &json, &opts)
                .await
                .expect_err(door);
            assert_eq!(refused.code, error_code::UNAUTHORIZED_WRITE, "{refused}");
        }
        let into = [(urls::PARENT, Value::AtomicUrl(to.as_str().into()))];
        let state = elsewhere(&f, &page, &into);
        push_of(&f, &f.app, &page, &state).await;
        assert_eq!(place().await.as_ref(), Some(&here));
    }

    for (_, opts) in doors() {
        // Between two places outside its own data, by commit and by state.
        for (to, by_state) in [(&there, false), (&here, false), (&there, true)] {
            if by_state {
                let to = [(urls::PARENT, Value::AtomicUrl(to.as_str().into()))];
                push_of(&f, &f.app, &page, &elsewhere(&f, &page, &to)).await;
            } else {
                let json = moved_by(&f, &f.app, &page, to).await;
                ingest_commit_json(&f.db, &json, &opts).await.unwrap();
            }
            assert_eq!(place().await.as_ref(), Some(to));
        }
        let json = moved_by(&f, &f.app, &page, &here).await;
        ingest_commit_json(&f.db, &json, &opts).await.unwrap();

        // Something new in its own data, within that, and out of it.
        let (made, json) = made_by_app(&f, &own, &[]).await;
        ingest_commit_json(&f.db, &json, &opts).await.unwrap();
        for to in [&nested, &f.installation, &there] {
            let json = moved_by(&f, &f.app, &made, to).await;
            ingest_commit_json(&f.db, &json, &opts).await.unwrap();
            assert_eq!(value_of(&f, &made, urls::PARENT).await.as_ref(), Some(to));
        }
    }

    // What the person put in there is the app's own.
    let json = moved_by(&f, &f.person, &page, &own).await;
    let opts = CommitIngestOpts::peer();
    ingest_commit_json(&f.db, &json, &opts).await.unwrap();
    let json = moved_by(&f, &f.app, &page, &nested).await;
    ingest_commit_json(&f.db, &json, &opts).await.unwrap();
    // And what they listed in its `writeScope` already was.
    let scope = subjects(&[&here]);
    set_as(&f, &f.person, &f.installation, urls::WRITE_SCOPE, scope)
        .await
        .unwrap();
    let listed = folder_in(&f, &here).await;
    // So nothing moves from elsewhere into that either.
    let outside = folder_in(&f, &there).await;
    for to in [&here, &listed] {
        let json = moved_by(&f, &f.app, &outside, to).await;
        let refused = ingest_commit_json(&f.db, &json, &opts).await.unwrap_err();
        assert_eq!(refused.code, error_code::UNAUTHORIZED_WRITE, "{refused}");
    }
    for subject in [&listed, &here] {
        let json = moved_by(&f, &f.app, subject, &own).await;
        ingest_commit_json(&f.db, &json, &opts).await.unwrap();
    }
}

/// Where a parent is not here it is not known whose data something is, so a
/// move into the app waits for that. One that stays on the same side does not.
#[tokio::test]
async fn a_move_waits_for_a_parent_that_is_not_here() {
    let f = fixture("move_unknown").await;
    let opts = CommitIngestOpts::peer();
    let tree = crate::db::trees::Tree::Resources;
    let folder = folder_in(&f, &f.drive).await;
    let own = folder_in(&f, &f.installation).await;
    let agents = [&f.person, &f.app].map(|a| a.subject.to_string());
    let both = subjects(&agents.each_ref().map(String::as_str));

    for (parent, is_own) in [(&folder, false), (&own, true)] {
        let [here, there] = [folder_in(&f, parent).await, folder_in(&f, parent).await];
        let page = folder_in(&f, &here).await;
        let outside = folder_in(&f, &f.drive).await;
        // So that the agent may write them without what they are in.
        for subject in [&here, &there, &page] {
            set_as(&f, &f.person, subject, urls::WRITE, both.clone())
                .await
                .unwrap();
        }
        let within = moved_by(&f, &f.app, &page, &there).await;
        let key = crate::Subject::from(parent.as_str()).pure_id();
        let row = f.db.kv.get(tree, key.as_bytes()).unwrap().unwrap();
        f.db.kv.remove(tree, key.as_bytes()).unwrap();

        // Where both lead to the same parent.
        ingest_commit_json(&f.db, &within, &opts).await.unwrap();
        // It was somewhere unknown, or goes there.
        let into = moved_by(&f, &f.app, &page, &f.installation).await;
        let from_outside = moved_by(&f, &f.app, &outside, &there).await;
        for json in [&into, &from_outside] {
            assert_waits(ingest_commit_json(&f.db, json, &opts).await);
        }
        let place = Some(there.clone());
        assert_eq!(value_of(&f, &page, urls::PARENT).await, place);

        f.db.kv.insert(tree, key.as_bytes(), &row).unwrap();
        for (json, may) in [(&into, is_own), (&from_outside, !is_own)] {
            let done = ingest_commit_json(&f.db, json, &opts).await;
            assert_eq!(done.is_ok(), may, "{:?}", done.err());
        }
    }
}
