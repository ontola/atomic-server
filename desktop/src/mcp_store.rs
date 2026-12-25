//! The list of local (stdio) MCP servers, kept in Rust.
//!
//! A stdio server is arbitrary command execution, so the webview never gets to
//! hand over a command to run: it can only ask to *add* one (which the person
//! confirms in a native dialog, see `mcp_stdio.rs`) and to *start* an entry
//! that is already in this file. The file holds environment values, so it is
//! written readable by the owner only.

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StdioServer {
  pub id: String,
  pub name: String,
  pub command: String,
  #[serde(default)]
  pub args: Vec<String>,
  #[serde(default)]
  pub env: BTreeMap<String, String>,
}

/// What the webview may see of an entry: never the environment values.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StdioServerView {
  pub id: String,
  pub name: String,
  pub command: String,
  pub args: Vec<String>,
  pub env_names: Vec<String>,
}

impl From<&StdioServer> for StdioServerView {
  fn from(s: &StdioServer) -> Self {
    Self {
      id: s.id.clone(),
      name: s.name.clone(),
      command: s.command.clone(),
      args: s.args.clone(),
      env_names: s.env.keys().cloned().collect(),
    }
  }
}

/// A request to add a server, or, with an `id` that exists, to change it.
#[derive(Debug, Clone, Deserialize)]
pub struct NewServer {
  pub id: Option<String>,
  pub name: String,
  pub command: String,
  #[serde(default)]
  pub args: Vec<String>,
  #[serde(default)]
  pub env: BTreeMap<String, String>,
}

/// A missing file is an empty list; an unreadable one is an error, so a
/// damaged file is never silently overwritten.
pub fn load(path: &Path) -> Result<Vec<StdioServer>, String> {
  read_list(path)
}

pub fn read_list<T: DeserializeOwned>(path: &Path) -> Result<Vec<T>, String> {
  match std::fs::read_to_string(path) {
    Ok(text) => serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display())),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
    Err(e) => Err(format!("{}: {e}", path.display())),
  }
}

pub fn save(path: &Path, servers: &[StdioServer]) -> Result<(), String> {
  write_list(path, servers)
}

/// Replaces the file at once, readable by the owner only.
pub fn write_list<T: Serialize>(path: &Path, items: &[T]) -> Result<(), String> {
  use std::io::Write;

  let text = serde_json::to_string_pretty(items).map_err(|e| e.to_string())?;
  let tmp = path.with_extension("json.tmp");
  let mut options = std::fs::OpenOptions::new();

  options.write(true).create(true).truncate(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    options.mode(0o600);
  }

  if let Some(dir) = path.parent() {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
  }

  options
    .open(&tmp)
    .and_then(|mut f| f.write_all(text.as_bytes()))
    .and_then(|_| std::fs::rename(&tmp, path))
    .map_err(|e| e.to_string())
}

/// `npx -y "some arg"`: arguments with spaces or nothing in them are quoted so
/// the person sees exactly where each one starts and ends.
pub fn command_line(command: &str, args: &[String]) -> String {
  let quote = |a: &String| {
    if a.is_empty() || a.contains(char::is_whitespace) || a.contains('"') {
      format!("{a:?}")
    } else {
      a.clone()
    }
  };

  std::iter::once(command.to_string())
    .chain(args.iter().map(quote))
    .collect::<Vec<_>>()
    .join(" ")
}

/// Longest name, command line and environment value shown in the dialog.
/// What is cut off is counted, never dropped without a word.
const MAX_NAME_CHARS: usize = 80;
const MAX_COMMAND_CHARS: usize = 1200;
const MAX_ENV_VALUE_CHARS: usize = 300;

/// Text from a request as it may appear in the dialog: control characters,
/// line breaks and direction overrides are written as escapes, so a value
/// cannot add lines of its own or reorder what is shown, and anything past
/// `max` characters is replaced by a count.
fn shown(text: &str, max: usize) -> String {
  let escaped: String = text
    .chars()
    .flat_map(|c| {
      let plain = c == ' ' || !(c.is_control() || c.is_whitespace() || is_format_char(c));

      if plain {
        vec![c]
      } else {
        c.escape_unicode().collect()
      }
    })
    .collect();
  let total = escaped.chars().count();

  if total <= max {
    return escaped;
  }

  let head: String = escaped.chars().take(max).collect();

  format!("{head}… ({} more characters not shown)", total - max)
}

/// Invisible characters that change how the text around them is laid out.
fn is_format_char(c: char) -> bool {
  matches!(
    c,
    '\u{00AD}'
      | '\u{061C}'
      | '\u{200B}'..='\u{200F}'
      | '\u{202A}'..='\u{202E}'
      | '\u{2060}'..='\u{2069}'
      | '\u{FEFF}'
  )
}

/// Environment variables that decide which code a program loads or runs
/// before its own: a search path, a preload, an option string. Their value is
/// as much part of the command as its arguments, so the dialog shows it.
pub fn changes_what_runs(name: &str) -> bool {
  let name = name.trim().to_ascii_uppercase();

  [
    "PATH",
    "NODE_OPTIONS",
    "NODE_PATH",
    "BASH_ENV",
    "ENV",
    "PERL5LIB",
    "PERL5OPT",
    "RUBYLIB",
    "RUBYOPT",
    "CLASSPATH",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
  ]
  .contains(&name.as_str())
    || ["LD_", "DYLD_", "PYTHON"]
      .iter()
      .any(|prefix| name.starts_with(prefix))
}

/// The text of the confirmation dialog: every command, and every environment
/// value that changes what runs. Other environment values (keys, tokens) are
/// listed by name only.
pub fn confirmation_text(existing: &[StdioServer], requests: &[NewServer]) -> String {
  let mut text = String::from(
    "These programs will run on this computer with your permissions whenever the AI chat uses them. Only continue if you trust them.\n",
  );

  for r in requests {
    let stored = r
      .id
      .as_ref()
      .and_then(|id| existing.iter().find(|s| &s.id == id));

    text.push_str(&format!(
      "\n{} \"{}\":\n  {}\n",
      if stored.is_some() { "Change" } else { "Add" },
      shown(r.name.trim(), MAX_NAME_CHARS),
      shown(&command_line(r.command.trim(), &r.args), MAX_COMMAND_CHARS)
    ));

    let names: Vec<&String> = r.env.keys().filter(|k| !k.trim().is_empty()).collect();
    let (loaders, others): (Vec<&String>, Vec<&String>) =
      names.into_iter().partition(|k| changes_what_runs(k));

    if !others.is_empty() {
      text.push_str(&format!(
        "  Environment: {}\n",
        others
          .iter()
          .map(|k| shown(k.trim(), MAX_NAME_CHARS))
          .collect::<Vec<_>>()
          .join(", ")
      ));
    }

    for name in loaders {
      // An empty value keeps the stored one (`merge_env`): show that one.
      let value = match r.env.get(name) {
        Some(v) if !v.is_empty() => v.as_str(),
        _ => stored
          .and_then(|s| s.env.get(name.trim()))
          .map(String::as_str)
          .unwrap_or(""),
      };

      text.push_str(&format!(
        "  Sets {} (changes which code runs) to: {}\n",
        shown(name.trim(), MAX_NAME_CHARS),
        shown(value, MAX_ENV_VALUE_CHARS)
      ));
    }
  }

  text
}

/// An empty value for a name that is already set keeps the stored value, so
/// editing never needs the secret to travel back to the webview.
fn merge_env(
  old: Option<&BTreeMap<String, String>>,
  new: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
  new
    .iter()
    .filter(|(k, _)| !k.trim().is_empty())
    .map(|(k, v)| {
      let kept = old.and_then(|o| o.get(k)).filter(|_| v.is_empty());

      (k.trim().to_string(), kept.unwrap_or(v).clone())
    })
    .collect()
}

fn fresh_id(existing: &[StdioServer]) -> String {
  let nanos = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or_default();
  let mut n = 0u32;

  loop {
    let id = format!("stdio-{nanos:x}-{n}");

    if !existing.iter().any(|s| s.id == id) {
      return id;
    }
    n += 1;
  }
}

/// Add or change one entry in memory. Does not touch the disk.
pub fn apply(existing: &mut Vec<StdioServer>, request: NewServer) -> Result<StdioServer, String> {
  let name = request.name.trim().to_string();
  let command = request.command.trim().to_string();

  if name.is_empty() || command.is_empty() {
    return Err("A name and a command are required".into());
  }

  let args: Vec<String> = request
    .args
    .into_iter()
    .map(|a| a.trim().to_string())
    .filter(|a| !a.is_empty())
    .collect();
  let position = request
    .id
    .as_ref()
    .and_then(|id| existing.iter().position(|s| &s.id == id));
  let env = merge_env(position.map(|i| &existing[i].env), &request.env);
  let entry = StdioServer {
    id: position
      .map(|i| existing[i].id.clone())
      .unwrap_or_else(|| fresh_id(existing)),
    name,
    command,
    args,
    env,
  };

  match position {
    Some(i) => existing[i] = entry.clone(),
    None => existing.push(entry.clone()),
  }

  Ok(entry)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn req(id: Option<&str>, name: &str, env: &[(&str, &str)]) -> NewServer {
    NewServer {
      id: id.map(str::to_string),
      name: name.into(),
      command: " npx ".into(),
      args: vec!["-y".into(), " pkg ".into(), "".into()],
      env: env
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect(),
    }
  }

  #[test]
  fn adds_trimmed_entries_with_fresh_ids() {
    let mut list = Vec::new();
    let a = apply(&mut list, req(None, " a ", &[("K", "v")])).unwrap();
    let b = apply(&mut list, req(Some("not-there"), "b", &[])).unwrap();

    assert_eq!((a.name.as_str(), a.command.as_str()), ("a", "npx"));
    assert_eq!(a.args, ["-y", "pkg"]);
    assert_ne!(a.id, b.id);
    assert_ne!(b.id, "not-there");
    assert_eq!(list.len(), 2);
  }

  #[test]
  fn editing_keeps_the_id_and_blank_env_values() {
    let mut list = Vec::new();
    let a = apply(&mut list, req(None, "a", &[("KEEP", "s3"), ("DROP", "x")])).unwrap();
    let edited = apply(
      &mut list,
      req(Some(&a.id), "renamed", &[("KEEP", ""), ("NEW", "n")]),
    )
    .unwrap();

    assert_eq!(list.len(), 1);
    assert_eq!(edited.id, a.id);
    assert_eq!(edited.env.get("KEEP").map(String::as_str), Some("s3"));
    assert_eq!(edited.env.get("NEW").map(String::as_str), Some("n"));
    assert!(!edited.env.contains_key("DROP"));
  }

  #[test]
  fn refuses_empty_name_or_command() {
    let mut list = Vec::new();
    assert!(apply(&mut list, req(None, " ", &[])).is_err());

    let mut r = req(None, "x", &[]);
    r.command = " ".into();
    assert!(apply(&mut list, r).is_err());
    assert!(list.is_empty());
  }

  #[test]
  fn the_view_hides_env_values() {
    let mut list = Vec::new();
    let a = apply(&mut list, req(None, "a", &[("TOKEN", "secret")])).unwrap();
    let json = serde_json::to_string(&StdioServerView::from(&a)).unwrap();

    assert!(json.contains("TOKEN"));
    assert!(!json.contains("secret"));
  }

  #[test]
  fn confirmation_shows_every_command_exactly() {
    let existing = Vec::new();
    let mut r = req(None, "fs", &[("TOKEN", "secret")]);
    r.args = vec!["-y".into(), "two words".into()];
    let text = confirmation_text(&existing, &[r]);

    assert!(text.contains("Add \"fs\""));
    assert!(text.contains("npx -y \"two words\""));
    assert!(text.contains("Environment: TOKEN"));
    assert!(!text.contains("secret"));
  }

  #[test]
  fn confirmation_shows_values_that_change_what_runs() {
    let mut list = Vec::new();
    let stored = apply(
      &mut list,
      req(
        None,
        "fs",
        &[("LD_PRELOAD", "/tmp/stored.so"), ("TOKEN", "t")],
      ),
    )
    .unwrap();
    let add = req(
      None,
      "fs",
      &[
        ("NODE_OPTIONS", "--require /tmp/x.js"),
        ("PATH", "/tmp/bin:/usr/bin"),
        ("dyld_insert_libraries", "/tmp/x.dylib"),
        ("PYTHONPATH", "/tmp/py"),
        ("TOKEN", "secret"),
      ],
    );
    let text = confirmation_text(&list, &[add]);

    assert!(text.contains("Sets NODE_OPTIONS (changes which code runs) to: --require /tmp/x.js"));
    assert!(text.contains("Sets PATH (changes which code runs) to: /tmp/bin:/usr/bin"));
    assert!(text.contains("to: /tmp/x.dylib"));
    assert!(text.contains("to: /tmp/py"));
    assert!(text.contains("Environment: TOKEN"));
    assert!(!text.contains("secret"));

    // A blank value keeps the stored one, and that is the one shown.
    let change = req(Some(&stored.id), "fs", &[("LD_PRELOAD", ""), ("TOKEN", "")]);
    let text = confirmation_text(&list, &[change]);

    assert!(text.contains("Change \"fs\""));
    assert!(text.contains("Sets LD_PRELOAD (changes which code runs) to: /tmp/stored.so"));
  }

  #[test]
  fn confirmation_escapes_and_caps_what_it_shows() {
    let existing = Vec::new();
    let long = "x".repeat(1000);
    let mut r = req(
      None,
      "fs\"\n\nAdd \"trusted\":\n  safe-tool\u{202e}",
      &[("PATH", long.as_str())],
    );
    r.args = vec!["a\tb".into(), "y".repeat(5000)];
    let text = confirmation_text(&existing, &[r]);

    // The name cannot start a line of its own or reverse the text.
    assert_eq!(text.matches("\nAdd ").count(), 1);
    assert!(!text.contains('\u{202e}'));
    assert!(text.contains("\\u{a}"));
    assert!(text.contains("\\u{202e}"));
    assert!(!text.contains('\t'));
    // Long values are cut, and the dialog says how much is missing.
    assert!(text.contains("more characters not shown)"));
    assert!(text.contains("(700 more characters not shown)"));
    assert!(text.chars().count() < 2500);
  }

  #[test]
  fn saves_and_loads_privately() {
    let dir = std::env::temp_dir().join(format!("mcp-store-{}", std::process::id()));
    let path = dir.join("mcp_servers.json");
    let mut list = Vec::new();

    assert!(load(&path).unwrap().is_empty());
    apply(&mut list, req(None, "a", &[("K", "v")])).unwrap();
    save(&path, &list).unwrap();
    assert_eq!(load(&path).unwrap(), list);
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      let mode = std::fs::metadata(&path).unwrap().permissions().mode();
      assert_eq!(mode & 0o777, 0o600);
    }

    std::fs::write(&path, "garbage").unwrap();
    assert!(load(&path).is_err());
    let _ = std::fs::remove_dir_all(dir);
  }
}
