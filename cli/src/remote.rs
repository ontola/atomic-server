//! The server side of the shell-oriented commands (`ls`, `cat`, `query`,
//! `set`, `call`, `log`, ...). The commands themselves are
//! `atomic_lib::verbs`; this is their [`Backend`] over HTTP: the configured
//! server and agent, signed requests, and error messages that say what to do
//! next.
//!
//! Unlike [crate::Context::read_config] this never prompts, so the commands
//! work in a pipe or a script.

use std::collections::HashMap;

use atomic_lib::{
    agents::Agent,
    errors::AtomicResult,
    urls,
    verbs::{Backend, Cx, Io},
    Resource, Storelike, Value as AtomicValue,
};
use serde_json::{Map, Value};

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

/// The verbs' backend: the configured server over HTTP, with the CLI's
/// in-memory store for classes and properties.
pub struct RemoteBackend<'a> {
    context: &'a Context,
    remote: Remote,
}

/// Stdout, stderr and stdin of the process.
pub struct Stdio;

impl Io for Stdio {
    fn line(&self, text: &str) {
        crate::print::out(text);
    }

    fn note(&self, text: &str) {
        eprintln!("{text}");
    }

    fn stdin(&self) -> AtomicResult<String> {
        let mut text = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut text)
            .map_err(|e| format!("Could not read stdin: {e}"))?;
        Ok(text)
    }
}

impl<'a> RemoteBackend<'a> {
    /// Reads the config; see [`connect`].
    pub fn connect(context: &'a Context) -> AtomicResult<Self> {
        Ok(Self {
            context,
            remote: connect(context)?,
        })
    }

    /// What a verb takes: this backend with the process's streams.
    pub fn cx(&self) -> Cx<'_, Self> {
        Cx {
            b: self,
            io: &Stdio,
        }
    }

    fn url(&self, path: &str, params: &[(&str, String)]) -> AtomicResult<String> {
        let mut url = url::Url::parse(&format!("{}{path}", self.remote.server))
            .map_err(|e| format!("The server URL {} is not valid: {e}", self.remote.server))?;
        {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in params {
                pairs.append_pair(key, value);
            }
        }
        Ok(url.to_string())
    }
}

#[async_trait::async_trait(?Send)]
impl Backend for RemoteBackend<'_> {
    type Store = atomic_lib::Store;

    fn store(&self) -> &Self::Store {
        &self.context.store
    }

    fn agent(&self) -> AtomicResult<&Agent> {
        Ok(&self.remote.agent)
    }

    fn default_drive(&self) -> Option<String> {
        self.remote.drive.clone()
    }

    fn prefix(&self) -> &str {
        "atomic-cli "
    }

    fn bookmark(&self, name: &str) -> Option<String> {
        self.context.mapping.lock().unwrap().get(name).cloned()
    }

    /// The built-in terms, plus what earlier requests brought into the store.
    fn known_terms(&self, kind: &str) -> Vec<(String, String)> {
        let mut known = Vec::new();
        for resource in self.context.store.all_resources(false) {
            if resource.has_class(kind) {
                if let Ok(AtomicValue::Slug(s) | AtomicValue::String(s)) =
                    resource.get(urls::SHORTNAME)
                {
                    known.push((s.clone(), resource.get_subject().to_string()));
                }
            }
        }
        known
    }

    async fn get_json(&self, subject: &str) -> AtomicResult<Value> {
        self.remote.get_resource_json(subject).await
    }

    async fn query(&self, params: &[(&str, String)], what: &str) -> AtomicResult<Value> {
        self.remote.get(&self.url("/query", params)?, what).await
    }

    async fn search(&self, text: &str, scope: &str, limit: usize) -> AtomicResult<Vec<Value>> {
        let url = self.url(
            "/search",
            &[
                ("q", text.to_string()),
                ("include", "true".to_string()),
                ("limit", limit.to_string()),
                ("parents", scope.to_string()),
            ],
        )?;
        let body = self.remote.get(&url, "the search").await?;
        // With `include=true` the answer is an array: the hits, then the endpoint
        // resource listing them in ranked order. A lone object is the endpoint.
        let resources = match body {
            Value::Array(list) => list,
            object @ Value::Object(_) => vec![object],
            _ => Vec::new(),
        };
        let ranked: Vec<&str> = resources
            .iter()
            .find_map(|r| r.get(urls::ENDPOINT_RESULTS).and_then(Value::as_array))
            .map(|list| list.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let mut hits = Vec::new();
        for subject in ranked {
            let included = resources
                .iter()
                .find(|r| r.get("@id").and_then(Value::as_str) == Some(subject));
            match included {
                Some(resource) => hits.push(resource.clone()),
                None => {
                    if let Ok(resource) = self.remote.get_resource_json(subject).await {
                        hits.push(resource);
                    }
                }
            }
        }
        Ok(hits)
    }

    async fn fetch(&self, subject: &str) -> AtomicResult<Resource> {
        let error = match self
            .context
            .store
            .fetch_resource(subject, Some(&self.remote.agent))
            .await
        {
            Ok(resource) => return Ok(resource),
            Err(e) => e,
        };
        // A readable reason when the server refused (not found, no rights).
        let json = self.remote.get_resource_json(subject).await?;
        // Readable, but a property's definition is not (it lives where this agent
        // has no access): build the resource from its Loro state alone.
        use base64::Engine;
        let snapshot = json
            .get(urls::LORO_UPDATE)
            .and_then(Value::as_str)
            .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
            .ok_or_else(|| format!("Could not read {subject}: {error}"))?;
        let last_commit = json.get(urls::LAST_COMMIT).and_then(Value::as_str);
        Resource::from_loro_snapshot(subject, snapshot, last_commit, None, None)
    }

    async fn post_commit(&self, commit: &atomic_lib::Commit, what: &str) -> AtomicResult<()> {
        self.remote
            .post_commit(commit, &self.context.store, what)
            .await
    }

    /// Signer per change token, from the envelopes the server kept.
    async fn signers(&self, subject: &str) -> HashMap<String, String> {
        let mut by_token = HashMap::new();
        let Ok(url) = self.url("/history-attribution", &[("subject", subject.to_string())]) else {
            return by_token;
        };
        let Ok(report) = self.remote.get(&url, subject).await else {
            return by_token;
        };
        for attribution in report["attributions"].as_array().into_iter().flatten() {
            let (Some(signer), true) = (
                attribution["signer"].as_str(),
                attribution["verified"].as_bool().unwrap_or(false),
            ) else {
                continue;
            };
            for token in attribution["tokens"].as_array().into_iter().flatten() {
                if let Some(token) = token.as_str() {
                    by_token.insert(token.to_string(), signer.to_string());
                }
            }
        }
        by_token
    }

    /// The signed `POST /host/call`, the same request the data browser sends.
    async fn call_export(
        &self,
        drive: &str,
        interface: &str,
        function: &str,
        args: Map<String, Value>,
    ) -> AtomicResult<Value> {
        let body = atomic_lib::verbs::call_body(drive, interface, function, args).to_string();
        let answer = self
            .remote
            .post(
                "/host/call",
                body.as_bytes(),
                &format!("{interface} {function}"),
            )
            .await?;
        Ok(answer.get("result").cloned().unwrap_or(Value::Null))
    }

    async fn exports(&self, drive: &str) -> AtomicResult<Vec<Value>> {
        let url = self.url("/host/exports", &[("drive", drive.to_string())])?;
        let answer = self
            .remote
            .get(&url, &format!("the exports of {drive}"))
            .await?;
        Ok(answer
            .get("exports")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_server_reason() {
        let error = serde_json::json!({ urls::DESCRIPTION: "Unauthorized. no read\nmore" });
        assert_eq!(server_reason(&error), "Unauthorized. no read");
        let call = serde_json::json!({"error": {"code": "not_found", "message": "no app"}});
        assert_eq!(server_reason(&call), "no app");
    }
}
