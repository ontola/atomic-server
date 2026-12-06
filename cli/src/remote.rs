//! What the shell-oriented commands (`ls`, `cat`, `query`, `call`, `log`,
//! `revert`) share: the configured server and agent, signed HTTP requests, and
//! error messages that say what to do next.
//!
//! Unlike [crate::Context::read_config] this never prompts, so the commands
//! work in a pipe or a script.

use atomic_lib::{agents::Agent, errors::AtomicResult, urls, Storelike};
use serde_json::Value;

use crate::Context;

pub struct Remote {
    /// The server from the config, without a trailing slash.
    pub server: String,
    pub agent: Agent,
    /// The drive from the config, used when a command gets no `--drive`.
    pub drive: Option<String>,
    http: reqwest::Client,
}

/// Reads the config and points the store at its server and agent.
pub fn connect(context: &Context) -> AtomicResult<Remote> {
    let path = atomic_lib::config::default_config_file_path()?;
    let config = atomic_lib::config::read_config(Some(&path)).map_err(|_| {
        format!(
            "No config at {}. Connect this machine first: atomic-cli connect --server <url>",
            path.display()
        )
    })?;
    let server = config
        .client
        .as_ref()
        .map(|c| c.server_url.trim_end_matches('/').to_string())
        .ok_or_else(|| {
            format!(
                "The config at {} names no server. Add [client] server_url, or run: atomic-cli connect --server <url>",
                path.display()
            )
        })?;
    let agent = Agent::from_secret(&config.shared.agent_secret).map_err(|e| {
        format!(
            "The agent secret in {} is not valid ({e}). Run: atomic-cli connect --server {server}",
            path.display()
        )
    })?;
    context.store.set_default_agent(agent.clone());
    context.store.set_base_url(&server);

    atomic_lib::client::install_default_crypto_provider();
    #[allow(clippy::disallowed_methods)] // the server the person configured, not a URL from data
    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Could not set up HTTP: {e}"))?;

    Ok(Remote {
        server,
        agent,
        drive: config.shared.initial_drive,
        http,
    })
}

impl Remote {
    /// The drive to work in: the one given, else the configured one.
    pub fn drive(&self, given: Option<String>) -> AtomicResult<String> {
        given.or_else(|| self.drive.clone()).ok_or_else(|| {
            "No drive given and none in the config. Pass --drive <subject>; the drives you can read are listed by: atomic-cli query --class drive --drive <any drive>"
                .into()
        })
    }

    /// The URL to fetch a subject at: a `did:ad:` goes through the server.
    pub fn url_for(&self, subject: &str) -> String {
        if atomic_lib::identifiers::is_atomic_identifier(subject) {
            format!("{}/{}", self.server, subject)
        } else {
            subject.to_string()
        }
    }

    /// Only our own server gets a signature; an external URL is fetched
    /// anonymously.
    fn signs(&self, url: &str) -> bool {
        url == self.server || url.starts_with(&format!("{}/", self.server))
    }

    /// GET a URL as JSON(-AD), signed with the CLI's agent.
    pub async fn get(&self, url: &str, what: &str) -> AtomicResult<Value> {
        let mut request = self
            .http
            .get(url)
            .header("Accept", atomic_lib::parse::JSON_AD_MIME);
        if self.signs(url) {
            for (key, value) in atomic_lib::client::get_authentication_headers(url, &self.agent)? {
                request = request.header(key, value);
            }
        }
        let response = request.send().await.map_err(|e| self.unreachable(e))?;
        self.read(response, what, "read").await
    }

    /// GET a resource by subject.
    pub async fn get_resource_json(&self, subject: &str) -> AtomicResult<Value> {
        self.get(&self.url_for(subject), subject).await
    }

    /// POST a JSON body to a path on the server, version 2 signed (method and
    /// body are covered too).
    pub async fn post(&self, path: &str, body: &[u8], what: &str) -> AtomicResult<Value> {
        let url = format!("{}{}", self.server, path);
        let mut request = self
            .http
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .body(body.to_vec());
        for (key, value) in
            atomic_lib::client::get_authentication_headers_v2("POST", &url, body, &self.agent)?
        {
            request = request.header(key, value);
        }
        let response = request.send().await.map_err(|e| self.unreachable(e))?;
        self.read(response, what, "use").await
    }

    /// Posts a signed commit, as the lib does, with a readable error.
    pub async fn post_commit(
        &self,
        commit: &atomic_lib::Commit,
        store: &impl Storelike,
        subject: &str,
    ) -> AtomicResult<()> {
        let json = atomic_lib::client::commit_to_wire_json(commit, store).await?;
        let response = self
            .http
            .post(format!("{}/commit", self.server))
            .header("Content-Type", "application/json")
            .body(json)
            .send()
            .await
            .map_err(|e| self.unreachable(e))?;
        self.read(response, subject, "write").await.map(|_| ())
    }

    fn unreachable(&self, e: reqwest::Error) -> atomic_lib::errors::AtomicError {
        format!(
            "Could not reach {} ({e}). Is the server running? The server is set in {}",
            self.server,
            atomic_lib::config::default_config_file_path()
                .map(|p| p.display().to_string())
                .unwrap_or_default()
        )
        .into()
    }

    /// The body as JSON, or an error that names `what` and the agent.
    async fn read(
        &self,
        response: reqwest::Response,
        what: &str,
        verb: &str,
    ) -> AtomicResult<Value> {
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| format!("Could not read the answer about {what}: {e}"))?;
        let body: Value = serde_json::from_str(&text).unwrap_or(Value::String(text));
        if (200..300).contains(&status) {
            return Ok(body);
        }
        let reason = server_reason(&body);
        Err(match status {
            401 | 403 => format!(
                "Agent {} may not {verb} {what} ({status}: {reason}).\nAsk the owner to share it with this agent, or check the agent with: atomic-cli agent",
                self.agent.subject
            ),
            404 | 410 => format!(
                "{what} was not found on {} ({reason}).{}",
                self.server,
                if verb == "read" {
                    " See what is there with: atomic-cli ls"
                } else {
                    ""
                }
            ),
            _ => format!("The server answered {status} for {what}: {reason}"),
        }
        .into())
    }
}

/// What the server said went wrong: an Error resource's description, a
/// `{"error": {message}}` body, or the body itself, kept short.
pub fn server_reason(body: &Value) -> String {
    let text = body
        .get(urls::DESCRIPTION)
        .or_else(|| body.pointer("/error/message"))
        .or_else(|| body.get("error"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| match body {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        });
    let line = text.lines().next().unwrap_or("").trim();
    if line.chars().count() > 300 {
        format!("{}...", line.chars().take(300).collect::<String>())
    } else {
        line.to_string()
    }
}

/// The closest of `candidates` to `wanted`, if it is close enough to be a typo.
pub fn did_you_mean<'a>(
    wanted: &str,
    candidates: impl Iterator<Item = &'a str>,
) -> Option<&'a str> {
    let wanted = wanted.to_lowercase();
    candidates
        .map(|c| (edit_distance(&wanted, &c.to_lowercase()), c))
        .filter(|(d, c)| *d <= 2.max(c.len() / 4))
        .min_by_key(|(d, _)| *d)
        .map(|(_, c)| c)
}

/// Edits to turn `a` into `b`, a swap of two neighbours counting as one
/// (optimal string alignment), so `taks` is one edit from `task`.
fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut d = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            d[i][j] = (d[i - 1][j] + 1)
                .min(d[i][j - 1] + 1)
                .min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d[i][j] = d[i][j].min(d[i - 2][j - 2] + 1);
            }
        }
    }
    d[a.len()][b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggests_a_close_name() {
        let names = ["task", "folder", "document"];
        assert_eq!(did_you_mean("taks", names.iter().copied()), Some("task"));
        assert_eq!(
            did_you_mean("taks", ["tag", "task"].into_iter()),
            Some("task")
        );
        assert_eq!(did_you_mean("Foldr", names.iter().copied()), Some("folder"));
        assert_eq!(did_you_mean("zebra", names.iter().copied()), None);
    }

    #[test]
    fn reads_the_server_reason() {
        let error = serde_json::json!({ urls::DESCRIPTION: "Unauthorized. no read\nmore" });
        assert_eq!(server_reason(&error), "Unauthorized. no read");
        let call = serde_json::json!({"error": {"code": "not_found", "message": "no app"}});
        assert_eq!(server_reason(&call), "no app");
    }
}
