//! Vault must restore an atom's datatype from the data drive alone.
#![cfg(feature = "db-redb")]

use atomic_lib::{
    agents::ForAgent,
    datatype::DataType,
    schema::json_schema::{ensure_ontology, OntologyPlan, PropertyPlan},
    sync::{engine, protocol},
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
    pseudonym: &str,
    has_checkpoint: bool,
) {
    let result = export_vault_segment(
        source,
        drive,
        key,
        vault,
        pseudonym,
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
    commit_lane_state(source, pseudonym, LANE, 1).unwrap();
}

async fn restore(name: &str, vault: &MemoryVaultStore, key: &DriveVaultKey, pseudonym: &str) -> Db {
    let db = Db::init_temp(name).await.unwrap();
    let summary = import_vault_batch(&db, key, vault, &drive_prefix(pseudonym), None)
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
    backup(&f.source, &f.data, &key, &vault, VAULT, false).await;
    let checkpoint = restore("vault_property_checkpoint", &vault, &key, VAULT).await;
    assert_eq!(
        checkpoint
            .get_property(&f.priority)
            .await
            .unwrap()
            .data_type,
        DataType::Integer
    );
    assert!(checkpoint.get_property(&f.votes).await.is_err());
    let mut root = f.source.get_resource(&f.data).await.unwrap();
    root.set_unsafe(f.votes.clone(), Value::Integer(3)).unwrap();
    root.save(&f.source).await.unwrap();
    backup(&f.source, &f.data, &key, &vault, VAULT, true).await;

    let restored = restore("vault_property_restored", &vault, &key, VAULT).await;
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

#[tokio::test]
async fn a_restored_replica_can_recheckpoint_verified_definitions() {
    let f = fixture("vault_property_recheckpoint").await;
    let key = DriveVaultKey::generate(1);
    let vault = MemoryVaultStore::new();
    backup(&f.source, &f.data, &key, &vault, VAULT, false).await;
    let replica = restore("vault_property_recheckpoint_replica", &vault, &key, VAULT).await;
    let other_key = DriveVaultKey::generate(1);
    for (name, backup_key, pseudonym, expect_definition) in [
        ("other_key", &other_key, VAULT, true),
        ("other_pseudonym", &key, "other-issues", true),
        ("same_vault", &key, VAULT, true),
    ] {
        let checkpoint = MemoryVaultStore::new();
        backup(&replica, &f.data, backup_key, &checkpoint, pseudonym, false).await;
        let restored = restore(name, &checkpoint, backup_key, pseudonym).await;
        let root = restored.get_resource(&f.data).await.unwrap();
        assert!(matches!(root.get(&f.priority), Ok(Value::Integer(2))));
        assert_eq!(
            restored.get_property(&f.priority).await.is_ok(),
            expect_definition
        );
    }
}

#[tokio::test]
async fn a_peer_synced_property_identity_can_be_exported_to_vault() {
    let f = fixture("vault_property_peer_source").await;
    let replica = Db::init_temp("vault_property_peer_replica").await.unwrap();
    let owner = f.source.get_default_agent().unwrap().subject;
    let frame = atomic_lib::sync::schema::SchemaExchange::default()
        .offer(
            &f.source,
            &f.data.to_string(),
            &ForAgent::AgentSubject(owner.clone()),
            &[protocol::CAP_DRIVE_SCHEMA.to_owned()],
        )
        .await
        .unwrap();
    atomic_lib::sync::schema::SchemaExchange::default()
        .receive(&replica, &frame[1..], Some(&f.data.to_string()))
        .unwrap();
    for frame in engine::handle_sync_vv(
        &f.data.to_string(),
        "",
        &[],
        &Default::default(),
        &f.source,
        &ForAgent::AgentSubject(owner.clone()),
    )
    .await
    {
        if frame[0] == protocol::tag::SYNC_PUSH {
            let push = protocol::decode_sync_push(&frame[1..]).unwrap();
            engine::import_sync_push(&push, &replica, &ForAgent::Sudo, false)
                .await
                .unwrap();
        }
    }
    assert_eq!(
        replica.get_property(&f.priority).await.unwrap().data_type,
        DataType::Integer
    );
    assert!(!replica.has_stored_resource(&f.priority.as_str().into()));
    assert!(
        !replica.has_stored_resource(&owner),
        "the checkpoint must also handle an agent profile synthesized on read"
    );

    let key = DriveVaultKey::generate(1);
    let vault = MemoryVaultStore::new();
    backup(&replica, &f.data, &key, &vault, VAULT, false).await;
    let restored = restore("vault_property_peer_checkpoint", &vault, &key, VAULT).await;
    let root = restored.get_resource(&f.data).await.unwrap();
    assert!(matches!(root.get(&f.priority), Ok(Value::Integer(2))));
    assert_eq!(
        restored.get_property(&f.priority).await.unwrap().data_type,
        DataType::Integer
    );
}

#[tokio::test]
async fn backup_includes_hash_inputs_even_when_the_ontology_is_private() {
    for grant in [urls::READ, urls::WRITE] {
        let f = fixture(&format!("vault_property_grant_{grant}").replace('/', "_")).await;
        let outsider = f.source.create_agent(Some("Collaborator")).await.unwrap();
        let mut schema = f.source.get_resource(&f.schema).await.unwrap();
        schema
            .set_unsafe(urls::READ.into(), Value::ResourceArray(vec![]))
            .unwrap();
        schema.save(&f.source).await.unwrap();
        let mut data = f.source.get_resource(&f.data).await.unwrap();
        let owner = f.source.get_default_agent().unwrap();
        data.set_unsafe(urls::READ.into(), Value::ResourceArray(vec![]))
            .unwrap();
        data.set_unsafe(
            grant.into(),
            vec![owner.subject.to_string(), outsider.subject.to_string()].into(),
        )
        .unwrap();
        data.save(&f.source).await.unwrap();
        let field = f
            .source
            .get_resource(&f.priority.as_str().into())
            .await
            .unwrap();
        let agent = atomic_lib::agents::ForAgent::AgentSubject(outsider.subject);
        assert!(atomic_lib::hierarchy::check_read(&f.source, &field, &agent)
            .await
            .is_err());
        let key = DriveVaultKey::generate(1);
        let vault = MemoryVaultStore::new();
        backup(&f.source, &f.data, &key, &vault, VAULT, false).await;
        let restored = restore("vault_private_property", &vault, &key, VAULT).await;
        assert!(matches!(
            restored
                .get_resource(&f.data)
                .await
                .unwrap()
                .get(&f.priority),
            Ok(Value::Integer(2))
        ));
        assert_eq!(
            restored.get_property(&f.priority).await.unwrap().data_type,
            DataType::Integer
        );
    }
}
