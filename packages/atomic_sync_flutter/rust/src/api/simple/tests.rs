//! Shared harness for the bridge's unit tests: one process-global store that
//! every test in the binary runs against.

use super::*;

/// One database for the whole test binary — `state::DB` is a `OnceLock` and
/// cannot be re-set. Tests isolate by resource, not by store.
/// Tests run in parallel against one store, and `create_drive` and the home
/// lists (favorites, conversations) are all read-modify-write on the private
/// drive: without this one-at-a-time lock one test's save overwrites another's.
pub(crate) static PRIVATE_DRIVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) async fn shared_drive() -> &'static str {
    static SETUP: tokio::sync::OnceCell<String> = tokio::sync::OnceCell::const_new();

    SETUP
        .get_or_init(|| async {
            let dir =
                std::env::temp_dir().join(format!("atomic-bridge-tests-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();

            open_db(dir.to_string_lossy().into_owned()).await.unwrap();
            setup("Test device".to_string())
                .await
                .unwrap()
                .drive_subject
        })
        .await
        .as_str()
}

#[tokio::test]
async fn forgetting_a_drive_updates_the_picker_but_keeps_its_data() {
    let home = shared_drive().await;
    let _guard = PRIVATE_DRIVE.lock().await;
    assert_eq!(private_drive_subject().await.unwrap(), home);
    let previous = get_active_drive().unwrap();
    let drive = create_drive("Picker test".into()).await.unwrap();
    set_active_drive(previous).await.unwrap();
    assert!(list_drives().await.unwrap().contains(&drive));

    forget_drive(drive.clone()).await.unwrap();
    assert!(!list_drives().await.unwrap().contains(&drive));
    assert!(db().unwrap().has_resource_locally(&drive));
    assert!(node().unwrap().outbox().has_pending(home));
}

/// The profile editor's save, through the bridge: the agent's name is in the
/// store, in the agent the app shows, and in what the page reads.
#[tokio::test]
async fn the_agent_profile_is_saved_and_read_back() {
    shared_drive().await;
    // The real-server test drains this shared agent's outbox over its
    // WebSocket; without the lock it can send the profile commit before the
    // `has_pending` check below.
    let _guard = PRIVATE_DRIVE.lock().await;
    set_agent_profile("Pelican".into(), "Likes fish".into(), None)
        .await
        .unwrap();

    let profile: serde_json::Value =
        serde_json::from_str(&get_own_profile().await.unwrap()).unwrap();
    assert_eq!(profile["name"], "Pelican");
    assert_eq!(profile["description"], "Likes fish");
    let agent = get_active_agent().await.unwrap().unwrap();
    assert_eq!(agent.name.as_deref(), Some("Pelican"));
    assert!(node().unwrap().outbox().has_pending(&agent.subject));

    let rows: serde_json::Value = serde_json::from_str(
        &crate::embed::call(
            "getResourcesWithSnapshots",
            &serde_json::json!([[agent.subject]]).to_string(),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    assert!(rows[0]["jsonAd"].as_str().unwrap().contains("Likes fish"));

    assert!(set_agent_profile(" ".into(), String::new(), None).await.is_err());
}

/// Exercise the same directory layout and blocking task as a real download.
/// The account has the key but its private drive does not list this project.
#[tokio::test]
async fn a_vault_only_drive_appears_in_the_local_picker_after_download() {
    use atomic_lib::vault::{
        dek::DriveVaultKey,
        secret_envelope::{NewWrapper, SecretEnvelope},
        store::FilesystemVaultStore,
        sync::export_vault_segment,
    };

    shared_drive().await;
    let _guard = PRIVATE_DRIVE.lock().await;
    let account = db().unwrap().get_default_agent().unwrap();
    let desktop = Db::init_redb(None).await.unwrap();
    desktop
        .load_agent_from_secret(&account.build_secret().unwrap())
        .await
        .unwrap();
    let project = desktop.create_drive("Vault project").await.unwrap();
    let directory = std::env::temp_dir().join(format!(
        "atomic-vault-{}-{}",
        std::process::id(),
        super::state::now_ms()
    ));
    let vault = FilesystemVaultStore::new(&directory);
    let pseudonym = "b".repeat(64);
    let key = DriveVaultKey::generate(1);
    let proof = atomic_lib::host::conversations::vault_proof(&account).unwrap();
    let envelope = SecretEnvelope::create(
        key.expose_secret(),
        &[NewWrapper::AgentSecret {
            agent_secret: &proof,
        }],
    )
    .unwrap()
    .to_json()
    .unwrap();
    export_vault_segment(
        &desktop,
        &project.as_str().into(),
        &key,
        &vault,
        &pseudonym,
        &"a".repeat(64),
        1,
        1,
        false,
        &Default::default(),
        Default::default(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!list_drives().await.unwrap().contains(&project));
    let statuses = || drive_sync_statuses(vec![project.clone()]);
    let before: serde_json::Value = serde_json::from_str(&statuses().await.unwrap()).unwrap();
    assert_eq!(
        before[&project],
        serde_json::json!({"lastSyncMs": null, "pendingChanges": null, "blockedChanges": null})
    );
    let missing = restore_vault_drive(
        active_agent_subject().await.unwrap().unwrap(),
        project.clone(),
        pseudonym,
        envelope,
        1,
        directory.to_string_lossy().into_owned(),
    )
    .await;
    std::fs::remove_dir_all(directory).unwrap();
    assert_eq!(missing.unwrap(), 0);
    let rows = list_drives_with_names().await.unwrap();
    let rows: Vec<serde_json::Value> = serde_json::from_str(&rows).unwrap();
    assert!(rows
        .iter()
        .any(|d| d["subject"] == project && d["name"] == "Vault project"));
    let restored: serde_json::Value = serde_json::from_str(&statuses().await.unwrap()).unwrap();
    assert_eq!(
        restored[&project],
        serde_json::json!({"lastSyncMs": null, "pendingChanges": 0, "blockedChanges": 0}),
        "restoring backup history is neither a live sync nor a local edit"
    );

    let store = db().unwrap();
    atomic_lib::host::drive_status::record_sync(store, &account.subject, &project);
    let mut resource = store.get_resource(&project.as_str().into()).await.unwrap();
    resource
        .set(
            atomic_lib::urls::NAME.into(),
            atomic_lib::Value::String("Edited after sync".into()),
            store.as_ref(),
        )
        .await
        .unwrap();
    node().unwrap().save_locally(&mut resource).await.unwrap();
    let edited: serde_json::Value = serde_json::from_str(&statuses().await.unwrap()).unwrap();
    assert!(edited[&project]["lastSyncMs"].as_i64().unwrap() > 0);
    assert_eq!(edited[&project]["pendingChanges"], 1);
    assert_eq!(edited[&project]["blockedChanges"], 0);
    node().unwrap().outbox().clear(&project).unwrap();
}
