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

            open_db(dir.to_string_lossy().into_owned(), true).await.unwrap();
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
    assert!(!list_drives_with_names().await.unwrap().contains(&drive));
    // It goes on syncing.
    assert!(list_drives().await.unwrap().contains(&drive));
    assert!(db().unwrap().has_resource_locally(&drive));
    assert!(node().unwrap().outbox().has_pending(home));

    let removed = list_removed_drives().await.unwrap();
    assert!(removed.contains(&drive) && removed.contains("Picker test"));
    put_back_drive(drive.clone()).await.unwrap();
    assert!(list_drives_with_names().await.unwrap().contains(&drive));
    assert!(!list_removed_drives().await.unwrap().contains(&drive));
}

/// The server of a drive, and the drives of a server, as the app shows them.
#[tokio::test]
async fn each_drive_names_its_own_server() {
    shared_drive().await;
    let _guard = PRIVATE_DRIVE.lock().await;
    let previous = get_active_drive().unwrap();
    let drive = create_drive("With a server".into()).await.unwrap();
    let other = create_drive("Without one".into()).await.unwrap();
    set_active_drive(previous).await.unwrap();
    // `not_here` is a drive somebody shared one document of.
    for (drive, origin) in [
        (drive.as_str(), "https://node1.atomicserver.eu"),
        ("did:ad:not_here", "https://node1.atomic.place"),
    ] {
        atomic_lib::sync::outbox::Outbox::confirm_server(&db().unwrap(), drive, origin, true)
            .await
            .unwrap();
    }

    let server = "https://node1.atomic.place";
    assert_eq!(drive_server(drive.clone()).unwrap().as_deref(), Some(server));
    assert_eq!(drive_server(other).unwrap(), None);
    assert_eq!(drives_on_server(format!("{server}/")).unwrap(), [drive.clone()]);

    forget_server(server.into()).unwrap();
    assert_eq!(drive_server(drive).unwrap(), None);
    assert!(drives_on_server(server.into()).unwrap().is_empty());
}

/// A sync writes many resources while the app handles one event. Each poll used
/// to listen anew, so what changed between two polls was never told: a table
/// opened during a sync did not hear that its row class had arrived.
#[tokio::test]
async fn changes_between_two_polls_are_told_too() {
    let drive = shared_drive().await;
    let store = db().unwrap();
    let mut made = std::collections::HashSet::new();
    // Starts listening; what other tests change meanwhile does not matter.
    let _ = sync::poll_db_event(1).await.unwrap();
    for name in ["Row class", "Table", "Row"] {
        let subject = store
            .create_resource(atomic_lib::urls::FOLDER, drive, name, None)
            .await
            .unwrap();
        made.insert(subject);
    }
    while !made.is_empty() {
        let event = sync::poll_db_event(2000).await.unwrap();
        let event = event.unwrap_or_else(|| panic!("never told: {made:?}"));
        let event: serde_json::Value = serde_json::from_str(&event).unwrap();
        made.remove(event["subject"].as_str().unwrap());
    }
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
