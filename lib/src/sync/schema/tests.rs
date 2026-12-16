//! An atom and its datatype definition should be available on a fresh replica
//! even when the Property lives under another drive's Ontology.

use crate::{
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
    assert_eq!(schema::receive(&replica, &frames[0][1..]), 1);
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
        crate::hierarchy::check_read(&f.source, &ontology, &ForAgent::Public)
            .await
            .is_err()
    );
    let field = f
        .source
        .get_resource(&f.priority.as_str().into())
        .await
        .unwrap();
    assert!(
        crate::hierarchy::check_read(&f.source, &field, &ForAgent::Public)
            .await
            .is_ok(),
        "knowing a hashed Property's ID means you may read it"
    );
    assert!(
        crate::hierarchy::check_write(&f.source, &field, &ForAgent::Public)
            .await
            .is_err()
    );

    // The block is the same for every recipient and carries no metadata.
    let frames = schema::drive_schema_frames(&f.source, &f.data_drive).await;
    assert!(!String::from_utf8_lossy(&frames[0]).contains("Issue priority"));
    let block = protocol::DriveSchema::decode(&frames[0][1..]).unwrap();
    assert_eq!(block.properties[&f.priority].ontology, f.ontology);
    let replica = Db::init_temp("used_property_rights_replica").await.unwrap();
    schema::receive(&replica, &frames[0][1..]);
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
    use crate::sync::webrtc_link::WebRtcPeerLink;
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

#[tokio::test]
async fn a_malformed_or_newer_schema_frame_is_never_fatal() {
    let f = fixture("schema_tolerant").await;
    let replica = Db::init_temp("schema_tolerant_replica").await.unwrap();
    assert_eq!(schema::receive(&replica, b"not json"), 0);
    // A newer peer may add fields to the block and to each identity.
    let identity = f.source.drive_schema(&f.data_drive).await.unwrap()[&f.priority].clone();
    let newer = serde_json::json!({
        "drive": f.data_drive,
        "version": 2,
        "properties": { &f.priority: {
            "ontology": identity.ontology,
            "shortname": identity.shortname,
            "datatype": identity.datatype,
            "label": "Priority",
        }},
    });
    assert_eq!(schema::receive(&replica, newer.to_string().as_bytes()), 1);
    assert_eq!(
        replica.get_property(&f.priority).await.unwrap().data_type,
        DataType::Integer
    );
}

#[tokio::test]
async fn a_property_whose_fields_do_not_hash_to_its_id_stays_private() {
    let f = fixture("schema_forged_read").await;
    let forged = format!("atomic:prop:{}", "a".repeat(64));
    let mut resource = crate::Resource::new(forged.clone());
    resource
        .set_unsafe(
            urls::PARENT.into(),
            Value::AtomicUrl(f.data_drive.as_str().into()),
        )
        .unwrap();
    resource
        .set_unsafe(urls::SHORTNAME.into(), Value::Slug("secret".into()))
        .unwrap();
    resource
        .set_unsafe(
            urls::DATATYPE_PROP.into(),
            Value::AtomicUrl(urls::STRING.into()),
        )
        .unwrap();
    f.source.add_resource(&resource).await.unwrap();
    let mut root = f
        .source
        .get_resource(&f.data_drive.as_str().into())
        .await
        .unwrap();
    root.set_unsafe(urls::READ.into(), Value::ResourceArray(vec![]))
        .unwrap();
    root.save(&f.source).await.unwrap();
    let stored = f
        .source
        .get_resource(&forged.as_str().into())
        .await
        .unwrap();
    assert!(
        crate::hierarchy::check_read(&f.source, &stored, &ForAgent::Public)
            .await
            .is_err()
    );
}
