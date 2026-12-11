//! An atom and its datatype definition should be available on a fresh replica
//! even when the Property lives under another drive's Ontology.
#![cfg(feature = "db-redb")]

use atomic_lib::{
    agents::ForAgent,
    datatype::DataType,
    schema::json_schema::{ensure_ontology, OntologyPlan, PropertyPlan},
    sync::{engine, protocol},
    urls, Db, Storelike, Value,
};

struct Fixture {
    source: Db,
    data_drive: String,
    owner: ForAgent,
    priority: String,
    ontology: String,
}

async fn fixture(name: &str) -> Fixture {
    let source = Db::init_temp(name).await.unwrap();
    let (owner, data_drive) = source.setup("Owner").await.unwrap();
    let schema_drive = source.create_drive("Schema").await.unwrap();
    let schema = ensure_ontology(
        &source,
        &schema_drive.as_str().into(),
        &OntologyPlan {
            shortname: "issues".into(),
            properties: vec![PropertyPlan {
                shortname: "priority".into(),
                datatype: urls::INTEGER.into(),
                description: Some("Issue priority".into()),
                ..Default::default()
            }],
            ..Default::default()
        },
        &owner,
    )
    .await
    .unwrap();
    let priority = &schema.properties["priority"];
    let root = data_drive.as_str().into();
    let mut resource = source.get_resource(&root).await.unwrap();
    resource
        .set_unsafe(priority.clone(), Value::Integer(2))
        .unwrap();
    resource.save(&source).await.unwrap();

    Fixture {
        source,
        data_drive,
        owner: ForAgent::AgentSubject(owner.subject),
        priority: priority.clone(),
        ontology: schema.ontology,
    }
}

async fn pushes(fixture: &Fixture, agent: &ForAgent) -> Vec<protocol::DecodedSyncPush> {
    engine::handle_sync_vv(
        &fixture.data_drive,
        "",
        &[],
        &Default::default(),
        &fixture.source,
        agent,
    )
    .await
    .into_iter()
    .filter(|frame| frame[0] == protocol::tag::SYNC_PUSH)
    .map(|frame| protocol::decode_sync_push(&frame[1..]).unwrap())
    .collect()
}

#[tokio::test]
async fn syncing_a_drive_root_includes_its_used_property_definition() {
    let f = fixture("used_property_source").await;
    let replica = Db::init_temp("used_property_replica").await.unwrap();
    let root = f.data_drive.as_str().into();
    let field_subject = f.priority.as_str().into();
    assert!(!replica.has_stored_resource(&root));
    assert!(replica.get_property(&f.priority).await.is_err());
    for push in pushes(&f, &f.owner).await {
        engine::import_sync_push(&push, &replica, &ForAgent::Sudo, false)
            .await
            .unwrap();
    }
    let root = replica.get_resource(&root).await.unwrap();
    assert!(matches!(root.get(&f.priority).unwrap(), Value::Integer(2)));
    let definition = replica
        .get_property(&f.priority)
        .await
        .expect("the data atom arrived without its Property definition");
    assert_eq!(definition.subject, f.priority);
    assert_eq!(definition.shortname, "priority");
    assert_eq!(definition.data_type, DataType::Integer);
    assert!(
        !replica.has_stored_resource(&field_subject),
        "replicating a datatype must not create an editable foreign resource"
    );
}

#[tokio::test]
async fn a_drive_reader_needs_permission_to_receive_its_external_property_definition() {
    let f = fixture("used_property_rights").await;
    let reader = f.source.create_agent(Some("Reader")).await.unwrap();
    let mut root = f
        .source
        .get_resource(&f.data_drive.as_str().into())
        .await
        .unwrap();
    root.set_unsafe(urls::READ.into(), vec![reader.subject.to_string()].into())
        .unwrap();
    root.save(&f.source).await.unwrap();
    // create_drive grants public read by default. Keep the data root readable
    // to this agent while making the schema's actual owning drive private.
    let ontology = f
        .source
        .get_resource(&f.ontology.as_str().into())
        .await
        .unwrap();
    let mut schema_drive = ontology.get_parent(&f.source).await.unwrap();
    schema_drive
        .set_unsafe(urls::READ.into(), Value::ResourceArray(vec![]))
        .unwrap();
    schema_drive.save(&f.source).await.unwrap();
    let field = f
        .source
        .get_resource(&f.priority.as_str().into())
        .await
        .unwrap();
    let reader = ForAgent::AgentSubject(reader.subject);
    assert!(atomic_lib::hierarchy::check_read(&f.source, &root, &reader)
        .await
        .is_ok());
    assert!(
        atomic_lib::hierarchy::check_read(&f.source, &field, &reader)
            .await
            .is_err()
    );
    let replica = Db::init_temp("used_property_rights_replica").await.unwrap();
    for push in pushes(&f, &reader).await {
        assert!(
            push.properties.iter().all(|p| p.ontology != f.ontology),
            "the wire response disclosed schema from a private ontology"
        );
        engine::import_sync_push(&push, &replica, &ForAgent::Sudo, false)
            .await
            .unwrap();
    }
    let root = replica
        .get_resource(&f.data_drive.as_str().into())
        .await
        .unwrap();
    assert!(matches!(root.get(&f.priority).unwrap(), Value::Integer(2)));
    assert!(replica.get_property(&f.priority).await.is_err());
}

#[tokio::test]
async fn a_mismatched_definition_cannot_be_substituted_or_installed_as_an_unused_property() {
    let f = fixture("used_property_mismatch").await;
    let replica = Db::init_temp("used_property_mismatch_replica")
        .await
        .unwrap();
    let mut changed = false;
    for mut push in pushes(&f, &f.owner).await {
        for p in &mut push.properties {
            if p.ontology == f.ontology && p.shortname == "priority" {
                assert_eq!(p.datatype, urls::INTEGER);
                p.datatype = urls::STRING.into();
                changed = true;
            }
        }
        let _ = engine::import_sync_push(&push, &replica, &ForAgent::Sudo, false).await;
    }
    assert!(changed, "test must exercise a real schema projection");
    assert!(replica.get_property(&f.priority).await.is_err());
    let unused =
        atomic_lib::property_identity::property_id(&f.ontology, "priority", urls::STRING).unwrap();
    assert!(replica.get_property(&unused).await.is_err());
}

#[tokio::test]
async fn rejected_drive_bootstrap_cannot_seed_property_definitions() {
    let f = fixture("used_property_rejected").await;
    let replica = Db::init_temp("used_property_rejected_replica")
        .await
        .unwrap();
    let mut supplied_definition = false;
    for push in pushes(&f, &f.owner).await {
        supplied_definition |= push.properties.iter().any(|p| p.ontology == f.ontology);
        assert!(
            engine::import_sync_push(&push, &replica, &ForAgent::Public, false)
                .await
                .is_err()
        );
    }
    assert!(supplied_definition);
    assert!(!replica.has_stored_resource(&f.data_drive.as_str().into()));
    assert!(replica.get_property(&f.priority).await.is_err());
}

#[tokio::test]
async fn browser_bulk_import_keeps_identities_only_for_successfully_applied_rows() {
    use atomic_lib::sync::ws_apply::apply_state_updates_with_properties;

    let fixture = fixture("used_property_browser_bulk").await;
    let replica = Db::init_temp("used_property_browser_replica")
        .await
        .unwrap();
    let push = pushes(&fixture, &fixture.owner)
        .await
        .into_iter()
        .find(|push| !push.properties.is_empty())
        .unwrap();
    let root = push
        .entries
        .iter()
        .find(|entry| entry.subject == push.drive)
        .unwrap();
    let rows = [(root.subject.clone(), root.loro_bytes.clone())];
    let section = Some((push.drive.as_str(), push.properties.as_slice()));
    // A skipped frame naming a valid subject is insufficient to cache its schema.
    let bad = [(root.subject.clone(), b"invalid snapshot".to_vec())];
    assert_eq!(
        apply_state_updates_with_properties(&replica, &bad, true, section)
            .await
            .unwrap(),
        0
    );
    assert!(replica
        .cached_property_identity(&fixture.priority)
        .unwrap()
        .is_none());
    // The local row may already use the field. Malformed incoming Loro bytes
    // must not make its old materialization count as an applied transfer.
    apply_state_updates_with_properties(&replica, &rows, true, None)
        .await
        .unwrap();
    assert_eq!(
        apply_state_updates_with_properties(&replica, &bad, true, section)
            .await
            .unwrap(),
        0
    );
    assert!(replica
        .cached_property_identity(&fixture.priority)
        .unwrap()
        .is_none());
    assert_eq!(
        apply_state_updates_with_properties(&replica, &rows, true, section)
            .await
            .unwrap(),
        1
    );
    let definition = replica.get_property(&fixture.priority).await.unwrap();
    assert_eq!(definition.data_type, DataType::Integer);
}

#[tokio::test]
async fn webrtc_pull_and_live_edit_carry_the_used_property() {
    use atomic_lib::sync::{browser_peer::BrowserPeerSession, webrtc_link::WebRtcPeerLink};

    let f = fixture("used_property_webrtc").await;
    let agent = f.source.get_default_agent().unwrap();
    async fn authenticated(
        db: &Db,
        drive: &str,
        agent: &atomic_lib::agents::Agent,
    ) -> BrowserPeerSession {
        let challenge = "a".repeat(64);
        let auth = protocol::encode_auth(agent, &format!("{drive}#{challenge}")).unwrap();
        let mut session = BrowserPeerSession::new(drive.into(), None, challenge).unwrap();
        let welcome = session.handle(db, &auth).await.unwrap();
        assert!(protocol::decode_auth_ok(&welcome.frames[0][1..])
            .iter()
            .any(|c| c == protocol::CAP_COMMIT_PROPERTIES));
        session
    }
    let mut session = authenticated(&f.source, &f.data_drive, &agent).await;
    let pull = protocol::encode_sync_diff(
        &f.data_drive,
        std::slice::from_ref(&f.data_drive),
        &[],
        &[],
        &Default::default(),
        &Default::default(),
    );
    let reply = session.handle(&f.source, &pull).await.unwrap();
    let assert_identity = |frame: &[u8]| {
        let push = protocol::decode_sync_push(&frame[1..]).unwrap();
        assert!(push
            .properties
            .iter()
            .any(|p| p.id().unwrap() == f.priority));
    };
    assert_identity(&reply.frames[0]);
    let replica = Db::init_temp("used_property_webrtc_receiver")
        .await
        .unwrap();
    for mut push in pushes(&f, &f.owner).await {
        push.properties.clear();
        engine::import_sync_push(&push, &replica, &ForAgent::Sudo, false)
            .await
            .unwrap();
    }
    assert!(replica.get_property(&f.priority).await.is_err());
    let binding = "ba".repeat(32);
    let (link, challenge) =
        WebRtcPeerLink::new(f.source.clone(), &f.data_drive, &binding, None).unwrap();
    let auth = protocol::encode_auth(
        &agent,
        &format!(
            "{}#{}",
            f.data_drive,
            protocol::decode_challenge(&challenge[1..]).unwrap()
        ),
    )
    .unwrap();
    link.handle(&protocol::encode_challenge(&format!(
        "{binding}:{}",
        "ee".repeat(32)
    )))
    .await
    .unwrap();
    link.handle(&auth).await.unwrap();
    assert!(
        link.handle(&protocol::encode_auth_ok())
            .await
            .unwrap()
            .ready
    );
    let mut root = f
        .source
        .get_resource(&f.data_drive.as_str().into())
        .await
        .unwrap();
    root.set_unsafe(f.priority.clone(), Value::Integer(3))
        .unwrap();
    let saved = root.save(&f.source).await.unwrap();
    let frames = tokio::time::timeout(std::time::Duration::from_secs(5), link.next_live_frames())
        .await
        .unwrap()
        .unwrap();
    assert_identity(&frames[0]);

    let json = atomic_lib::client::commit_to_wire_json(&saved.commit, &f.source)
        .await
        .unwrap();
    let commit = protocol::encode_commit(11, &json);
    let wrapped = session
        .commit_with_properties(&f.source, &f.data_drive, &commit)
        .await
        .unwrap();
    let (inner, definitions) = protocol::decode_commit_properties(&wrapped[1..]).unwrap();
    assert_eq!(inner.request_id, 11);
    assert_eq!(inner.commit_json, json);
    assert!(definitions.iter().any(|p| p.id().unwrap() == f.priority));

    let mut forged: serde_json::Value = serde_json::from_str(&json).unwrap();
    forged[urls::SIGNATURE] = "invalid-signature".into();
    let bad = session
        .commit_with_properties(
            &f.source,
            &f.data_drive,
            &protocol::encode_commit(11, &forged.to_string()),
        )
        .await
        .unwrap();
    let mut invalid_receiver = authenticated(&replica, &f.data_drive, &agent).await;
    assert!(invalid_receiver.handle(&replica, &bad).await.is_err());
    assert!(replica.get_property(&f.priority).await.is_err());

    let mut receiver = authenticated(&replica, &f.data_drive, &agent).await;
    let reply = receiver.handle(&replica, &wrapped).await.unwrap();
    assert_eq!(reply.frames[0], protocol::encode_commit_ok(11, &json));
    assert_eq!(
        replica.get_property(&f.priority).await.unwrap().data_type,
        DataType::Integer
    );
    assert!(matches!(
        replica
            .get_resource(&f.data_drive.as_str().into())
            .await
            .unwrap()
            .get(&f.priority)
            .unwrap(),
        Value::Integer(3)
    ));
}
