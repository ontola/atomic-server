//! Writing as an app, on behalf of the person using it.
//!
//! An app's view runs in the browser, and in Atomic a commit is signed by
//! whoever's key is in the page — which is the user's. So a write from an
//! app's UI was authored by the person, bounded only by what the host page
//! chose to allow. That is the host being polite, not the server refusing.
//!
//! Here the server performs the write instead, signed by the app's own agent
//! and checked against the app's own rights. The bound stops being advisory,
//! the author is the app, and a click in a tab lands the same way a scheduled
//! run does.
//!
//! Reads are deliberately not routed through here. They stay on the session's
//! store, so an app sees what the person looking at it can see. A write
//! persists and is attributable; a read is already on their screen. Proxying
//! reads would also mean a round trip and no cache for every property an app
//! renders.

use std::collections::HashMap;

use actix_web::{web, HttpResponse};
use atomic_lib::{hierarchy::check_write, urls, Storelike};
use serde_json::Value as Json;

use crate::{
    appstate::AppState,
    errors::{AtomicServerError, AtomicServerResult},
    plugins::apply::{ApplyHost, CreateRequest},
    plugins::store_host::StoreApplyHost,
};

#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AppWriteBody {
    pub drive: String,
    pub app: String,
    /// `create`, `save`, `remove` or `destroy`.
    pub op: String,
    pub subject: Option<String>,
    pub parent: Option<String>,
    #[serde(default)]
    pub is_a: Vec<String>,
    #[serde(default)]
    pub prop_vals: HashMap<String, Json>,
    #[serde(default)]
    pub properties: Vec<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWriteResult {
    /// The subject that exists now. Differs from what was asked for on a
    /// create, because a DID drive mints it from the signature.
    pub subject: String,
}

#[tracing::instrument(skip(appstate, raw, req))]
pub async fn handle_app_write(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: AppWriteBody = crate::helpers::parse_json(&raw)?;
    let store = &appstate.store;

    // Write rights on the app, which is what sharing one already means: read
    // to open and look, write to use it to change things. Someone given
    // read-only should not be able to add data through the app's buttons.
    //
    // Two checks have to pass, and they are different questions. This one asks
    // whether this person may use the app to write at all. The app's own
    // rights, checked further down, ask where the app may write — so a person
    // who may write the whole drive still cannot make a buggy app escape its
    // own subtree.
    let app_resource = store.get_resource(&body.app.as_str().into()).await?;

    let agent = crate::helpers::authenticate(&req, &appstate, &context, &raw).await?;
    check_write(store, &app_resource, &agent).await?;

    let mut host = StoreApplyHost::for_installation(store, &body.drive, &body.app, agent)
        .await
        .map_err(AtomicServerError::bad_request)?;
    // This endpoint is for a directly installed app, not for borrowing an
    // ancestor's identity or opting into the legacy server signer.
    if host
        .signing_as
        .as_ref()
        .is_none_or(|key| key.app != body.app)
    {
        return Err(AtomicServerError::bad_request(
            "This app has no key of its own; connect an identity before writing",
        ));
    }

    refuse_rights_outside_app(store, &body).await?;

    let subject = match body.op.as_str() {
        "create" => {
            host.create(CreateRequest {
                // Defaults to the app: the one place it may always write, so
                // the only sensible default.
                parent: body.parent.unwrap_or_else(|| body.app.clone()),
                is_a: body.is_a,
                prop_vals: body.prop_vals,
            })
            .await
        }
        "save" => {
            let subject = required(body.subject)?;
            host.set(&subject, body.prop_vals).await.map(|_| subject)
        }
        "remove" => {
            let subject = required(body.subject)?;
            host.remove(&subject, body.properties)
                .await
                .map(|_| subject)
        }
        "destroy" => {
            let subject = required(body.subject)?;
            host.destroy(&subject).await.map(|_| subject)
        }
        other => {
            return Err(AtomicServerError::bad_request(format!(
                "An app cannot {other}",
            )))
        }
    }
    .map_err(|e| {
        let code = host.refusal_code.load(std::sync::atomic::Ordering::Relaxed);
        AtomicServerError::bad_request(e).with_code(code)
    })?;

    Ok(HttpResponse::Ok().json(AppWriteResult { subject }))
}

/// The properties that decide who may do what, and where a resource sits.
const RIGHTS_PROPERTIES: [&str; 3] = [urls::WRITE, urls::READ, urls::PARENT];

/// Outside its own subtree an app writes only because a person granted it a
/// table (its agent on the table's `write`). Through that grant it may change
/// data, never the rights or the place of what it reaches: otherwise it could
/// widen its own grant past the table, which removing the tab cannot undo.
async fn refuse_rights_outside_app(
    store: &atomic_lib::Db,
    body: &AppWriteBody,
) -> AtomicServerResult<()> {
    let touched: Vec<&str> = match body.op.as_str() {
        "create" | "save" => body.prop_vals.keys().map(String::as_str).collect(),
        "remove" => body.properties.iter().map(String::as_str).collect(),
        _ => return Ok(()),
    };
    let Some(property) = touched.into_iter().find(|p| RIGHTS_PROPERTIES.contains(p)) else {
        return Ok(());
    };
    let target = match body.op.as_str() {
        "create" => body.parent.as_deref().unwrap_or(&body.app),
        _ => body.subject.as_deref().unwrap_or(&body.app),
    };
    if is_under(store, target, &body.app).await {
        return Ok(());
    }

    Err(AtomicServerError::bad_request(format!(
        "An app may not change {property} outside its own data",
    ))
    .with_code(atomic_lib::sync::protocol::error_code::UNAUTHORIZED_WRITE))
}

/// Whether `subject` is `ancestor` or under it. Bounded, so a cycle in a
/// parent chain cannot hang the request.
async fn is_under(store: &atomic_lib::Db, subject: &str, ancestor: &str) -> bool {
    let mut current = subject.to_string();
    for _ in 0..64 {
        if current == ancestor {
            return true;
        }
        let Ok(resource) = store.get_resource(&current.as_str().into()).await else {
            return false;
        };
        match resource.get(urls::PARENT) {
            Ok(parent) => current = parent.to_string(),
            Err(_) => return false,
        }
    }
    false
}

fn required(subject: Option<String>) -> AtomicServerResult<String> {
    subject.ok_or_else(|| AtomicServerError::bad_request("That needs a subject"))
}
