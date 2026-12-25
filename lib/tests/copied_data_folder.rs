//! A data folder that was copied to another computer (macOS Migration
//! Assistant): both apps are then online, as two devices of one account.
//!
//! The original runs in a process of its own, and this test in a binary of its
//! own, because the running node is process-wide (see `cross_process_sync`).
//!
//! Run: cargo test -p atomic_lib --features db-redb,iroh --test copied_data_folder
#![cfg(all(feature = "db-redb", feature = "iroh"))]

use atomic_lib::{runtime::AtomicNode, sync::peer, Storelike};
use std::path::{Path, PathBuf};

const CHILD_DIR_ENV: &str = "ATOMIC_COPIED_CHILD_DIR";
const CANVAS_CLASS: &str = "https://atomicdata.dev/ontology/canvas/Canvas";
const MACHINE: [u8; 32] = [1; 32];
const OTHER_MACHINE: [u8; 32] = [2; 32];
const PHONE: &str = "1111111111111111111111111111111111111111111111111111111111111111";

/// What the first computer's app tells this test about itself.
#[derive(serde::Serialize, serde::Deserialize)]
struct Handshake {
    node_id: String,
    relay_url: Option<String>,
    direct_addrs: Vec<String>,
    drive: String,
    secret: String,
    canvas: String,
}

fn handshake_path(dir: &Path) -> PathBuf {
    dir.join("handshake.json")
}

async fn open_store(dir: &Path) -> atomic_lib::Db {
    atomic_lib::Db::init_redb_file(dir, None, &dir.join("uploads"))
        .await
        .expect("open store")
}

/// Poll for the child's handshake. It has a real node to bind and a drive to
/// build first, so the parent cannot assume it is instant — but waiting on the
/// file it actually writes beats sleeping a guessed interval.
fn await_handshake(dir: &Path, child: &mut std::process::Child) -> Handshake {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);

    while std::time::Instant::now() < deadline {
        if let Ok(bytes) = std::fs::read(handshake_path(dir)) {
            if let Ok(handshake) = serde_json::from_slice::<Handshake>(&bytes) {
                return handshake;
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            panic!("child exited before publishing its address: {status}");
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }

    panic!("child never published its address");
}

/// The app on the first computer. Its first run makes the data; each run
/// creates one canvas, says who it is and stays up until it is killed.
#[test]
#[ignore = "child process entry point, driven by the parent test"]
fn child_runs_the_original() {
    let Some(dir) = std::env::var(CHILD_DIR_ENV).ok().map(PathBuf::from) else {
        return;
    };

    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let node = AtomicNode::from_db(open_store(&dir).await);
        let store = node.db();
        let (secret, drive) = match std::fs::read(handshake_path(&dir)) {
            Ok(bytes) => {
                let last: Handshake = serde_json::from_slice(&bytes).unwrap();
                store.load_agent_from_secret(&last.secret).await.unwrap();
                std::fs::remove_file(handshake_path(&dir)).unwrap();
                (last.secret, last.drive)
            }
            Err(_) => {
                let (agent, drive) = store.setup("Alice").await.unwrap();
                peer::add_known_peer(store, PHONE, "Phone");
                (agent.build_secret().unwrap(), drive)
            }
        };
        let canvas = store
            .create_resource(CANVAS_CLASS, &drive, "Made on the first computer", None)
            .await
            .unwrap();
        // An edit no server has taken yet.
        let mut resource = store.get_resource(&canvas.as_str().into()).await.unwrap();
        resource.set_name("Edited on the first computer").unwrap();
        node.save_locally(&mut resource).await.unwrap();

        let (node_id, router) = peer::start_on(store.clone(), Some(MACHINE)).await.unwrap();
        store.flush().unwrap();
        let addr = router.endpoint().addr();
        let handshake = Handshake {
            node_id: node_id.to_string(),
            relay_url: addr.relay_urls().next().map(|u| u.to_string()),
            direct_addrs: addr.ip_addrs().map(|a| a.to_string()).collect(),
            drive,
            secret,
            canvas,
        };
        let written = dir.join("handshake.tmp");
        std::fs::write(&written, serde_json::to_vec(&handshake).unwrap()).unwrap();
        std::fs::rename(written, handshake_path(&dir)).unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(120)).await;
    });
}

struct Original(std::process::Child);

impl Original {
    fn run(dir: &Path) -> (Self, Handshake) {
        let last = std::fs::read(handshake_path(dir)).ok();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["child_runs_the_original", "--exact", "--ignored"])
            .env(CHILD_DIR_ENV, dir)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn child");
        // The child removes the handshake of the last run first.
        while last.is_some() && std::fs::read(handshake_path(dir)).ok() == last {
            assert!(child.try_wait().unwrap().is_none(), "child exited");
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let handshake = await_handshake(dir, &mut child);
        (Self(child), handshake)
    }
}

impl Drop for Original {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn a_data_folder_copied_to_another_computer_is_another_device() {
    let dir = std::env::temp_dir().join(format!("atomic-copied-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let (original_dir, copy_dir) = (dir.join("original"), dir.join("copy"));
    std::fs::create_dir_all(&original_dir).unwrap();
    std::fs::create_dir_all(&copy_dir).unwrap();

    let (first_run, before) = Original::run(&original_dir);
    drop(first_run);
    std::fs::copy(
        original_dir.join("atomic.redb"),
        copy_dir.join("atomic.redb"),
    )
    .unwrap();

    let (_original, original) = Original::run(&original_dir);
    assert_eq!(
        original.node_id, before.node_id,
        "the first computer stays the same device"
    );

    let copy = AtomicNode::from_db(open_store(&copy_dir).await);
    let store = copy.db();
    store.load_agent_from_secret(&before.secret).await.unwrap();
    let peers = || serde_json::to_value(peer::get_known_peers(store)).unwrap();
    let (known, drive) = (peers(), store.get_active_drive());
    let unsent = copy.outbox().pending_subjects().unwrap();
    assert_eq!(known[0]["name"], "Phone");
    assert!(unsent.contains(&before.canvas), "{unsent:?}");

    let (node_id, router) = peer::start_on(store.clone(), Some(OTHER_MACHINE))
        .await
        .unwrap();

    assert_ne!(node_id.to_string(), before.node_id);
    assert_eq!(peer::get_node_id(), Some(node_id.to_string().as_str()));
    assert_eq!(peers(), known);
    assert_eq!(store.get_active_drive(), drive);
    assert_eq!(copy.outbox().pending_subjects().unwrap(), unsent);
    let edited = store
        .get_resource(&before.canvas.as_str().into())
        .await
        .unwrap();
    assert_eq!(
        edited.get(atomic_lib::urls::NAME).unwrap().to_string(),
        "Edited on the first computer"
    );

    // The original is now a device like any other: the copy dials the NodeID
    // that used to be its own and gets what was made there since.
    let mut addr = iroh::EndpointAddr::new(original.node_id.parse().unwrap());
    for sock in original.direct_addrs.iter().filter_map(|a| a.parse().ok()) {
        addr = addr.with_ip_addr(sock);
    }
    peer::add_endpoint_addr(router.endpoint(), addr).unwrap();
    store
        .create_resource(CANVAS_CLASS, &before.drive, "Made on the copy", None)
        .await
        .unwrap();
    let outcome = peer::sync_drive_with_peer_outcome(&original.node_id, &before.drive, store)
        .await
        .expect("the copy syncs with the original");
    assert!(outcome.pushed > 0, "the copy's own canvas");
    store
        .get_resource(&original.canvas.as_str().into())
        .await
        .expect("what the first computer made after the copy");
    let _ = std::fs::remove_dir_all(&dir);
}
