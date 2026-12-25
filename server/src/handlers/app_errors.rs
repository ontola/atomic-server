//! An app's errors, from the browser of whoever opened it.
//!
//! The page that shows an app tells the server that serves the app what went
//! wrong in it, so the one who writes the app can find out (`app errors` over
//! MCP). Anyone who may read the app may report. Nothing is answered but
//! "taken": the list holds what other people ran into, and only an agent that
//! may write the app reads it (`mcp/app.rs`).

use std::sync::LazyLock;

use actix_web::{web, HttpResponse};
use atomic_lib::{agents::ForAgent, db::app_errors::AppError, hierarchy::check_read, urls};

use crate::{
    appstate::AppState,
    errors::{AppErrorType, AtomicServerError, AtomicServerResult},
    plugins::app_schema::drive_terms,
    rate_limit::WriteRateLimiter,
};

/// Room for [`MOST`] errors with their stacks.
pub const BODY_LIMIT: usize = 128 * 1024;
/// Errors in one request. The page collects them for a few seconds.
const MOST: usize = 20;
const PHASES: [&str; 3] = ["load", "runtime", "console"];

/// Its own budget, so an app that keeps failing does not use up what the
/// person has for writing.
static LIMITER: LazyLock<WriteRateLimiter> = LazyLock::new(|| WriteRateLimiter::new(20, 0));

#[derive(serde::Deserialize)]
struct Body {
    drive: String,
    app: String,
    /// Which source the page ran, as `/plugin-view-token` named it.
    source: Option<String>,
    errors: Vec<Reported>,
}

#[derive(serde::Deserialize)]
struct Reported {
    phase: String,
    message: String,
    stack: Option<String>,
    #[serde(default = "once")]
    count: u32,
}

fn once() -> u32 {
    1
}

#[tracing::instrument(skip_all)]
pub async fn report(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: Body = crate::helpers::parse_json(&raw)?;
    let agent = crate::helpers::authenticate(&req, &appstate, &context, &raw).await?;
    let ForAgent::AgentSubject(reporter) = &agent else {
        return Err(AtomicServerError::bad_request(
            "Only a signed-in agent can report an app's error",
        ));
    };
    LIMITER
        .check(&reporter.pure_id(), false)
        .map_err(|limited| AtomicServerError {
            message: limited.to_string(),
            error_type: AppErrorType::TooManyRequests,
            error_resource: None,
        })?;

    let store = &appstate.store;
    let app = crate::helpers::get_own_resource(store, &body.app).await?;
    check_read(store, &app, &agent).await?;
    crate::helpers::plugin_in_drive(store, &body.drive, &body.app)
        .await
        .map_err(AtomicServerError::bad_request)?;
    // Only an app has errors: this is no place to leave text on any resource.
    let app_class = drive_terms(store, &body.drive)
        .await
        .and_then(|terms| terms.class("app").map(str::to_string));
    if !app.has_class(urls::INSTALLATION) && !app_class.is_some_and(|class| app.has_class(&class)) {
        return Err(AtomicServerError::bad_request("This is not an app"));
    }

    let now = atomic_lib::utils::now();
    let source = body
        .source
        .filter(|s| s.len() <= 100 && s.chars().all(|c| c.is_ascii_graphic()));
    let errors: Vec<AppError> = body
        .errors
        .into_iter()
        .take(MOST)
        .filter(|error| PHASES.contains(&error.phase.as_str()))
        .map(|error| AppError {
            phase: error.phase,
            message: without_urls(&error.message),
            stack: error.stack.as_deref().map(without_urls),
            source: source.clone(),
            count: error.count.clamp(1, 1_000),
            // This server's time: a browser's clock may be wrong.
            first: now,
            last: now,
        })
        .collect();
    if !errors.is_empty() {
        store.add_app_errors(&body.app, errors)?;
    }

    Ok(HttpResponse::Ok().json(serde_json::json!({})))
}

/// The names of the modules in a frame instead of their addresses. An
/// address is long, says nothing, and holds the token the code was read with.
fn without_urls(text: &str) -> String {
    static MODULE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r#"[a-z]+://[^\s()"']*/plugin-ui\?[^\s()"':]*(?::[^\s()"':\d][^\s()"':]*)*"#,
        )
        .expect("a valid expression")
    });
    MODULE
        .replace_all(text, |found: &regex::Captures| {
            if found[0].contains("format=client") {
                "store"
            } else if found[0].contains("format=js") {
                "app"
            } else {
                // The document around the app, not the author's code.
                "frame"
            }
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stack_names_the_modules_and_loses_the_token() {
        let at = |format: &str| {
            format!("https://x.example:9883/plugin-ui?drive=did:ad:a1&plugin=did%3Aad%3Ab&token=secret&format={format}&transport=port")
        };
        assert_eq!(
            without_urls(&format!(
                "TypeError: no\n    at view ({}:12:8)\n    at send ({}:3:1)\nrun@{}:1:2",
                at("js"),
                at("client"),
                at("js")
            )),
            "TypeError: no\n    at view (app:12:8)\n    at send (store:3:1)\nrun@app:1:2"
        );
        assert_eq!(
            without_urls("at async https://x.example/plugin-ui?drive=a&token=b:18:3"),
            "at async frame:18:3"
        );
        assert_eq!(
            without_urls("see https://x.example/a"),
            "see https://x.example/a"
        );
    }
}
