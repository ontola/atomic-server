//! Running a plugin server-side.
//!
//! The counterpart to the browser's Run action, for plugins that need the
//! network or a credential. It returns a verdict and writes nothing: the
//! browser plans it, shows the diff, and the user approves — exactly as for a
//! run that happened in a Worker.
//!
//! That symmetry is the point. The placement changes; the contract does not.

use actix_web::{web, HttpResponse};
use atomic_lib::Storelike;

use crate::{
    appstate::AppState,
    errors::{AtomicServerError, AtomicServerResult},
    plugins::{
        host_abi::JsAbi,
        installation::pinned_release,
        js_runtime,
        manifest::Manifest,
        run_places::{self, WithoutHost},
        scheduler::binding_contacts,
    },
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
    /// The origins the person allowed for this plugin. When present, a draft
    /// that names another one is refused.
    #[serde(default)]
    pub contacts: Option<Vec<String>>,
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
    let agent =
        crate::helpers::authorize_plugin_write(&appstate, &req, &context, &raw, &body.plugin)
            .await?;

    // Taken once the caller is known to be allowed, and before any of the
    // source runs: reading the manifest evaluates it too.
    let _slot = RunSlot::take(&agent.to_string())?;
    let runtime = js_runtime::embedded_runtime()?;
    // Checked before it takes a place in the name of that drive.
    let mut host =
        js_runtime::StoreHost::bound(store, &body.drive, &body.plugin, agent, None).await?;
    refuse_other_code_than_installed(store, &body.plugin, &body.source).await?;
    let place = run_places::take_for_request(&body.drive).await?;
    // Waiting for the place is not part of the run.
    let started = std::time::Instant::now();

    // Has the runtime's own, shorter deadline. What goes wrong here is in the
    // source the caller sent.
    let manifest = js_runtime::describe_manifest(WithoutHost::In(&place), &body.source)
        .await
        .map_err(AtomicServerError::bad_request)?;
    check_upload(manifest.as_ref(), &body.input)?;
    // The run's requests are held against this same manifest and list.
    host.contacts = binding_contacts(store, &body.plugin, body.contacts).await?;
    if let Some(contacts) = &host.contacts {
        Manifest::check_contacts(manifest.as_ref(), contacts)
            .map_err(AtomicServerError::bad_request)?;
    }
    host.manifest = manifest;

    let host = JsAbi::new(host, appstate.host_abi.clone());
    let left = RUN_DEADLINE.saturating_sub(started.elapsed());
    let outcome = runtime
        .run_within(&body.source, &body.input, host, left)
        .await?;
    drop(place);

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

/// An Installation runs the release it pins. A draft runs what its editor sends.
async fn refuse_other_code_than_installed(
    store: &atomic_lib::Db,
    plugin: &str,
    source: &str,
) -> AtomicServerResult<()> {
    let resource = store.get_resource(&plugin.into()).await?;
    let Some(pinned) = pinned_release(&resource) else {
        return Ok(());
    };
    if store.get_plugin_release(&pinned)?.source.as_deref() == Some(source) {
        return Ok(());
    }
    Err(AtomicServerError::bad_request(
        "This app runs only the version that is installed",
    ))
}

/// How long one `/plugin-run` may take once it has its place, waiting for
/// others included. The fuel budget bounds what a run computes; this bounds
/// how long it holds its place.
pub const RUN_DEADLINE: std::time::Duration = std::time::Duration::from_secs(300);

/// Runs one agent may have going at once, those waiting for a place included.
/// More are refused with `429`. How many work at once on the whole server is
/// [`run_places`]'s to say.
const RUNS_PER_AGENT: usize = 2;

static RUNNING: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, usize>>> =
    std::sync::LazyLock::new(Default::default);

/// One of an agent's runs; given back when dropped.
#[derive(Debug)]
struct RunSlot {
    agent: String,
}

impl RunSlot {
    fn take(agent: &str) -> AtomicServerResult<Self> {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        let count = running.entry(agent.to_string()).or_default();
        if *count >= RUNS_PER_AGENT {
            return Err(AtomicServerError {
                message:
                    "You already have plugin runs going. Wait for one to finish, then try again."
                        .into(),
                error_type: crate::errors::AppErrorType::TooManyRequests,
                error_resource: None,
            });
        }
        *count += 1;
        Ok(Self {
            agent: agent.to_string(),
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
fn check_upload(manifest: Option<&Manifest>, input: &str) -> AtomicServerResult<()> {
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
    use super::{check_upload, Manifest, RunSlot, RUNS_PER_AGENT};
    use crate::errors::AppErrorType;

    /// The only test that takes slots: the count is the process's.
    #[test]
    fn runs_are_capped_per_agent() {
        let mine: Vec<RunSlot> = (0..RUNS_PER_AGENT)
            .map(|_| RunSlot::take("did:ad:agent:one").unwrap())
            .collect();
        let refused = RunSlot::take("did:ad:agent:one").unwrap_err();
        assert!(matches!(refused.error_type, AppErrorType::TooManyRequests));

        // Others still run, and a finished run counts no longer.
        RunSlot::take("did:ad:agent:two").unwrap();
        drop(mine);
        RunSlot::take("did:ad:agent:one").expect("free again");
    }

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
