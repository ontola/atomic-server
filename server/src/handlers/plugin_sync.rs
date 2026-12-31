//! A signed caller approves a saved sandbox preview, never caller-supplied effects.
use crate::{
    appstate::AppState,
    context::RequestContext,
    errors::AtomicServerResult,
    plugins::{
        js_runtime::StoreHost, manifest::Manifest, run_places, store_host::StoreApplyHost,
        sync_session,
    },
};
use actix_web::{web, HttpRequest, HttpResponse};
use atomic_lib::db::plugin_release::PluginRelease;
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preview {
    pub drive: String,
    pub plugin: String,
    pub release: String,
    pub config: serde_json::Value,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub drive: String,
    pub plugin: String,
    pub run: Option<String>,
}
async fn host(
    app: &AppState,
    req: &HttpRequest,
    context: &RequestContext,
    raw: &[u8],
    drive: &str,
    plugin: &str,
    release: Option<&str>,
) -> AtomicServerResult<StoreHost> {
    let account = crate::helpers::authorize_plugin_write(app, req, context, raw, plugin).await?;
    let manifest = match release {
        Some(id) => Some(versioned(
            super::plugin_external::release_of(&app.store, drive, plugin, id).await?,
        )?),
        None => None,
    };
    Ok(StoreHost::bound(&app.store, drive, plugin, account, manifest).await?)
}
fn versioned(release: PluginRelease) -> AtomicServerResult<Manifest> {
    Ok(Manifest::parse(release.manifest)?.ok_or("sync requires a versioned release")?)
}
pub async fn preview(
    app: web::Data<AppState>,
    raw: web::Bytes,
    req: HttpRequest,
    context: RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: Preview = crate::helpers::parse_json(&raw)?;
    let host = host(
        &app,
        &req,
        &context,
        &raw,
        &body.drive,
        &body.plugin,
        Some(&body.release),
    )
    .await?;
    let _place = run_places::take_for_request(&body.drive).await?;
    let session = sync_session::preview(
        &app.store,
        &body.drive,
        &body.plugin,
        &body.release,
        body.config.clone(),
        host,
    )
    .await?;
    Ok(HttpResponse::Ok().json(session))
}
pub async fn status(
    app: web::Data<AppState>,
    raw: web::Bytes,
    req: HttpRequest,
    context: RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: Target = crate::helpers::parse_json(&raw)?;
    host(&app, &req, &context, &raw, &body.drive, &body.plugin, None).await?;
    Ok(HttpResponse::Ok().json(sync_session::read(&app.store, &body.drive, &body.plugin)?))
}
pub async fn apply(
    app: web::Data<AppState>,
    raw: web::Bytes,
    req: HttpRequest,
    context: RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: Target = crate::helpers::parse_json(&raw)?;
    let mut host = host(&app, &req, &context, &raw, &body.drive, &body.plugin, None).await?;
    let session =
        sync_session::read(&app.store, &body.drive, &body.plugin)?.ok_or("no preview exists")?;
    let run = body
        .run
        .as_deref()
        .ok_or("approval requires a reviewed run identity")?;
    // An approved sync finishes with the release it was approved with, also when
    // the plugin uses a newer one by now. Until then it needs the current one.
    let release = if session.approved_by.is_some() {
        app.store.get_plugin_release(&session.release)?
    } else {
        super::plugin_external::release_of(&app.store, &body.drive, &body.plugin, &session.release)
            .await?
    };
    host.manifest = Some(versioned(release)?);
    let actor = host.for_agent.to_string();
    let mut atomic = StoreApplyHost::for_installation(
        &app.store,
        &body.drive,
        &body.plugin,
        host.for_agent.clone(),
    )
    .await?;
    // Before the session is marked as running: a server that is busy halfway
    // would leave it in an error that a person has to look at.
    let _place = run_places::take_for_request(&body.drive).await?;
    let session = sync_session::advance(
        &app.store,
        &body.drive,
        &body.plugin,
        run,
        &actor,
        host,
        &mut atomic,
    )
    .await?;
    Ok(HttpResponse::Ok().json(session))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScheduleRequest {
    pub drive: String,
    pub plugin: String,
    pub run: String,
    pub interval_seconds: Option<u64>,
}
pub async fn schedule(
    app: web::Data<AppState>,
    raw: web::Bytes,
    req: HttpRequest,
    context: RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: ScheduleRequest = crate::helpers::parse_json(&raw)?;
    let host = host(&app, &req, &context, &raw, &body.drive, &body.plugin, None).await?;
    let state = match body.interval_seconds {
        Some(interval) => {
            crate::plugins::sync_worker::configure(
                &app.store,
                &body.drive,
                &body.plugin,
                &body.run,
                &host.for_agent.to_string(),
                interval,
            )
            .await?
        }
        None => crate::plugins::sync_worker::read(&app.store, &body.drive, &body.plugin)?,
    };
    Ok(HttpResponse::Ok().json(state))
}
