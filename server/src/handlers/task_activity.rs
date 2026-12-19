//! Authenticated task activity preview over retained signed envelopes.
use crate::{
    appstate::AppState, errors::AtomicServerResult, helpers::get_client_agent_for_signed_url,
};
use actix_web::{web, HttpRequest, HttpResponse};
use atomic_lib::{
    agents::ForAgent,
    errors::AtomicResult,
    identifiers::{is_atomic_identifier, scheme_alias},
    Db, Subject,
};
use ring::hmac;
use serde::{Deserialize, Serialize};

const ACTIVITY_KEY: &str = "https://atomicdata.dev/task/v1/activity-key";
/// Resources inspected (read check and history) per request. A larger drive
/// is read in pages: the response names the cursor to continue from.
const PAGE_SIZE: usize = 500;

#[derive(Debug, Deserialize)]
pub struct TaskActivityParams {
    pub subject: String,
    /// The last subject of the previous page.
    pub after: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    subject: String,
    envelope_signer: String,
    commit_id: String,
    envelope_signed_at: i64,
}

#[derive(Serialize)]
struct Page {
    entries: Vec<Entry>,
    /// Pass as `after` for the next page; absent on the last one.
    #[serde(skip_serializing_if = "Option::is_none")]
    next: Option<String>,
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
    if for_agent == ForAgent::Public {
        return Ok(HttpResponse::Unauthorized().finish());
    }
    if !is_atomic_identifier(&params.subject) || params.subject.contains(['?', '#']) {
        return Ok(HttpResponse::BadRequest().finish());
    }
    let task = store.get_resource_shallow(&Subject::from(params.subject.as_str()))?;
    atomic_lib::hierarchy::check_read(store, &task, &for_agent).await?;

    let secret = task
        .get(ACTIVITY_KEY)
        .ok()
        .map(ToString::to_string)
        .filter(|value| value.len() == 64)
        .and_then(|value| hex::decode(value).ok());
    let page = match (secret, task.get_drive()) {
        (None, _) => Page {
            entries: Vec::new(),
            next: None,
        },
        (Some(_), None) => return Ok(HttpResponse::BadRequest().finish()),
        (Some(secret), Some(drive)) => {
            let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);
            let after = params.after.as_deref();
            read_page(store, &drive, &key, &for_agent, after, PAGE_SIZE).await?
        }
    };
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", crate::helpers::NO_STORE))
        .json(page))
}

/// Inspects at most `limit` subjects of the drive, in subject order after
/// `after`, and returns the linked edits among those `for_agent` can read.
async fn read_page(
    store: &Db,
    drive: &Subject,
    key: &hmac::Key,
    for_agent: &ForAgent,
    after: Option<&str>,
    limit: usize,
) -> AtomicResult<Page> {
    let mut subjects: Vec<String> = atomic_lib::sync::engine::collect_drive_subjects(store, drive)
        .await
        .into_iter()
        .filter(|subject| {
            is_atomic_identifier(subject) && after.is_none_or(|a| subject.as_str() > a)
        })
        .collect();
    subjects.sort_unstable();
    let next = (subjects.len() > limit).then(|| subjects[limit - 1].clone());
    subjects.truncate(limit);

    let mut entries = Vec::new();
    for subject in subjects {
        let Ok(resource) = store.get_resource_shallow(&Subject::from(subject.as_str())) else {
            continue;
        };
        if resource.get_drive().as_ref() != Some(drive)
            || atomic_lib::hierarchy::check_read(store, &resource, for_agent)
                .await
                .is_err()
        {
            continue;
        }
        let report = atomic_lib::envelopes::attribute_history(store, &subject).await?;
        for entry in report.attributions {
            if entry.verified
                && entry
                    .tokens
                    .iter()
                    .any(|token| matches_task(key, &subject, token))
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
    Ok(Page { entries, next })
}

#[cfg(test)]
mod tests {
    use super::*;
    use atomic_lib::{urls, Storelike, Value};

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

    #[actix_rt::test]
    async fn unsigned_callers_are_refused_before_any_work() {
        use actix_web::{test, App};
        let appstate = crate::tests::init_test_appstate(&[]).await;
        let app = test::init_service(
            App::new()
                .app_data(web::Data::new(appstate))
                .configure(crate::routes::config_routes),
        )
        .await;
        let request = test::TestRequest::with_uri("/task-activity?subject=did:ad:missing");
        let response = test::call_service(&app, request.to_request()).await;
        assert_eq!(response.status(), 401);
    }

    /// Signs an edit of `subject` whose change message links it to the task
    /// `key`, the way the browser tags edits made while a task timer runs.
    async fn linked_edit(
        db: &Db,
        agent: &atomic_lib::agents::Agent,
        subject: &Subject,
        key: &hmac::Key,
    ) {
        use atomic_lib::sync::engine::{ingest_commit_json, CommitIngestOpts};
        let resource = db.get_resource(subject).await.unwrap();
        let snapshot = resource.materialized_state().unwrap();
        let doc = atomic_lib::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
        let base = doc.oplog_vv();
        doc.set_property(urls::NAME, &Value::String("edited".into()))
            .unwrap();
        let token = format!("c-{}", "a".repeat(26));
        let input = format!("atomic-task-activity-v1\0{subject}\0{token}");
        let proof = hex::encode(hmac::sign(key, input.as_bytes()));
        doc.commit_with_message(&format!("{token}.ta1.{proof}"));
        let mut builder = atomic_lib::commit::CommitBuilder::new(subject.clone());
        builder.set_loro_update(doc.export_updates_since(&base));
        let commit = builder.sign(agent, db, &resource).await.unwrap();
        let json = commit
            .into_resource(db)
            .await
            .unwrap()
            .to_json_ad(None)
            .unwrap();
        ingest_commit_json(db, &json, &CommitIngestOpts::peer())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn pages_are_bounded_and_only_show_readable_resources() {
        let db = Db::init_temp("task_activity_pages").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let bob = db.create_agent(Some("Bob")).await.unwrap();
        let key = hmac::Key::new(hmac::HMAC_SHA256, &[7; 32]);
        let mut docs = Vec::new();
        for name in ["Task", "Shared", "Private"] {
            let props = vec![
                (urls::DESCRIPTION, Value::String("d".into())),
                (urls::SHORTNAME, Value::Slug(name.to_lowercase())),
            ];
            let subject = db
                .create_resource(urls::CLASS, &drive, name, Some(props))
                .await
                .unwrap();
            docs.push(Subject::from(subject.as_str()));
        }
        for shared in &docs[..2] {
            let mut resource = db.get_resource(shared).await.unwrap();
            resource
                .push(urls::READ, bob.subject.to_string().into(), true)
                .unwrap();
            resource.save_locally(&db).await.unwrap();
        }
        for doc in &docs[1..] {
            linked_edit(&db, &alice, doc, &key).await;
        }
        let drive = Subject::from(drive.as_str());
        let read = |agent: ForAgent, limit| {
            let (db, drive, key) = (&db, &drive, &key);
            async move {
                let (mut entries, mut after, mut pages) = (Vec::new(), None, 0);
                loop {
                    let page = read_page(db, drive, key, &agent, after.as_deref(), limit)
                        .await
                        .unwrap();
                    pages += 1;
                    entries.extend(page.entries.into_iter().map(|e| e.subject));
                    match page.next {
                        Some(next) => after = Some(next),
                        None => break,
                    }
                }
                entries.sort();
                (entries, pages)
            }
        };

        let mut both: Vec<String> = docs[1..].iter().map(|s| s.pure_id()).collect();
        both.sort();
        let (all, pages) = read(ForAgent::AgentSubject(alice.subject.clone()), 1).await;
        assert_eq!(all, both, "paging one resource at a time still finds both");
        assert!(pages >= 3, "a drive larger than a page is read in pages");
        let (all, pages) = read(ForAgent::AgentSubject(alice.subject.clone()), 1_000).await;
        assert_eq!((all, pages), (both, 1));

        let (visible, _) = read(ForAgent::AgentSubject(bob.subject.clone()), 1).await;
        assert_eq!(visible, vec![docs[1].pure_id()], "Bob cannot read Private");
    }
}
