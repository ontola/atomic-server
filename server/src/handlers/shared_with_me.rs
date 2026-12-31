//! `GET /shared-with-me`: what others shared with the signed-in agent.
use crate::{
    appstate::AppState, errors::AtomicServerResult, helpers::get_client_agent_for_signed_url,
};
use actix_web::{web, HttpRequest, HttpResponse};
use atomic_lib::{agents::ForAgent, host::shares::shared_with};

/// Only of the signed-in agent, and only what they may read now
/// ([`atomic_lib::host::shares`]): `{"shares": [{subject, name, by, at,
/// commit}]}`, oldest first.
#[tracing::instrument(skip_all)]
pub async fn handle_shared_with_me(
    appstate: web::Data<AppState>,
    req: HttpRequest,
) -> AtomicServerResult<HttpResponse> {
    let ForAgent::AgentSubject(agent) = get_client_agent_for_signed_url(&req, &appstate).await?
    else {
        return Ok(HttpResponse::Unauthorized().finish());
    };
    let shares = shared_with(&appstate.store, &agent, atomic_lib::utils::now()).await;
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", crate::helpers::NO_STORE))
        .json(shares))
}
