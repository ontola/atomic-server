//! Vault must restore an atom's datatype from the data drive alone.
#![cfg(feature = "db-redb")]

use atomic_lib::{
    datatype::DataType,
    schema::json_schema::{ensure_ontology, OntologyPlan, PropertyPlan},
    urls,
    vault::{
        dek::DriveVaultKey,
        store::MemoryVaultStore,
        sync::{
            commit_lane_state, drive_prefix, export_vault_segment, import_vault_batch,
            CheckpointPolicy, SegmentKind,
        },
    },
    Db, Storelike, Subject, Value,
};

struct Fixture {
    source: Db,
    data: Subject,
    schema: Subject,
    priority: String,
    votes: String,
}

async fn fixture(name: &str) -> Fixture {
    let source = Db::init_temp(name).await.unwrap();
    let (owner, data) = source.setup("Owner").await.unwrap();
    let schema = source.create_drive("Separate schema drive").await.unwrap();
    let plan = OntologyPlan {
        shortname: "issues".into(),
        properties: ["priority", "votes"]
            .into_iter()
            .map(|name| PropertyPlan {
                shortname: name.into(),
                datatype: urls::INTEGER.into(),
                description: Some(format!("Issue {name}")),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    };
    let schema = Subject::from(schema);
    let installed = ensure_ontology(&source, &schema, &plan, &owner)
        .await
        .unwrap();
    let data = Subject::from(data);
    let priority = installed.properties["priority"].clone();
    let votes = installed.properties["votes"].clone();
    let mut root = source.get_resource(&data).await.unwrap();
    root.set_unsafe(priority.clone(), Value::Integer(2))
        .unwrap();
    root.save(&source).await.unwrap();
    Fixture {
        source,
        data,
        schema,
        priority,
        votes,
    }
}

const VAULT: &str = "issues";
const LANE: &str = "device";

async fn backup(
    source: &Db,
    drive: &Subject,
    key: &DriveVaultKey,
    vault: &MemoryVaultStore,
    has_checkpoint: bool,
) {
    let result = export_vault_segment(
        source,
        drive,
        key,
        vault,
        VAULT,
        LANE,
        1,
        1,
        has_checkpoint,
        &Default::default(),
        CheckpointPolicy::default(),
    )
    .await
    .unwrap()
    .expect("changed resources");
    assert_eq!(
        result.kind,
        if has_checkpoint {
            SegmentKind::Pack
        } else {
            SegmentKind::Checkpoint
        }
    );
    commit_lane_state(source, VAULT, LANE, 1).unwrap();
}

async fn restore(name: &str, vault: &MemoryVaultStore, key: &DriveVaultKey) -> Db {
    let db = Db::init_temp(name).await.unwrap();
    let summary = import_vault_batch(&db, key, vault, &drive_prefix(VAULT), None)
        .await
        .unwrap();
    assert_eq!(summary.objects_unreadable, 0);
    db
}

#[tokio::test]
async fn vault_restores_external_property_identities_from_checkpoint_and_delta() {
    let f = fixture("vault_property_source").await;
    let key = DriveVaultKey::generate(1);
    let vault = MemoryVaultStore::new();
    backup(&f.source, &f.data, &key, &vault, false).await;
    let mut root = f.source.get_resource(&f.data).await.unwrap();
    root.set_unsafe(f.votes.clone(), Value::Integer(3)).unwrap();
    root.save(&f.source).await.unwrap();
    backup(&f.source, &f.data, &key, &vault, true).await;

    let restored = restore("vault_property_restored", &vault, &key).await;
    assert!(!restored.has_stored_resource(&f.schema));
    let root = restored.get_resource(&f.data).await.unwrap();
    for (field, name, value) in [(&f.priority, "priority", 2), (&f.votes, "votes", 3)] {
        assert!(matches!(root.get(field), Ok(Value::Integer(v)) if *v == value));
        let property = restored
            .get_property(field)
            .await
            .expect("restored the field value without its datatype");
        assert_eq!(property.subject, *field);
        assert_eq!(property.shortname, name);
        assert_eq!(property.data_type, DataType::Integer);
        assert!(!restored.has_stored_resource(&field.as_str().into()));
    }
}
