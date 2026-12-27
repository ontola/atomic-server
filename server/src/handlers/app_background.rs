//! `POST /app-background`: a person reads, turns on or off, or starts the
//! background work of a plugin for one resource (`plugins::background`).
//!
//! Signed by the person. Turning it on is their consent: it is checked for
//! write on the Installation and on the target, and stored as a grant that
//! names them. Turning it off needs no more than being allowed to turn it
//! on. The state is for anyone who may read the Installation and the target.

use actix_web::{web, HttpResponse};
use atomic_lib::hierarchy::{check_read, check_write};

use crate::{
    appstate::AppState,
    errors::{AtomicServerError, AtomicServerResult},
    plugins::background::{self, EnableProxy, Key},
};

#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppBackgroundBody {
    pub drive: String,
    /// The Installation.
    pub app: String,
    /// The resource the work is for. Defaults to the Installation.
    pub target: Option<String>,
    /// `state`, `enable`, `disable`, `start`, `cancel`, `claim` or `release`.
    pub op: String,
    /// `enable`: the integration-proxy access to hand over.
    pub proxy: Option<EnableProxy>,
    /// `enable`: the declared hosts, as shown to the person, that a run may
    /// import files from.
    #[serde(default)]
    pub import_hosts: Vec<String>,
    /// `start`: handed to the run as `ctx.request`. Only from the person who
    /// turned background work on.
    pub request: Option<serde_json::Value>,
    /// `claim`: for how long, in milliseconds.
    pub ttl_ms: Option<i64>,
    /// `claim` and `release`: which open view asks.
    pub owner: Option<String>,
}

#[tracing::instrument(skip(appstate, raw, req))]
pub async fn handle_app_background(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: AppBackgroundBody = crate::helpers::parse_json(&raw)?;
    let store = &appstate.store;
    let agent = crate::helpers::authenticate(&req, &appstate, &context, &raw).await?;
    let key = Key::new(
        &body.drive,
        &body.app,
        body.target.as_deref().unwrap_or(&body.app),
    );
    let installation = crate::helpers::get_own_resource(store, &key.app).await?;
    let target = crate::helpers::get_own_resource(store, &key.target).await?;
    let bad = |message: String| AtomicServerError::bad_request(message);

    // The target is in the drive the request names, and so is the
    // Installation: a grant never reaches across drives.
    for resource in [&installation, &target] {
        if !atomic_lib::app_rights::within(store, resource, Some(std::slice::from_ref(&key.drive)))
            .await
        {
            return Err(bad("That resource is not in this drive".into()));
        }
    }

    if body.op == "state" {
        check_read(store, &installation, &agent).await?;
        check_read(store, &target, &agent).await?;
    } else {
        check_write(store, &installation, &agent).await?;
        check_write(store, &target, &agent).await?;
    }

    let owner = body.owner.as_deref().unwrap_or_default();
    let mut claimed = None;
    match body.op.as_str() {
        "state" => {}
        "enable" => {
            crate::helpers::enforce_write_rate_limit(&appstate, &req, &agent)?;
            background::enable(&appstate, &key, &agent, body.proxy, body.import_hosts)
                .await
                .map_err(bad)?;
        }
        "disable" => background::disable(&appstate, &key).await.map_err(bad)?,
        "start" => background::start(&appstate, &key, &agent, body.request)
            .await
            .map_err(bad)?,
        "cancel" => background::cancel(&appstate, &key).await.map_err(bad)?,
        "claim" => {
            claimed = Some(
                background::claim(&appstate, &key, owner, body.ttl_ms.unwrap_or(120_000))
                    .await
                    .map_err(bad)?,
            )
        }
        "release" => background::release(&appstate, &key, owner)
            .await
            .map_err(bad)?,
        other => return Err(bad(format!("Background work cannot {other}"))),
    }

    let state = background::state(&appstate, &key).await.map_err(bad)?;
    let mut answer = serde_json::to_value(state).map_err(|e| bad(e.to_string()))?;
    if let Some(claimed) = claimed {
        answer["claimed"] = claimed.into();
    }
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(answer))
}
