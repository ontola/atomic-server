//! Running a plugin server-side.
//!
//! The counterpart to the browser's Run action, for plugins that need the
//! network or a credential. It returns a verdict and writes nothing: the
//! browser plans it, shows the diff, and the user approves — exactly as for a
//! run that happened in a Worker.
//!
//! That symmetry is the point. The placement changes; the contract does not.

use actix_web::{web, HttpResponse};
use atomic_lib::{hierarchy::check_write, Storelike};

use crate::{
    appstate::AppState,
    errors::{AtomicServerError, AtomicServerResult},
    plugins::{host_abi::JsAbi, js_runtime},
};

#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RunBody {
    pub drive: String,
    pub plugin: String,
    /// The plugin's JavaScript. Sent by the caller rather than read from the
    /// resource so an unsaved edit can be run — the same as pressing Run in the
    /// browser before saving.
    pub source: String,
    /// The RunInput as JSON: trigger, records, config, cursor.
    pub input: String,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RunResponse {
    /// The verdict as JSON, when the plugin produced one.
    pub verdict: Option<String>,
    /// Why it did not.
    pub error: Option<String>,
}

/// Running a plugin can spend its secrets, so it takes the same rights as
/// changing it. Read access would let anyone who can see a plugin drain the
/// credentials attached to it.
#[tracing::instrument(skip(appstate, raw, req))]
pub async fn handle_plugin_run(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: RunBody = crate::helpers::parse_json(&raw)?;
    let store = &appstate.store;
    let resource = store.get_resource(&body.plugin.clone().into()).await?;

    let agent = crate::helpers::authenticate(&req, &appstate, &context, &raw).await?;
    check_write(store, &resource, &agent).await?;

    // Taken once the caller is known to be allowed, and before any of the
    // source runs: reading the manifest evaluates it too.
    let _slot = RunSlot::take(&agent.to_string())?;
    let started = std::time::Instant::now();

    let runtime = js_runtime::embedded_runtime()?;
    let manifest = tokio::time::timeout(RUN_DEADLINE, js_runtime::describe_manifest(&body.source))
        .await
        .map_err(|_| {
            AtomicServerError::bad_request("Reading the plugin's manifest took too long")
        })??;
    check_upload(manifest.as_ref(), &body.input)?;

    let host =
        js_runtime::StoreHost::bound(store, &body.drive, &body.plugin, agent, manifest).await?;

    let host = JsAbi::new(host, appstate.host_abi.clone());
    let left = RUN_DEADLINE.saturating_sub(started.elapsed());
    let outcome = runtime
        .run_within(&body.source, &body.input, host, left)
        .await?;

    // A plugin that failed is a result to render, not a 500: the browser shows
    // the message beside the run that produced it.
    Ok(HttpResponse::Ok().json(match outcome {
        Ok(verdict) => RunResponse {
            verdict: Some(verdict),
            error: None,
        },
        Err(error) => RunResponse {
            verdict: None,
            error: Some(error),
        },
    }))
}

/// How long one `/plugin-run` may take, waiting included. The fuel budget
/// bounds what a run computes; this bounds how long it holds its place.
pub const RUN_DEADLINE: std::time::Duration = std::time::Duration::from_secs(300);

/// Runs one agent may have going at once, and runs on this node in all. A
/// run holds up to its memory limit for its whole duration, so the number
/// going at once is what bounds the node's use. More are refused with `429`.
const RUNS_PER_AGENT: usize = 2;
const RUNS_PER_NODE: usize = 8;

static RUNNING: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, usize>>> =
    std::sync::LazyLock::new(Default::default);

/// One run's place among those going on; given back when dropped.
#[derive(Debug)]
struct RunSlot {
    agent: String,
}

impl RunSlot {
    fn take(agent: &str) -> AtomicServerResult<Self> {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        let message = if running.get(agent).copied().unwrap_or(0) >= RUNS_PER_AGENT {
            "You already have plugin runs going. Wait for one to finish, then try again."
        } else if running.values().sum::<usize>() >= RUNS_PER_NODE {
            "This server is running as many plugins as it can. Try again in a moment."
        } else {
            *running.entry(agent.to_string()).or_default() += 1;
            return Ok(Self {
                agent: agent.to_string(),
            });
        };
        Err(AtomicServerError {
            message: message.into(),
            error_type: crate::errors::AppErrorType::TooManyRequests,
            error_resource: None,
        })
    }
}

impl Drop for RunSlot {
    fn drop(&mut self) {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = running.get_mut(&self.agent) {
            *count -= 1;
            if *count == 0 {
                running.remove(&self.agent);
            }
        }
    }
}

/// The JSON limit for `/plugin-run`: an uploaded file travels inside `input`,
/// a JSON string inside the JSON body, so escaping can grow it severalfold
/// (every quote in XML gains two backslashes). The declared `maxBytes` is what
/// actually bounds the file; see [`check_upload`].
pub const RUN_JSON_LIMIT: usize = crate::serve::PAYLOAD_MAX;

/// A file handed to the plugin (`input.upload`) must be one it declared it
/// accepts, and no larger than it said. The browser checks this too, before
/// reading the file; this is the check that holds.
fn check_upload(
    manifest: Option<&crate::plugins::manifest::Manifest>,
    input: &str,
) -> AtomicServerResult<()> {
    let input: serde_json::Value = serde_json::from_str(input)
        .map_err(|e| AtomicServerError::bad_request(format!("input is not JSON: {e}")))?;
    let Some(upload) = input.get("upload") else {
        return Ok(());
    };
    let accepts = manifest.map(|m| m.accepts.as_slice()).unwrap_or_default();
    if accepts.is_empty() {
        return Err(AtomicServerError::bad_request(
            "This plugin does not accept files",
        ));
    }
    let Some(text) = upload.get("text").and_then(|t| t.as_str()) else {
        return Err(AtomicServerError::bad_request(
            "input.upload needs the file as text",
        ));
    };
    let max = accepts.iter().map(|a| a.max_bytes()).max().unwrap_or(0);
    if text.len() as u64 > max {
        return Err(AtomicServerError::bad_request(format!(
            "This file is {} bytes; this plugin accepts at most {max}",
            text.len()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{check_upload, RunSlot, RUNS_PER_AGENT, RUNS_PER_NODE};
    use crate::errors::AppErrorType;

    /// The only test that takes slots: the count is the process's.
    #[test]
    fn runs_are_capped_per_agent_and_per_node() {
        let mine: Vec<RunSlot> = (0..RUNS_PER_AGENT)
            .map(|_| RunSlot::take("did:ad:agent:one").unwrap())
            .collect();
        let refused = RunSlot::take("did:ad:agent:one").unwrap_err();
        assert!(matches!(refused.error_type, AppErrorType::TooManyRequests));

        // Others still run, up to what the node takes.
        let others: Vec<RunSlot> = (mine.len()..RUNS_PER_NODE)
            .map(|i| RunSlot::take(&format!("did:ad:agent:other{i}")).unwrap())
            .collect();
        let refused = RunSlot::take("did:ad:agent:late").unwrap_err();
        assert!(matches!(refused.error_type, AppErrorType::TooManyRequests));

        // A finished run gives its place back.
        drop(others);
        drop(mine);
        RunSlot::take("did:ad:agent:one").expect("free again");
    }
    use crate::plugins::manifest::Manifest;

    fn manifest(raw: serde_json::Value) -> Manifest {
        Manifest::parse(raw).unwrap().unwrap()
    }

    #[test]
    fn uploads_need_a_declaration_and_respect_its_size() {
        let accepting = manifest(serde_json::json!({
            "schemaVersion": 2,
            "accepts": [{"as": "text", "maxBytes": 4}],
        }));
        let plain = manifest(serde_json::json!({"schemaVersion": 2}));
        let upload = |text: &str| serde_json::json!({"upload": {"text": text}}).to_string();

        assert!(check_upload(Some(&accepting), &upload("1234")).is_ok());
        assert!(check_upload(Some(&accepting), &upload("12345"))
            .unwrap_err()
            .message
            .contains("at most 4"));
        assert!(check_upload(Some(&plain), &upload("1")).is_err());
        assert!(check_upload(None, &upload("1")).is_err());
        assert!(check_upload(Some(&accepting), r#"{"upload":{}}"#).is_err());
        // A run without a file is not affected.
        assert!(check_upload(None, r#"{"trigger":{"kind":"manual"}}"#).is_ok());
    }
}
