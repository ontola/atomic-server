//! Route matrix: every endpoint, every way of reaching it, anonymously.
//!
//! The endpoint list is read from the store (`Db::get_endpoints`) and extended
//! with the fixed routes that are not store endpoints, so a new endpoint is
//! covered the moment it is registered. Two properties are checked:
//!
//! 1. **No state changes for an anonymous caller.** Each path is requested with
//!    POST and GET, plain and with dot-segment spellings (`/./x`, `/a/../x`,
//!    `/%2e/x`; `?reset=true` is appended for `/bind-drive`). Afterwards the
//!    drive mapping of the test host and the set of resources are unchanged.
//! 2. **No outbound requests for a caller-supplied URL.** Every URL-taking
//!    query parameter (`subject`, `parent`, `url`, ...) is set to a listener
//!    the test opened and to the cloud metadata address. The listener must see
//!    zero connections.
//!
//! The app is built in-process with the same routes and path middleware as
//! `serve.rs`, so the test needs no network and runs in a few seconds.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use actix_web::{
    middleware::from_fn,
    test::{self, TestRequest},
    web::Data,
    App,
};
use atomic_lib::{Storelike, Value};

/// Routes served by the server itself rather than registered as store endpoints.
const FIXED_PATHS: &[&str] = &[
    "/upload",
    "/commit",
    "/download/files/x",
    "/blob/00",
    "/form/x",
    "/form/x/definition",
    "/form/x/submit",
    "/form/x/challenge",
    "/form/x/image",
    "/genesis",
    "/agent-log",
    "/sync-feed/x",
    "/sync-feed/x/feed",
    "/sync-feed/x/snapshot",
    "/drive-usage",
    "/drive-usage/breakdown",
    "/history-attribution",
    "/shared-with-me",
    "/task-activity",
    "/push-devices",
    "/forget-peer",
    "/iroh-sync",
    "/export",
    "/calendar/x/x.ics",
    "/app-agent",
    "/plugin-secret",
    "/telemetry/client",
    "/search",
    "/",
    "/x",
];

/// Query parameter names (last path segment, lowercased) that carry a URL or a
/// subject. Everything an endpoint declares under one of these names is probed.
const URL_PARAMS: &[&str] = &[
    "subject", "parent", "url", "uri", "drive", "target", "source", "resource", "endpoint",
    "origin",
];

fn short_name(param: &str) -> String {
    param
        .rsplit(['/', '#'])
        .next()
        .unwrap_or(param)
        .to_ascii_lowercase()
}

fn dot_variants(path: &str) -> Vec<String> {
    let suffix = if path == "/bind-drive" {
        "?reset=true"
    } else {
        ""
    };
    let trimmed = path.trim_start_matches('/');
    vec![
        format!("{path}{suffix}"),
        format!("/./{trimmed}{suffix}"),
        format!("/a/../{trimmed}{suffix}"),
        format!("/%2e/{trimmed}{suffix}"),
        format!("/%2E%2e/{trimmed}{suffix}"),
    ]
}

#[actix_rt::test]
async fn anonymous_requests_change_no_state_and_trigger_no_outbound_fetch() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    {
        let hits = hits.clone();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            for mut stream in listener.incoming().flatten() {
                hits.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                );
            }
        });
    }

    let appstate = crate::tests::init_test_appstate(&[]).await;
    let store = appstate.store.clone();
    let (_agent, drive) = store.setup("Matrix Tester").await.unwrap();
    store
        .add_drive_mapping("localhost", &Value::AtomicUrl(drive.clone().into()))
        .unwrap();

    let mut paths: BTreeSet<String> = store
        .get_endpoints()
        .iter()
        .map(|e| e.path.clone())
        .collect();
    paths.extend(FIXED_PATHS.iter().map(|p| p.to_string()));
    assert!(
        paths.contains("/bind-drive"),
        "endpoint list should include /bind-drive: {paths:?}"
    );

    // Query parameters to probe, per GET path: declared by the endpoint, plus
    // the common names for the fixed routes.
    let mut probes: Vec<(String, String)> = Vec::new();
    for endpoint in store.get_endpoints() {
        for param in &endpoint.params {
            if URL_PARAMS.contains(&short_name(param).as_str()) {
                probes.push((endpoint.path.clone(), param.clone()));
                probes.push((endpoint.path.clone(), short_name(param)));
            }
        }
    }
    for path in FIXED_PATHS {
        for name in ["subject", "parent", "url", "drive"] {
            probes.push((path.to_string(), name.to_string()));
        }
    }

    let before_mapping = store.get_drive_did("localhost").await.unwrap();
    let before_resources: BTreeSet<String> = store
        .all_resources(true)
        .map(|r| r.get_subject().to_string())
        .collect();

    let app = test::init_service(
        App::new()
            .app_data(Data::new(appstate))
            .wrap(from_fn(crate::path_guard::reject_dot_segments))
            .configure(crate::handlers::website::content_routes)
            .configure(crate::routes::config_routes),
    )
    .await;

    // Part 1: anonymous POST and GET, plain and with dot segments.
    for path in &paths {
        if path == "/ws" {
            continue;
        }
        for uri in dot_variants(path) {
            let post = TestRequest::post()
                .uri(&uri)
                .insert_header(("Host", "localhost"))
                .insert_header(("Content-Type", "application/json"))
                .set_payload("{\"https://atomicdata.dev/properties/initialDrive\":\"did:ad:evil\"}")
                .to_request();
            let _ = test::try_call_service(&app, post).await;

            let get = TestRequest::get()
                .uri(&uri)
                .insert_header(("Host", "localhost"))
                .insert_header(("Accept", "application/ad+json"))
                .to_request();
            let _ = test::try_call_service(&app, get).await;
        }
    }

    // Part 2: URL-taking parameters pointing at a local listener and at the
    // cloud metadata address.
    let targets = [
        format!("http://127.0.0.1:{port}/"),
        "http://169.254.169.254/".to_string(),
    ];
    for (path, name) in &probes {
        for target in &targets {
            let encoded = urlencoding::encode(target);
            let encoded_name = urlencoding::encode(name);
            let uri = format!("{path}?{encoded_name}={encoded}");
            let get = TestRequest::get()
                .uri(&uri)
                .insert_header(("Host", "localhost"))
                .insert_header(("Accept", "application/ad+json"))
                .to_request();
            let _ = test::try_call_service(&app, get).await;

            let post = TestRequest::post()
                .uri(&uri)
                .insert_header(("Host", "localhost"))
                .insert_header(("Content-Type", "application/json"))
                .set_payload("{}")
                .to_request();
            let _ = test::try_call_service(&app, post).await;
        }
    }

    // Give a stray outbound connection time to arrive.
    std::thread::sleep(std::time::Duration::from_millis(300));

    let after_mapping = store.get_drive_did("localhost").await.unwrap();
    assert_eq!(
        before_mapping.map(|s| s.to_string()),
        after_mapping.map(|s| s.to_string()),
        "an anonymous request changed the drive mapping"
    );
    let after_resources: BTreeSet<String> = store
        .all_resources(true)
        .map(|r| r.get_subject().to_string())
        .collect();
    let created: Vec<_> = after_resources.difference(&before_resources).collect();
    assert!(
        created.is_empty(),
        "an anonymous request created resources: {created:?}"
    );
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "the server connected to a caller-supplied URL"
    );
}
