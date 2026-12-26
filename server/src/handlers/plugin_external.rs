//! Explicit approval of one remote operation. This endpoint is not exposed to
//! the plugin interpreter; preview still has only read capabilities.
use crate::{
    appstate::AppState,
    context::RequestContext,
    errors::{AtomicServerError, AtomicServerResult},
    plugins::{
        external::{self, ExternalIntent},
        installation::{self, pinned_release},
        js_runtime::StoreHost,
        manifest::Manifest,
        release_binding, scheduler,
    },
};
use actix_web::{web, HttpResponse};
use atomic_lib::{db::plugin_release::PluginRelease, Db, Storelike};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Approval {
    pub drive: String,
    pub plugin: String,
    pub release: String,
    pub run: String,
    pub intent: ExternalIntent,
}

/// The release `id`, when `plugin` uses it in `drive`: its connection is bound
/// to it, its Installation pins it, or it holds the current source of a draft.
/// Ids are shared by the whole node, so an id alone does not say whose it is.
pub(crate) async fn release_of(
    store: &Db,
    drive: &str,
    plugin: &str,
    id: &str,
) -> AtomicServerResult<PluginRelease> {
    let app = installation::resolve(store, drive, plugin)
        .await?
        .signing_as;
    let release = store.get_plugin_release(id)?;
    let own = pinned_release(&store.get_resource(&plugin.into()).await?);
    let of_app = match app {
        Some(key) => pinned_release(&store.get_resource(&key.app.as_str().into()).await?),
        None => None,
    };
    let bound = release_binding::read(store, drive, plugin)
        .await
        .map(|binding| binding.map(|b| b.release));
    if [Some(&own), Some(&of_app), bound.as_ref().ok()]
        .into_iter()
        .flatten()
        .any(|used| used.as_deref() == Some(id))
    {
        return Ok(release);
    }
    if own.is_none()
        && release.source.is_some()
        && release.source == scheduler::plugin_source(store, drive, plugin).await
    {
        return Ok(release);
    }
    Err(AtomicServerError::bad_request(match bound {
        Ok(_) => "This plugin does not use this release".to_string(),
        Err(e) => format!("The connection of this plugin cannot be read: {e}"),
    }))
}

pub async fn apply(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: Approval = crate::helpers::parse_json(&raw)?;
    let account =
        crate::helpers::authorize_plugin_write(&appstate, &req, &context, &raw, &body.plugin)
            .await?;
    let release = release_of(&appstate.store, &body.drive, &body.plugin, &body.release).await?;
    let manifest = Manifest::parse(release.manifest)?.ok_or_else(|| {
        AtomicServerError::bad_request("Remote writes require a versioned release")
    })?;
    let url = url::Url::parse(&body.intent.url)
        .map_err(|e| AtomicServerError::bad_request(e.to_string()))?;
    if !manifest.allows_effect(
        Some(&body.intent.operation),
        &body.intent.method,
        &url,
        "write",
    ) {
        return Err(AtomicServerError::bad_request(
            "The release does not declare this write operation",
        ));
    }
    let mut host = StoreHost::bound(
        &appstate.store,
        &body.drive,
        &body.plugin,
        account,
        Some(manifest),
    )
    .await?;
    let connection = serde_json::json!([body.drive, body.plugin]).to_string();
    let receipt = external::execute(
        &appstate.store,
        &connection,
        &body.release,
        &body.run,
        &body.intent,
        &mut host,
    )
    .await?;
    Ok(HttpResponse::Ok().json(receipt))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Operation {
    pub drive: String,
    pub plugin: String,
    pub release: String,
    pub run: String,
    pub intent: String,
}

async fn authorize_operation(
    appstate: &AppState,
    req: &actix_web::HttpRequest,
    context: &RequestContext,
    raw: &[u8],
    operation: &Operation,
) -> AtomicServerResult<String> {
    let account =
        crate::helpers::authorize_plugin_write(appstate, req, context, raw, &operation.plugin)
            .await?;
    StoreHost::bound(
        &appstate.store,
        &operation.drive,
        &operation.plugin,
        account.clone(),
        None,
    )
    .await?;
    Ok(account.to_string())
}

pub async fn status(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: Operation = crate::helpers::parse_json(&raw)?;
    authorize_operation(&appstate, &req, &context, &raw, &body).await?;
    let connection = serde_json::json!([body.drive, body.plugin]).to_string();
    let entry = external::inspect(
        &appstate.store,
        &connection,
        &body.release,
        &body.run,
        &body.intent,
    )?;
    Ok(HttpResponse::Ok().json(entry))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Confirm {
    pub operation: Operation,
    pub receipt: external::Receipt,
    pub evidence: String,
}

pub async fn confirm(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: Confirm = crate::helpers::parse_json(&raw)?;
    let actor = authorize_operation(&appstate, &req, &context, &raw, &body.operation).await?;
    let op = &body.operation;
    let connection = serde_json::json!([op.drive, op.plugin]).to_string();
    external::confirm_applied(
        &appstate.store,
        &connection,
        &op.release,
        &op.run,
        &op.intent,
        body.receipt.clone(),
        external::Resolution {
            actor,
            evidence: body.evidence.clone(),
            at: atomic_lib::utils::now(),
        },
    )
    .await?;
    Ok(HttpResponse::Ok().json(serde_json::json!({"resolved": true})))
}

/// Read-only broker for host-driven adapters using the same release capabilities.
pub async fn read(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: Approval = crate::helpers::parse_json(&raw)?;
    let account =
        crate::helpers::authorize_plugin_write(&appstate, &req, &context, &raw, &body.plugin)
            .await?;
    let release = release_of(&appstate.store, &body.drive, &body.plugin, &body.release).await?;
    let manifest = Manifest::parse(release.manifest)?
        .ok_or_else(|| AtomicServerError::bad_request("Versioned release required"))?;
    let mut host = StoreHost::bound(
        &appstate.store,
        &body.drive,
        &body.plugin,
        account,
        Some(manifest),
    )
    .await?;
    let response = host
        .request(
            serde_json::to_string(&body.intent)
                .map_err(|e| AtomicServerError::bad_request(e.to_string()))?,
            "read",
        )
        .await?;
    Ok(HttpResponse::Ok()
        .content_type("application/json")
        .body(response))
}
