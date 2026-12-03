//! Finds MCP servers the person already configured for other agents, so the
//! app's assistant can use them too (Settings, AI, MCP, "Import").
//!
//! Nothing here starts a process. Environment values are secrets and never
//! leave Rust: the picker gets `ImportCandidateView` (env names only, an opaque
//! id), and importing re-reads the files here and stores the chosen ones
//! through the native confirmation of `mcp_stdio.rs`.

use crate::mcp_store::{NewServer, StdioServer};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub struct ImportCandidate {
  /// Which tool's config it came from, e.g. "Claude Desktop".
  pub source: String,
  pub name: String,
  /// Empty for a server that is reached by `url`.
  pub command: String,
  pub args: Vec<String>,
  pub env: BTreeMap<String, String>,
  pub url: Option<String>,
}

/// What the picker may see: no environment values.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ImportCandidateView {
  /// Opaque to the page: only handed back to `mcp_import`.
  pub id: String,
  pub source: String,
  pub name: String,
  pub command: String,
  pub args: Vec<String>,
  pub env_names: Vec<String>,
  pub url: Option<String>,
}

impl ImportCandidate {
  pub fn id(&self) -> String {
    format!("{}:{}", self.source, self.name)
  }

  pub fn view(&self) -> ImportCandidateView {
    ImportCandidateView {
      id: self.id(),
      source: self.source.clone(),
      name: self.name.clone(),
      command: self.command.clone(),
      args: self.args.clone(),
      env_names: self.env.keys().cloned().collect(),
      url: self.url.clone(),
    }
  }
}

/// The chosen command servers as add requests, skipping ones already in the
/// list. URL servers carry no env and are imported by the page, not here.
pub fn select_new(
  candidates: &[ImportCandidate],
  ids: &[String],
  existing: &[StdioServer],
) -> Vec<NewServer> {
  candidates
    .iter()
    .filter(|c| ids.contains(&c.id()) && c.url.is_none() && !c.command.is_empty())
    .filter(|c| {
      !existing
        .iter()
        .any(|s| s.command == c.command && s.args == c.args)
    })
    .map(|c| NewServer {
      id: None,
      name: c.name.clone(),
      command: c.command.clone(),
      args: c.args.clone(),
      env: c.env.clone(),
    })
    .collect()
}

fn strings(value: Option<&serde_json::Value>) -> Vec<String> {
  value
    .and_then(|v| v.as_array())
    .map(|a| {
      a.iter()
        .filter_map(|x| x.as_str().map(str::to_string))
        .collect()
    })
    .unwrap_or_default()
}

fn json_env(value: Option<&serde_json::Value>) -> BTreeMap<String, String> {
  value
    .and_then(|v| v.as_object())
    .map(|o| {
      o.iter()
        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
        .collect()
    })
    .unwrap_or_default()
}

fn candidate(
  source: &str,
  name: &str,
  command: Option<&str>,
  args: Vec<String>,
  env: BTreeMap<String, String>,
  url: Option<&str>,
) -> Option<ImportCandidate> {
  let command = command.unwrap_or_default().trim().to_string();
  let url = url
    .map(str::trim)
    .filter(|u| !u.is_empty())
    .map(str::to_string);

  if command.is_empty() && url.is_none() {
    return None;
  }

  Some(ImportCandidate {
    source: source.to_string(),
    name: name.to_string(),
    command,
    args,
    env,
    url,
  })
}

/// The top-level `mcpServers` object of a Claude Desktop, Cursor or Claude
/// Code config. Anything unreadable gives an empty list.
pub fn parse_json_servers(source: &str, text: &str) -> Vec<ImportCandidate> {
  let Ok(root) = serde_json::from_str::<serde_json::Value>(text) else {
    return Vec::new();
  };
  let Some(servers) = root.get("mcpServers").and_then(|v| v.as_object()) else {
    return Vec::new();
  };

  servers
    .iter()
    .filter_map(|(name, def)| {
      candidate(
        source,
        name,
        def.get("command").and_then(|v| v.as_str()),
        strings(def.get("args")),
        json_env(def.get("env")),
        def.get("url").and_then(|v| v.as_str()),
      )
    })
    .collect()
}

/// The `[mcp_servers.<name>]` tables of Codex's `config.toml`.
pub fn parse_codex_servers(source: &str, text: &str) -> Vec<ImportCandidate> {
  let Ok(root) = text.parse::<toml::Table>() else {
    return Vec::new();
  };
  let Some(servers) = root.get("mcp_servers").and_then(|v| v.as_table()) else {
    return Vec::new();
  };

  servers
    .iter()
    .filter_map(|(name, def)| {
      let def = def.as_table()?;
      let args = def
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| {
          a.iter()
            .filter_map(|x| x.as_str().map(str::to_string))
            .collect()
        })
        .unwrap_or_default();
      let env = def
        .get("env")
        .and_then(|v| v.as_table())
        .map(|t| {
          t.iter()
            .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
            .collect()
        })
        .unwrap_or_default();

      candidate(
        source,
        name,
        def.get("command").and_then(|v| v.as_str()),
        args,
        env,
        def.get("url").and_then(|v| v.as_str()),
      )
    })
    .collect()
}

fn home() -> Option<PathBuf> {
  std::env::var_os("HOME")
    .or_else(|| std::env::var_os("USERPROFILE"))
    .map(PathBuf::from)
}

fn claude_desktop_config(home: &Path) -> PathBuf {
  if cfg!(target_os = "macos") {
    home.join("Library/Application Support/Claude/claude_desktop_config.json")
  } else if cfg!(windows) {
    std::env::var_os("APPDATA")
      .map(PathBuf::from)
      .unwrap_or_else(|| home.join("AppData/Roaming"))
      .join("Claude/claude_desktop_config.json")
  } else {
    std::env::var_os("XDG_CONFIG_HOME")
      .map(PathBuf::from)
      .unwrap_or_else(|| home.join(".config"))
      .join("Claude/claude_desktop_config.json")
  }
}

/// Every server found in the configs of other local agents. Missing files are
/// skipped without comment.
pub fn find_candidates() -> Vec<ImportCandidate> {
  let Some(home) = home() else {
    return Vec::new();
  };
  let json_sources = [
    ("Claude Desktop", claude_desktop_config(&home)),
    ("Cursor", home.join(".cursor/mcp.json")),
    ("Claude Code", home.join(".claude.json")),
  ];
  let mut found = Vec::new();

  for (source, path) in json_sources {
    if let Ok(text) = std::fs::read_to_string(path) {
      found.extend(parse_json_servers(source, &text));
    }
  }

  if let Ok(text) = std::fs::read_to_string(home.join(".codex/config.toml")) {
    found.extend(parse_codex_servers("Codex", &text));
  }

  found
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn reads_claude_desktop_style_json() {
    let found = parse_json_servers(
      "Claude Desktop",
      r#"{ "theme": "x", "mcpServers": {
        "fs": { "command": "npx", "args": ["-y", "@mcp/fs", "/tmp"], "env": { "TOKEN": "s3cret", "N": 1 } },
        "remote": { "url": "https://example.com/mcp" },
        "broken": { "args": ["x"] }
      } }"#,
    );

    assert_eq!(found.len(), 2);
    assert_eq!(found[0].name, "fs");
    assert_eq!(found[0].command, "npx");
    assert_eq!(found[0].args, ["-y", "@mcp/fs", "/tmp"]);
    assert_eq!(
      found[0].env.get("TOKEN").map(String::as_str),
      Some("s3cret")
    );
    assert_eq!(found[0].env.len(), 1);
    assert_eq!(found[1].url.as_deref(), Some("https://example.com/mcp"));
    assert_eq!(found[1].command, "");
  }

  #[test]
  fn ignores_json_without_servers_or_garbage() {
    assert!(parse_json_servers("x", r#"{ "projects": {} }"#).is_empty());
    assert!(parse_json_servers("x", "not json").is_empty());
  }

  #[test]
  fn reads_codex_toml() {
    let found = parse_codex_servers(
      "Codex",
      r#"
model = "gpt"

[mcp_servers.docs]
command = "uvx"
args = ["docs-mcp", "--flag"]

[mcp_servers.docs.env]
API_KEY = "k"

[mcp_servers.web]
url = "https://example.com/mcp"
"#,
    );

    assert_eq!(found.len(), 2);
    assert_eq!(found[0].name, "docs");
    assert_eq!(found[0].command, "uvx");
    assert_eq!(found[0].args, ["docs-mcp", "--flag"]);
    assert_eq!(found[0].env.get("API_KEY").map(String::as_str), Some("k"));
    assert_eq!(found[1].url.as_deref(), Some("https://example.com/mcp"));
  }

  #[test]
  fn the_view_has_env_names_but_no_values() {
    let found = parse_json_servers(
      "Cursor",
      r#"{ "mcpServers": { "fs": { "command": "npx", "env": { "TOKEN": "s3cret" } } } }"#,
    );
    let view = found[0].view();
    let json = serde_json::to_string(&view).unwrap();

    assert_eq!(view.id, "Cursor:fs");
    assert_eq!(view.env_names, ["TOKEN"]);
    assert!(!json.contains("s3cret"));
  }

  #[test]
  fn select_new_resolves_ids_in_rust_and_skips_known_and_url_servers() {
    let found = parse_json_servers(
      "Cursor",
      r#"{ "mcpServers": {
        "a": { "command": "npx", "args": ["a"], "env": { "K": "v" } },
        "b": { "command": "npx", "args": ["b"] },
        "c": { "url": "https://example.com/mcp" },
        "d": { "command": "uvx" }
      } }"#,
    );
    let known = StdioServer {
      id: "x".into(),
      name: "b".into(),
      command: "npx".into(),
      args: vec!["b".into()],
      env: Default::default(),
    };
    let ids: Vec<String> = ["Cursor:a", "Cursor:b", "Cursor:c", "Nope:d"]
      .iter()
      .map(|s| s.to_string())
      .collect();
    let picked = select_new(&found, &ids, &[known]);

    assert_eq!(picked.len(), 1);
    assert_eq!(picked[0].name, "a");
    assert_eq!(picked[0].env.get("K").map(String::as_str), Some("v"));
    assert!(picked[0].id.is_none());
  }

  #[test]
  fn ignores_invalid_toml() {
    assert!(parse_codex_servers("Codex", "[[[").is_empty());
  }
}
