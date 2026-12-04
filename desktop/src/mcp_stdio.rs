//! Runs the person's own local MCP servers (the `command` kind, as in Claude
//! Desktop's `mcpServers`) for the app's AI chat.
//!
//! A server is arbitrary command execution, so the webview is never trusted
//! with one. The list lives in Rust (`mcp_store.rs`); the webview can only
//! *ask* to add or change an entry, which the person confirms in a native
//! dialog showing the exact command, and *start* an entry that is already in
//! the list. `mcp_stdio_start` takes no command.
//!
//! Once started, this module only moves lines: each stdout line becomes an
//! `mcp-stdio-line` event, lines the page sends go to the child's stdin, and
//! the end is reported as `mcp-stdio-exit`. stderr goes to the app log tagged
//! with the server id.

use crate::mcp_store::{self, NewServer, StdioServer, StdioServerView};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[derive(Clone, Serialize)]
struct LineEvent {
  id: String,
  line: String,
}

#[derive(Clone, Serialize)]
struct ExitEvent {
  id: String,
  code: Option<i32>,
}

struct Entry {
  /// The list entry it was started from.
  server_id: String,
  child: Mutex<Child>,
  stdin: Mutex<Option<ChildStdin>>,
}

#[derive(Default)]
pub struct McpStdio {
  /// Running children by run token (chosen by the page, only a label).
  entries: Mutex<HashMap<String, Arc<Entry>>>,
  /// One read-confirm-write of the list at a time.
  store: Mutex<()>,
}

impl McpStdio {
  /// Called when the app quits: no server outlives it.
  pub fn kill_all(&self) {
    let entries: Vec<_> = self.entries.lock().unwrap().drain().collect();

    for (_, entry) in entries {
      let _ = entry.child.lock().unwrap().kill();
    }
  }

  fn stop(&self, run: &str) {
    if let Some(entry) = self.entries.lock().unwrap().remove(run) {
      entry.stdin.lock().unwrap().take();
      let _ = entry.child.lock().unwrap().kill();
    }
  }

  fn stop_server(&self, server_id: &str) {
    let runs: Vec<String> = self
      .entries
      .lock()
      .unwrap()
      .iter()
      .filter(|(_, e)| e.server_id == server_id)
      .map(|(run, _)| run.clone())
      .collect();

    for run in runs {
      self.stop(&run);
    }
  }
}

fn store_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
  Ok(
    app
      .path()
      .app_data_dir()
      .map_err(|e| e.to_string())?
      .join("mcp_servers.json"),
  )
}

/// Adds or changes entries after the person says yes in a native dialog. The
/// dialog is drawn by the app, not the page, so a script in the webview cannot
/// add a server silently. Nothing is stored on Cancel (empty list returned).
fn add_confirmed(
  app: &tauri::AppHandle,
  state: &McpStdio,
  requests: Vec<NewServer>,
) -> Result<Vec<StdioServerView>, String> {
  if requests.is_empty() {
    return Ok(Vec::new());
  }

  let _guard = state.store.lock().unwrap();
  let path = store_path(app)?;
  let mut servers = mcp_store::load(&path)?;
  let confirmed = app
    .dialog()
    .message(mcp_store::confirmation_text(&servers, &requests))
    .title("Run programs for the AI chat?")
    .kind(MessageDialogKind::Warning)
    .buttons(MessageDialogButtons::OkCancelCustom(
      "Allow".to_string(),
      "Cancel".to_string(),
    ))
    .blocking_show();

  if !confirmed {
    return Ok(Vec::new());
  }

  let mut added = Vec::new();

  for request in requests {
    let entry = mcp_store::apply(&mut servers, request)?;

    // A changed entry must not keep running its old command.
    state.stop_server(&entry.id);
    added.push(StdioServerView::from(&entry));
  }

  mcp_store::save(&path, &servers)?;

  Ok(added)
}

/// The text between our markers, so a login shell's banner or prompt noise
/// around the answer does not end up in PATH.
fn extract_path(output: &str) -> Option<String> {
  let start = output.find("__ATOMIC_PATH__")? + "__ATOMIC_PATH__".len();
  let end = output[start..].find("__END__")? + start;
  let path = output[start..end].trim();

  (!path.is_empty()).then(|| path.to_string())
}

/// A GUI app starts with a minimal PATH, so `npx` and `uvx` would not be
/// found. Ask the person's login shell once; give up after a few seconds.
#[cfg(unix)]
fn login_shell_path() -> Option<String> {
  let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
  let mut child = Command::new(shell)
    .args(["-ilc", "printf '__ATOMIC_PATH__%s__END__' \"$PATH\""])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .spawn()
    .ok()?;
  let mut stdout = child.stdout.take()?;
  let (tx, rx) = std::sync::mpsc::channel();

  std::thread::spawn(move || {
    let mut text = String::new();
    let _ = std::io::Read::read_to_string(&mut stdout, &mut text);
    let _ = tx.send(text);
  });

  match rx.recv_timeout(std::time::Duration::from_secs(5)) {
    Ok(text) => {
      let _ = child.wait();
      extract_path(&text)
    }
    Err(_) => {
      let _ = child.kill();
      let _ = child.wait();
      None
    }
  }
}

#[cfg(not(unix))]
fn login_shell_path() -> Option<String> {
  None
}

fn spawn_path() -> Option<std::ffi::OsString> {
  static PATH: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
  let login = PATH.get_or_init(login_shell_path).clone()?;
  let mut paths: Vec<_> = std::env::split_paths(&login).collect();

  if let Some(current) = std::env::var_os("PATH") {
    paths.extend(std::env::split_paths(&current));
  }

  std::env::join_paths(paths).ok()
}

fn build_command(command: &str, args: &[String], env: &HashMap<String, String>) -> Command {
  // `npx` is `npx.cmd` on Windows, which Command only finds via the shell.
  #[cfg(windows)]
  let mut cmd = {
    use std::os::windows::process::CommandExt;
    let mut c = Command::new("cmd");
    c.args(["/C", command])
      .args(args)
      .creation_flags(0x0800_0000);
    c
  };
  #[cfg(not(windows))]
  let mut cmd = {
    let mut c = Command::new(command);
    c.args(args);
    c
  };

  if let Some(path) = spawn_path() {
    cmd.env("PATH", path);
  }

  cmd.envs(env);
  cmd
}

#[tauri::command]
pub async fn mcp_stdio_list(
  app: tauri::AppHandle,
  state: tauri::State<'_, Arc<McpStdio>>,
) -> Result<Vec<StdioServerView>, String> {
  let _guard = state.store.lock().unwrap();

  Ok(
    mcp_store::load(&store_path(&app)?)?
      .iter()
      .map(StdioServerView::from)
      .collect(),
  )
}

/// Asks the person to add (or, with an existing `id`, change) one server.
/// Returns `None` when they decline.
#[tauri::command]
pub async fn mcp_stdio_add(
  app: tauri::AppHandle,
  state: tauri::State<'_, Arc<McpStdio>>,
  id: Option<String>,
  name: String,
  command: String,
  args: Vec<String>,
  env: HashMap<String, String>,
) -> Result<Option<StdioServerView>, String> {
  let state = state.inner().clone();
  let request = NewServer {
    id,
    name,
    command,
    args,
    env: env.into_iter().collect(),
  };

  tauri::async_runtime::spawn_blocking(move || {
    add_confirmed(&app, &state, vec![request]).map(|mut added| added.pop())
  })
  .await
  .map_err(|e| e.to_string())?
}

/// One confirmation for a whole batch (the import picker). Empty on decline.
#[tauri::command]
pub async fn mcp_stdio_add_many(
  app: tauri::AppHandle,
  state: tauri::State<'_, Arc<McpStdio>>,
  servers: Vec<NewServer>,
) -> Result<Vec<StdioServerView>, String> {
  let state = state.inner().clone();

  tauri::async_runtime::spawn_blocking(move || add_confirmed(&app, &state, servers))
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mcp_stdio_remove(
  app: tauri::AppHandle,
  state: tauri::State<'_, Arc<McpStdio>>,
  id: String,
) -> Result<(), String> {
  let _guard = state.store.lock().unwrap();
  let path = store_path(&app)?;
  let mut servers = mcp_store::load(&path)?;

  servers.retain(|s| s.id != id);
  mcp_store::save(&path, &servers)?;
  state.stop_server(&id);

  Ok(())
}

/// Starts an entry that is already in the list. `run` is only a label the page
/// uses to tell this process's events from an older one's; there is no way to
/// pass a command, arguments or environment here.
#[tauri::command]
pub async fn mcp_stdio_start(
  app: tauri::AppHandle,
  state: tauri::State<'_, Arc<McpStdio>>,
  id: String,
  run: String,
) -> Result<(), String> {
  let state = state.inner().clone();

  tauri::async_runtime::spawn_blocking(move || {
    let server: StdioServer = {
      let _guard = state.store.lock().unwrap();

      mcp_store::load(&store_path(&app)?)?
        .into_iter()
        .find(|s| s.id == id)
        .ok_or("That MCP server is not in your list")?
    };

    state.stop(&run);

    let env: HashMap<String, String> = server.env.clone().into_iter().collect();
    let mut child = build_command(server.command.trim(), &server.args, &env)
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped())
      .spawn()
      .map_err(|e| format!("Could not start `{}`: {e}", server.command))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or("No stdout")?;
    let stderr = child.stderr.take().ok_or("No stderr")?;
    let entry = Arc::new(Entry {
      server_id: id.clone(),
      child: Mutex::new(child),
      stdin: Mutex::new(stdin),
    });

    state
      .entries
      .lock()
      .unwrap()
      .insert(run.clone(), entry.clone());

    std::thread::spawn(move || {
      for line in BufReader::new(stderr).lines().map_while(Result::ok) {
        eprintln!("[mcp:{id}] {line}");
      }
    });

    std::thread::spawn(move || {
      for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        let _ = app.emit(
          "mcp-stdio-line",
          LineEvent {
            id: run.clone(),
            line,
          },
        );
      }

      // stdout closed: the process is ending. Collect it, but never hold the
      // lock while waiting, `stop` needs it to kill.
      let mut code = None;

      for _ in 0..40 {
        match entry.child.lock().unwrap().try_wait() {
          Ok(Some(status)) => {
            code = status.code();
            break;
          }
          Ok(None) => {}
          Err(_) => break,
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
      }

      let _ = entry.child.lock().unwrap().kill();
      let mut entries = state.entries.lock().unwrap();

      if entries.get(&run).is_some_and(|e| Arc::ptr_eq(e, &entry)) {
        entries.remove(&run);
      }
      drop(entries);
      let _ = app.emit("mcp-stdio-exit", ExitEvent { id: run, code });
    });

    Ok(())
  })
  .await
  .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn mcp_stdio_send(
  state: tauri::State<'_, Arc<McpStdio>>,
  run: String,
  line: String,
) -> Result<(), String> {
  let entry = state
    .entries
    .lock()
    .unwrap()
    .get(&run)
    .cloned()
    .ok_or("That MCP server is not running")?;
  let mut stdin = entry.stdin.lock().unwrap();
  let stdin = stdin.as_mut().ok_or("That MCP server is not running")?;

  stdin
    .write_all(line.as_bytes())
    .and_then(|_| stdin.write_all(b"\n"))
    .and_then(|_| stdin.flush())
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn mcp_stdio_stop(state: tauri::State<'_, Arc<McpStdio>>, run: String) {
  state.stop(&run);
}

/// Servers found in other agents' configs, without their environment values.
#[tauri::command]
pub fn mcp_import_candidates() -> Vec<crate::mcp_import::ImportCandidateView> {
  crate::mcp_import::find_candidates()
    .iter()
    .map(|c| c.view())
    .collect()
}

/// Imports the chosen command servers. The configs are read again here and the
/// page never sees or sends a command or env value for them; one native dialog
/// lists every command, like `mcp_stdio_add_many`.
#[tauri::command]
pub async fn mcp_import(
  app: tauri::AppHandle,
  state: tauri::State<'_, Arc<McpStdio>>,
  candidate_ids: Vec<String>,
) -> Result<Vec<StdioServerView>, String> {
  let state = state.inner().clone();

  tauri::async_runtime::spawn_blocking(move || {
    let existing = {
      let _guard = state.store.lock().unwrap();

      mcp_store::load(&store_path(&app)?)?
    };
    let requests = crate::mcp_import::select_new(
      &crate::mcp_import::find_candidates(),
      &candidate_ids,
      &existing,
    );

    add_confirmed(&app, &state, requests)
  })
  .await
  .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn extracts_path_between_markers() {
    assert_eq!(
      extract_path("Last login: x\n__ATOMIC_PATH__/a/bin:/b/bin__END__\nbye"),
      Some("/a/bin:/b/bin".into())
    );
    assert_eq!(extract_path("no markers"), None);
    assert_eq!(extract_path("__ATOMIC_PATH____END__"), None);
  }
}
