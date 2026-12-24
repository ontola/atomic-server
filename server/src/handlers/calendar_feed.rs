//! `GET /calendar/{feed}/{token}.ics`: a calendar other apps subscribe to
//! (`atomic_lib::calendar_feed`). A calendar app cannot sign in, so the token
//! in the link is what lets it in; every refusal is the same 404.

use actix_web::{
    http::header::{CacheControl, CacheDirective, ContentType, ETag, EntityTag},
    web, HttpRequest, HttpResponse,
};

use crate::appstate::AppState;

pub async fn handle_calendar_feed(
    path: web::Path<(String, String)>,
    appstate: web::Data<AppState>,
    req: HttpRequest,
) -> HttpResponse {
    let (feed, token) = path.into_inner();
    let subject = format!("{}{feed}", atomic_lib::identifiers::ATOMIC_PREFIX);
    let Some(calendar) = atomic_lib::calendar_feed::render(
        &appstate.store,
        &subject,
        &token,
        atomic_lib::utils::now(),
    )
    .await
    else {
        return HttpResponse::NotFound()
            .insert_header(CacheControl(vec![CacheDirective::NoStore]))
            .body("No calendar here");
    };

    let tag = EntityTag::new_strong(blake3::hash(calendar.as_bytes()).to_hex().to_string());
    // Apps that ask often mostly get told that nothing changed.
    let known = req
        .headers()
        .get("if-none-match")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(',')
                .filter_map(|t| t.trim().parse::<EntityTag>().ok())
                .any(|t| t.weak_eq(&tag))
        });
    let mut response = if known {
        HttpResponse::NotModified()
    } else {
        HttpResponse::Ok()
    };
    response
        .insert_header(ETag(tag))
        .insert_header(CacheControl(vec![
            CacheDirective::Private,
            CacheDirective::NoCache,
        ]));
    if known {
        return response.finish();
    }
    response
        .insert_header(ContentType(
            "text/calendar; charset=utf-8".parse().expect("a mime type"),
        ))
        .body(calendar)
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::{http::StatusCode, test, App};
    use atomic_lib::{calendar_feed::*, urls, Resource, Storelike, Value};

    /// A calendar app has only the link: no agent, no cookie, and an `Accept`
    /// of its own.
    #[actix_web::test]
    async fn a_calendar_app_reads_the_link_and_nothing_else() {
        let fixture = crate::plugins::test_fixture::fixture("calendar_feed").await;
        let store = fixture.appstate.store.clone();
        let agent = store.get_default_agent().unwrap().subject.to_string();
        let only_me = Value::ResourceArray(vec![agent.into()]);
        let create = |props: Vec<(&'static str, Value)>| {
            let store = store.clone();
            async move {
                let mut r = Resource::new("did:ad:placeholder".into());
                for (p, v) in props {
                    r.set_unsafe(p.into(), v).unwrap();
                }
                r.save_as_genesis(&store).await.unwrap();
                r.get_subject().to_string()
            }
        };
        let class = "https://example.test/Event";
        let start = "https://example.test/start";
        let drive = create(vec![
            (urls::IS_A, Value::ResourceArray(vec![urls::DRIVE.into()])),
            (urls::NAME, Value::String("Mine".into())),
            (urls::READ, only_me.clone()),
            (urls::WRITE, only_me),
        ])
        .await;
        create(vec![
            (urls::IS_A, Value::ResourceArray(vec![class.into()])),
            (urls::PARENT, Value::AtomicUrl(drive.as_str().into())),
            (urls::NAME, Value::String("Lunch".into())),
            (start, Value::Timestamp(atomic_lib::utils::now())),
        ])
        .await;
        let token = "t".repeat(43);
        let feed = create(vec![
            (urls::IS_A, Value::ResourceArray(vec![CALENDAR_FEED.into()])),
            (urls::PARENT, Value::AtomicUrl(drive.as_str().into())),
            (urls::NAME, Value::String("Mine".into())),
            (FEED_TOKEN, Value::String(token.clone())),
            (FEED_CLASSES, Value::ResourceArray(vec![class.into()])),
            (
                FEED_SOURCES,
                Value::ResourceArray(vec![drive.as_str().into()]),
            ),
            (
                CALENDAR_MAPPING,
                Value::Json(serde_json::json!({ "start": start })),
            ),
        ])
        .await;

        let app = test::init_service(
            App::new()
                .app_data(web::Data::new(fixture.appstate.clone()))
                .configure(crate::routes::config_routes),
        )
        .await;
        let id = feed.rsplit(':').next().unwrap();
        let get = |token: &str| {
            test::TestRequest::get()
                .uri(&format!(
                    "/calendar/{}/{token}.ics",
                    urlencoding::encode(id)
                ))
                .insert_header(("Host", "localhost"))
                .insert_header(("Accept", "text/html,*/*"))
        };

        let response = test::call_service(&app, get(&token).to_request()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get("content-type").unwrap(),
            "text/calendar; charset=utf-8"
        );
        let tag = response.headers().get("etag").unwrap().clone();
        let body = String::from_utf8(test::read_body(response).await.to_vec()).unwrap();
        assert!(body.starts_with("BEGIN:VCALENDAR\r\n"));
        assert!(body.contains("SUMMARY:Lunch\r\n"), "{body}");

        let again = get(&token).insert_header(("If-None-Match", tag));
        let response = test::call_service(&app, again.to_request()).await;
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);

        let response = test::call_service(&app, get(&"u".repeat(43)).to_request()).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
}
