//! An atom and its datatype definition should be available on a fresh replica
//! even when the Property lives under another drive's Ontology.
#![cfg(feature = "db-redb")]

use atomic_lib::{
    agents::ForAgent,
    datatype::DataType,
    schema::json_schema::{ensure_ontology, ClassPlan, OntologyPlan, PropertyPlan},
    sync::{engine, protocol, schema},
    urls, Db, Storelike, Value,
};

struct Fixture {
    source: Db,
    data_drive: String,
    owner: ForAgent,
    priority: String,
    estimate: String,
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
            properties: vec![
                PropertyPlan {
                    shortname: "priority".into(),
                    datatype: urls::INTEGER.into(),
                    description: Some("Issue priority".into()),
                    ..Default::default()
                },
                PropertyPlan {
                    shortname: "estimate".into(),
                    datatype: urls::INTEGER.into(),
                    ..Default::default()
                },
            ],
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
        estimate: schema.properties["estimate"].clone(),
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
    let mut sender = schema::SchemaSent::default();
    let caps = vec![protocol::CAP_DRIVE_SCHEMA.to_owned()];
    assert!(sender.offer(&f.source, &f.data_drive, &[]).await.is_empty());
    let frames = sender.offer(&f.source, &f.data_drive, &caps).await;
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0][0], protocol::tag::DRIVE_SCHEMA);
    assert!(
        sender
            .offer(&f.source, &f.data_drive, &caps)
            .await
            .is_empty(),
        "sent once per drive per connection"
    );
    assert_eq!(schema::receive(&replica, &frames[0][1..]).unwrap(), 1);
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
async fn a_hashed_property_is_readable_without_rights_and_travels_as_hash_inputs() {
    let f = fixture("used_property_rights").await;
    // Make the drive that keeps the Ontology private.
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
    assert!(
        atomic_lib::hierarchy::check_read(&f.source, &ontology, &ForAgent::Public)
            .await
            .is_err()
    );
    let field = f
        .source
        .get_resource(&f.priority.as_str().into())
        .await
        .unwrap();
    assert!(
        atomic_lib::hierarchy::check_read(&f.source, &field, &ForAgent::Public)
            .await
            .is_ok(),
        "knowing a hashed Property's ID means you may read it"
    );
    assert!(
        atomic_lib::hierarchy::check_write(&f.source, &field, &ForAgent::Public)
            .await
            .is_err()
    );

    // The block is the same for every recipient and carries no metadata.
    let frames = schema::drive_schema_frames(&f.source, &f.data_drive).await;
    assert!(!String::from_utf8_lossy(&frames[0]).contains("Issue priority"));
    let block = protocol::DriveSchema::decode(&frames[0][1..]).unwrap();
    assert_eq!(block.properties[&f.priority].ontology, f.ontology);
    let replica = Db::init_temp("used_property_rights_replica").await.unwrap();
    schema::receive(&replica, &frames[0][1..]).unwrap();
    assert_eq!(
        replica.get_property(&f.priority).await.unwrap().data_type,
        DataType::Integer
    );
    assert!(!replica.has_stored_resource(&f.priority.as_str().into()));
}

#[tokio::test]
async fn the_drive_set_follows_commits_after_the_first_scan() {
    let f = fixture("used_property_commits").await;
    let before = f.source.drive_property_ids(&f.data_drive).await.unwrap();
    assert!(before.contains(&f.priority));
    assert!(!before.contains(&f.estimate));
    let mut row = f
        .source
        .get_resource(&f.data_drive.as_str().into())
        .await
        .unwrap();
    row.set_unsafe(f.estimate.clone(), Value::Integer(3))
        .unwrap();
    row.save(&f.source).await.unwrap();
    let after = f.source.drive_schema(&f.data_drive).await.unwrap();
    assert_eq!(after[&f.estimate].shortname, "estimate");
}

#[test]
fn a_large_schema_is_split_over_frames_within_the_budget() {
    let ontology = format!("atomic:{}", "o".repeat(400));
    let properties: protocol::PropertySchema = (0..4000)
        .map(|n| {
            (
                format!("atomic:prop:{n:064}"),
                protocol::SyncProperty {
                    ontology: ontology.clone(),
                    shortname: format!("field-{n}"),
                    datatype: urls::INTEGER.into(),
                },
            )
        })
        .collect();
    let frames = protocol::DriveSchema::encode_frames("atomic:drive", &properties);
    assert!(frames.len() > 1);
    let mut received = protocol::PropertySchema::new();
    for frame in &frames {
        assert!(frame.len() <= protocol::SYNC_PUSH_MAX_BYTES);
        received.extend(
            protocol::DriveSchema::decode(&frame[1..])
                .unwrap()
                .properties,
        );
    }
    assert_eq!(received, properties);
}

#[tokio::test]
async fn schema_rejects_mismatched_hashes_and_oversize_frames() {
    let f = fixture("schema_mismatch").await;
    let replica = Db::init_temp("schema_untrusted").await.unwrap();
    let mut properties = f.source.drive_schema(&f.data_drive).await.unwrap();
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
    let schema = ensure_ontology(&db, &drive.clone().into(), &plan, &owner)
        .await
        .unwrap();
    let properties = db.drive_schema(&drive).await.unwrap();
    assert_eq!(
        properties[&schema.properties["priority"]].shortname,
        "priority"
    );
}

#[tokio::test]
async fn webrtc_sends_the_schema_once_the_link_is_ready() {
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
