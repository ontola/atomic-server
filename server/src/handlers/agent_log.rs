use crate::{appstate::AppState, errors::AtomicServerResult};
use actix_web::{web, HttpResponse};
use atomic_lib::{agent_log::agent_id, Storelike};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub struct AgentLogParams {
    pub agent: String,
}

/// `GET /agent-log?agent=<agent id>`: the key log of an agent as bytes, readable
/// by anyone. Experimental, see [`atomic_lib::agent_log`].
///
/// The log certifies itself: it starts from the key in the agent's id. So it
/// says nothing that the caller could not check, and whoever verifies a
/// signature of this agent needs it. An agent without a log is a 404, and so is
/// every agent on a server that does not accept logs.
#[tracing::instrument(skip_all)]
pub async fn handle_agent_log(
    appstate: web::Data<AppState>,
    params: web::Query<AgentLogParams>,
) -> AtomicServerResult<HttpResponse> {
    let store = &appstate.store;
    let log = match agent_id(params.agent.trim()) {
        Some(agent) if store.accepts_agent_logs() => store.agent_log(&agent)?,
        _ => None,
    };
    let Some(log) = log else {
        return Err(atomic_lib::errors::AtomicError::not_found("No key log".to_string()).into());
    };
    Ok(HttpResponse::Ok()
        .content_type("application/octet-stream")
        // It can grow at any moment, and then an older key no longer counts.
        .append_header(("Cache-Control", "public, max-age=60"))
        .body(log))
}
