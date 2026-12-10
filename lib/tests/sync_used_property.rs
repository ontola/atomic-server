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

#[tokio::test]
async fn syncing_a_drive_root_includes_its_used_property_definition() {
    let source = Db::init_temp("used_property_source").await.unwrap();
    let replica = Db::init_temp("used_property_replica").await.unwrap();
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

    assert!(!replica.has_stored_resource(&root));
    assert!(!replica.has_stored_resource(&priority.as_str().into()));
    let frames = engine::handle_sync_vv(
        &data_drive,
        "",
        &[],
        &Default::default(),
        &source,
        &ForAgent::AgentSubject(owner.subject),
    )
    .await;
    for frame in frames {
        if frame[0] == protocol::tag::SYNC_PUSH {
            let push = protocol::decode_sync_push(&frame[1..]).unwrap();
            engine::import_sync_push(&push, &replica, &ForAgent::Sudo, false)
                .await
                .unwrap();
        }
    }

    let root = replica.get_resource(&root).await.unwrap();
    assert!(matches!(root.get(priority).unwrap(), Value::Integer(2)));
    assert!(
        replica.has_stored_resource(&priority.as_str().into()),
        "the data atom arrived without its Property definition"
    );
    let definition = replica.get_property(priority).await.unwrap();
    assert_eq!(definition.shortname, "priority");
    assert_eq!(definition.data_type, DataType::Integer);
}
