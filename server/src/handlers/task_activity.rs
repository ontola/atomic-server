//! Authenticated task activity preview over retained signed envelopes.
use crate::{
    appstate::AppState, errors::AtomicServerResult, helpers::get_client_agent_for_signed_url,
};
use actix_web::{web, HttpRequest, HttpResponse};
use atomic_lib::{
    identifiers::{is_atomic_identifier, scheme_alias},
    Subject,
};
use ring::hmac;
use serde::{Deserialize, Serialize};

const ACTIVITY_KEY: &str = "https://atomicdata.dev/task/v1/activity-key";
const MAX_DRIVE_SUBJECTS: usize = 2_000;

#[derive(Debug, Deserialize)]
pub struct TaskActivityParams {
    pub subject: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    subject: String,
    envelope_signer: String,
    commit_id: String,
    envelope_signed_at: i64,
}

fn matches_task(key: &hmac::Key, subject: &str, message: &str) -> bool {
    let Some((token, proof)) = message.split_once(".ta1.") else {
        return false;
    };
    if token.len() != 28 || !token.starts_with("c-") || proof.len() != 64 {
        return false;
    }
    let Ok(bytes) = hex::decode(proof) else {
        return false;
    };
    // History lookup normalizes the identifier. A retained edit may have
    // been authored using the other spelling of this exact resource.
    let verifies = |id: &str| {
        let input = format!("atomic-task-activity-v1\0{id}\0{token}");
        hmac::verify(key, input.as_bytes(), &bytes).is_ok()
    };
    verifies(subject) || scheme_alias(subject).is_some_and(|alias| verifies(&alias))
}

#[tracing::instrument(skip_all)]
pub async fn handle_task_activity(
    appstate: web::Data<AppState>,
    params: web::Query<TaskActivityParams>,
    req: HttpRequest,
) -> AtomicServerResult<HttpResponse> {
    let store = &appstate.store;
    let for_agent = get_client_agent_for_signed_url(&req, &appstate).await?;
    if !is_atomic_identifier(&params.subject) || params.subject.contains(['?', '#']) {
        return Ok(HttpResponse::BadRequest().finish());
    }
    let task = store.get_resource_shallow(&Subject::from(params.subject.as_str()))?;
    atomic_lib::hierarchy::check_read(store, &task, &for_agent).await?;

    let Some(secret) = task
        .get(ACTIVITY_KEY)
        .ok()
        .map(ToString::to_string)
        .filter(|value| value.len() == 64)
        .and_then(|value| hex::decode(value).ok())
    else {
        return Ok(HttpResponse::Ok()
            .insert_header(("Cache-Control", crate::helpers::NO_STORE))
            .json(Vec::<Entry>::new()));
    };
    let Some(drive) = task.get_drive() else {
        return Ok(HttpResponse::BadRequest().finish());
    };
    let subjects = atomic_lib::sync::engine::collect_drive_subjects(store, &drive).await;
    let mut readable = 0;

    let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);
    let mut entries = Vec::new();
    for subject in subjects {
        if !is_atomic_identifier(&subject) {
            continue;
        }
        let Ok(resource) = store.get_resource_shallow(&Subject::from(subject.as_str())) else {
            continue;
        };
        if resource.get_drive().as_ref() != Some(&drive)
            || atomic_lib::hierarchy::check_read(store, &resource, &for_agent)
                .await
                .is_err()
        {
            continue;
        }
        readable += 1;
        if readable > MAX_DRIVE_SUBJECTS {
            return Ok(HttpResponse::UnprocessableEntity().finish());
        }
        let report = atomic_lib::envelopes::attribute_history(store, &subject).await?;
        for entry in report.attributions {
            if entry.verified
                && entry
                    .tokens
                    .iter()
                    .any(|token| matches_task(&key, &subject, token))
            {
                entries.push(Entry {
                    subject: subject.clone(),
                    envelope_signer: entry.signer,
                    commit_id: atomic_lib::identifiers::commit_subject(&entry.signature),
                    envelope_signed_at: entry.created_at,
                });
            }
        }
    }

    entries.sort_unstable_by(|a, b| {
        b.envelope_signed_at
            .cmp(&a.envelope_signed_at)
            .then_with(|| a.commit_id.cmp(&b.commit_id))
    });
    entries.truncate(100);
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", crate::helpers::NO_STORE))
        .json(entries))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_proof_is_scoped_to_the_resource_and_task_key() {
        let key = hmac::Key::new(hmac::HMAC_SHA256, &[42; 32]);
        let another = hmac::Key::new(hmac::HMAC_SHA256, &[43; 32]);
        let message = "c-aaaaaaaaaaaaaaaaaaaaaaaaaa.ta1.1b7d9e9b0aec96021eb29576f60a53bdae85bceb0cff962afa57cce9911ea903";
        let current = "c-aaaaaaaaaaaaaaaaaaaaaaaaaa.ta1.cb3535db913eef3e90e5e5096352e84084f85482f45e794e7d285b3fc02a715d";
        assert!(matches_task(&key, "did:ad:test", message));
        assert!(matches_task(&key, "atomic:test", message));
        assert!(matches_task(&key, "atomic:test", current));
        assert!(matches_task(&key, "did:ad:test", current));
        assert!(!matches_task(&key, "atomic:different", current));
        assert!(!matches_task(&another, "atomic:test", current));
        assert!(!matches_task(&key, "did:ad:different", message));
        assert!(!matches_task(&another, "did:ad:test", message));
        assert!(!matches_task(&key, "did:ad:test", "c-legacy-token"));
    }
}
