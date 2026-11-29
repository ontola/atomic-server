//! Finds MCP servers the person already configured for other agents, so the
//! app's assistant can use them too (Settings, AI, MCP, "Import").
//!
//! Read-only and pure apart from reading the files: nothing here starts a
//! process. Environment values travel to the UI because importing needs them,
//! but the picker only shows their names.

use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Serialize)]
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
  fn ignores_invalid_toml() {
    assert!(parse_codex_servers("Codex", "[[[").is_empty());
  }
}
