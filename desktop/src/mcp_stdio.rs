//! Runs the person's own local MCP servers (the `command` kind, as in Claude
//! Desktop's `mcpServers`) for the app's AI chat.
//!
//! The webview speaks MCP; this module only moves lines. It spawns the child,
//! forwards each stdout line as an `mcp-stdio-line` event, writes lines the
//! page sends to the child's stdin, and reports the end as `mcp-stdio-exit`.
//! stderr goes to the app log, tagged with the server id.
//!
//! A server is arbitrary command execution, so it is only ever started from
//! the Settings screen by the person (the page code in `McpServersRuntime`
//! reads the saved list; drive content, deep links and AI tool calls never
//! create entries).

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::Emitter;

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
  child: Mutex<Child>,
  stdin: Mutex<Option<ChildStdin>>,
}

#[derive(Default)]
pub struct McpStdio {
  entries: Mutex<HashMap<String, Arc<Entry>>>,
}

impl McpStdio {
  /// Called when the app quits: no server outlives it.
  pub fn kill_all(&self) {
    let entries: Vec<_> = self.entries.lock().unwrap().drain().collect();

    for (_, entry) in entries {
      let _ = entry.child.lock().unwrap().kill();
    }
  }

  fn stop(&self, id: &str) {
    if let Some(entry) = self.entries.lock().unwrap().remove(id) {
      entry.stdin.lock().unwrap().take();
      let _ = entry.child.lock().unwrap().kill();
    }
  }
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
pub async fn mcp_stdio_start(
  app: tauri::AppHandle,
  state: tauri::State<'_, Arc<McpStdio>>,
  id: String,
  command: String,
  args: Vec<String>,
  env: HashMap<String, String>,
) -> Result<(), String> {
  if command.trim().is_empty() {
    return Err("No command given".into());
  }

  let state = state.inner().clone();

  tauri::async_runtime::spawn_blocking(move || {
    state.stop(&id);

    let mut child = build_command(command.trim(), &args, &env)
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped())
      .spawn()
      .map_err(|e| format!("Could not start `{command}`: {e}"))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or("No stdout")?;
    let stderr = child.stderr.take().ok_or("No stderr")?;
    let entry = Arc::new(Entry {
      child: Mutex::new(child),
      stdin: Mutex::new(stdin),
    });

    state
      .entries
      .lock()
      .unwrap()
      .insert(id.clone(), entry.clone());

    let err_id = id.clone();
    std::thread::spawn(move || {
      for line in BufReader::new(stderr).lines().map_while(Result::ok) {
        eprintln!("[mcp:{err_id}] {line}");
      }
    });

    std::thread::spawn(move || {
      for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        let _ = app.emit(
          "mcp-stdio-line",
          LineEvent {
            id: id.clone(),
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

      if entries.get(&id).is_some_and(|e| Arc::ptr_eq(e, &entry)) {
        entries.remove(&id);
      }
      drop(entries);
      let _ = app.emit("mcp-stdio-exit", ExitEvent { id, code });
    });

    Ok(())
  })
  .await
  .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn mcp_stdio_send(
  state: tauri::State<'_, Arc<McpStdio>>,
  id: String,
  line: String,
) -> Result<(), String> {
  let entry = state
    .entries
    .lock()
    .unwrap()
    .get(&id)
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
pub fn mcp_stdio_stop(state: tauri::State<'_, Arc<McpStdio>>, id: String) {
  state.stop(&id);
}

#[tauri::command]
pub fn mcp_import_candidates() -> Vec<crate::mcp_import::ImportCandidate> {
  crate::mcp_import::find_candidates()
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
