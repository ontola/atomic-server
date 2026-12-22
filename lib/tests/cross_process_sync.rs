//! Two devices that are genuinely two processes.
//!
//! `sync::iroh_e2e` already runs two Iroh nodes over real QUIC, but both live
//! inside one test process and therefore share `LIVE_PEERS`, `ROUTER` and every
//! other global the sync layer keeps. That shared state is invisible in-process
//! and very visible in production, where the two sides are separate apps on
//! separate devices. This test puts a real OS process boundary between them:
//! nothing is shared except the bytes on the wire.
//!
//! Discovery is deliberately short-circuited — the child hands over its full
//! `NodeAddr` through a file rather than making the parent find it on the
//! network. Discovery has its own coverage (`pkarr_discovery_and_iroh_sync`),
//! and depending on relay/mDNS reachability here would buy nothing but flakes.
//! Exercise an explicit sync while paused, then lose the link and verify
//! automatic recovery on resume and live delivery with both apps backgrounded.
//!
//! Run: cargo test -p atomic_lib --features db-redb,iroh --test cross_process_sync
#![cfg(all(feature = "db-redb", feature = "iroh"))]

use atomic_lib::sync::peer;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::time::{sleep, timeout};

const CHILD_DIR_ENV: &str = "ATOMIC_XPROC_CHILD_DIR";
const CANVAS_CLASS: &str = "https://atomicdata.dev/ontology/canvas/Canvas";
const STROKE_DATA: &str = "https://atomicdata.dev/ontology/canvas/strokeData";

/// Everything the parent needs to become the same account and dial the child.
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

/// The remote device. Publishes a canvas, then stays up long enough to be
/// dialed — the parent kills it when the exchange is done.
#[test]
#[ignore = "child process entry point, driven by the parent test"]
fn child_hosts_a_drive_over_iroh() {
    let Some(dir) = std::env::var(CHILD_DIR_ENV).ok().map(PathBuf::from) else {
        return;
    };

    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let store = open_store(&dir).await;
        let (agent, drive) = store.setup("Remote device").await.unwrap();
        let secret = agent.build_secret().unwrap();

        let canvas = store
            .create_resource(
                CANVAS_CLASS,
                &drive,
                "Shared canvas",
                Some(vec![(
                    STROKE_DATA,
                    atomic_lib::Value::Json(serde_json::json!([
                        { "color": 7, "path": [[1.0, 2.0]] }
                    ])),
                )]),
            )
            .await
            .unwrap();

        peer::set_auto_connect_enabled(false);
        let (node_id, router) = peer::start_mobile(store.clone()).await.unwrap();
        let addr = router.endpoint().node_addr().await.unwrap();

        let handshake = Handshake {
            node_id: node_id.to_string(),
            relay_url: addr.relay_url.map(|u| u.to_string()),
            direct_addrs: addr
                .direct_addresses
                .iter()
                .map(|a| a.to_string())
                .collect(),
            drive,
            secret,
            canvas,
        };
        std::fs::write(
            handshake_path(&dir),
            serde_json::to_vec(&handshake).unwrap(),
        )
        .unwrap();

        // A file signals when to edit. Only the child knows the new
        // resource contents. They must reach the parent via the live link.
        let _ = timeout(Duration::from_secs(120), async {
            while !dir.join("edit").exists() {
                sleep(Duration::from_millis(50)).await;
            }
            let id = store
                .create_resource(CANVAS_CLASS, &handshake.drive, "While backgrounded", None)
                .await
                .unwrap();
            std::fs::write(dir.join("created"), id).unwrap();
            std::future::pending::<()>().await;
        })
        .await;
    });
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

#[tokio::test]
async fn a_drive_reconciles_across_a_process_boundary() {
    use atomic_lib::Storelike;

    let dir = std::env::temp_dir().join(format!("atomic-xproc-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let child_dir = dir.join("remote");
    let local_dir = dir.join("local");
    std::fs::create_dir_all(&child_dir).unwrap();
    std::fs::create_dir_all(&local_dir).unwrap();

    let exe = std::env::current_exe().expect("test binary path");
    let child = std::process::Command::new(exe)
        .args([
            "child_hosts_a_drive_over_iroh",
            "--exact",
            "--ignored",
            "--test-threads=1",
        ])
        .env(CHILD_DIR_ENV, &child_dir)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn child");

    // Always reap the child, including on an assertion failure.
    struct Remote(std::process::Child);
    impl Drop for Remote {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let mut child = Remote(child);
    let remote = await_handshake(&child_dir, &mut child.0);
    peer::set_auto_connect_enabled(false);

    // Same account on this side — a peer only hands over what the agent may
    // read, so signing in as someone else would prove nothing.
    let store = open_store(&local_dir).await;
    store.load_agent_from_secret(&remote.secret).await.unwrap();

    let endpoint = iroh::Endpoint::builder()
        .discovery_n0()
        .discovery_local_network()
        .bind()
        .await
        .unwrap();

    let mut addr = iroh::NodeAddr::new(remote.node_id.parse().unwrap());
    if let Some(relay) = remote.relay_url.as_deref().and_then(|u| u.parse().ok()) {
        addr = addr.with_relay_url(relay);
    }
    let socks: Vec<std::net::SocketAddr> = remote
        .direct_addrs
        .iter()
        .filter_map(|a| a.parse().ok())
        .collect();
    if !socks.is_empty() {
        addr = addr.with_direct_addresses(socks);
    }
    endpoint.add_node_addr(addr).unwrap();

    let synced = atomic_lib::sync::peer::sync_drive_with_peer_using(
        &endpoint,
        &remote.node_id,
        &remote.drive,
        &store,
        true,
    )
    .await;

    let count = synced.expect("sync with the remote process should succeed");
    assert!(
        count > 0,
        "expected resources to cross the process boundary"
    );

    // The drive arriving is not enough — the canvas the remote actually drew
    // has to be here, with its stroke intact.
    let canvas = store
        .get_resource(&remote.canvas.as_str().into())
        .await
        .expect("the remote's canvas must exist locally after sync");

    let strokes = match canvas.get(STROKE_DATA) {
        Ok(atomic_lib::Value::Json(v)) => v.clone(),
        other => panic!("expected stroke data, got {other:?}"),
    };
    assert_eq!(
        strokes,
        serde_json::json!([{ "color": 7, "path": [[1.0, 2.0]] }]),
        "the stroke drawn in the other process must survive the reconcile"
    );

    // Lose the explicit link. Start the production reconnect loop with
    // this peer already paired and reachable, as on a headless restart.
    endpoint.close().await;
    timeout(Duration::from_secs(10), peer::wait_for_peer_count_change(1))
        .await
        .expect("closed connection must deregister");
    assert_eq!(peer::live_peer_count(), 0);
    store.set_active_drive(&remote.drive).unwrap();
    peer::remember_peer_addr(
        &store,
        &remote.node_id,
        remote.relay_url,
        remote.direct_addrs,
    );
    let (_id, _router) = peer::start_mobile(store.clone()).await.unwrap();
    // Past both the 1 s startup delay and the 3 s dial tie-break.
    assert!(
        timeout(Duration::from_secs(5), peer::wait_for_peer_count_change(0))
            .await
            .is_err(),
        "a background start must not reconnect"
    );
    peer::set_auto_connect_enabled(true);
    timeout(Duration::from_secs(15), peer::wait_for_peer_count_change(0))
        .await
        .expect("resume must reconnect without manual sync");
    assert!(peer::live_peer_ids().contains(&remote.node_id));

    // Both sides are now in the background. No forced sync can mask a
    // dead stream. Exercise the idle keepalive before requesting an edit.
    peer::set_auto_connect_enabled(false);
    sleep(atomic_lib::sync::protocol::KEEPALIVE_INTERVAL + Duration::from_secs(1)).await;
    std::fs::write(child_dir.join("edit"), []).unwrap();
    timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(id) = std::fs::read_to_string(child_dir.join("created")) {
                if !id.is_empty() && store.get_resource_shallow(&id.as_str().into()).is_ok() {
                    break;
                }
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("an incoming edit must still arrive while paused");
}
