use super::*;

const IS_A: &str = "https://atomicdata.dev/properties/isA";
const PARENT: &str = "https://atomicdata.dev/properties/parent";
const NAME: &str = "https://atomicdata.dev/properties/name";
const FOLDER: &str = "https://atomicdata.dev/classes/Folder";

fn prop(p: &str, value: AtomicValue) -> PropertyValue {
    PropertyValue {
        property: p.into(),
        value,
    }
}

async fn node_with_drive() -> (tempfile::TempDir, Arc<AtomicNode>, String) {
    let dir = tempfile::tempdir().unwrap();
    let node = AtomicNode::open(dir.path().to_string_lossy().into())
        .await
        .unwrap();
    node.create_agent("Alice".into()).await.unwrap();
    let drive = node.create_drive("Test".into()).await.unwrap();
    node.set_active_drive(drive.clone()).unwrap();
    (dir, node, drive)
}

#[tokio::test]
async fn create_read_update_query_trash() {
    let (_dir, node, drive) = node_with_drive().await;
    assert_eq!(node.agent().unwrap().name.as_deref(), Some("Alice"));

    let subject = node
        .create(vec![
            prop(
                IS_A,
                AtomicValue::ResourceArray {
                    value: vec![FOLDER.into()],
                },
            ),
            prop(
                PARENT,
                AtomicValue::AtomicUrl {
                    value: drive.clone(),
                },
            ),
            prop(
                NAME,
                AtomicValue::String {
                    value: "Eerste".into(),
                },
            ),
        ])
        .await
        .unwrap();
    assert!(
        atomic_lib::identifiers::is_atomic_identifier(&subject),
        "{subject}"
    );

    let got = node.get(subject.clone()).await.unwrap();
    let name = got.props.iter().find(|p| p.property == NAME).unwrap();
    assert_eq!(
        name.value,
        AtomicValue::String {
            value: "Eerste".into()
        }
    );

    node.update(
        subject.clone(),
        vec![prop(
            NAME,
            AtomicValue::String {
                value: "Tweede".into(),
            },
        )],
        vec![],
    )
    .await
    .unwrap();
    let got = node.get(subject.clone()).await.unwrap();
    let name = got.props.iter().find(|p| p.property == NAME).unwrap();
    assert_eq!(
        name.value,
        AtomicValue::String {
            value: "Tweede".into()
        }
    );

    let found = node
        .query(QueryParams {
            property: Some(PARENT.into()),
            value: Some(AtomicValue::AtomicUrl {
                value: drive.clone(),
            }),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(found.iter().any(|r| r.subject == subject));

    node.trash(subject.clone()).await.unwrap();
    let parent_after = |r: ResourceData| {
        r.props
            .into_iter()
            .find(|p| p.property == PARENT)
            .map(|p| p.value)
    };
    assert_ne!(
        parent_after(node.get(subject.clone()).await.unwrap()),
        Some(AtomicValue::AtomicUrl {
            value: drive.clone()
        })
    );
    node.restore(subject.clone()).await.unwrap();
    assert_eq!(
        parent_after(node.get(subject.clone()).await.unwrap()),
        Some(AtomicValue::AtomicUrl { value: drive })
    );
}

#[tokio::test]
async fn watch_reports_a_local_write() {
    let (_dir, node, drive) = node_with_drive().await;
    let watcher = node.watch();
    let subject = node
        .create(vec![
            prop(
                IS_A,
                AtomicValue::ResourceArray {
                    value: vec![FOLDER.into()],
                },
            ),
            prop(PARENT, AtomicValue::AtomicUrl { value: drive }),
        ])
        .await
        .unwrap();
    let mut seen = vec![];
    while let Some(s) = watcher.next(500).await {
        seen.push(s);
    }
    assert!(seen.contains(&subject), "{seen:?}");
}

#[tokio::test]
async fn a_second_device_signs_in_with_the_secret() {
    let (_dir, node, _drive) = node_with_drive().await;
    let secret = node.agent_secret().unwrap();
    let other_dir = tempfile::tempdir().unwrap();
    let other = AtomicNode::open(other_dir.path().to_string_lossy().into())
        .await
        .unwrap();
    let agent = other.sign_in(secret).await.unwrap();
    assert_eq!(agent.subject, node.agent().unwrap().subject);
}

#[tokio::test]
async fn opening_the_same_dir_twice_shares_the_store() {
    let dir = tempfile::tempdir().unwrap();
    let path: String = dir.path().to_string_lossy().into();
    let a = AtomicNode::open(path.clone()).await.unwrap();
    let b = AtomicNode::open(path).await.unwrap();
    a.create_agent("Bob".into()).await.unwrap();
    assert_eq!(b.agent().unwrap().subject, a.agent().unwrap().subject);
}

#[tokio::test]
async fn an_invite_names_the_drive() {
    let (_dir, node, drive) = node_with_drive().await;
    let token = node.create_invite(None, true, 7).unwrap();
    let parsed = atomic_lib::invite_token::InviteToken::decode(&token).unwrap();
    assert_eq!(parsed.target.to_string(), drive);
    assert!(parsed.write);
}

#[test]
fn values_round_trip() {
    let values = vec![
        AtomicValue::String { value: "a".into() },
        AtomicValue::Markdown {
            value: "*a*".into(),
        },
        AtomicValue::Integer { value: 3 },
        AtomicValue::Boolean { value: true },
        AtomicValue::Timestamp {
            value: 1_700_000_000_000,
        },
        AtomicValue::AtomicUrl {
            value: "did:ad:abc".into(),
        },
        AtomicValue::ResourceArray {
            value: vec!["did:ad:a".into(), "did:ad:b".into()],
        },
    ];
    for v in values {
        assert_eq!(AtomicValue::from_value(&v.clone().into_value()), v);
    }
    assert_eq!(
        subjects_of(AtomicValue::ResourceArray {
            value: vec!["did:ad:a".into()]
        }),
        vec!["did:ad:a".to_string()]
    );
}

#[tokio::test]
async fn add_peer_remembers_a_device_for_the_drive() {
    let (_dir, node, _drive) = node_with_drive().await;
    let id = "b".repeat(64);
    node.add_peer(id.clone()).unwrap();
    assert!(node.peers().iter().any(|p| p.node_id == id && !p.live));
}

#[tokio::test]
async fn a_log_of_small_entries() {
    let (_dir, node, drive) = node_with_drive().await;
    let id = node
        .append_log_entry(
            drive.clone(),
            r#"{"kind":"feed","start":1}"#.into(),
            Some("2026-12-06".into()),
            None,
        )
        .await
        .unwrap();
    node.put_log_entry(id.clone(), r#"{"kind":"feed","start":1,"end":2}"#.into())
        .await
        .unwrap();
    let all: serde_json::Value =
        serde_json::from_str(&node.recent_log_entries(drive.clone(), 10).await.unwrap()).unwrap();
    assert_eq!(all[0]["id"], serde_json::json!(id));
    assert_eq!(all[0]["end"], serde_json::json!(2));
    node.remove_log_entry(id).await.unwrap();
    assert_eq!(node.recent_log_entries(drive, 10).await.unwrap(), "[]");
    assert!(matches!(
        node.append_log_entry("x".into(), "nope".into(), None, None)
            .await,
        Err(AtomicError::Invalid { .. })
    ));
}

/// Only pairing by the person makes a device that came in through an invite
/// one they chose.
#[tokio::test]
async fn adding_an_invited_device_makes_it_a_chosen_one() {
    let (_dir, node, drive) = node_with_drive().await;
    let id = "c".repeat(64);
    let known = serde_json::json!([
        { "node_id": id, "name": "", "drives": [drive], "invited_to": [drive] }
    ]);
    let db = node.db();
    db.kv
        .insert(
            atomic_lib::db::trees::Tree::PluginMeta,
            b"_iroh_known_peers_v2",
            &serde_json::to_vec(&known).unwrap(),
        )
        .unwrap();
    let invited = || {
        atomic_lib::sync::peer::get_known_peers(&node.db())[0]
            .invited_to
            .clone()
    };
    // As opening an invite of that device does; there is no peer to dial from.
    assert!(node.remember_and_sync(&id, &drive).await.is_err());
    assert_eq!(invited(), [drive.clone()]);
    node.add_peer(id).unwrap();
    assert!(invited().is_empty());
}
