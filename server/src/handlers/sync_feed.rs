//! `GET /sync-feed/{id}`, `/sync-feed/{id}/snapshot` and
//! `/sync-feed/{id}/feed`: a [`urls::FEED`] as a publication feed that a
//! consumer synchronises by cursor. Start with the snapshot, keep the
//! `feedCursor` of its first page, then poll the feed from the cursor it
//! returns until `hasMore` is false. The log itself is kept by `atomic_lib`
//! (`db::feed_log`).
//!
//! Only feeds the public may read are served, without a signature: a feed is
//! for publishing.

use crate::{appstate::AppState, errors::AtomicServerResult};
use actix_web::{web, HttpResponse};
use atomic_lib::{agents::ForAgent, urls, Storelike, Subject};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value as Json};

const LIMIT_DEFAULT: usize = 500;
const LIMIT_MAX: usize = 1000;

#[derive(Debug, Deserialize)]
pub struct PageParams {
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

fn problem(status: u16, title: &str, detail: &str) -> HttpResponse {
    HttpResponse::build(actix_web::http::StatusCode::from_u16(status).unwrap_or_default())
        .content_type("application/problem+json")
        .json(json!({ "status": status, "title": title, "detail": detail }))
}

/// A log that could not be read. Never an empty page: a consumer would take
/// that for the end of the feed, or for a feed with nothing in it.
fn unavailable(error: &atomic_lib::errors::AtomicError) -> HttpResponse {
    tracing::error!("reading a publication feed failed: {error}");
    problem(
        500,
        "Feed unavailable",
        "The feed could not be read; try again later.",
    )
}

fn encode(text: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(text)
}

fn decode(cursor: &str, prefix: &str) -> Option<String> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cursor)
        .ok()?;
    String::from_utf8(bytes)
        .ok()?
        .strip_prefix(prefix)
        .map(str::to_string)
}

fn limit_of(params: &PageParams) -> Result<usize, Box<HttpResponse>> {
    match params.limit {
        None => Ok(LIMIT_DEFAULT),
        Some(n) if (1..=LIMIT_MAX).contains(&n) => Ok(n),
        Some(_) => Err(Box::new(problem(
            400,
            "Invalid limit",
            &format!("limit must be between 1 and {LIMIT_MAX}."),
        ))),
    }
}

/// The feed resource behind `id`, when it is a feed the public may read.
async fn public_feed(
    appstate: &AppState,
    id: &str,
) -> AtomicServerResult<Result<atomic_lib::Resource, HttpResponse>> {
    let store = &appstate.store;
    let not_found = || problem(404, "Unknown feed", "There is no public feed with this id.");
    if id.is_empty() || id.contains(['/', ':', '?', '#']) {
        return Ok(Err(not_found()));
    }
    let subject = Subject::from(format!("did:ad:{id}"));
    let Ok(feed) = store.get_resource(&subject).await else {
        return Ok(Err(not_found()));
    };
    let is_feed = feed
        .get(urls::IS_A)
        .ok()
        .and_then(|v| v.to_subjects(None).ok())
        .is_some_and(|classes| classes.iter().any(|c| c == urls::FEED));
    if !is_feed {
        return Ok(Err(not_found()));
    }
    if atomic_lib::hierarchy::check_read(store, &feed, &ForAgent::Public)
        .await
        .is_err()
    {
        return Ok(Err(not_found()));
    }
    // A feed in the Trash (itself or a folder above it) is withdrawn.
    if let Some(drive) = feed.get_drive() {
        if atomic_lib::trash::is_trashed(store, &feed, &drive.to_string(), true) {
            return Ok(Err(not_found()));
        }
    }
    Ok(Ok(feed))
}

fn base_url(appstate: &AppState, id: &str) -> String {
    format!(
        "{}/sync-feed/{id}",
        appstate.store.get_server_url().trim_end_matches('/')
    )
}

/// `GET /sync-feed/{id}`: what this feed offers.
pub async fn handle_service_document(
    appstate: web::Data<AppState>,
    path: web::Path<String>,
) -> AtomicServerResult<HttpResponse> {
    let id = path.into_inner();
    let feed = match public_feed(&appstate, &id).await? {
        Ok(feed) => feed,
        Err(response) => return Ok(response),
    };
    let mut doc = match feed.get(urls::FEED_DESCRIPTION) {
        Ok(atomic_lib::Value::Json(Json::Object(map))) => map.clone(),
        Ok(other) => match serde_json::from_str::<Json>(&other.to_string()) {
            Ok(Json::Object(map)) => map,
            _ => Default::default(),
        },
        Err(_) => Default::default(),
    };
    let base = base_url(&appstate, &id);
    doc.insert("feedUrl".into(), Json::from(format!("{base}/feed")));
    doc.insert("snapshotUrl".into(), Json::from(format!("{base}/snapshot")));
    doc.entry("retentie")
        .or_insert_with(|| Json::from("permanent"));
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "public, max-age=60"))
        .json(Json::Object(doc)))
}

/// `GET /sync-feed/{id}/feed?cursor=&limit=`: the records after `cursor`,
/// oldest first.
pub async fn handle_feed(
    appstate: web::Data<AppState>,
    path: web::Path<String>,
    params: web::Query<PageParams>,
) -> AtomicServerResult<HttpResponse> {
    let id = path.into_inner();
    let feed = match public_feed(&appstate, &id).await? {
        Ok(feed) => feed,
        Err(response) => return Ok(response),
    };
    let limit = match limit_of(&params) {
        Ok(limit) => limit,
        Err(response) => return Ok(*response),
    };
    let after = match params.cursor.as_deref() {
        None | Some("") => 0,
        Some(cursor) => match decode(cursor, "seq:").and_then(|s| s.parse::<u64>().ok()) {
            Some(after) => after,
            None => {
                return Ok(problem(
                    400,
                    "Invalid cursor",
                    "This cursor was not given by this feed; start again from the snapshot.",
                ))
            }
        },
    };
    let subject = feed.get_subject().to_string();
    // The numbering belongs to this server's log. A cursor past its head
    // comes from another log (a restored backup, another server): reading on
    // would skip everything up to that number in silence.
    let head = match appstate.store.feed_head(&subject) {
        Ok(head) => head,
        Err(e) => return Ok(unavailable(&e)),
    };
    if after > head {
        return Ok(problem(
            400,
            "Invalid cursor",
            "This cursor is past the end of this feed; start again from the snapshot.",
        ));
    }
    let page = match appstate.store.feed_page(&subject, after, limit) {
        Ok(page) => page,
        Err(e) => return Ok(unavailable(&e)),
    };
    let cursor = encode(&format!("seq:{}", page.cursor));
    let next = page.has_more.then(|| {
        format!(
            "{}/feed?cursor={cursor}&limit={limit}",
            base_url(&appstate, &id)
        )
    });
    let mut response = HttpResponse::Ok();
    response.insert_header(("Cache-Control", "public, max-age=30"));
    if let Some(next) = &next {
        response.insert_header(("Link", format!("<{next}>; rel=\"next\"")));
    }
    Ok(response.json(json!({
        "records": page.records,
        "cursor": cursor,
        "head": page.head,
        "hasMore": page.has_more,
        "next": next,
    })))
}

/// `GET /sync-feed/{id}/snapshot?cursor=&limit=`: the current record of
/// every published item. `feedCursor` is fixed before the rows are read, so
/// a consumer that continues on the feed from it misses nothing.
pub async fn handle_snapshot(
    appstate: web::Data<AppState>,
    path: web::Path<String>,
    params: web::Query<PageParams>,
) -> AtomicServerResult<HttpResponse> {
    let id = path.into_inner();
    let feed = match public_feed(&appstate, &id).await? {
        Ok(feed) => feed,
        Err(response) => return Ok(response),
    };
    let limit = match limit_of(&params) {
        Ok(limit) => limit,
        Err(response) => return Ok(*response),
    };
    let subject = feed.get_subject().to_string();
    let head = match appstate.store.feed_head(&subject) {
        Ok(head) => head,
        Err(e) => return Ok(unavailable(&e)),
    };
    let after = match params.cursor.as_deref() {
        None | Some("") => None,
        Some(cursor) => match decode(cursor, "entry:") {
            Some(entry) => Some(entry),
            None => {
                return Ok(problem(
                    400,
                    "Invalid cursor",
                    "This cursor was not given by this snapshot.",
                ))
            }
        },
    };
    let page = match appstate
        .store
        .feed_snapshot(&subject, after.as_deref(), limit)
    {
        Ok(page) => page,
        Err(e) => return Ok(unavailable(&e)),
    };
    let cursor = page
        .cursor
        .as_deref()
        .map(|e| encode(&format!("entry:{e}")));
    let next = cursor.as_ref().map(|c| {
        format!(
            "{}/snapshot?cursor={c}&limit={limit}",
            base_url(&appstate, &id)
        )
    });
    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(json!({
            "records": page.records,
            "feedCursor": encode(&format!("seq:{head}")),
            "cursor": cursor,
            "hasMore": cursor.is_some(),
            "next": next,
        })))
}

#[cfg(test)]
mod tests {
    use actix_web::{test, web::Data, App};
    use atomic_lib::{urls, Resource, Storelike, Value};
    use serde_json::{json, Value as Json};

    fn record(key: &str, name: &str) -> Json {
        json!({
            "op": "upsert",
            "resourceType": "Item",
            "resource": { "key": key },
            "data": { "name": name },
        })
    }

    async fn get(
        app: &impl actix_web::dev::Service<
            actix_http::Request,
            Response = actix_web::dev::ServiceResponse,
            Error = actix_web::Error,
        >,
        uri: &str,
    ) -> (u16, Json) {
        let resp = test::call_service(app, test::TestRequest::get().uri(uri).to_request()).await;
        let status = resp.status().as_u16();
        let body = test::read_body(resp).await;
        (status, serde_json::from_slice(&body).unwrap_or(Json::Null))
    }

    #[actix_rt::test]
    async fn a_public_feed_is_served_by_cursor() {
        let appstate = crate::tests::init_test_appstate(&[]).await;
        let store = &appstate.store;
        let id = atomic_lib::utils::random_string(12);
        let feed_subject = format!("did:ad:{id}");
        let mut feed = Resource::new(feed_subject.clone());
        feed.set_unsafe(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::FEED.into()]),
        )
        .unwrap();
        feed.set_unsafe(urls::NAME.into(), Value::String("Test".into()))
            .unwrap();
        feed.set_unsafe(
            urls::READ.into(),
            Value::ResourceArray(vec![urls::PUBLIC_AGENT.into()]),
        )
        .unwrap();
        feed.set_unsafe(
            urls::FEED_DESCRIPTION.into(),
            Value::Json(json!({ "rol": "bronhouder" })),
        )
        .unwrap();
        store.add_resource(&feed).await.unwrap();
        for (n, key) in ["a", "b", "c"].iter().enumerate() {
            let mut entry = Resource::new(format!("did:ad:{id}{key}"));
            entry
                .set_unsafe(
                    urls::IS_A.into(),
                    Value::ResourceArray(vec![urls::FEED_ENTRY.into()]),
                )
                .unwrap();
            entry
                .set_unsafe(
                    urls::PARENT.into(),
                    Value::AtomicUrl(feed_subject.clone().into()),
                )
                .unwrap();
            entry
                .set_unsafe(
                    urls::FEED_RECORD.into(),
                    Value::Json(record(key, &format!("Item {n}"))),
                )
                .unwrap();
            store.add_resource(&entry).await.unwrap();
        }

        let app = test::init_service(
            App::new()
                .app_data(Data::new(appstate.clone()))
                .configure(crate::routes::config_routes),
        )
        .await;

        let (status, doc) = get(&app, &format!("/sync-feed/{id}")).await;
        assert_eq!(status, 200, "{doc}");
        assert_eq!(doc["rol"], "bronhouder");
        assert!(doc["feedUrl"].as_str().unwrap().ends_with("/feed"));

        let (status, snap) = get(&app, &format!("/sync-feed/{id}/snapshot?limit=2")).await;
        assert_eq!(status, 200, "{snap}");
        assert_eq!(snap["records"].as_array().unwrap().len(), 2);
        assert_eq!(snap["hasMore"], true);
        let rest_uri = format!(
            "/sync-feed/{id}/snapshot?limit=2&cursor={}",
            snap["cursor"].as_str().unwrap()
        );
        let (_, rest) = get(&app, &rest_uri).await;
        assert_eq!(rest["records"].as_array().unwrap().len(), 1);
        assert_eq!(rest["hasMore"], false);

        let (status, page) = get(&app, &format!("/sync-feed/{id}/feed?limit=2")).await;
        assert_eq!(status, 200, "{page}");
        assert_eq!(page["head"], 3);
        assert_eq!(page["hasMore"], true);
        let next = format!(
            "/sync-feed/{id}/feed?cursor={}",
            page["cursor"].as_str().unwrap()
        );
        let (_, page2) = get(&app, &next).await;
        assert_eq!(page2["records"][0]["sequenceNumber"], 3);
        assert_eq!(page2["hasMore"], false);
        // The snapshot's feed cursor continues after everything it showed.
        let (_, after_snapshot) = get(
            &app,
            &format!(
                "/sync-feed/{id}/feed?cursor={}",
                snap["feedCursor"].as_str().unwrap()
            ),
        )
        .await;
        assert!(after_snapshot["records"].as_array().unwrap().is_empty());

        let (status, _) = get(&app, &format!("/sync-feed/{id}/feed?cursor=nonsense")).await;
        assert_eq!(status, 400);
        let (status, _) = get(&app, &format!("/sync-feed/{id}/feed?limit=5000")).await;
        assert_eq!(status, 400);
        // A cursor from another log (a restored backup) is refused, not
        // answered with an empty page.
        let beyond = super::encode("seq:500");
        let (status, _) = get(&app, &format!("/sync-feed/{id}/feed?cursor={beyond}")).await;
        assert_eq!(status, 400);

        // A feed the public may not read does not exist for the public.
        feed.set_unsafe(urls::READ.into(), Value::ResourceArray(vec![]))
            .unwrap();
        store.add_resource(&feed).await.unwrap();
        let (status, _) = get(&app, &format!("/sync-feed/{id}/feed")).await;
        assert_eq!(status, 404);
        let (status, _) = get(&app, "/sync-feed/unknown").await;
        assert_eq!(status, 404);
    }
}
