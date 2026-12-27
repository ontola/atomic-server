//! Offline backup: the commands behind Settings > Backup folder. The work is
//! `atomic_lib::host::folder_backup`; see `planning/offline-drive-backup.md`.
//!
//! The webview never names a folder. A person picks one in a dialog that is
//! drawn here, so a script in the page cannot have the app write to, or read
//! from, a place of its choosing.

use crate::{vault_ipc, EmbeddedNode};
use atomic_lib::{
  host::folder_backup::{self, FolderContents, Restored, Status},
  identifiers::canonicalize_scheme,
  Db, Storelike,
};
use std::{
  collections::BTreeMap,
  path::{Path, PathBuf},
  sync::{Arc, Mutex},
};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

/// Sent to the webview when the answer of `folder_backup_status` changed.
const CHANGED: &str = "folder-backup-changed";

/// How far a backup or a restore is.
#[derive(Clone, serde::Serialize)]
pub(crate) struct Progress {
  restoring: bool,
  /// Name of the drive it is at; empty before the first.
  drive: String,
  done: usize,
  total: usize,
}

#[derive(Default)]
pub(crate) struct FolderBackup {
  progress: Mutex<Option<Progress>>,
  /// Picked to restore from.
  restore_from: Mutex<Option<PathBuf>>,
}

#[derive(serde::Serialize)]
pub(crate) struct StatusView {
  #[serde(flatten)]
  status: Status,
  progress: Option<Progress>,
}

/// The node's store, if it runs as `agent`. Right after switching accounts the
/// node can still be the previous one, whose folder and drives these are not.
fn store_as(app: &tauri::AppHandle, agent: &str) -> Result<Db, String> {
  let store = app.state::<Arc<EmbeddedNode>>().require_store()?;
  let own = store.get_default_agent().map_err(|e| e.to_string())?;
  if canonicalize_scheme(&own.subject.to_string()) != canonicalize_scheme(agent) {
    return Err("Atomic is still switching accounts. Try again in a moment.".into());
  }
  Ok(store)
}

/// Runs one backup or restore; `None` when another is still running.
async fn work<T: Send + 'static>(
  app: tauri::AppHandle,
  restoring: bool,
  run: impl FnOnce(folder_backup::OnProgress<'_>) -> Result<T, String> + Send + 'static,
) -> Result<Option<T>, String> {
  let show = move |app: &tauri::AppHandle, progress: Option<Progress>| {
    *app.state::<FolderBackup>().progress.lock().unwrap() = progress;
    let _ = app.emit(CHANGED, ());
  };
  {
    let state = app.state::<FolderBackup>();
    let mut progress = state.progress.lock().unwrap();
    if progress.is_some() {
      return Ok(None);
    }
    *progress = Some(Progress {
      restoring,
      drive: String::new(),
      done: 0,
      total: 0,
    });
  }
  let _ = app.emit(CHANGED, ());
  // Also after a panic, or nothing would run until the app restarts.
  let result = vault_ipc::on_worker_thread({
    let app = app.clone();
    move || {
      run(&|drive, done, total| {
        show(
          &app,
          Some(Progress {
            restoring,
            drive: drive.to_string(),
            done,
            total,
          }),
        )
      })
    }
  })
  .await;
  show(&app, None);
  result.map(Some)
}

/// The folder the person picks, or `None` when they cancel.
async fn pick(app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
  let (tx, rx) = tokio::sync::oneshot::channel();
  let mut dialog = app.dialog().file();
  if let Some(window) = app.get_webview_window("main") {
    dialog = dialog.set_parent(&window);
  }
  dialog.pick_folder(move |picked| {
    let _ = tx.send(picked);
  });
  match rx.await {
    Ok(Some(folder)) => folder.into_path().map(Some).map_err(|e| e.to_string()),
    _ => Ok(None),
  }
}

/// A backup in the app's own folder goes with the app, and one in the virtual
/// drive would back itself up.
fn refuse_own_folders(folder: &Path, own: &[PathBuf]) -> Result<(), String> {
  let real = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
  if own.iter().any(|own| real(folder).starts_with(real(own))) {
    return Err("Atomic keeps its own data in that folder. Choose another one.".into());
  }
  Ok(())
}

fn own_folders(app: &tauri::AppHandle) -> Result<Vec<PathBuf>, String> {
  let node = app.state::<Arc<EmbeddedNode>>();
  let mut own = Vec::new();
  own.extend(node.require_config_file()?.parent().map(Path::to_path_buf));
  own.extend(node.data_dir.get().cloned());
  #[cfg(unix)]
  own.extend(crate::vfs::mount_point());
  Ok(own)
}

async fn view(app: &tauri::AppHandle, store: &Db) -> Result<StatusView, String> {
  let status = folder_backup::status(store)
    .await
    .map_err(|e| e.to_string())?;
  let progress = app.state::<FolderBackup>().progress.lock().unwrap().clone();
  Ok(StatusView { status, progress })
}

#[tauri::command]
pub(crate) async fn folder_backup_status(
  agent: String,
  app: tauri::AppHandle,
) -> Result<StatusView, String> {
  view(&app, &store_as(&app, &agent)?).await
}

/// Let the person pick the folder to back up to. False when they cancel.
#[tauri::command]
pub(crate) async fn folder_backup_choose(
  agent: String,
  app: tauri::AppHandle,
) -> Result<bool, String> {
  let Some(folder) = pick(&app).await? else {
    return Ok(false);
  };
  refuse_own_folders(&folder, &own_folders(&app)?)?;
  // Only now: accounts can be switched while the dialog is open.
  let store = store_as(&app, &agent)?;
  folder_backup::set_folder(&store, Some(&folder)).map_err(|e| e.to_string())?;
  let _ = app.emit(CHANGED, ());
  Ok(true)
}

/// Stop backing up. What is in the folder stays.
#[tauri::command]
pub(crate) async fn folder_backup_stop(agent: String, app: tauri::AppHandle) -> Result<(), String> {
  folder_backup::set_folder(&store_as(&app, &agent)?, None).map_err(|e| e.to_string())?;
  let _ = app.emit(CHANGED, ());
  Ok(())
}

#[tauri::command]
pub(crate) async fn folder_backup_include(
  agent: String,
  drive: String,
  included: bool,
  app: tauri::AppHandle,
) -> Result<(), String> {
  let store = store_as(&app, &agent)?;
  folder_backup::set_included(&store, &drive, included).map_err(|e| e.to_string())?;
  let _ = app.emit(CHANGED, ());
  Ok(())
}

/// One pass. `hosts` is drive → the server it is hosted on (`https://…`), as
/// far as the app knows.
#[tauri::command]
pub(crate) async fn folder_backup_run(
  agent: String,
  hosts: BTreeMap<String, String>,
  app: tauri::AppHandle,
) -> Result<StatusView, String> {
  let store = store_as(&app, &agent)?;
  let ran = work(app.clone(), false, {
    let store = store.clone();
    move |on_progress| {
      vault_ipc::block_on(folder_backup::run(&store, &hosts, on_progress))?
        .map_err(|e| e.to_string())
    }
  })
  .await?;
  let mut view = view(&app, &store).await?;
  if let Some(state) = ran {
    view.status.state = state;
  }
  Ok(view)
}

/// Let the person pick a backup to restore. `None` when they cancel.
#[tauri::command]
pub(crate) async fn folder_backup_open(
  agent: String,
  app: tauri::AppHandle,
) -> Result<Option<FolderContents>, String> {
  let Some(folder) = pick(&app).await? else {
    return Ok(None);
  };
  let store = store_as(&app, &agent)?;
  let contents = {
    let folder = folder.clone();
    vault_ipc::on_worker_thread(move || {
      folder_backup::contents(&store, &folder).map_err(|e| e.to_string())
    })
    .await?
  };
  *app.state::<FolderBackup>().restore_from.lock().unwrap() = Some(folder);
  Ok(Some(contents))
}

/// Restore `drives` from the folder picked last.
#[tauri::command]
pub(crate) async fn folder_backup_restore(
  agent: String,
  drives: Vec<String>,
  app: tauri::AppHandle,
) -> Result<Vec<Restored>, String> {
  let store = store_as(&app, &agent)?;
  let folder = app
    .state::<FolderBackup>()
    .restore_from
    .lock()
    .unwrap()
    .clone()
    .ok_or("Choose the folder first.")?;
  work(app.clone(), true, move |on_progress| {
    vault_ipc::block_on(folder_backup::restore(
      &store,
      &folder,
      Some(&drives),
      on_progress,
    ))?
    .map_err(|e| e.to_string())
  })
  .await?
  .ok_or_else(|| "A backup is still running. Try again when it is done.".to_string())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn the_apps_own_folders_are_refused() {
    let home = std::env::temp_dir().join(format!("atomic-own-folders-{}", std::process::id()));
    let own = home.join("atomic");
    std::fs::create_dir_all(own.join("deeper")).unwrap();
    std::fs::create_dir_all(home.join("disk")).unwrap();
    let refused = |folder: &Path| refuse_own_folders(folder, &[own.clone()]).is_err();
    assert!(refused(&own));
    assert!(refused(&own.join("deeper")));
    assert!(refused(&home.join("disk/../atomic")));
    assert!(!refused(&home.join("disk")));
    assert!(!refused(&home));
    std::fs::remove_dir_all(home).unwrap();
  }
}
