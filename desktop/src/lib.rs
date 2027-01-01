mod folder_backup;
mod kept_agents;
mod launcher;
mod mcp_import;
mod mcp_stdio;
mod mcp_store;
#[cfg(not(windows))]
mod menu;
mod peer_sync;
mod system_tray;
mod updates;
mod vault_blobs;
mod vault_pull;
// The NFS virtual drive is unix-only: `nfsserve` does not build for windows
// (see the dependency note in Cargo.toml).
#[cfg(unix)]
mod vfs;

/// Deep links (`atomic://pair?p=…`, see `planning/device-pairing.md`) are
/// forwarded to the webview as `atomic-deep-link` DOM events; the frontend
/// captures them from module scope (`helpers/deepLinkQueue.ts`). A link can
/// arrive before the page has loaded — the cold start from the system camera
/// scanning a pairing QR — and an eval into a not-yet-loaded page is silently
/// lost, and there is no reliable "page ready" callback. So delivery is at-least-once: pending links are
/// re-dispatched every few seconds for a couple of minutes, and the frontend
/// dedupes by URI, handling each link exactly once.
#[derive(Default)]
struct PairLinks {
  pending: std::sync::Mutex<Vec<String>>,
}

fn queue_pair_links(state: &PairLinks, urls: impl IntoIterator<Item = String>) {
  let mut pending = state.pending.lock().unwrap();
  for url in urls {
    if (atomic_lib::identifiers::is_atomic_identifier(&url)
      || atomic_lib::identifiers::is_legacy_atomic_link(&url))
      && !pending.contains(&url)
    {
      println!("[pairing] queued deep link");
      pending.push(url);
    }
  }
}

fn dispatch_pair_links(eval: impl Fn(&str) -> tauri::Result<()>, state: &PairLinks) {
  let links: Vec<String> = state.pending.lock().unwrap().clone();
  for link in links {
    let js = format!(
      "window.dispatchEvent(new CustomEvent('atomic-deep-link', {{ detail: {} }}));",
      serde_json::to_string(&link).expect("a string always serializes")
    );
    let _ = eval(&js);
  }
}

/// How long a link keeps being re-dispatched. Generous so a slow cold start
/// (first boot builds the store) still gets its link; the frontend's dedupe
/// makes the repeats free.
const PAIR_LINK_RETRY_WINDOW: std::time::Duration = std::time::Duration::from_secs(120);

/// A handle on the embedded node, captured once it has booted.
#[derive(Default)]
struct EmbeddedNode {
  store: std::sync::OnceLock<atomic_lib::Db>,
  config_file: std::sync::OnceLock<std::path::PathBuf>,
  data_dir: std::sync::OnceLock<std::path::PathBuf>,
  /// Why the node is not running, if it isn't: it never came up, or it stopped
  /// later because its database no longer accepts changes. The server runs on
  /// its own thread, so a failure there used to be an unwind into nothing: the
  /// window stayed open, `store` stayed empty, and every node-backed feature
  /// reported "still starting up" forever. Recording the reason lets the UI say
  /// what actually went wrong.
  stopped_because: std::sync::OnceLock<String>,
}

impl EmbeddedNode {
  /// The store, or an explanation of why there isn't one.
  fn require_store(&self) -> Result<atomic_lib::Db, String> {
    // Before the store: it stays set when the node stops later.
    if let Some(error) = self.stopped_because.get() {
      return Err(format!("The local node is not running: {error}"));
    }

    self
      .store
      .get()
      .cloned()
      .ok_or_else(|| "The local node has not finished starting up.".to_string())
  }

  fn require_config_file(&self) -> Result<&std::path::Path, String> {
    self
      .config_file
      .get()
      .map(std::path::PathBuf::as_path)
      .ok_or_else(|| "The local node has no config path.".to_string())
  }
}

/// Turn a store-open failure into advice, because the common cause has a cure
/// the message doesn't hint at. The desktop app and a command-line
/// `atomic-server` default to the same data directory, and the store may only be
/// opened once — so a server left running in a terminal keeps the app's node
/// locked out.
fn explain_startup_failure(error: &str) -> String {
  if error.contains("Database already open") {
    format!(
      "{error}\n\nAnother atomic-server is already using this data directory. \
       Quit it (or start it with --data-dir pointing elsewhere) and restart the app."
    )
  } else {
    error.to_string()
  }
}

/// Make this device's node act as the signed-in user, rather than as the
/// identity `atomic-server` mints for itself on first boot.
///
/// On a hosted server, the server is a principal: it has an agent, it signs,
/// and it is root over its own store (`hierarchy.rs`, "Server agent has root
/// access"). On a personal device that is simply false — the user is the
/// principal. Left alone, the embedded server signs peer AUTH as a stranger,
/// every remote `check_read` denies it, and sync moves nothing.
///
/// This is a Tauri command and deliberately **not** an HTTP endpoint. The
/// embedded server listens on `localhost`, which any other local app can
/// reach; an endpoint that sets the node's root identity would be a handover of
/// the device. Tauri IPC is callable only from our own webview.
///
/// Persisted, because the browser cannot supply it twice: the agent's private
/// key is stored non-extractable (`helpers/agentStorage.ts`), so sign-in is the
/// one moment the secret exists outside the keystore.
///
/// `kept`: the other accounts on this device. The node keeps the secret of the
/// one it leaves when it is among them, for `adopt_kept_agent`.
#[tauri::command]
async fn adopt_agent(
  secret: String,
  kept: Vec<String>,
  node: tauri::State<'_, std::sync::Arc<EmbeddedNode>>,
) -> Result<(), String> {
  kept_agents::adopt(
    &node.require_store()?,
    node.require_config_file()?,
    secret,
    &kept,
  )
  .await
}

/// Switch to an account whose secret this node kept. False when it holds none:
/// only signing in can hand it over.
#[tauri::command]
async fn adopt_kept_agent(
  subject: String,
  kept: Vec<String>,
  node: tauri::State<'_, std::sync::Arc<EmbeddedNode>>,
) -> Result<bool, String> {
  kept_agents::adopt_kept(
    &node.require_store()?,
    node.require_config_file()?,
    &subject,
    &kept,
  )
  .await
}

/// Delete the kept secret of an account that is not in use.
#[tauri::command]
async fn forget_agent(
  subject: String,
  node: tauri::State<'_, std::sync::Arc<EmbeddedNode>>,
) -> Result<(), String> {
  kept_agents::forget(node.require_config_file()?, &subject)
}

/// Run one script of the assistant on the embedded node, as the signed-in
/// agent. The page has no local database to run it in, see
/// `browser/data-browser/src/helpers/nodeShell.ts`. Who may run it, what it
/// reaches and its limits are decided in `atomic_lib::host::shell`.
///
/// A Tauri command and not an HTTP endpoint, for the reason `adopt_agent`
/// gives. Only for the main window: the launcher has no assistant.
#[tauri::command]
async fn run_script(
  window: tauri::WebviewWindow,
  call: atomic_lib::host::shell::PageScript,
  node: tauri::State<'_, std::sync::Arc<EmbeddedNode>>,
) -> Result<atomic_lib::host::shell::Ran, String> {
  if window.label() != "main" {
    return Err("Only the main window can run scripts.".into());
  }
  let store = node.require_store()?;

  atomic_lib::host::shell::run_for_page(&store, call).await
}

/// Look up and inspect a workspace without importing it or starting live sync.
#[tauri::command]
async fn discover_workspace(
  drive: String,
  node_id: Option<String>,
  node: tauri::State<'_, std::sync::Arc<EmbeddedNode>>,
) -> Result<atomic_lib::sync::discover::WorkspacePeer, String> {
  let store = node.require_store()?;
  let peer = match node_id {
    Some(id) => id.trim_start_matches("did:ad:node:").to_string(),
    None => tokio::time::timeout(
      std::time::Duration::from_secs(10),
      atomic_lib::discovery::resolve_node_id(&drive),
    )
    .await
    .map_err(|_| "Peer lookup timed out")?
    .map_err(|e| e.to_string())?,
  };
  atomic_lib::sync::peer::inspect_workspace_peer(&peer, &drive, &store)
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fetch_workspace(
  drive: String,
  node_id: String,
  node: tauri::State<'_, std::sync::Arc<EmbeddedNode>>,
) -> Result<usize, String> {
  let store = node.require_store()?;
  atomic_lib::sync::peer::sync_drive_with_peer_outcome(&node_id, &drive, &store)
    .await
    .map(|outcome| outcome.count)
    .map_err(|e| e.to_string())
}

/// Cloud Vault, against the embedded node's own store.
///
/// In a browser the vault runs inside the WASM ClientDb, because that *is* the
/// local database there. This app has no ClientDb — the embedded server already
/// persists everything, and running an OPFS copy alongside it would mean two
/// databases holding the same drive. So the same `atomic_lib::vault` functions
/// are called here against the node's store instead: one copy of the data, one
/// implementation of the format.
///
/// Tauri commands rather than HTTP endpoints, for the reason `adopt_agent`
/// gives above: the embedded server listens on `localhost`, which any
/// other local app can reach, and these take the drive's encryption key. Tauri
/// IPC is callable only from our own webview.
///
/// Only sealing moves here. The network half — presigned URLs, uploads, and
/// the agent-signed proof the control plane checks — stays in JS, where the
/// agent's key already lives (see `helpers/managed/vault.ts`).
///
/// Keys and sealed bytes cross the IPC boundary base64-encoded rather than as
/// byte arrays. Deliberate: a `Vec<u8>` renders as a JSON number array here,
/// and getting exactly that wrong at the WASM boundary is what silently stored
/// a stringified array in every vault object once already.
mod vault_ipc {
  pub use atomic_lib::vault::{
    dek::DriveVaultKey,
    store::{MemoryVaultStore, VaultObjectStore},
    sync::{commit_lane_state, export_vault_segment, CheckpointPolicy, HistoryKeep, SegmentKind},
  };
  pub use base64::engine::general_purpose::STANDARD;
  use base64::Engine as _;

  #[derive(serde::Serialize)]
  #[serde(rename_all = "camelCase")]
  pub struct VaultExportOut {
    pub object_key: String,
    /// base64
    pub sealed: String,
    /// `"pack"` or `"checkpoint"` — decides which object the control plane is
    /// asked for an upload URL for, and whether the caller must publish the
    /// checkpoint afterwards.
    pub kind: &'static str,
    pub resources: usize,
    /// Resources skipped because their version vector still matched the lane
    /// cursor. The measure of how much an incremental pass saved.
    pub unchanged: usize,
    pub tombstones: usize,
    /// Checkpoints only: the lanes this object provably subsumes, which is what
    /// `POST /checkpoint` publishes and what pruning acts on.
    pub coverage: std::collections::BTreeMap<String, u32>,
    /// Checkpoints only: earlier checkpoints this one provably contains,
    /// published with the coverage so the control plane can delete them.
    pub contains: Vec<u64>,
  }

  pub fn kind_name(kind: SegmentKind) -> &'static str {
    match kind {
      SegmentKind::Pack => "pack",
      SegmentKind::Checkpoint => "checkpoint",
    }
  }

  pub fn decode_key(key_b64: &str, epoch: u32) -> Result<DriveVaultKey, String> {
    let raw = STANDARD
      .decode(key_b64)
      .map_err(|e| format!("drive vault key is not valid base64: {e}"))?;
    let bytes: [u8; 32] = raw
      .try_into()
      .map_err(|_| "drive vault key must be exactly 32 bytes".to_string())?;

    Ok(DriveVaultKey::from_bytes(bytes, epoch))
  }

  pub fn store_of(node: &std::sync::Arc<super::EmbeddedNode>) -> Result<atomic_lib::Db, String> {
    node
      .store
      .get()
      .ok_or_else(|| "The local node has not finished starting up.".to_string())
      .cloned()
  }

  /// Run vault work on a thread of its own.
  ///
  /// `export_vault_segment` and `import_vault_batch_into` borrow a `&dyn
  /// VaultObjectStore` across their awaits, so their futures are not `Send` and
  /// cannot live in a Tauri command's future directly. Giving them a
  /// current-thread runtime keeps that constraint where it belongs instead of
  /// pushing `Send` bounds through the vault API for one caller's benefit.
  ///
  /// It also keeps a large export off the UI thread, which a synchronous
  /// command would not.
  pub async fn on_worker_thread<T, F>(work: F) -> Result<T, String>
  where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
  {
    let (tx, rx) = tokio::sync::oneshot::channel();

    std::thread::spawn(move || {
      let _ = tx.send(work());
    });

    rx.await
      .map_err(|_| "The vault worker stopped before it answered.".to_string())?
  }

  /// A current-thread runtime for one non-`Send` future.
  pub fn block_on<F: std::future::Future>(future: F) -> Result<F::Output, String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
      .enable_all()
      .build()
      .map_err(|e| format!("Could not start the vault worker: {e}"))?;

    Ok(runtime.block_on(future))
  }
}

/// Seal this drive's history into one vault object.
///
/// `None` when the drive has not changed since the last segment, so a periodic
/// backup skips the upload instead of storing an empty object every tick.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn vault_export(
  drive_subject: String,
  key: String,
  key_epoch: u32,
  drive_pseudonym: String,
  device_pubkey: String,
  segment: u32,
  checkpoint_n: u64,
  drive_has_checkpoint: bool,
  observed_lanes: std::collections::BTreeMap<String, u32>,
  current_state_only: Option<bool>,
  node: tauri::State<'_, std::sync::Arc<EmbeddedNode>>,
) -> Result<Option<vault_ipc::VaultExportOut>, String> {
  let store = vault_ipc::store_of(&node)?;
  let key = vault_ipc::decode_key(&key, key_epoch)?;

  vault_ipc::on_worker_thread(move || {
    use atomic_lib::Storelike as _;
    use base64::Engine as _;
    use vault_ipc::{VaultObjectStore as _, STANDARD};

    let subject = atomic_lib::Subject::from_raw(&drive_subject, store.get_base_domain().as_deref());
    let staging = vault_ipc::MemoryVaultStore::new();

    let summary = vault_ipc::block_on(vault_ipc::export_vault_segment(
      &store,
      &subject,
      &key,
      &staging,
      &drive_pseudonym,
      &device_pubkey,
      segment,
      checkpoint_n,
      drive_has_checkpoint,
      &observed_lanes,
      vault_ipc::CheckpointPolicy {
        history: if current_state_only.unwrap_or(false) {
          vault_ipc::HistoryKeep::CurrentStateOnly
        } else {
          vault_ipc::HistoryKeep::Full
        },
        ..vault_ipc::CheckpointPolicy::default()
      },
    ))?
    .map_err(|e| format!("Could not seal this drive: {e}"))?;

    let Some(summary) = summary else {
      return Ok(None);
    };

    let sealed = staging
      .get(&summary.object_key)
      .map_err(|e| format!("Sealed object went missing before it could be read: {e}"))?;

    Ok(Some(vault_ipc::VaultExportOut {
      sealed: STANDARD.encode(&sealed),
      object_key: summary.object_key,
      kind: vault_ipc::kind_name(summary.kind),
      resources: summary.resources,
      unchanged: summary.unchanged,
      tombstones: summary.tombstones,
      coverage: summary.coverage,
      contains: summary.contains,
    }))
  })
  .await
}

/// Record that a sealed segment is durably in the vault.
///
/// Separate from `vault_export` on purpose: until this is called the lane's
/// progress stays provisional, so an upload that failed is retried against the
/// same view of what has been backed up rather than one that assumed success.
#[tauri::command]
async fn vault_commit_segment(
  drive_pseudonym: String,
  device_pubkey: String,
  segment: u32,
  node: tauri::State<'_, std::sync::Arc<EmbeddedNode>>,
) -> Result<(), String> {
  let store = vault_ipc::store_of(&node)?;

  vault_ipc::commit_lane_state(&store, &drive_pseudonym, &device_pubkey, segment)
    .and_then(|()| store.flush())
    .map_err(|e| format!("Could not record the segment: {e}"))
}

/// Start and mount the writable NFS virtual drive on Unix.
#[cfg(unix)]
#[tauri::command]
async fn virtual_drive_start(
  app: tauri::AppHandle,
  node: tauri::State<'_, std::sync::Arc<EmbeddedNode>>,
  vfs: tauri::State<'_, std::sync::Arc<vfs::VfsController>>,
) -> Result<vfs::VfsStatus, String> {
  let store = node.require_store()?;
  let vfs = vfs.inner().clone();
  tokio::task::spawn_blocking(move || {
    let started = vfs.start(store);
    // Also after a failure: the drive may still be mounted from before.
    let status = vfs.status();
    system_tray::set_virtual_drive_mounted(&app, status.mounted);
    started?;
    Ok(status)
  })
  .await
  .map_err(|e| e.to_string())?
}

#[cfg(unix)]
#[tauri::command]
async fn virtual_drive_stop(
  app: tauri::AppHandle,
  vfs: tauri::State<'_, std::sync::Arc<vfs::VfsController>>,
) -> Result<vfs::VfsStatus, String> {
  let vfs = vfs.inner().clone();
  tokio::task::spawn_blocking(move || {
    let stopped = vfs.stop();
    let status = vfs.status();
    system_tray::set_virtual_drive_mounted(&app, status.mounted);
    stopped?;
    Ok(status)
  })
  .await
  .map_err(|e| e.to_string())?
}

#[cfg(unix)]
#[tauri::command]
fn virtual_drive_status(
  vfs: tauri::State<'_, std::sync::Arc<vfs::VfsController>>,
) -> vfs::VfsStatus {
  vfs.status()
}

/// Open the mounted virtual drive in the OS file manager.
#[cfg(unix)]
#[tauri::command]
fn virtual_drive_open() -> Result<(), String> {
  vfs::open_mount()
}

/// What is remembered of the main window. Not whether it is visible: quitting
/// from the tray while it is closed must not make the next start invisible.
const WINDOW_STATE: tauri_plugin_window_state::StateFlags =
  tauri_plugin_window_state::StateFlags::SIZE
    .union(tauri_plugin_window_state::StateFlags::POSITION)
    .union(tauri_plugin_window_state::StateFlags::MAXIMIZED);

/// The main window waits for macOS to finish leaving fullscreen and is hidden
/// after that (see `hide_main_window`).
#[cfg(target_os = "macos")]
static HIDE_AFTER_FULLSCREEN: std::sync::atomic::AtomicBool =
  std::sync::atomic::AtomicBool::new(false);

/// Bring the main window forward, also when it was closed (hidden) or
/// minimized. Callable from any thread: AppKit only activates and focuses on the
/// main one.
fn show_main_window(app: &tauri::AppHandle) {
  use tauri::Manager;
  let handle = app.clone();
  let _ = app.run_on_main_thread(move || {
    let Some(main) = handle.get_webview_window("main") else {
      return;
    };
    #[cfg(target_os = "macos")]
    {
      HIDE_AFTER_FULLSCREEN.store(false, std::sync::atomic::Ordering::Relaxed);
      let _ = handle.set_activation_policy(tauri::ActivationPolicy::Regular);
      // Undoes Cmd+H.
      let _ = handle.show();
      // Neither the launcher panel nor the tray makes this the active app, and
      // `set_focus` does nothing for a window that is still minimized.
      use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
      let _ = NSRunningApplication::currentApplication()
        .activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows);
    }
    let _ = main.show();
    let _ = main.unminimize();
    let _ = main.set_focus();
  });
}

/// Shrinks the main window to the screen it is on. The remembered size can come
/// from a larger monitor that is no longer connected, and on Windows the page
/// draws the close button, which would then be out of reach.
fn fit_main_window(app: &tauri::AppHandle) {
  use tauri::Manager;
  let Some(main) = app.get_webview_window("main") else {
    return;
  };
  if main.is_maximized().unwrap_or(false) || main.is_fullscreen().unwrap_or(false) {
    return;
  }
  let (Ok(Some(monitor)), Ok(outer), Ok(inner), Ok(position)) = (
    main
      .current_monitor()
      .and_then(|m| m.map_or_else(|| main.primary_monitor(), |m| Ok(Some(m)))),
    main.outer_size(),
    main.inner_size(),
    main.outer_position(),
  ) else {
    return;
  };
  let area = monitor.work_area();
  let extra_width = outer.width.saturating_sub(area.size.width);
  let extra_height = outer.height.saturating_sub(area.size.height);
  if extra_width == 0 && extra_height == 0 {
    return;
  }
  let _ = main.set_size(tauri::PhysicalSize::new(
    inner.width.saturating_sub(extra_width),
    inner.height.saturating_sub(extra_height),
  ));
  // A side that had to shrink now fills the screen, so it starts at the edge.
  let _ = main.set_position(tauri::PhysicalPosition::new(
    if extra_width > 0 {
      area.position.x
    } else {
      position.x
    },
    if extra_height > 0 {
      area.position.y
    } else {
      position.y
    },
  ));
}

/// Closing the main window hides it. The node, sync and the tray keep running,
/// and so does the page: the launcher asks it for its search results. WebKit
/// suspends the page of a hidden window, so `tauri.conf.json` and
/// `tauri.windows.conf.json` set `backgroundThrottling` to `disabled` for this
/// window. Without that Option+A finds nothing once the window is closed.
///
/// On macOS the Dock icon goes too, until the window is shown again. Main
/// thread only.
fn hide_main_window(app: &tauri::AppHandle) {
  use tauri::Manager;
  let Some(main) = app.get_webview_window("main") else {
    return;
  };
  #[cfg(target_os = "macos")]
  {
    use std::sync::atomic::Ordering;
    // Closed again while it is still leaving fullscreen.
    if HIDE_AFTER_FULLSCREEN.load(Ordering::Relaxed) {
      return;
    }
    // Hiding a fullscreen window leaves its empty black Space behind.
    if main.is_fullscreen().unwrap_or(false) {
      HIDE_AFTER_FULLSCREEN.store(true, Ordering::Relaxed);
      let _ = main.set_fullscreen(false);
      return;
    }
  }
  // The plugin itself only saves on exit, which can be weeks away now.
  use tauri_plugin_window_state::AppHandleExt;
  if let Err(e) = app.save_window_state(WINDOW_STATE) {
    eprintln!("[window] could not remember the window size: {e}");
  }
  let _ = main.hide();
  #[cfg(target_os = "macos")]
  let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

/// Finishes a close that had to leave fullscreen first. Tauri has no event for
/// the end of that transition (it already reports "not fullscreen" at the
/// start), so listen for the one of AppKit. Main thread only.
#[cfg(target_os = "macos")]
fn hide_when_fullscreen_ends(app: &tauri::AppHandle) -> tauri::Result<()> {
  use objc2_app_kit::NSWindowDidExitFullScreenNotification;
  use tauri::Manager;
  use tauri_nspanel::{objc2_foundation::NSNotificationCenter, AnyObject};

  let main = app
    .get_webview_window("main")
    .ok_or(tauri::Error::WindowNotFound)?;
  let ns_window = main.ns_window()?.cast::<AnyObject>();
  let handle = app.clone();
  let on_exit = block2::RcBlock::new(move |_| {
    if HIDE_AFTER_FULLSCREEN.swap(false, std::sync::atomic::Ordering::Relaxed) {
      hide_main_window(&handle);
    }
  });
  // SAFETY: `ns_window` is the live NSWindow of the main window, which is never
  // destroyed while the app runs. AppKit posts this on the main thread, and
  // without a queue the block runs there.
  unsafe {
    // The notification center keeps the observer for as long as the app runs.
    NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
      Some(NSWindowDidExitFullScreenNotification),
      ns_window.as_ref(),
      None,
      &on_exit,
    );
  }
  Ok(())
}

/// The port of the embedded node in a debug build. `vite-tauri.mjs` has the same
/// number.
#[cfg(debug_assertions)]
const DEV_PORT: u32 = 9894;

/// Whether an option was set by the environment (`.env` included) or on the
/// command line.
fn is_given(env: &str, flags: &[&str]) -> bool {
  std::env::var_os(env).is_some()
    || std::env::args().any(|arg| {
      flags
        .iter()
        .any(|flag| arg == *flag || arg.starts_with(&format!("{flag}=")))
    })
}

/// A debug build runs next to the installed app, so it gets its own port and
/// folders. With the defaults of the installed app it would talk to that app's
/// node, or be locked out of its database. Explicit options still win.
#[cfg(debug_assertions)]
fn separate_from_installed_app(opts: &mut atomic_server_lib::config::Opts) {
  if !is_given("ATOMIC_PORT", &["--port", "-p"]) {
    opts.port = DEV_PORT;
  }
  let home = atomic_lib::config::default_config_dir_path()
    .expect("the default config folder")
    .with_file_name("atomic-dev");
  opts.data_dir.get_or_insert_with(|| home.join("data"));
  opts.cache_dir.get_or_insert_with(|| home.join("cache"));
  opts.config_dir.get_or_insert(home);
}

pub fn run() {
  let mut opts = atomic_server_lib::config::read_opts();
  #[cfg(debug_assertions)]
  separate_from_installed_app(&mut opts);
  // Peers reach the node over Iroh. Keep its default HTTP listener on loopback.
  if !is_given("ATOMIC_IP", &["--ip"]) {
    opts.ip = std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);
  }
  #[allow(unused_mut)]
  let mut context = tauri::generate_context!();
  // The single-instance check goes by identifier: with the same one, a debug
  // build would only bring the installed app forward and exit.
  #[cfg(debug_assertions)]
  context.config_mut().identifier.push_str(".dev");
  // The frontend constructs its Store during module evaluation, before it
  // can await IPC. Publish only the configured HTTP port before it loads.
  let embedded_port = opts.port;
  let builder = tauri::Builder::default()
    .append_invoke_initialization_script(format!(
      "window.__ATOMIC_EMBEDDED_NODE_PORT__ = {embedded_port};"
    ))
    // Must be the first plugin. A second launch exits here, before `setup`
    // boots its embedded node: two instances share the webview storage, and
    // the second cannot get the local database lock, so its saves fail
    // (Sentry ATOMIC-BROWSER-6V/6W/6X). The running instance only brings its
    // window forward. An `atomic://` link in the second launch's arguments is
    // passed on by the plugin's `deep-link` feature to `on_open_url` below,
    // so this callback must not handle `argv` itself.
    .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
      show_main_window(app);
    }))
    .plugin(tauri_plugin_deep_link::init())
    .plugin(tauri_plugin_process::init())
    .plugin(tauri_plugin_notification::init())
    .plugin(tauri_plugin_opener::init())
    // Frames get no handles of the shell.
    .plugin(
      tauri::plugin::Builder::<tauri::Wry>::new("frame-handles")
        .js_init_script_on_all_frames(include_str!("frame_handles.js"))
        .build(),
    )
    // Only the Rust side draws dialogs (the MCP server confirmation). The
    // capability file grants the webview no `dialog:*` permission on purpose.
    .plugin(tauri_plugin_dialog::init())
    // Remembers the size and place of the main window. The launcher has a fixed
    // size and places itself.
    .plugin(
      tauri_plugin_window_state::Builder::new()
        .with_state_flags(WINDOW_STATE)
        .with_denylist(&[launcher::LABEL])
        .build(),
    );

  // The launcher window is an NSPanel (see `launcher.rs`).
  #[cfg(target_os = "macos")]
  let builder = builder.plugin(tauri_nspanel::init());

  // Lets an agent drive this window over a WebSocket — open a document, type,
  // read back the DOM — so collaborative editing can be tested end to end
  // without a person at the keyboard. Debug and local acceptance builds only.
  //
  // Bound to loopback rather than the plugin's default `0.0.0.0`: this is an
  // unauthenticated channel that can execute JS in the webview, and on a café
  // network the default would offer that to everyone on the subnet.
  #[cfg(any(debug_assertions, feature = "account-acceptance"))]
  let builder = builder.plugin(
    tauri_plugin_mcp_bridge::Builder::new()
      .bind_address("127.0.0.1")
      .build(),
  );

  #[cfg(feature = "updater")]
  let builder = builder.plugin(updates::init());

  let node = std::sync::Arc::new(EmbeddedNode::default());
  let node_for_server = node.clone();

  let mcp_stdio = std::sync::Arc::new(mcp_stdio::McpStdio::default());
  let mcp_stdio_for_exit = mcp_stdio.clone();

  let builder = builder
    .manage(PairLinks::default())
    .manage(node)
    .manage(vault_blobs::BlobCache::default())
    .manage(folder_backup::FolderBackup::default())
    .manage(peer_sync::PeerSync::default())
    .manage(mcp_stdio);

  // The virtual-drive NFS mount is unix-only; register its state + commands
  // only there.
  #[cfg(unix)]
  let builder = builder
    .manage(std::sync::Arc::new(vfs::VfsController::default()))
    .invoke_handler(tauri::generate_handler![
      adopt_agent,
      run_script,
      adopt_kept_agent,
      forget_agent,
      discover_workspace,
      fetch_workspace,
      vault_export,
      vault_commit_segment,
      vault_pull::vault_import,
      vault_pull::vault_lane,
      vault_pull::vault_pull_plan,
      vault_blobs::vault_file_chunks,
      vault_blobs::vault_blob_present,
      vault_blobs::vault_blob_open,
      vault_blobs::vault_blob_chunk,
      vault_blobs::vault_blob_close,
      vault_blobs::vault_blob_restore,
      folder_backup::folder_backup_status,
      folder_backup::folder_backup_choose,
      folder_backup::folder_backup_stop,
      folder_backup::folder_backup_include,
      folder_backup::folder_backup_run,
      folder_backup::folder_backup_open,
      folder_backup::folder_backup_restore,
      peer_sync::peer_sync,
      virtual_drive_start,
      virtual_drive_stop,
      virtual_drive_status,
      virtual_drive_open,
      mcp_stdio::mcp_stdio_list,
      mcp_stdio::mcp_stdio_add,
      mcp_stdio::mcp_stdio_add_many,
      mcp_stdio::mcp_stdio_remove,
      mcp_stdio::mcp_stdio_start,
      mcp_stdio::mcp_stdio_send,
      mcp_stdio::mcp_stdio_stop,
      mcp_stdio::mcp_import_candidates,
      mcp_stdio::mcp_import,
      updates::pending_update,
      updates::install_update,
      launcher::launcher_request,
      launcher::launcher_results,
      launcher::launcher_open,
      launcher::launcher_run,
      launcher::launcher_hide
    ]);
  #[cfg(not(unix))]
  let builder = builder.invoke_handler(tauri::generate_handler![
    adopt_agent,
    run_script,
    adopt_kept_agent,
    forget_agent,
    discover_workspace,
    fetch_workspace,
    vault_export,
    vault_commit_segment,
    vault_pull::vault_lane,
    vault_pull::vault_import,
    vault_pull::vault_pull_plan,
    vault_blobs::vault_file_chunks,
    vault_blobs::vault_blob_present,
    vault_blobs::vault_blob_open,
    vault_blobs::vault_blob_chunk,
    vault_blobs::vault_blob_close,
    vault_blobs::vault_blob_restore,
    folder_backup::folder_backup_status,
    folder_backup::folder_backup_choose,
    folder_backup::folder_backup_stop,
    folder_backup::folder_backup_include,
    folder_backup::folder_backup_run,
    folder_backup::folder_backup_open,
    folder_backup::folder_backup_restore,
    peer_sync::peer_sync,
    mcp_stdio::mcp_stdio_list,
    mcp_stdio::mcp_stdio_add,
    mcp_stdio::mcp_stdio_add_many,
    mcp_stdio::mcp_stdio_remove,
    mcp_stdio::mcp_stdio_start,
    mcp_stdio::mcp_stdio_send,
    mcp_stdio::mcp_stdio_stop,
    mcp_stdio::mcp_import_candidates,
    mcp_stdio::mcp_import,
    updates::pending_update,
    updates::install_update,
    launcher::launcher_request,
    launcher::launcher_results,
    launcher::launcher_open,
    launcher::launcher_run,
    launcher::launcher_hide
  ]);

  builder
    .on_page_load(|webview, payload| {
      use tauri::Manager;
      // Not in `setup`: on Linux the restored size is not applied yet there.
      if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Finished {
        fit_main_window(webview.app_handle());
      }
    })
    .setup(move |app| {
      {
        use tauri::Manager;
        use tauri_plugin_deep_link::DeepLinkExt;
        let handle = app.handle().clone();
        app.deep_link().on_open_url(move |event| {
          println!("[pairing] deep link received");
          let state = handle.state::<PairLinks>();
          queue_pair_links(&state, event.urls().iter().map(|u| u.to_string()));
          // Warm case: page is loaded, deliver right away. The retry loop
          // below covers the cold start.
          if let Some(webview) = handle.get_webview_window("main") {
            dispatch_pair_links(|js| webview.eval(js), &state);
          }
          // The page asks something about the link, so it has to be visible.
          show_main_window(&handle);
        });

        // At-least-once delivery loop (see PairLinks doc-comment).
        let retry_handle = app.handle().clone();
        std::thread::spawn(move || {
          let started = std::time::Instant::now();
          while started.elapsed() < PAIR_LINK_RETRY_WINDOW {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let state = retry_handle.state::<PairLinks>();
            // Cold start: the launching intent may predate the on_open_url
            // registration; get_current recovers it.
            if let Ok(Some(urls)) = retry_handle.deep_link().get_current() {
              queue_pair_links(&state, urls.iter().map(|u| u.to_string()));
            }
            if let Some(webview) = retry_handle.get_webview_window("main") {
              dispatch_pair_links(|js| webview.eval(js), &state);
            }
          }
          retry_handle
            .state::<PairLinks>()
            .pending
            .lock()
            .unwrap()
            .clear();
        });
      }

      let mut config = atomic_server_lib::config::build_config(opts)
        .map_err(|e| format!("Initialization failed: {e}"))
        .expect("failed init config");
      config.machine = atomic_lib::sync::machine::fingerprint();

      let config_clone = config.clone();
      let _ = node_for_server
        .config_file
        .set(config.config_file_path.clone());
      if let Some(data_dir) = config.store_path.parent() {
        let _ = node_for_server.data_dir.set(data_dir.to_path_buf());
      }
      let app_handle = app.handle().clone();
      // This is not the cleanest solution, but running actix inside the tauri / tokio runtime is not
      std::thread::spawn(move || {
        let rt = actix_rt::Runtime::new().unwrap();
        // The hook hands us the store once it's up, so `adopt_agent` can point
        // the node's identity at the signed-in user.
        let result = rt.block_on(atomic_server_lib::serve::serve_with_hook(
          config_clone,
          |appstate| {
            let _ = node_for_server.store.set(appstate.store.clone());
          },
        ));

        match result {
          // The server handles SIGTERM and SIGINT and stops. Without this the
          // app would stay behind in the tray without its node.
          Ok(()) => app_handle.exit(0),
          // Don't panic: this thread has no one to unwind to, and the window
          // outlives it either way. Record the reason so the UI can show it.
          Err(e) => {
            let reason = explain_startup_failure(&e.to_string());
            eprintln!("[node] the embedded server stopped: {reason}");
            let _ = node_for_server.stopped_because.set(reason);
          }
        }
      });

      #[cfg(feature = "updater")]
      updates::watch(app.handle().clone());

      // On Windows the page draws the title bar and a menu bar would sit on top
      // of it. The page and WebView2 handle the shortcuts there.
      #[cfg(not(windows))]
      {
        let menu = crate::menu::build(app.handle())?;
        app.handle().set_menu(menu)?;
        app
          .handle()
          .on_menu_event(|app, event| crate::menu::on_event(app, event.id().as_ref()));
      }
      #[cfg(target_os = "macos")]
      hide_when_fullscreen_ends(app.handle())?;
      let search_shortcut = launcher::setup(app.handle());
      system_tray::setup(app, &config, search_shortcut)?;

      Ok(())
    })
    .build(context)
    .expect("Tauri Error.")
    .run(move |app, event| match event {
      tauri::RunEvent::Exit => {
        use tauri::Manager;
        // Local MCP servers must not outlive the app.
        mcp_stdio_for_exit.kill_all();
        tauri::async_runtime::block_on(app.state::<peer_sync::PeerSync>().quit());
      }
      tauri::RunEvent::WindowEvent {
        label,
        event: tauri::WindowEvent::Focused(true),
        ..
      } if label == "main" => {
        use tauri::Manager;
        app.state::<peer_sync::PeerSync>().retry_now();
      }
      // Quitting (Cmd+Q, the tray, a restart after an update) does not come
      // through here: it ends the event loop without closing windows.
      tauri::RunEvent::WindowEvent {
        label,
        event: tauri::WindowEvent::CloseRequested { api, .. },
        ..
      } if label == "main" => {
        use tauri::Manager;
        api.prevent_close();
        // The node starts once per process. If it stopped, a hidden app would
        // only come back broken, so let closing and opening start a fresh one.
        if app
          .state::<std::sync::Arc<EmbeddedNode>>()
          .stopped_because
          .get()
          .is_some()
        {
          app.exit(0);
        } else {
          hide_main_window(app);
        }
      }
      // The app was opened again from the Dock, Finder or Spotlight.
      #[cfg(target_os = "macos")]
      tauri::RunEvent::Reopen { .. } => show_main_window(app),
      _ => {}
    });
}
