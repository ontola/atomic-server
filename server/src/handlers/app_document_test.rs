//! The public import endpoint must authenticate before attempting outbound I/O.
use actix_web::{http::Method, test, test::TestRequest, web::Data, App};
use atomic_lib::Storelike;

use crate::{appstate::AppState, plugins::test_fixture::fixture};

fn signed(state: &AppState, signed_body: &str, body: &str) -> TestRequest {
    let url = format!("{}/app-public-document", state.config.get_origin());
    let headers = atomic_lib::client::get_authentication_headers_v2(
        "POST",
        &url,
        signed_body.as_bytes(),
        &state.store.get_default_agent().unwrap(),
    )
    .unwrap();
    let url = url::Url::parse(&url).unwrap();
    let mut request = TestRequest::with_uri("/app-public-document")
        .method(Method::POST)
        .insert_header(("Host", url.authority()))
        .insert_header(("Content-Type", "application/json"))
        .set_payload(body.to_owned());
    for (name, value) in headers {
        request = request.insert_header((name, value));
    }
    request
}

#[actix_rt::test]
async fn public_document_requires_authentication_and_binds_the_body() {
    let fixture = fixture("public_document_auth").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    // These are rejected at authentication, before URL parsing or any fetch.
    let body = r#"{"url":"not a URL"}"#;
    let unsigned = test::call_service(
        &service,
        TestRequest::post()
            .uri("/app-public-document")
            .set_payload(body)
            .to_request(),
    )
    .await;
    assert_eq!(unsigned.status(), 401);
    let swapped = test::call_service(
        &service,
        signed(&fixture.appstate, r#"{"url":"different"}"#, body).to_request(),
    )
    .await;
    assert_eq!(swapped.status(), 401);
    assert!(String::from_utf8_lossy(&test::read_body(swapped).await).contains("version 2"));
}

#[actix_rt::test]
async fn public_document_rejects_unknown_fields_and_overlong_urls() {
    let fixture = fixture("public_document_payload").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    for body in [
        r#"{"url":"not a URL","headers":{"Authorization":"secret"}}"#.to_owned(),
        serde_json::json!({"url": "x".repeat(4097)}).to_string(),
    ] {
        let response = test::call_service(
            &service,
            signed(&fixture.appstate, &body, &body).to_request(),
        )
        .await;
        assert_eq!(response.status(), 400);
    }
}
