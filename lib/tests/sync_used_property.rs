//! An atom and its datatype definition should be available on a fresh replica
//! even when the Property lives under another drive's Ontology.
#![cfg(feature = "db-redb")]

use atomic_lib::{
    agents::ForAgent,
    datatype::DataType,
    schema::json_schema::{ensure_ontology, ClassPlan, OntologyPlan, PropertyPlan},
    sync::{engine, protocol, schema::SchemaExchange},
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
    let mut sender = SchemaExchange::default();
    let caps = vec![protocol::CAP_DRIVE_SCHEMA.to_owned()];
    assert!(sender
        .offer(&f.source, &f.data_drive, &f.owner, &[])
        .await
        .is_none());
    let frame = sender
        .offer(&f.source, &f.data_drive, &f.owner, &caps)
        .await
        .unwrap();
    assert_eq!(frame[0], protocol::tag::DRIVE_SCHEMA);
    assert!(sender
        .offer(&f.source, &f.data_drive, &f.owner, &caps)
        .await
        .is_none());
    let mut receiver = SchemaExchange::default();
    assert!(receiver
        .receive(&replica, &frame[1..], "atomic:other")
        .is_err());
    receiver
        .receive(&replica, &frame[1..], &f.data_drive)
        .unwrap();
    // The definition is available before the first data frame.
    assert_eq!(
        replica.get_property(&f.priority).await.unwrap().data_type,
        DataType::Integer
    );
    assert!(!replica.has_stored_resource(&root));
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
async fn a_drive_reader_receives_only_the_hash_inputs_of_a_private_property() {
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
    let mut sender = SchemaExchange::default();
    let caps = vec![protocol::CAP_DRIVE_SCHEMA.to_owned()];
    assert!(sender
        .offer(&f.source, &f.data_drive, &ForAgent::Public, &caps)
        .await
        .is_none());
    let frame = sender
        .offer(&f.source, &f.data_drive, &reader, &caps)
        .await
        .unwrap();
    let schema = protocol::DriveSchema::decode(&frame[1..]).unwrap();
    assert_eq!(schema.properties[&f.priority].ontology, f.ontology);
    let mut uploads = SchemaExchange::default();
    assert!(uploads
        .receive_upload(&f.source, &frame[1..], &reader)
        .await
        .is_err());
    uploads
        .receive_upload(&f.source, &frame[1..], &f.owner)
        .await
        .unwrap();
    assert!(!String::from_utf8_lossy(&frame).contains("Issue priority"));
    replica.cache_property_schema(&schema.properties).unwrap();
    assert_eq!(
        replica.get_property(&f.priority).await.unwrap().data_type,
        DataType::Integer
    );
    assert!(!replica.has_stored_resource(&f.priority.as_str().into()));
}

#[tokio::test]
async fn schema_rejects_mismatched_hashes_and_oversize_frames() {
    let f = fixture("schema_mismatch").await;
    let replica = Db::init_temp("schema_untrusted").await.unwrap();
    let mut properties = f.source.property_schema([f.data_drive.as_str()]).unwrap();
    properties.get_mut(&f.priority).unwrap().shortname = "forged".into();
    replica.cache_property_schema(&properties).unwrap();
    assert!(replica
        .cached_property_identity(&f.priority)
        .unwrap()
        .is_none());
    assert!(protocol::DriveSchema::decode(&vec![0; protocol::SYNC_PUSH_MAX_BYTES]).is_none());
}

#[tokio::test]
async fn class_declarations_supply_unused_fields_without_changing_class_identity() {
    let db = Db::init_temp("schema_class").await.unwrap();
    let (owner, drive) = db.setup("Owner").await.unwrap();
    let plan = OntologyPlan {
        shortname: "issues".into(),
        classes: vec![ClassPlan {
            shortname: "issue".into(),
            properties: vec![PropertyPlan {
                shortname: "priority".into(),
                datatype: urls::INTEGER.into(),
                ..Default::default()
            }],
            requires: vec!["priority".into()],
            ..Default::default()
        }],
        ..Default::default()
    };
    let schema = ensure_ontology(&db, &drive.into(), &plan, &owner)
        .await
        .unwrap();
    let properties = db
        .property_schema([schema.classes["issue"].as_str()])
        .unwrap();
    assert_eq!(
        properties[&schema.properties["priority"]].shortname,
        "priority"
    );
}

#[tokio::test]
async fn webrtc_delivers_schema_during_handshake_before_row_reconciliation() {
    use atomic_lib::sync::webrtc_link::WebRtcPeerLink;
    let f = fixture("schema_link").await;
    let replica = Db::init_temp("schema_link_replica").await.unwrap();
    let owner = f.source.get_default_agent().unwrap();
    replica.set_default_agent(owner.clone());
    let binding = "cd".repeat(32);
    let (source, challenge) = WebRtcPeerLink::new(f.source, &f.data_drive, &binding, None).unwrap();
    let (target, reply) = WebRtcPeerLink::new(
        replica.clone(),
        &f.data_drive,
        &binding,
        Some(owner.subject.to_string()),
    )
    .unwrap();
    let mut pending = vec![(&target, &source, challenge), (&source, &target, reply)];
    let mut inventories = 0;
    for _ in 0..8 {
        for (to, from, frame) in std::mem::take(&mut pending) {
            if frame[0] == protocol::tag::DRIVE_SCHEMA {
                inventories += 1;
            }
            for response in to.handle(&frame).await.unwrap().frames {
                pending.push((from, to, response));
            }
        }
    }
    assert!(pending.is_empty());
    assert_eq!(inventories, 1);
    assert!(!replica.has_stored_resource(&f.data_drive.as_str().into()));
    assert_eq!(
        replica.get_property(&f.priority).await.unwrap().data_type,
        DataType::Integer
    );
}
