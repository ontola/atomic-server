use crate::{
    appstate::AppState,
    context::RequestContext,
    errors::{AtomicServerError, AtomicServerResult},
    helpers,
};
use actix_web::{web, HttpRequest, HttpResponse};
use atomic_lib::{agents::ForAgent, client::helpers::fetch_public_html};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ImportDocument {
    url: String,
}

/// A signed client's explicit public HTML import. The frame itself cannot
/// sign this request or reach the server directly.
pub async fn read(
    state: web::Data<AppState>,
    request: HttpRequest,
    context: RequestContext,
    raw: web::Bytes,
) -> AtomicServerResult<HttpResponse> {
    let agent = helpers::authenticate(&request, &state, &context, &raw).await?;
    if matches!(agent, ForAgent::Public) {
        return Err(atomic_lib::errors::AtomicError::unauthorized(
            "Sign in to import a public document".into(),
        )
        .into());
    }
    helpers::enforce_write_rate_limit(&state, &request, &agent)?;
    let ImportDocument { url } = helpers::parse_json(&raw)?;
    if url.len() > 4096 {
        return Err(AtomicServerError::bad_request("Document URL is too long"));
    }
    let (text, url) = fetch_public_html(&url).await?;
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(serde_json::json!({"text": text, "url": url})))
}
