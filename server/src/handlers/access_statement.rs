use crate::{
    appstate::AppState,
    errors::AtomicServerResult,
    helpers::{get_client_agent_for_signed_url, get_own_resource, NO_STORE},
};
use actix_web::{web, HttpRequest, HttpResponse};
use atomic_lib::{
    agents::{encode_base64, ForAgent},
    errors::AtomicError,
    hierarchy::{check_own_rights, current_drive, Right},
};
use serde::{Deserialize, Serialize};

/// Put in front of the statement before it is signed, with a line break.
const CONTEXT: &str = "atomic-access-statement/v1";

/// How long a statement is valid. It is used at once by the app that asked.
const VALID_MS: i64 = 2 * 60 * 1000;

#[derive(Debug, Deserialize)]
pub struct AccessStatementParams {
    /// The resource the statement is about.
    subject: String,
    /// `read` or `write`.
    right: String,
    /// From the service that will check the statement. Makes it single-use.
    nonce: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Statement<'a> {
    subject: String,
    /// The drive `subject` is in now, as this server knows it.
    drive: String,
    agent: String,
    right: &'a str,
    nonce: &'a str,
    /// Milliseconds since the Unix epoch.
    expires_at: i64,
}

#[derive(Serialize)]
struct SignedStatement {
    /// The [`Statement`] as JSON text: exactly the bytes that were signed.
    statement: String,
    /// The NodeID of this server in hex, which is its Ed25519 public key.
    node: String,
    signature: String,
}

/// A nonce is a random token, not a place to have us sign other text.
fn is_nonce(nonce: &str) -> bool {
    (16..=128).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// `GET /access-statement?subject=<resource>&right=read|write&nonce=<nonce>`:
/// a statement signed by this server that the caller has that right, for
/// another service that must know so and cannot look into the drive itself.
///
/// Only a right the caller has itself counts ([`check_own_rights`]): being
/// allowed what everybody is allowed says nothing about the caller. The server
/// finds the drive from the resource, and only speaks for a drive it hosts.
#[tracing::instrument(skip_all)]
pub async fn handle_access_statement(
    appstate: web::Data<AppState>,
    params: web::Query<AccessStatementParams>,
    req: HttpRequest,
) -> AtomicServerResult<HttpResponse> {
    let store = &appstate.store;
    let right = match params.right.as_str() {
        "read" => Right::Read,
        "write" => Right::Write,
        _ => {
            return Err(
                AtomicError::parse_error("must be read or write", None, Some("right")).into(),
            )
        }
    };
    if !is_nonce(&params.nonce) {
        return Err(AtomicError::parse_error(
            "must be 16 to 128 letters, digits, - or _",
            None,
            Some("nonce"),
        )
        .into());
    }

    let for_agent = get_client_agent_for_signed_url(&req, &appstate).await?;
    let ForAgent::AgentSubject(agent) = &for_agent else {
        return Err(AtomicError::unauthorized("Sign in to get an access statement".into()).into());
    };
    let resource = get_own_resource(store, &params.subject).await?;
    check_own_rights(store, &resource, &for_agent, right).await?;

    let subject = resource.get_subject();
    let drive = current_drive(store, &resource)
        .await
        .filter(|drive| store.sync_policy().drive_is_allowed(drive.as_str()))
        .ok_or_else(|| {
            AtomicError::not_found(format!("{subject} is in no drive that this server hosts"))
        })?;
    let statement = serde_json::to_string(&Statement {
        subject: subject.pure_id(),
        drive: drive.pure_id(),
        agent: agent.to_string(),
        right: &params.right,
        nonce: &params.nonce,
        expires_at: atomic_lib::utils::now() + VALID_MS,
    })
    .map_err(|e| format!("Could not write the access statement: {e}"))?;
    let (node, signature) = atomic_lib::sync::peer::sign_as_node(store, CONTEXT, &statement)
        .ok_or_else(|| AtomicError::not_found("This server has no node id to sign with".into()))?;

    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", NO_STORE))
        .json(SignedStatement {
            statement,
            node,
            signature: encode_base64(&signature),
        }))
}
