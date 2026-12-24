//! A second device signed in with the same secret, end to end: two processes,
//! each with its own store and the real search loops, that find each other in
//! a shared directory (files instead of pkarr) and sync over Iroh.

use super::peer_search;
use crate::api::resources::AtomicStore;
use async_trait::async_trait;
use atomic_lib::host::peer_search::PeerDirectory;
use atomic_lib::Storelike;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const DIR_ENV: &str = "ATOMIC_SECOND_DEVICE_DIR";
const FOLDER: &str = "https://atomicdata.dev/classes/Folder";

#[derive(serde::Serialize, serde::Deserialize)]
struct Account {
    secret: String,
    personal: String,
    listed: String,
    house: String,
}

/// Announcements as files: `announced/<drive>/<node id>`, holding the address.
struct FileDirectory {
    dir: PathBuf,
    /// Finds nobody: the other device has to find this one.
    blind: bool,
}

impl FileDirectory {
    fn drive_dir(&self, drive: &str) -> PathBuf {
        let key = drive
            .trim_start_matches("did:ad:")
            .trim_start_matches("atomic:");
        self.dir.join("announced").join(key)
    }
}

#[async_trait]
impl PeerDirectory for FileDirectory {
    async fn announced(&self, drive: &str) -> Result<Vec<String>, String> {
        let endpoint = atomic_lib::sync::peer::endpoint().ok_or("no endpoint")?;
        let mut ids = Vec::new();
        if self.blind {
            return Ok(vec![]);
        }
        for entry in std::fs::read_dir(self.drive_dir(drive))
            .into_iter()
            .flatten()
            .flatten()
        {
            let id = entry.file_name().to_string_lossy().to_string();
            if let Ok(addr) =
                serde_json::from_slice(&std::fs::read(entry.path()).unwrap_or_default())
            {
                atomic_lib::sync::peer::add_endpoint_addr(&endpoint, addr)
                    .map_err(|e| e.to_string())?;
            }
            ids.push((id, entry.metadata().and_then(|m| m.modified()).ok()));
        }
        // Newest first, like the pkarr record.
        ids.sort_by_key(|(_, at)| std::cmp::Reverse(*at));
        Ok(ids.into_iter().map(|(id, _)| id).collect())
    }

    async fn announce(&self, drive: &str, me: &str) -> Result<(), String> {
        let endpoint = atomic_lib::sync::peer::endpoint().ok_or("no endpoint")?;
        let dir = self.drive_dir(drive);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        std::fs::write(dir.join(me), serde_json::to_vec(&endpoint.addr()).unwrap())
            .map_err(|e| e.to_string())
    }
}

/// A valid node id nobody has.
fn gone_node_id(i: u8) -> String {
    let agent = atomic_lib::agents::Agent::new(Some(&i.to_string())).unwrap();
    let key = atomic_lib::agents::decode_base64(&agent.public_key).unwrap();
    key.iter().map(|b| format!("{b:02x}")).collect()
}

fn dir() -> Option<PathBuf> {
    let dir = std::env::var(DIR_ENV).ok().map(PathBuf::from)?;
    let _ = tracing_subscriber::fmt()
        .with_env_filter("warn,atomic_lib=info,atomic_flutter_rust=info")
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .try_init();
    Some(dir)
}

async fn start(store: &AtomicStore, dir: &Path, blind: bool) -> String {
    let me = store.start_peer().await.unwrap();
    let directory = Arc::new(FileDirectory {
        dir: dir.to_path_buf(),
        blind,
    });
    peer_search::run_with(store.db.as_ref().clone(), me.clone(), directory);
    me
}

fn run(f: impl std::future::Future<Output = ()>) {
    // The parent kills its devices; this is for when it was killed itself.
    let limited = async { tokio::time::timeout(Duration::from_secs(300), f).await };
    tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(limited)
        .ok();
}

/// What a device shows and holds, written to a file for the parent test.
#[derive(serde::Serialize, serde::Deserialize, Default, Debug)]
struct State {
    /// The `drives` list on the stored private drive, not what the app adds.
    stored_list: Vec<String>,
    house: bool,
    folders: usize,
}

fn state(db: &atomic_lib::Db, account: &Account) -> State {
    let stored_list = db
        .get_resource_shallow(&account.personal.as_str().into())
        .ok()
        .and_then(|home| {
            home.get(atomic_lib::urls::DRIVES)
                .ok()?
                .to_subjects(None)
                .ok()
        })
        .unwrap_or_default();
    let is_folder = |r: &atomic_lib::Resource| {
        let name = r
            .get(atomic_lib::urls::NAME)
            .map(|n| n.to_string())
            .unwrap_or_default();
        name.starts_with("Folder ") || name.starts_with("Room ")
    };
    State {
        stored_list,
        house: db.has_resource_locally(&account.house),
        folders: db.all_resources(false).filter(is_folder).count(),
    }
}

fn write_json(path: &Path, value: &impl serde::Serialize) {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(value).unwrap()).unwrap();
    std::fs::rename(tmp, path).unwrap();
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

async fn wait_for<T>(mut look: impl FnMut() -> Option<T>) -> T {
    loop {
        if let Some(found) = look() {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn has(variant: &str) -> bool {
    std::env::var(variant).is_ok()
}

const FOLDERS: usize = 550;
const ROOMS: usize = 300;

/// The device that has everything: a personal drive with a few hundred
/// resources that lists another drive, which holds the house.
#[test]
#[ignore = "child process entry point"]
fn child_first_device() {
    let Some(dir) = dir() else { return };
    run(async {
        let path = dir.join("first");
        let store = AtomicStore::open(path.to_string_lossy().into(), None, None, None)
            .await
            .unwrap();
        let made = store.setup("Joep".into()).await.unwrap();
        let db = &store.db;
        for i in 0..FOLDERS {
            db.create_resource(FOLDER, &made.drive, &format!("Folder {i}"), None)
                .await
                .unwrap();
        }
        let listed = db.create_drive("Ontola").await.unwrap();
        for i in 0..ROOMS {
            db.create_resource(FOLDER, &listed, &format!("Room {i}"), None)
                .await
                .unwrap();
        }
        let house = db
            .create_resource(FOLDER, &listed, "House", None)
            .await
            .unwrap();
        store.switch_drive(made.drive.clone()).unwrap();
        let me = start(&store, &dir, false).await;
        let directory = FileDirectory {
            dir: dir.clone(),
            blind: false,
        };
        let record = directory.drive_dir(&made.drive);
        wait_for(|| record.join(&me).exists().then_some(())).await;
        // Five other installs that announced themselves later and are gone.
        if has("GONE") {
            let mine =
                serde_json::to_string(&atomic_lib::sync::peer::endpoint().unwrap().addr()).unwrap();
            for i in 0..5u8 {
                let id = gone_node_id(i);
                let mut addr: serde_json::Value = serde_json::from_str(&mine).unwrap();
                addr["id"] = id.clone().into();
                addr["addrs"] = serde_json::json!([{ "Ip": "192.0.2.1:4433" }]);
                std::fs::write(record.join(&id), addr.to_string()).unwrap();
            }
        }
        // The two devices already share a drive: they are connected before
        // the second one signs in as this person.
        if has("LINKED") {
            let shared: String = wait_for(|| read_json(&dir.join("shared.json"))).await;
            let peers = loop {
                let found = directory.announced(&shared).await.unwrap();
                if !found.is_empty() {
                    break found;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            };
            let endpoint = atomic_lib::sync::peer::endpoint().unwrap();
            atomic_lib::sync::peer::sync_drive_with_peer_using(
                &endpoint, &peers[0], &shared, db, false,
            )
            .await
            .unwrap();
        }
        let account = Account {
            secret: made.agent_secret,
            personal: made.drive,
            listed,
            house,
        };
        write_json(&dir.join("account.json"), &account);
        loop {
            write_json(&dir.join("first.json"), &state(db, &account));
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    });
}

/// The other device: new, or used before as another agent with work of its
/// own. `VARIANT`: `same` signs in with the account's key alone, `key` does so
/// after being someone else, `drive` too, with a secret that names the drive.
#[test]
#[ignore = "child process entry point"]
fn child_second_device() {
    let Some(dir) = dir() else { return };
    run(async {
        let path = dir.join("second");
        let store = AtomicStore::open(path.to_string_lossy().into(), None, None, None)
            .await
            .unwrap();
        let variant = std::env::var("VARIANT").unwrap_or_default();
        let other_agent = variant != "same";
        let mut own = String::new();
        if other_agent {
            own = store.setup("Phone".into()).await.unwrap().drive;
            store
                .db
                .create_resource(FOLDER, &own, "Old work", None)
                .await
                .unwrap();
            if has("LINKED") {
                let shared = store.new_drive("Shared".into()).await.unwrap();
                let mut root = store.db.get_resource(&shared.as_str().into()).await.unwrap();
                let everyone = vec![atomic_lib::urls::PUBLIC_AGENT.to_string()];
                root.set_unsafe(atomic_lib::urls::READ.into(), everyone.into())
                    .unwrap();
                root.save_locally(store.db.as_ref()).await.unwrap();
                write_json(&dir.join("shared.json"), &shared);
            }
            start(&store, &dir, has("BLIND")).await;
        }
        let account: Account = wait_for(|| read_json(&dir.join("account.json"))).await;
        // A secret from the web app is a key without a drive.
        let mut agent = atomic_lib::agents::Agent::from_secret(&account.secret).unwrap();
        if variant != "drive" {
            agent.initial_drive = None;
        }
        let secret = agent.build_secret().unwrap();
        if !other_agent {
            store.sign_in(secret.clone()).await.unwrap();
            own = store.new_drive("Old".into()).await.unwrap();
            store
                .db
                .create_resource(FOLDER, &own, "Old work", None)
                .await
                .unwrap();
            start(&store, &dir, has("BLIND")).await;
        }
        let t0 = Instant::now();
        let found = store.sign_in(secret).await.unwrap();
        eprintln!(
            "=== signed in, brought {}, needs_sync {}",
            found.brought_along.len(),
            found.needs_sync
        );
        if let Some(stay) = found.brought_along.first() {
            store.switch_drive(stay.clone()).unwrap();
        }
        let working_in = store.db.get_active_drive();
        write_json(&dir.join("own.json"), &own);
        let mut shown = [false; 4];
        loop {
            let now = state(&store.db, &account);
            let seen = [
                now.folders >= FOLDERS,
                store.db.has_resource_locally(&account.listed),
                now.house,
                now.folders == FOLDERS + ROOMS,
            ];
            for (i, name) in ["personal", "Ontola", "house", "everything"]
                .iter()
                .enumerate()
            {
                if seen[i] && !shown[i] {
                    shown[i] = true;
                    eprintln!("=== {name} after {:?}", t0.elapsed());
                }
            }
            assert_eq!(
                store.db.get_active_drive(),
                working_in,
                "a sync opened another drive"
            );
            write_json(&dir.join("second.json"), &now);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
}

/// The two devices of one case, killed when the test ends in any way.
struct Devices {
    name: &'static str,
    dir: PathBuf,
    children: Vec<std::process::Child>,
}

impl Devices {
    fn start(name: &'static str, env: &[(&str, &str)]) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "atomic-second-device-{name}-{}",
            std::process::id()
        ));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let mut devices = Devices {
            name,
            dir,
            children: Vec::new(),
        };
        for device in ["first", "second"] {
            let log = std::fs::File::create(devices.dir.join(format!("{device}.log"))).unwrap();
            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .arg(format!(
                    "api::simple::second_device_tests::child_{device}_device"
                ))
                .args(["--exact", "--ignored", "--nocapture"])
                .env(DIR_ENV, &devices.dir)
                .envs(env.iter().copied())
                .stdout(std::process::Stdio::null())
                .stderr(log)
                .spawn()
                .unwrap();
            devices.children.push(child);
        }
        devices
    }

    /// What is still missing, or `None` when both devices have everything.
    fn missing(&mut self) -> Option<String> {
        for child in &mut self.children {
            if let Some(status) = child.try_wait().unwrap() {
                panic!(
                    "{}: a device stopped with {status}\n{}",
                    self.name,
                    self.logs()
                );
            }
        }
        let read = |name: &str| read_json::<State>(&self.dir.join(name)).unwrap_or_default();
        let account: Option<Account> = read_json(&self.dir.join("account.json"));
        let own: Option<String> = read_json(&self.dir.join("own.json"));
        let (Some(account), Some(own)) = (account, own) else {
            return Some("not signed in yet".into());
        };
        let (first, second) = (read("first.json"), read("second.json"));
        let lists_both =
            |s: &State| s.stored_list.contains(&account.listed) && s.stored_list.contains(&own);
        let done = lists_both(&first)
            && lists_both(&second)
            && second.house
            && second.folders == FOLDERS + ROOMS;
        (!done).then(|| {
            format!(
                "own {own}, Ontola {}\n{first:?}\n{second:?}",
                account.listed
            )
        })
    }

    fn logs(&self) -> String {
        ["first.log", "second.log"]
            .map(|l| std::fs::read_to_string(self.dir.join(l)).unwrap_or_default())
            .join("\n--- second device ---\n")
    }
}

impl Drop for Devices {
    fn drop(&mut self) {
        for child in &mut self.children {
            child.kill().ok();
            child.wait().ok();
        }
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

/// Signing in with the account's secret on a second device brings every drive
/// over, complete, with no server: the personal drive and the one it lists.
/// Neither device loses a drive from its stored list.
#[test]
fn a_second_device_gets_every_drive_of_the_account() {
    let mut cases = vec![
        Devices::start("other-agent", &[("VARIANT", "key")]),
        Devices::start(
            "same-agent-gone-devices",
            &[("VARIANT", "same"), ("GONE", "1")],
        ),
        Devices::start("already-connected", &[("VARIANT", "key"), ("LINKED", "1")]),
    ];
    // Generous: this is about what arrives, not when. Binding an endpoint
    // alone waits 10 s for a relay when there is no internet.
    let deadline = Instant::now() + Duration::from_secs(120);
    while !cases.is_empty() {
        cases.retain_mut(|case| {
            let missing = case.missing();
            if let Some(missing) = &missing {
                assert!(
                    Instant::now() < deadline,
                    "{}: {missing}\n{}",
                    case.name,
                    case.logs()
                );
            }
            missing.is_some()
        });
        std::thread::sleep(Duration::from_millis(100));
    }
}
