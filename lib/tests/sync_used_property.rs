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
    assert_eq!(
        apply_state_updates_with_properties(&replica, &rows, true, section)
            .await
            .unwrap(),
        1
    );
    let definition = replica.get_property(&fixture.priority).await.unwrap();
    assert_eq!(definition.data_type, DataType::Integer);
}
