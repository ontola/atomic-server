//! The HTTP surface an app depends on, exercised against a real store.
//!
//! Kept here rather than in the e2e suite on purpose: none of this needs a
//! browser, and a Playwright run costs a hundred times what these do. What the
//! e2e suite is for is the one thing these cannot reach — an iframe actually
//! loading the module and talking back.

use actix_web::{
    body::MessageBody,
    dev::ServiceResponse,
    test::{self, TestRequest},
    web::Data,
    App,
};
use atomic_lib::{agents::Agent, db::app_agent::AppAgentKey, urls, Storelike, Value};

use crate::appstate::AppState;
use crate::plugins::test_fixture::{fixture, genesis, issue_app_identity, Fixture};

/// An interrupted browser install must be repeatable without changing identity,
/// overwriting a replacement, or undoing revocation.
#[actix_rt::test]
async fn app_key_handover_initializes_once_and_never_revives_a_key() {
    use actix_web::http::Method;
    let fixture = fixture("app_key_handover").await;
    let app = genesis(
        &fixture.appstate.store,
        vec![
            (
                urls::PARENT,
                Value::AtomicUrl(fixture.drive.as_str().into()),
            ),
            (urls::NAME, Value::String("Offline app".into())),
        ],
    )
    .await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let agent = Agent::new(Some("pending app")).unwrap();
    let other = Agent::new(Some("replacement app")).unwrap();
    let payload = |agent: &Agent| {
        serde_json::json!({
            "drive": fixture.drive, "app": app,
            "secret": agent.build_secret().unwrap(), "initializeOnly": true
        })
        .to_string()
    };
    let post = |body: &str| {
        signed_v2("/app-agent", &fixture.appstate, Method::POST, body, body).to_request()
    };
    let query = format!(
        "/app-agent?drive={}&app={}&handover=true",
        urlencoding::encode(&fixture.drive),
        urlencoding::encode(&app)
    );
    let probe = test::call_service(
        &service,
        signed_v2(&query, &fixture.appstate, Method::GET, "", "").to_request(),
    )
    .await;
    assert_eq!(probe.status(), 200);
    let probe: serde_json::Value = serde_json::from_str(&body_of(probe)).unwrap();
    assert_eq!(probe["handover"], "initialize-only-v1");
    assert_eq!(probe["state"], "missing");
    assert!(probe.get("knownAgent").is_none());

    let body = payload(&agent);
    let first = test::call_service(&service, post(&body)).await;
    assert_eq!(first.status(), 200);
    let first = body_of(first);
    let again = test::call_service(&service, post(&body)).await;
    assert_eq!(again.status(), 200);
    assert_eq!(
        body_of(again),
        first,
        "a lost response retries idempotently"
    );
    let replaced = test::call_service(&service, post(&payload(&other))).await;
    assert_eq!(replaced.status(), 409);
    let key = AppAgentKey::new(&fixture.drive, &app);
    assert_eq!(
        fixture
            .appstate
            .store
            .get_app_agent_info(&key)
            .unwrap()
            .unwrap()
            .agent,
        agent.subject.to_string()
    );

    let deleted = test::call_service(
        &service,
        signed_v2(&query, &fixture.appstate, Method::DELETE, "", "").to_request(),
    )
    .await;
    assert_eq!(deleted.status(), 200);
    let stale = test::call_service(&service, post(&body)).await;
    assert_eq!(
        stale.status(),
        409,
        "a queued retry cannot revive a revoked identity"
    );
    assert!(fixture.appstate.store.app_agent_was_revoked(&key).unwrap());
    let probe = test::call_service(
        &service,
        signed_v2(&query, &fixture.appstate, Method::GET, "", "").to_request(),
    )
    .await;
    let probe: serde_json::Value = serde_json::from_str(&body_of(probe)).unwrap();
    assert_eq!(probe["state"], "revoked");
}

/// The key of an agent this node knows may be on another node. The answer says
/// so, with the refusal the app's writes get, so nobody gives it another one.
#[actix_rt::test]
async fn a_missing_key_names_the_agent_this_node_knows() {
    use actix_web::http::Method;
    let fixture = fixture("app_key_known_agent").await;
    let app_agent = issue_app_identity(&fixture).await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let query = format!(
        "/app-agent?drive={}&app={}&handover=true",
        urlencoding::encode(&fixture.drive),
        urlencoding::encode(&fixture.plugin)
    );
    let probe = || async {
        let request = signed_v2(&query, &fixture.appstate, Method::GET, "", "").to_request();
        let answer = body_of(test::call_service(&service, request).await);
        serde_json::from_str::<serde_json::Value>(&answer).unwrap()
    };

    let missing = probe().await;
    assert_eq!(missing["state"], "missing");
    assert_eq!(missing["knownAgent"], app_agent.subject.to_string());
    let refused = crate::plugins::installation::resolve(
        &fixture.appstate.store,
        &fixture.drive,
        &fixture.plugin,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(missing["refusal"], refused);

    let secret = app_agent.build_secret().unwrap();
    fixture
        .appstate
        .store
        .set_app_agent(
            &AppAgentKey::new(&fixture.drive, &fixture.plugin),
            &atomic_lib::db::app_agent::AppAgent::new(app_agent.subject.to_string(), secret, 1),
        )
        .unwrap();
    let active = probe().await;
    assert_eq!(active["state"], "active");
    assert!(active.get("knownAgent").is_none());
}

/// Signs as the store's default agent, the way every other server test does.
fn signed(path: &str, appstate: &AppState) -> TestRequest {
    let origin = appstate.config.get_origin();
    let url = format!("{origin}{path}");
    let headers = atomic_lib::client::get_authentication_headers(
        &url,
        &appstate.store.get_default_agent().unwrap(),
    )
    .expect("auth headers");

    let mut request = TestRequest::with_uri(path);

    for (key, value) in headers {
        request = request.insert_header((key, value));
    }

    if let Ok(parsed) = url::Url::parse(&origin) {
        if let Some(host) = parsed.host_str() {
            let authority = match parsed.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_string(),
            };
            request = request.insert_header(("Host", authority));
        }
    }

    request
}

/// Signs as someone other than this node's own agent — a collaborator.
pub(crate) fn signed_as(path: &str, appstate: &AppState, agent: &Agent) -> TestRequest {
    let origin = appstate.config.get_origin();
    let url = format!("{origin}{path}");
    let headers =
        atomic_lib::client::get_authentication_headers(&url, agent).expect("auth headers");

    let mut request = TestRequest::with_uri(path);

    for (key, value) in headers {
        request = request.insert_header((key, value));
    }

    if let Ok(parsed) = url::Url::parse(&origin) {
        if let Some(host) = parsed.host_str() {
            let authority = match parsed.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_string(),
            };
            request = request.insert_header(("Host", authority));
        }
    }

    request
}

/// Publishes an agent so the server can verify its signatures, and gives it
/// `right` on `target` — which is exactly what the Share dialog does.
pub(super) async fn share(fixture: &Fixture, target: &str, agent: &Agent, right: &str) {
    let mut profile = atomic_lib::Resource::new(agent.subject.to_string());
    profile
        .set_unsafe(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::AGENT.into()]),
        )
        .unwrap();
    profile
        .set_unsafe(
            urls::PUBLIC_KEY.into(),
            Value::String(agent.public_key.clone()),
        )
        .unwrap();
    profile.save(&fixture.appstate.store).await.unwrap();

    let mut resource = fixture
        .appstate
        .store
        .get_resource(&target.into())
        .await
        .unwrap();
    resource
        .push(right, agent.subject.to_string().into(), true)
        .unwrap();
    resource.save(&fixture.appstate.store).await.unwrap();
}

fn create_payload(fixture: &Fixture, app: &str, name: &str) -> String {
    format!(
        r#"{{"drive":{:?},"app":{:?},"op":"create","propVals":{{{:?}:{:?}}}}}"#,
        fixture.drive,
        app,
        urls::NAME,
        name,
    )
}

pub(crate) fn body_of(response: ServiceResponse) -> String {
    let bytes = response
        .into_body()
        .try_into_bytes()
        .expect("a complete body");

    String::from_utf8_lossy(&bytes).to_string()
}

/// An app with a view, its own key, and something of its own to write into.
async fn app_fixture(name: &str) -> (Fixture, String) {
    let mut fixture = fixture(name).await;

    let app = genesis(
        &fixture.appstate.store,
        vec![
            (
                urls::PARENT,
                Value::AtomicUrl(fixture.drive.as_str().into()),
            ),
            (urls::NAME, Value::String("Test app".into())),
        ],
    )
    .await;

    fixture.plugin = genesis(
        &fixture.appstate.store,
        vec![
            (urls::PARENT, Value::AtomicUrl(app.as_str().into())),
            (urls::NAME, Value::String("Test app view".into())),
            (
                fixture.terms.property("plugin-source").unwrap(),
                Value::String("export function view({ root }) { root.textContent = 'hi'; }".into()),
            ),
        ],
    )
    .await;

    let agent = Agent::new(Some("test app")).unwrap();

    // What `createApp` does: the app's DID goes on the app's own write list,
    // so "an app may write its own data" is what the rights walk says rather
    // than a rule stated anywhere else. Rights inherit to its children.
    let mut app_resource = fixture
        .appstate
        .store
        .get_resource(&app.as_str().into())
        .await
        .unwrap();
    app_resource
        .push(urls::WRITE, agent.subject.to_string().into(), true)
        .unwrap();
    app_resource.save(&fixture.appstate.store).await.unwrap();

    fixture
        .appstate
        .store
        .set_app_agent(
            &AppAgentKey::new(&fixture.drive, &app),
            &atomic_lib::db::app_agent::AppAgent::new(
                agent.subject.to_string(),
                agent.build_secret().unwrap(),
                0,
            ),
        )
        .unwrap();

    (fixture, app)
}

#[actix_rt::test]
async fn a_view_is_served_only_to_something_holding_a_token() {
    let (fixture, _app) = app_fixture("app_view_token").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    let query = format!(
        "drive={}&plugin={}",
        urlencoding::encode(&fixture.drive),
        urlencoding::encode(&fixture.plugin),
    );

    // No token: a plugin's source is a resource, so serving it to anyone who
    // can guess a subject would publish drive content.
    let refused = test::call_service(
        &service,
        TestRequest::with_uri(&format!("/plugin-ui?{query}&format=js")).to_request(),
    )
    .await;

    assert_eq!(refused.status(), 401);

    let minted = test::call_service(
        &service,
        signed("/plugin-view-token", &fixture.appstate)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"plugin":{:?}}}"#,
                fixture.drive, fixture.plugin,
            ))
            .to_request(),
    )
    .await;

    assert_eq!(minted.status(), 200);

    let token: serde_json::Value = serde_json::from_str(&body_of(minted)).expect("json");
    let token = token["token"].as_str().expect("a token").to_string();

    let served = test::call_service(
        &service,
        TestRequest::with_uri(&format!("/plugin-ui?{query}&token={token}&format=js")).to_request(),
    )
    .await;

    assert_eq!(served.status(), 200);
    assert!(
        body_of(served).contains("export function view"),
        "the source should come from the resource, not the filesystem",
    );
}

/// The token comes with the hash of the code, and admits only that code: when
/// it changes before the frame loads, the frame says so and runs nothing.
#[actix_rt::test]
async fn a_token_serves_only_the_code_it_was_minted_for() {
    let (fixture, _app) = app_fixture("app_token_code").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    let (token, hash) = mint(&service, &fixture, &fixture.plugin).await;
    let served = serve_js(&service, &fixture, &fixture.plugin, &token).await;
    assert_eq!(hash, blake3::hash(served.as_bytes()).to_hex().to_string());

    let db = &fixture.appstate.store;
    let mut script = db
        .get_resource(&fixture.plugin.as_str().into())
        .await
        .unwrap();
    let changed = "export function view({ root }) { root.textContent = 'changed'; }";
    script
        .set(
            fixture.terms.property("plugin-source").unwrap().into(),
            Value::String(changed.into()),
            db,
        )
        .await
        .unwrap();
    script.save(db).await.unwrap();

    let refused = serve_js(&service, &fixture, &fixture.plugin, &token).await;
    assert!(!refused.contains("'changed'"), "{refused}");
    assert!(refused.contains("This app was just changed. Reload to open it."));

    let (token, now) = mint(&service, &fixture, &fixture.plugin).await;
    assert_ne!(now, hash);
    assert_eq!(
        serve_js(&service, &fixture, &fixture.plugin, &token).await,
        changed
    );
}

/// A plugin without code gets no token, with the reason its frame gave.
#[actix_rt::test]
async fn a_plugin_without_code_gets_no_token() {
    let (fixture, app) = app_fixture("app_token_no_code").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let body = serde_json::json!({ "drive": fixture.drive, "plugin": app });
    let refused = post_json(&service, &fixture, "/plugin-view-token", body).await;
    assert_eq!(refused.status(), 400);
    assert!(body_of(refused).contains("This plugin has no source"));
}

/// A view token for `plugin`, and the hash of the code it is for.
async fn mint(
    service: &impl actix_web::dev::Service<
        actix_http::Request,
        Response = ServiceResponse,
        Error = actix_web::Error,
    >,
    fixture: &Fixture,
    plugin: &str,
) -> (String, String) {
    let body = serde_json::json!({ "drive": fixture.drive, "plugin": plugin });
    let minted = post_json(service, fixture, "/plugin-view-token", body).await;
    assert_eq!(minted.status(), 200);
    let minted: serde_json::Value = serde_json::from_str(&body_of(minted)).expect("json");
    let text = |key: &str| minted[key].as_str().expect(key).to_string();

    (text("token"), text("codeHash"))
}

/// What the frame of `plugin` gets as its module.
async fn serve_js(
    service: &impl actix_web::dev::Service<
        actix_http::Request,
        Response = ServiceResponse,
        Error = actix_web::Error,
    >,
    fixture: &Fixture,
    plugin: &str,
    token: &str,
) -> String {
    let served = test::call_service(
        service,
        TestRequest::with_uri(&format!(
            "/plugin-ui?drive={}&plugin={}&token={token}&format=js",
            urlencoding::encode(&fixture.drive),
            urlencoding::encode(plugin),
        ))
        .to_request(),
    )
    .await;
    assert_eq!(served.status(), 200);

    body_of(served)
}

#[actix_rt::test]
async fn a_token_does_not_open_another_plugin() {
    let (fixture, _app) = app_fixture("app_token_scope").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    let minted = test::call_service(
        &service,
        signed("/plugin-view-token", &fixture.appstate)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"plugin":{:?}}}"#,
                fixture.drive, fixture.plugin,
            ))
            .to_request(),
    )
    .await;

    let token: serde_json::Value = serde_json::from_str(&body_of(minted)).expect("json");
    let token = token["token"].as_str().expect("a token").to_string();

    // A drive with one shared app must not expose every app on it.
    let elsewhere = test::call_service(
        &service,
        TestRequest::with_uri(&format!(
            "/plugin-ui?drive={}&plugin={}&token={token}&format=js",
            urlencoding::encode(&fixture.drive),
            urlencoding::encode("did:ad:someone-elses-plugin"),
        ))
        .to_request(),
    )
    .await;

    assert_eq!(elsewhere.status(), 401);
}

#[actix_rt::test]
async fn an_app_writes_its_own_data_as_itself() {
    let (fixture, app) = app_fixture("app_write_own").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    let response = test::call_service(
        &service,
        signed("/app-write", &fixture.appstate)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"app":{:?},"op":"create","propVals":{{{:?}:"A note"}}}}"#,
                fixture.drive,
                app,
                urls::NAME,
            ))
            .to_request(),
    )
    .await;

    assert_eq!(response.status(), 200, "{}", body_of(response));

    // The point of routing the write through the server at all: the commit is
    // authored by the app, not by the person who happened to open it.
    let written: serde_json::Value = serde_json::from_str(&body_of(response)).expect("json");
    let subject = written["subject"].as_str().expect("a subject");

    let resource = fixture
        .appstate
        .store
        .get_resource(&subject.into())
        .await
        .unwrap();
    let last_commit = resource.get(urls::LAST_COMMIT).unwrap().to_string();
    let commit = fixture
        .appstate
        .store
        .get_resource(&last_commit.as_str().into())
        .await
        .unwrap();

    let app_agent = fixture
        .appstate
        .store
        .get_app_agent_info(&AppAgentKey::new(&fixture.drive, &app))
        .unwrap()
        .unwrap()
        .agent;

    assert_eq!(commit.get(urls::SIGNER).unwrap().to_string(), app_agent);
    assert_ne!(
        commit.get(urls::SIGNER).unwrap().to_string(),
        fixture
            .appstate
            .store
            .get_default_agent()
            .unwrap()
            .subject
            .to_string(),
        "the server signed a write an app decided on",
    );
}

#[actix_rt::test]
async fn an_app_cannot_write_outside_itself() {
    let (fixture, app) = app_fixture("app_write_outside").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    // The caller may write the whole drive. The app may not, and opening an
    // app does not lend it the opener's reach — which is the entire reason an
    // app has an identity of its own.
    let response = test::call_service(
        &service,
        signed("/app-write", &fixture.appstate)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"app":{:?},"op":"create","parent":{:?},"propVals":{{}}}}"#,
                fixture.drive, app, fixture.drive,
            ))
            .to_request(),
    )
    .await;

    assert_eq!(response.status(), 400);
    let body: serde_json::Value = serde_json::from_str(&body_of(response)).unwrap();
    assert_eq!(body["https://atomicdata.dev/properties/errorCode"], 3);
    assert!(
        body["https://atomicdata.dev/properties/description"]
            .as_str()
            .unwrap()
            .contains("https://atomicdata.dev/properties/write"),
        "the refusal should identify the denied write permission",
    );
}

#[actix_rt::test]
async fn an_app_writes_a_table_whose_rights_name_it() {
    let (fixture, app) = app_fixture("app_write_granted_table").await;
    let store = &fixture.appstate.store;
    let table = genesis(
        store,
        vec![
            (
                urls::PARENT,
                Value::AtomicUrl(fixture.drive.as_str().into()),
            ),
            (urls::NAME, Value::String("Someone's table".into())),
        ],
    )
    .await;

    // What adding the app as a tab on the table does in the browser: the
    // app's agent goes on the table's write list. The ordinary rights walk
    // then lets the app write the table's rows, and nothing else changes.
    let agent = store
        .with_app_agent(&AppAgentKey::new(&fixture.drive, &app), |agent| {
            agent.subject.to_string()
        })
        .unwrap()
        .expect("the fixture gave the app a key");
    let mut table_resource = store.get_resource(&table.as_str().into()).await.unwrap();
    table_resource
        .push(urls::WRITE, agent.into(), true)
        .unwrap();
    table_resource.save(store).await.unwrap();

    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let response = test::call_service(
        &service,
        signed("/app-write", &fixture.appstate)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"app":{:?},"op":"create","parent":{:?},"propVals":{{}}}}"#,
                fixture.drive, app, table,
            ))
            .to_request(),
    )
    .await;

    assert_eq!(response.status(), 200, "{}", body_of(response));
}

/// A table outside the app, with the app's agent on its `write`: what adding
/// the app as a tab on it does.
async fn granted_table(fixture: &Fixture, app: &str) -> String {
    let store = &fixture.appstate.store;
    let table = genesis(
        store,
        vec![
            (
                urls::PARENT,
                Value::AtomicUrl(fixture.drive.as_str().into()),
            ),
            (urls::NAME, Value::String("Someone's table".into())),
        ],
    )
    .await;
    let agent = store
        .with_app_agent(&AppAgentKey::new(&fixture.drive, app), |agent| {
            agent.subject.to_string()
        })
        .unwrap()
        .expect("the fixture gave the app a key");
    let mut table_resource = store.get_resource(&table.as_str().into()).await.unwrap();
    table_resource
        .push(urls::WRITE, agent.into(), true)
        .unwrap();
    table_resource.save(store).await.unwrap();
    table
}

#[actix_rt::test]
async fn a_granted_table_still_needs_the_persons_own_write() {
    let (fixture, app) = app_fixture("app_write_granted_read_only").await;
    let table = granted_table(&fixture, &app).await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    // May use the app, may only read the table. The app's grant on the table
    // must not lend this person rights they do not have.
    let reader = Agent::new(Some("reader")).unwrap();
    share(&fixture, &app, &reader, urls::WRITE).await;
    share(&fixture, &table, &reader, urls::READ).await;

    let response = test::call_service(
        &service,
        signed_as("/app-write", &fixture.appstate, &reader)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"app":{:?},"op":"create","parent":{:?},"propVals":{{}}}}"#,
                fixture.drive, app, table,
            ))
            .to_request(),
    )
    .await;

    assert_ne!(response.status(), 200, "{}", body_of(response));
}

#[actix_rt::test]
async fn a_grant_does_not_reach_rights_or_parent() {
    let (fixture, app) = app_fixture("app_write_granted_rights").await;
    let table = granted_table(&fixture, &app).await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let outsider = Agent::new(Some("outsider")).unwrap();

    for (op, payload) in [
        (
            "save write",
            format!(
                r#"{{"drive":{:?},"app":{:?},"op":"save","subject":{:?},"propVals":{{{:?}:[{:?}]}}}}"#,
                fixture.drive,
                app,
                table,
                urls::WRITE,
                outsider.subject.to_string(),
            ),
        ),
        (
            "save parent",
            format!(
                r#"{{"drive":{:?},"app":{:?},"op":"save","subject":{:?},"propVals":{{{:?}:{:?}}}}}"#,
                fixture.drive,
                app,
                table,
                urls::PARENT,
                app,
            ),
        ),
        (
            "remove read",
            format!(
                r#"{{"drive":{:?},"app":{:?},"op":"remove","subject":{:?},"properties":[{:?}]}}"#,
                fixture.drive,
                app,
                table,
                urls::READ,
            ),
        ),
        (
            "create with read",
            format!(
                r#"{{"drive":{:?},"app":{:?},"op":"create","parent":{:?},"propVals":{{{:?}:[{:?}]}}}}"#,
                fixture.drive,
                app,
                table,
                urls::READ,
                outsider.subject.to_string(),
            ),
        ),
        (
            // A `parent` in propVals overrides the one the create names, so
            // checking only the named place would let this row land in the
            // table with a `write` that removing the tab never takes away.
            "create under the app, moved into the table",
            format!(
                r#"{{"drive":{:?},"app":{:?},"op":"create","parent":{:?},"propVals":{{{:?}:{:?},{:?}:[{:?}]}}}}"#,
                fixture.drive,
                app,
                app,
                urls::PARENT,
                table,
                urls::WRITE,
                outsider.subject.to_string(),
            ),
        ),
    ] {
        let response = test::call_service(
            &service,
            signed("/app-write", &fixture.appstate)
                .method(actix_web::http::Method::POST)
                .insert_header(("Content-Type", "application/json"))
                .set_payload(payload)
                .to_request(),
        )
        .await;
        assert_eq!(response.status(), 400, "{op}: {}", body_of(response));
    }

    // Made under the app with rights of its own, which is allowed there, and
    // then moved into the table: refused, the move is a rights change too.
    let write = |payload: String| {
        let service = &service;
        let appstate = &fixture.appstate;
        async move {
            test::call_service(
                service,
                signed("/app-write", appstate)
                    .method(actix_web::http::Method::POST)
                    .insert_header(("Content-Type", "application/json"))
                    .set_payload(payload)
                    .to_request(),
            )
            .await
        }
    };
    let response = write(format!(
        r#"{{"drive":{:?},"app":{:?},"op":"create","parent":{:?},"propVals":{{{:?}:[{:?}]}}}}"#,
        fixture.drive,
        app,
        app,
        urls::WRITE,
        outsider.subject.to_string(),
    ))
    .await;
    assert_eq!(response.status(), 200, "own data may carry its own rights");
    let own: serde_json::Value = test::read_body_json(response).await;
    let own = own["subject"].as_str().unwrap().to_string();
    let response = write(format!(
        r#"{{"drive":{:?},"app":{:?},"op":"save","subject":{:?},"propVals":{{{:?}:{:?}}}}}"#,
        fixture.drive,
        app,
        own,
        urls::PARENT,
        table,
    ))
    .await;
    assert_eq!(response.status(), 400, "move: {}", body_of(response));
    let own_now = fixture
        .appstate
        .store
        .get_resource(&own.as_str().into())
        .await
        .unwrap();
    assert_eq!(own_now.get(urls::PARENT).unwrap().to_string(), app);

    // Ordinary data on the granted table still goes through.
    let response = test::call_service(
        &service,
        signed("/app-write", &fixture.appstate)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"app":{:?},"op":"save","subject":{:?},"propVals":{{{:?}:"Renamed"}}}}"#,
                fixture.drive, app, table, urls::NAME,
            ))
            .to_request(),
    )
    .await;
    assert_eq!(response.status(), 200, "{}", body_of(response));
    let table_now = fixture
        .appstate
        .store
        .get_resource(&table.as_str().into())
        .await
        .unwrap();
    assert!(table_now.get(urls::READ).is_err(), "rights unchanged");
}

/// An app writes its own resource, but its read and write lists, its place and
/// where it was installed from are changed only by the person. The shared host
/// decides, so `/app-write`, a background run and a verdict all follow it.
#[actix_rt::test]
async fn an_apps_own_rights_and_origin_are_the_persons() {
    use crate::plugins::{apply::ApplyHost, store_host::StoreApplyHost};
    use serde_json::json;
    use std::collections::HashMap;
    let (fixture, app) = app_fixture("app_write_itself").await;
    let db = &fixture.appstate.store;
    let origin = genesis(
        db,
        vec![
            (
                urls::PARENT,
                Value::AtomicUrl(fixture.drive.as_str().into()),
            ),
            (
                urls::IS_A,
                Value::ResourceArray(vec![urls::PROPERTY.into()]),
            ),
            (urls::SHORTNAME, Value::Slug("app-catalog-id".into())),
            (urls::DATATYPE_PROP, Value::AtomicUrl(urls::STRING.into())),
            (urls::DESCRIPTION, Value::Markdown("The entry".into())),
        ],
    )
    .await;
    let mut resource = db.get_resource(&app.as_str().into()).await.unwrap();
    resource
        .set_unsafe(origin.clone(), Value::String("pets".into()))
        .unwrap();
    resource.save(db).await.unwrap();
    let before = resource.get(urls::WRITE).unwrap().to_string();

    let person = db.get_default_agent().unwrap().subject;
    let mut host = StoreApplyHost::for_installation(
        db,
        &fixture.drive,
        &app,
        atomic_lib::agents::ForAgent::AgentSubject(person.clone()),
    )
    .await
    .unwrap();
    let person = person.to_string();
    // Another way to write the same subject is the same app.
    for subject in [app.clone(), format!("{app}?from=x")] {
        for (property, value) in [
            (urls::WRITE, json!([person])),
            (urls::READ, json!([person])),
            (urls::PARENT, json!(fixture.plugin)),
            (origin.as_str(), json!("other")),
        ] {
            host.set(&subject, HashMap::from([(property.to_string(), value)]))
                .await
                .unwrap_err();
            host.remove(&subject, vec![property.to_string()])
                .await
                .unwrap_err();
        }
    }
    host.set(
        &app,
        HashMap::from([
            (urls::NAME.to_string(), json!("Renamed")),
            // Sent back as it is.
            (urls::PARENT.to_string(), json!(fixture.drive)),
        ]),
    )
    .await
    .unwrap();

    let now = db.get_resource(&app.as_str().into()).await.unwrap();
    assert_eq!(now.get(urls::NAME).unwrap().to_string(), "Renamed");
    assert_eq!(now.get(urls::WRITE).unwrap().to_string(), before);
    assert_eq!(now.get(&origin).unwrap().to_string(), "pets");

    // All of it sent back as it is: nothing to write.
    let same = [
        (urls::NAME.to_string(), json!("Renamed")),
        (origin.clone(), json!("pets")),
    ];
    host.set(&app, HashMap::from(same)).await.unwrap();
    let after = db.get_resource(&app.as_str().into()).await.unwrap();
    assert_eq!(
        after.get(urls::LAST_COMMIT).unwrap().to_string(),
        now.get(urls::LAST_COMMIT).unwrap().to_string()
    );
}

/// What a person allows when an app asks to change their table: its rows, not
/// the table itself or its views. And nothing any more once it is taken back.
#[actix_rt::test]
async fn a_grant_on_a_table_is_for_its_rows() {
    let (fixture, app) = app_fixture("app_write_granted_rows").await;
    let store = &fixture.appstate.store;
    let table = granted_table(&fixture, &app).await;
    let typed = |class: &str| Value::ResourceArray(vec![class.to_string().into()]);
    let mut resource = store.get_resource(&table.as_str().into()).await.unwrap();
    resource
        .set_unsafe(urls::IS_A.into(), typed(urls::TABLE))
        .unwrap();
    resource
        .set_unsafe(
            urls::CLASSTYPE_PROP.into(),
            Value::AtomicUrl(urls::CLASS.into()),
        )
        .unwrap();
    resource.save(store).await.unwrap();
    let view = genesis(
        store,
        vec![
            (urls::PARENT, Value::AtomicUrl(table.as_str().into())),
            (urls::IS_A, typed("https://atomicdata.dev/classes/View")),
            (urls::NAME, Value::String("Board".into())),
            (
                "https://atomicdata.dev/properties/view-kind",
                Value::String("board".into()),
            ),
        ],
    )
    .await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let write = |request: serde_json::Value| {
        let service = &service;
        let fixture = &fixture;
        let mut body = request;
        body["drive"] = fixture.drive.as_str().into();
        body["app"] = app.as_str().into();
        async move {
            let response = test::call_service(
                service,
                signed("/app-write", &fixture.appstate)
                    .method(actix_web::http::Method::POST)
                    .insert_header(("Content-Type", "application/json"))
                    .set_payload(body.to_string())
                    .to_request(),
            )
            .await;
            let status = response.status().as_u16();
            (status, body_of(response))
        }
    };
    let rename = |subject: &str| {
        serde_json::json!({
            "op": "save", "subject": subject, "propVals": { urls::NAME: "Renamed" },
        })
    };

    let (status, made) =
        write(serde_json::json!({ "op": "create", "parent": table, "propVals": {} })).await;
    assert_eq!(status, 200, "{made}");
    let made: serde_json::Value = serde_json::from_str(&made).unwrap();
    let row = made["subject"].as_str().unwrap().to_string();
    let (status, body) = write(rename(&row)).await;
    assert_eq!(status, 200, "{body}");

    for request in [
        rename(&table),
        serde_json::json!({ "op": "remove", "subject": table, "properties": [urls::NAME] }),
        serde_json::json!({ "op": "destroy", "subject": table }),
        serde_json::json!({ "op": "setMarkdown", "subject": table, "markdown": "Gone" }),
        rename(&view),
        serde_json::json!({ "op": "destroy", "subject": view }),
    ] {
        let (status, body) = write(request.clone()).await;
        assert_eq!(status, 400, "{request}: {body}");
        assert!(body.contains("not the table itself"), "{body}");
    }

    let mut resource = store.get_resource(&table.as_str().into()).await.unwrap();
    resource.remove_propval(urls::WRITE).unwrap();
    resource.save(store).await.unwrap();
    let new_row = serde_json::json!({ "op": "create", "parent": table, "propVals": {} });
    for request in [new_row, rename(&table)] {
        let (status, body) = write(request.clone()).await;
        assert_ne!(status, 200, "{request}: {body}");
    }
}

#[actix_rt::test]
async fn a_deleted_app_cannot_use_its_grant() {
    let (fixture, app) = app_fixture("app_write_granted_deleted").await;
    let table = granted_table(&fixture, &app).await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    // Uninstalling deletes the app. Its agent may still be named on the
    // table's `write`, but nothing can write as it any more.
    fixture
        .appstate
        .store
        .get_resource(&app.as_str().into())
        .await
        .unwrap()
        .destroy(&fixture.appstate.store)
        .await
        .unwrap();

    let response = test::call_service(
        &service,
        signed("/app-write", &fixture.appstate)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"app":{:?},"op":"create","parent":{:?},"propVals":{{}}}}"#,
                fixture.drive, app, table,
            ))
            .to_request(),
    )
    .await;
    assert_ne!(response.status(), 200, "{}", body_of(response));
}

#[actix_rt::test]
async fn an_app_with_no_key_is_told_so() {
    let fixture = fixture("app_write_keyless").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    let response = test::call_service(
        &service,
        signed("/app-write", &fixture.appstate)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"app":{:?},"op":"create","propVals":{{}}}}"#,
                fixture.drive, fixture.drive,
            ))
            .to_request(),
    )
    .await;

    assert_eq!(response.status(), 400);
    assert!(body_of(response).contains("no key of its own"));
}

#[actix_rt::test]
async fn someone_the_app_was_shared_with_can_use_it() {
    let (fixture, app) = app_fixture("app_shared_write").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    // Sharing an app is sharing a resource: the same rights arrays, the same
    // dialog, no mechanism of its own.
    let collaborator = Agent::new(Some("collaborator")).unwrap();
    share(&fixture, &app, &collaborator, urls::WRITE).await;

    // Opening it first: the view is a child of the app, so read inherits down
    // the parent chain and sharing the app shares the screen with it. Nothing
    // has to be shared twice.
    let opened = test::call_service(
        &service,
        signed_as("/plugin-view-token", &fixture.appstate, &collaborator)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(format!(
                r#"{{"drive":{:?},"plugin":{:?}}}"#,
                fixture.drive, fixture.plugin,
            ))
            .to_request(),
    )
    .await;

    assert_eq!(opened.status(), 200, "{}", body_of(opened));

    let response = test::call_service(
        &service,
        signed_as("/app-write", &fixture.appstate, &collaborator)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(create_payload(&fixture, &app, "Added by a collaborator"))
            .to_request(),
    )
    .await;

    assert_eq!(response.status(), 200, "{}", body_of(response));

    // Still authored by the app, not by whoever happened to click. Two people
    // using one app produce one voice, which is what makes its data coherent.
    let written: serde_json::Value = serde_json::from_str(&body_of(response)).expect("json");
    let subject = written["subject"].as_str().expect("a subject");
    let resource = fixture
        .appstate
        .store
        .get_resource(&subject.into())
        .await
        .unwrap();
    let commit = fixture
        .appstate
        .store
        .get_resource(
            &resource
                .get(urls::LAST_COMMIT)
                .unwrap()
                .to_string()
                .as_str()
                .into(),
        )
        .await
        .unwrap();

    let app_agent = fixture
        .appstate
        .store
        .get_app_agent_info(&AppAgentKey::new(&fixture.drive, &app))
        .unwrap()
        .unwrap()
        .agent;

    assert_eq!(commit.get(urls::SIGNER).unwrap().to_string(), app_agent);
    assert_ne!(
        commit.get(urls::SIGNER).unwrap().to_string(),
        collaborator.subject.to_string(),
    );
}

#[actix_rt::test]
async fn read_only_means_look_not_touch() {
    let (fixture, app) = app_fixture("app_shared_read").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    // Shared to look at. An app's buttons must not be a way around that.
    let onlooker = Agent::new(Some("onlooker")).unwrap();
    share(&fixture, &app, &onlooker, urls::READ).await;

    let response = test::call_service(
        &service,
        signed_as("/app-write", &fixture.appstate, &onlooker)
            .method(actix_web::http::Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(create_payload(&fixture, &app, "Should not exist"))
            .to_request(),
    )
    .await;

    assert_eq!(response.status(), 401, "{}", body_of(response));
}

/// A version 2 request signature (ontola/atomic-plugins#54): covers method
/// and body as well as the URL. `sign_body` is what the signer thinks it
/// sent; `send_body` is what actually goes over the wire.
pub(super) fn signed_v2(
    path: &str,
    appstate: &AppState,
    method: actix_web::http::Method,
    sign_body: &str,
    send_body: &str,
) -> TestRequest {
    let origin = appstate.config.get_origin();
    let url = format!("{origin}{path}");
    let headers = atomic_lib::client::get_authentication_headers_v2(
        method.as_str(),
        &url,
        sign_body.as_bytes(),
        &appstate.store.get_default_agent().unwrap(),
    )
    .expect("auth headers");

    let mut request = TestRequest::with_uri(path)
        .method(method)
        .insert_header(("Content-Type", "application/json"))
        .set_payload(send_body.to_string());

    for (key, value) in headers {
        request = request.insert_header((key, value));
    }

    if let Ok(parsed) = url::Url::parse(&origin) {
        if let Some(host) = parsed.host_str() {
            let authority = match parsed.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_string(),
            };
            request = request.insert_header(("Host", authority));
        }
    }

    request
}

/// `/plugin-view-token` and `/app-agent` accept a version 2 signature, and
/// check the body with it: the same headers on a different body are refused.
/// Version 1 keeps working on both (not required yet).
#[actix_rt::test]
async fn v2_signatures_bind_the_body() {
    use actix_web::http::Method;

    let (fixture, app) = app_fixture("app_v2_signatures").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    let body = format!(
        r#"{{"drive":{:?},"plugin":{:?}}}"#,
        fixture.drive, fixture.plugin,
    );
    let ok = test::call_service(
        &service,
        signed_v2(
            "/plugin-view-token",
            &fixture.appstate,
            Method::POST,
            &body,
            &body,
        )
        .to_request(),
    )
    .await;
    assert_eq!(ok.status(), 200, "{}", body_of(ok));

    let other = format!(
        r#"{{"drive":{:?},"plugin":{:?} }}"#,
        fixture.drive, fixture.plugin,
    );
    let swapped = test::call_service(
        &service,
        signed_v2(
            "/plugin-view-token",
            &fixture.appstate,
            Method::POST,
            &body,
            &other,
        )
        .to_request(),
    )
    .await;
    assert_eq!(swapped.status(), 401, "a different body than was signed");
    assert!(body_of(swapped).contains("version 2"));

    // The method is covered too.
    let wrong_method = test::call_service(
        &service,
        signed_v2(
            "/plugin-view-token",
            &fixture.appstate,
            Method::PUT,
            &body,
            &body,
        )
        .method(Method::POST)
        .to_request(),
    )
    .await;
    assert_eq!(wrong_method.status(), 401);

    // `/app-agent`: the key a captured v1 proof could have swapped. A GET
    // (empty body) works as v2, and a POST whose secret differs from the one
    // signed is refused before anything is stored.
    let query = format!(
        "/app-agent?drive={}&app={}",
        urlencoding::encode(&fixture.drive),
        urlencoding::encode(&app),
    );
    let read = test::call_service(
        &service,
        signed_v2(&query, &fixture.appstate, Method::GET, "", "").to_request(),
    )
    .await;
    assert_eq!(read.status(), 200, "{}", body_of(read));

    let before = fixture
        .appstate
        .store
        .get_app_agent_info(&AppAgentKey::new(&fixture.drive, &app))
        .unwrap()
        .unwrap()
        .agent;
    let signed_secret = Agent::new(None).unwrap().build_secret().unwrap();
    let attacker_secret = Agent::new(None).unwrap().build_secret().unwrap();
    let set = |secret: &str| {
        format!(
            r#"{{"drive":{:?},"app":{:?},"secret":{:?}}}"#,
            fixture.drive, app, secret
        )
    };
    let refused = test::call_service(
        &service,
        signed_v2(
            "/app-agent",
            &fixture.appstate,
            Method::POST,
            &set(&signed_secret),
            &set(&attacker_secret),
        )
        .to_request(),
    )
    .await;
    assert_eq!(refused.status(), 401);
    let after = fixture
        .appstate
        .store
        .get_app_agent_info(&AppAgentKey::new(&fixture.drive, &app))
        .unwrap()
        .unwrap()
        .agent;
    assert_eq!(before, after, "nothing was stored");

    // Version 1 still works where v2 is accepted.
    let v1 = test::call_service(
        &service,
        signed("/plugin-view-token", &fixture.appstate)
            .method(Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(body.clone())
            .to_request(),
    )
    .await;
    assert_eq!(v1.status(), 200);
}

/// An endpoint that does not bind method and body yet refuses a v2
/// signature outright instead of checking it as v1, and an unknown version
/// is refused everywhere. `/upload` is the one that stays on v1: it streams a
/// multipart body, so there is nothing buffered to hash.
#[actix_rt::test]
async fn v2_is_never_downgraded_to_v1() {
    use actix_web::http::Method;

    let (fixture, _app) = app_fixture("app_v2_downgrade").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    let path = format!("/upload?parent={}", urlencoding::encode(&fixture.drive));
    let multipart = "--b\r\nContent-Disposition: form-data; name=\"f\"; filename=\"a.txt\"\r\n\r\nhi\r\n--b--\r\n";
    let unbound = test::call_service(
        &service,
        signed_v2(&path, &fixture.appstate, Method::POST, multipart, multipart)
            .insert_header(("Content-Type", "multipart/form-data; boundary=b"))
            .to_request(),
    )
    .await;
    assert_eq!(unbound.status(), 401);
    assert!(
        body_of(unbound).contains("does not check version 2"),
        "the caller is told to sign with version 1"
    );

    let body = format!(
        r#"{{"drive":{:?},"plugin":{:?}}}"#,
        fixture.drive, fixture.plugin,
    );
    let unknown = test::call_service(
        &service,
        signed("/plugin-view-token", &fixture.appstate)
            .method(Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .insert_header(("x-atomic-signature-version", "3"))
            .set_payload(body.clone())
            .to_request(),
    )
    .await;
    assert_eq!(unknown.status(), 401);

    // A v1 proof labelled as v2 is checked as v2, and fails.
    let relabelled = test::call_service(
        &service,
        signed("/plugin-view-token", &fixture.appstate)
            .method(Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .insert_header(("x-atomic-signature-version", "2"))
            .set_payload(body)
            .to_request(),
    )
    .await;
    assert_eq!(relabelled.status(), 401);
}

/// A plugin write route that takes a JSON body (`/plugin-schedule`) accepts a
/// version 2 signature and checks the body with it: the same headers on a
/// different body are refused, which is the replay a version 1 proof allows.
/// Version 1 keeps working.
#[actix_rt::test]
async fn plugin_routes_bind_the_body_with_v2() {
    use actix_web::http::Method;

    let (fixture, _app) = app_fixture("plugin_v2_signatures").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let body = |interval: &str| {
        format!(
            r#"{{"drive":{:?},"plugin":{:?},"intervalSeconds":{interval}}}"#,
            fixture.drive, fixture.plugin,
        )
    };
    let stop = body("null");

    let ok = test::call_service(
        &service,
        signed_v2(
            "/plugin-schedule",
            &fixture.appstate,
            Method::POST,
            &stop,
            &stop,
        )
        .to_request(),
    )
    .await;
    assert_eq!(ok.status(), 200, "{}", body_of(ok));

    // Signed for "stop", sent as "every 60 seconds": refused, and nothing set.
    let swapped = test::call_service(
        &service,
        signed_v2(
            "/plugin-schedule",
            &fixture.appstate,
            Method::POST,
            &stop,
            &body("60"),
        )
        .to_request(),
    )
    .await;
    assert_eq!(swapped.status(), 401, "a different body than was signed");
    assert!(body_of(swapped).contains("version 2"));
    let key =
        atomic_lib::db::plugin_schedule::PluginScheduleKey::new(&fixture.drive, &fixture.plugin);
    assert!(fixture
        .appstate
        .store
        .get_plugin_schedule(&key)
        .unwrap()
        .is_none());

    let v1 = test::call_service(
        &service,
        signed("/plugin-schedule", &fixture.appstate)
            .method(Method::POST)
            .insert_header(("Content-Type", "application/json"))
            .set_payload(stop.clone())
            .to_request(),
    )
    .await;
    assert_eq!(v1.status(), 200, "{}", body_of(v1));

    // A body that is not JSON is a 400, not a crash.
    let garbled = test::call_service(
        &service,
        signed_v2(
            "/plugin-schedule",
            &fixture.appstate,
            Method::POST,
            "{",
            "{",
        )
        .to_request(),
    )
    .await;
    assert_eq!(garbled.status(), 400);
}

/// The page asked the person before it sent this, so the server takes it: only
/// a run with nobody there is held to a list (`app_background_test.rs`).
#[actix_rt::test]
async fn an_app_a_person_uses_saves_what_is_on_another_server() {
    let (fixture, app) = app_fixture("app_write_elsewhere").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let there = "https://other.example/a.png";
    let body = serde_json::json!({
        "drive": fixture.drive, "app": app, "op": "create",
        "propVals": {
            urls::NAME: "A row",
            "https://atomicdata.dev/properties/icon": there,
            urls::DESCRIPTION: format!("![a]({there})"),
        },
    });
    let response = post_json(&service, &fixture, "/app-write", body).await;
    assert_eq!(response.status(), 200, "{}", body_of(response));
}

/// The server answers 404 for a named app or plugin that it does not hold.
#[actix_rt::test]
async fn a_named_resource_on_another_host_is_never_requested() {
    let (fixture, _app) = app_fixture("never_requested").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    // The address guard would refuse this one with another error, so a 404
    // means that no fetch was attempted.
    let elsewhere = "http://127.0.0.1:1/app";

    let drive = &fixture.drive;
    for (path, body) in [
        (
            "/plugin-schedule",
            format!(r#"{{"drive":{drive:?},"plugin":{elsewhere:?},"intervalSeconds":null}}"#),
        ),
        (
            "/plugin-run",
            format!(r#"{{"drive":{drive:?},"plugin":{elsewhere:?},"source":"","input":""}}"#),
        ),
        (
            "/app-write",
            format!(r#"{{"drive":{drive:?},"app":{elsewhere:?},"op":"create","propVals":{{}}}}"#),
        ),
        (
            "/plugin-view-token",
            format!(r#"{{"drive":{drive:?},"plugin":{elsewhere:?}}}"#),
        ),
        (
            "/app-document-markdown",
            format!(r#"{{"subject":{elsewhere:?}}}"#),
        ),
        (
            "/app-background",
            format!(r#"{{"drive":{drive:?},"app":{elsewhere:?},"op":"state"}}"#),
        ),
    ] {
        let response = test::call_service(
            &service,
            TestRequest::with_uri(path)
                .method(actix_web::http::Method::POST)
                .insert_header(("Content-Type", "application/json"))
                .set_payload(body)
                .to_request(),
        )
        .await;
        assert_eq!(response.status(), 404, "{path}: {}", body_of(response));
    }
}

/// Publishes a package with a `ui.js` view (and, `with_wasm`, a server
/// module) and installs it in the fixture's drive. Returns the Installation.
async fn install_view_package(fixture: &Fixture, with_wasm: bool) -> String {
    install_view_package_with(fixture, with_wasm, serde_json::json!({}))
        .await
        .unwrap()
}

/// [`install_view_package`], with `extra` merged into its `plugin.json`.
async fn install_view_package_with(
    fixture: &Fixture,
    with_wasm: bool,
    extra: serde_json::Value,
) -> atomic_lib::errors::AtomicResult<String> {
    use std::io::Write;

    let db = &fixture.appstate.store;
    let mut plugin_json = serde_json::json!({
        "name": "module",
        "namespace": "example",
        "version": "1.0.0",
        "description": "A view in a package",
        "author": "Ontola",
        "permissions": [{"permission": "custom-view", "reason": "its view is a table tab"}],
    });
    for (key, value) in extra.as_object().expect("an object") {
        plugin_json[key] = value.clone();
    }
    let mut files = vec![
        ("plugin.json", plugin_json.to_string().into_bytes()),
        (
            "ui.js",
            b"export function view({ root }) { root.textContent = 'packaged'; }".to_vec(),
        ),
    ];
    if with_wasm {
        files.push((
            "plugin.wasm",
            include_bytes!("../../../testdata/host-abi/module.wasm").to_vec(),
        ));
    }
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, bytes) in files {
        zip.start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&bytes).unwrap();
    }
    let package = zip.finish().unwrap().into_inner();
    let (id, _, _) = crate::plugins::release::publish_package(db, &package, None).await?;
    Ok(genesis(
        db,
        vec![
            (
                urls::IS_A,
                Value::ResourceArray(vec![urls::INSTALLATION.into()]),
            ),
            (
                urls::PARENT,
                Value::AtomicUrl(fixture.drive.as_str().into()),
            ),
            (urls::NAME, Value::String("module".into())),
            (urls::NAMESPACE, Value::String("example".into())),
            (urls::RELEASE_PROP, Value::String(id.clone())),
            (urls::RELEASE_ID, Value::String(id)),
            (urls::INSTALLATION_STATUS, Value::String("active".into())),
            (
                urls::GRANTS,
                Value::Json(serde_json::json!(["custom-view"])),
            ),
        ],
    )
    .await)
}

/// A packaged plugin's Installation, as a frame's `app`: one shared Release
/// holds its `ui.js`, so its view is served from that package rather than from
/// a source string copied into the drive.
#[actix_rt::test]
async fn an_installation_view_is_served_from_its_release() {
    let fixture = fixture("installation_view").await;
    let installation = install_view_package(&fixture, true).await;
    assert_installation_view_served(&fixture, &installation).await;
}

/// A package that is only a view (no `plugin.wasm`) installs with its own
/// identity, registers no class extender, and serves its view the same way.
#[actix_rt::test]
async fn a_view_only_package_installs_and_serves_its_view() {
    let fixture = fixture("view_only_package").await;
    let installation = install_view_package(&fixture, false).await;
    assert!(
        fixture
            .appstate
            .store
            .get_class_extenders_on_drive(&fixture.drive)
            .is_empty(),
        "a view-only package runs nothing on the server",
    );
    assert_installation_view_served(&fixture, &installation).await;
}

/// The classes a view-only package's `viewClasses` names.
const VIEW_CLASSES: [&str; 2] = [
    "https://example.com/classes/Platform",
    "https://example.com/classes/Principal",
];

async fn plugin_list(fixture: &Fixture) -> serde_json::Value {
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let listed = test::call_service(
        &service,
        signed(
            &format!("/plugin-list?drive={}", urlencoding::encode(&fixture.drive)),
            &fixture.appstate,
        )
        .to_request(),
    )
    .await;
    assert_eq!(listed.status(), 200);
    serde_json::from_str(&body_of(listed)).expect("json")
}

/// A view-only package that names `viewClasses` is listed as the default view
/// of those classes, by its Installation, so a resource of one opens in it.
#[actix_rt::test]
async fn a_view_only_package_is_the_default_view_of_its_view_classes() {
    let fixture = fixture("view_classes_listed").await;
    let installation = install_view_package_with(
        &fixture,
        false,
        serde_json::json!({ "viewClasses": VIEW_CLASSES }),
    )
    .await
    .unwrap();

    let list = plugin_list(&fixture).await;
    let item = list
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["app"] == installation.as_str())
        .unwrap_or_else(|| panic!("the Installation is listed: {list}"));
    assert_eq!(item["classes"], serde_json::json!(VIEW_CLASSES));
    assert_eq!(item["plugin"], "example.module");
    assert_eq!(item["resource"], installation.as_str());
}

/// Without `viewClasses` a view-only package is only a table tab: it is the
/// default view of nothing.
#[actix_rt::test]
async fn a_view_only_package_without_view_classes_is_not_listed() {
    let fixture = fixture("view_classes_absent").await;
    install_view_package(&fixture, false).await;
    assert_eq!(plugin_list(&fixture).await, serde_json::json!([]));
}

/// A paused Installation's view is not offered as anyone's default view.
#[actix_rt::test]
async fn a_paused_installation_is_not_a_default_view() {
    let fixture = fixture("view_classes_paused").await;
    let installation = install_view_package_with(
        &fixture,
        false,
        serde_json::json!({ "viewClasses": VIEW_CLASSES }),
    )
    .await
    .unwrap();
    let db = &fixture.appstate.store;
    let mut resource = db
        .get_resource(&installation.as_str().into())
        .await
        .unwrap();
    resource
        .set(
            urls::INSTALLATION_STATUS.into(),
            Value::String("paused".into()),
            db,
        )
        .await
        .unwrap();
    resource.save(db).await.unwrap();
    assert_eq!(plugin_list(&fixture).await, serde_json::json!([]));
}

/// `viewClasses` is for view-only packages: a package with a server module
/// declares what it extends through the module itself.
#[actix_rt::test]
async fn a_server_module_cannot_declare_view_classes() {
    let fixture = fixture("view_classes_wasm").await;
    let err = install_view_package_with(
        &fixture,
        true,
        serde_json::json!({ "viewClasses": VIEW_CLASSES }),
    )
    .await
    .unwrap_err();
    assert!(
        err.message
            .contains("viewClasses is only for view-only packages"),
        "{}",
        err.message
    );
}

/// `viewClasses` entries are class URLs.
#[actix_rt::test]
async fn view_classes_must_be_class_urls() {
    let fixture = fixture("view_classes_invalid").await;
    for (classes, expected) in [
        (serde_json::json!("https://example.com/c"), "must be a list"),
        (serde_json::json!(["not a url"]), "relative URL"),
        (serde_json::json!(["mailto:a@b.c"]), "must be class URLs"),
        (
            serde_json::json!(["https://example.com/c", "https://example.com/c"]),
            "must be unique",
        ),
        (serde_json::json!([]), "at least one class URL"),
    ] {
        let err = install_view_package_with(
            &fixture,
            false,
            serde_json::json!({ "viewClasses": classes }),
        )
        .await
        .unwrap_err();
        assert!(err.message.contains(expected), "{classes}: {}", err.message);
    }
}

/// A view-only package publishing `plugin.json` with these permissions.
async fn publish_view_only(
    fixture: &Fixture,
    permissions: serde_json::Value,
) -> atomic_lib::errors::AtomicResult<(
    String,
    atomic_lib::db::plugin_release::PluginRelease,
    crate::plugins::manifest::Manifest,
)> {
    use std::io::Write;

    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    zip.start_file("plugin.json", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip.write_all(
        serde_json::json!({
            "name": "view",
            "namespace": "example",
            "version": "1.0.0",
            "description": "A view and nothing else",
            "author": "Ontola",
            "permissions": permissions,
        })
        .to_string()
        .as_bytes(),
    )
    .unwrap();
    zip.start_file("ui.js", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"export function view() {}").unwrap();
    let package = zip.finish().unwrap().into_inner();
    crate::plugins::release::publish_package(&fixture.appstate.store, &package, None).await
}

#[actix_rt::test]
async fn a_view_only_package_cannot_ask_for_server_rights() {
    let fixture = fixture("view_only_server_rights").await;
    for permission in [
        "network",
        "storage",
        "full-drive-access",
        "extended-fuel",
        "extended-memory",
    ] {
        let err = publish_view_only(
            &fixture,
            serde_json::json!([
                {"permission": "custom-view", "reason": "its view"},
                {"permission": permission, "reason": "asked for anyway"},
            ]),
        )
        .await
        .unwrap_err();
        assert!(
            err.message.contains(&format!(
                "A view-only package cannot request '{permission}'"
            )),
            "{permission}: {}",
            err.message
        );
    }
}

#[actix_rt::test]
async fn a_view_only_release_is_never_activated_as_a_module() {
    let fixture = fixture("view_only_activate").await;
    let (id, release, _) = publish_view_only(
        &fixture,
        serde_json::json!([{"permission": "custom-view", "reason": "its view"}]),
    )
    .await
    .unwrap();
    assert!(!crate::plugins::wasm::is_server_module(&release));
    let dir = tempfile::tempdir().unwrap();
    let err = crate::plugins::wasm::activate_module(
        &fixture.appstate.store,
        fixture.drive.as_str(),
        "did:ad:installation",
        &id,
        &release,
        dir.path(),
        dir.path(),
        &std::sync::Arc::default(),
    )
    .await
    .unwrap_err();
    assert!(
        err.message.contains("no module to activate"),
        "{}",
        err.message
    );
}

async fn assert_installation_view_served(fixture: &Fixture, installation: &str) {
    let db = &fixture.appstate.store;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let (token, hash) = mint(&service, fixture, installation).await;
    let served = serve_js(&service, fixture, installation, &token).await;
    assert!(served.contains("'packaged'"));
    assert_eq!(hash, blake3::hash(served.as_bytes()).to_hex().to_string());

    // The frame writes as the Installation's own agent, which activation gave it.
    assert!(db
        .get_app_agent_info(&AppAgentKey::new(&fixture.drive, installation))
        .unwrap()
        .is_some());
}

/// Without `plugin.wasm` a package must at least be a view.
#[actix_rt::test]
async fn a_package_with_neither_module_nor_view_is_refused() {
    use std::io::Write;

    let fixture = fixture("empty_package").await;
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    zip.start_file("plugin.json", zip::write::SimpleFileOptions::default())
        .unwrap();
    zip.write_all(
        serde_json::json!({
            "name": "empty",
            "namespace": "example",
            "version": "1.0.0",
            "description": "Nothing in it",
            "author": "Ontola",
        })
        .to_string()
        .as_bytes(),
    )
    .unwrap();
    let package = zip.finish().unwrap().into_inner();
    let err = crate::plugins::release::publish_package(&fixture.appstate.store, &package, None)
        .await
        .unwrap_err();
    assert!(
        err.message.contains("Missing plugin.wasm"),
        "{}",
        err.message
    );
}

/// `POST` to an app endpoint with a JSON body, signed by the node's agent.
pub(super) async fn post_json(
    service: &impl actix_web::dev::Service<
        actix_http::Request,
        Response = ServiceResponse,
        Error = actix_web::Error,
    >,
    fixture: &Fixture,
    path: &str,
    body: serde_json::Value,
) -> ServiceResponse {
    let body = body.to_string();

    test::call_service(
        service,
        signed_v2(
            path,
            &fixture.appstate,
            actix_web::http::Method::POST,
            &body,
            &body,
        )
        .to_request(),
    )
    .await
}

/// An app writes a document's body from Markdown, as itself and on top of
/// the body that was there, and reads it back as Markdown.
#[actix_rt::test]
async fn an_app_writes_and_reads_a_body_as_markdown() {
    let (fixture, app) = app_fixture("app_markdown").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    let created = post_json(
        &service,
        &fixture,
        "/app-write",
        serde_json::json!({
            "drive": fixture.drive, "app": app, "op": "create",
            "isA": [urls::DOCUMENT_V2],
            "propVals": { urls::NAME: "Page" },
        }),
    )
    .await;
    assert_eq!(created.status(), 200, "{}", body_of(created));
    let created: serde_json::Value = serde_json::from_str(&body_of(created)).unwrap();
    let subject = created["subject"].as_str().unwrap().to_string();

    let read = |subject: String| {
        let service = &service;
        let fixture = &fixture;
        async move {
            let response = post_json(
                service,
                fixture,
                "/app-document-markdown",
                serde_json::json!({ "subject": subject }),
            )
            .await;
            assert_eq!(response.status(), 200);
            let body: serde_json::Value = serde_json::from_str(&body_of(response)).unwrap();
            body["markdown"].as_str().unwrap().to_string()
        }
    };
    assert_eq!(read(subject.clone()).await, "", "no body yet");

    for markdown in [
        "# First\n\nA **bold** start",
        "# Second\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n![x](https://e.example/x.png)",
    ] {
        let written = post_json(
            &service,
            &fixture,
            "/app-write",
            serde_json::json!({
                "drive": fixture.drive, "app": app, "op": "setMarkdown",
                "subject": subject, "markdown": markdown,
            }),
        )
        .await;
        assert_eq!(written.status(), 200, "{}", body_of(written));
        assert_eq!(read(subject.clone()).await, markdown);
    }

    // A write that names the version it read replaces that body only. After
    // someone else's edit it is refused as a conflict, and their text stays.
    let version = || async {
        let response = post_json(
            &service,
            &fixture,
            "/app-document-markdown",
            serde_json::json!({ "subject": subject }),
        )
        .await;
        serde_json::from_str::<serde_json::Value>(&body_of(response)).unwrap()["version"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let write_if = |markdown: &'static str, version: String| {
        post_json(
            &service,
            &fixture,
            "/app-write",
            serde_json::json!({
                "drive": fixture.drive, "app": app, "op": "setMarkdown",
                "subject": subject, "markdown": markdown, "ifVersion": version,
            }),
        )
    };
    let read_version = version().await;
    let written = write_if("Third", read_version.clone()).await;
    assert_eq!(written.status(), 200, "{}", body_of(written));
    assert_ne!(version().await, read_version);
    let mut edited = fixture
        .appstate
        .store
        .get_resource(&subject.as_str().into())
        .await
        .unwrap();
    edited
        .set_unsafe(urls::NAME.into(), Value::String("Page".into()))
        .unwrap();
    edited.save(&fixture.appstate.store).await.unwrap();
    let before_edit = version().await;
    let doc = edited.live_doc().unwrap();
    atomic_lib::document_markdown::write_document_text(doc.doc(), "Typed by a person").unwrap();
    edited.save(&fixture.appstate.store).await.unwrap();
    for stale in [read_version, before_edit] {
        let refused = write_if("Fourth", stale).await;
        assert_eq!(refused.status(), 409, "{}", body_of(refused));
    }
    assert_eq!(read(subject.clone()).await, "Typed by a person");
    let written = write_if("Fourth", version().await).await;
    assert_eq!(written.status(), 200, "{}", body_of(written));
    assert_eq!(read(subject.clone()).await, "Fourth");

    let resource = fixture
        .appstate
        .store
        .get_resource(&subject.as_str().into())
        .await
        .unwrap();
    // The other properties survive: the body is written on the same doc.
    assert_eq!(resource.get(urls::NAME).unwrap().to_string(), "Page");
    // Every edit of the body is the app's, none the person's or the node's.
    let app_agent = fixture
        .appstate
        .store
        .get_app_agent_info(&AppAgentKey::new(&fixture.drive, &app))
        .unwrap()
        .unwrap()
        .agent;
    let history = atomic_lib::envelopes::attribute_history(&fixture.appstate.store, &subject)
        .await
        .unwrap();
    let history = serde_json::to_string(&history).unwrap();
    assert!(history.contains(&app_agent), "{history}");
    assert!(
        !history.contains(
            &fixture
                .appstate
                .store
                .get_default_agent()
                .unwrap()
                .subject
                .to_string()
        ),
        "{history}"
    );
}

#[actix_rt::test]
async fn an_app_cannot_write_a_body_outside_itself() {
    let (fixture, app) = app_fixture("app_markdown_outside").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let outside = genesis(
        &fixture.appstate.store,
        vec![
            (
                urls::PARENT,
                Value::AtomicUrl(fixture.drive.as_str().into()),
            ),
            (urls::NAME, Value::String("Not the app's".into())),
        ],
    )
    .await;

    let response = post_json(
        &service,
        &fixture,
        "/app-write",
        serde_json::json!({
            "drive": fixture.drive, "app": app, "op": "setMarkdown",
            "subject": outside, "markdown": "taken over",
        }),
    )
    .await;

    assert_eq!(response.status(), 400);
    let body: serde_json::Value = serde_json::from_str(&body_of(response)).unwrap();
    assert_eq!(body["https://atomicdata.dev/properties/errorCode"], 3);
}

/// Nothing is fetched for a parent the app may not write, and nothing that
/// is not a public HTTPS URL is fetched at all.
#[actix_rt::test]
async fn a_file_import_checks_the_parent_and_the_url_before_fetching() {
    let (fixture, app) = app_fixture("app_import_file").await;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;

    // Would be refused as a URL too; the rights refusal has to come first.
    let outside = post_json(
        &service,
        &fixture,
        "/app-write",
        serde_json::json!({
            "drive": fixture.drive, "app": app, "op": "importFile",
            "parent": fixture.drive, "url": "http://127.0.0.1/secret",
        }),
    )
    .await;
    assert_eq!(outside.status(), 400);
    let body: serde_json::Value = serde_json::from_str(&body_of(outside)).unwrap();
    assert_eq!(body["https://atomicdata.dev/properties/errorCode"], 3);

    for url in [
        "http://example.com/a.png",
        "https://127.0.0.1/a.png",
        "https://169.254.169.254/latest/meta-data/",
        "https://localhost/a.png",
        "https://user:pass@example.com/a.png",
        "file:///etc/passwd",
        "not a url",
    ] {
        let response = post_json(
            &service,
            &fixture,
            "/app-write",
            serde_json::json!({
                "drive": fixture.drive, "app": app, "op": "importFile", "url": url,
            }),
        )
        .await;
        assert_eq!(response.status(), 400, "{url}");
        let body = body_of(response);
        assert!(
            body.contains("HTTPS URL")
                || body.contains("Invalid file URL")
                || body.contains("Could not fetch"),
            "{url}: {body}"
        );
    }
}

/// What a sync does with an image in a page: the bytes become a File under
/// the row, the body shows the image through the File's download address,
/// and the body reads back as it was written, so a second sync has nothing
/// to import and nothing to send back. Bytes that are already someone
/// else's File stay theirs.
#[actix_rt::test]
async fn an_imported_image_is_a_file_under_the_row_and_shows_in_the_body() {
    const PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8,
        0xcf, 0xc0, 0xf0, 0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00,
        0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];
    super::app_write::TEST_FILES.with(|files| {
        *files.borrow_mut() = Some(|url| match url {
            url if url.starts_with("https://files.example/diagram.png") => {
                Some((PNG.to_vec(), "image/png"))
            }
            "https://files.example/other.bin" => Some((b"other bytes".to_vec(), "")),
            _ => None,
        })
    });
    let (fixture, app) = app_fixture("app_import_image").await;
    let store = &fixture.appstate.store;
    let service = test::init_service(
        App::new()
            .app_data(Data::new(fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let write = |body: serde_json::Value| {
        let service = &service;
        let fixture = &fixture;
        async move {
            let response = post_json(service, fixture, "/app-write", body).await;
            let status = response.status();
            let text = body_of(response);
            assert_eq!(status, 200, "{text}");
            serde_json::from_str::<serde_json::Value>(&text).unwrap()["subject"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };
    let row = write(serde_json::json!({
        "drive": fixture.drive, "app": app, "op": "create",
        "isA": [urls::DOCUMENT_V2], "propVals": { urls::NAME: "Write the plan" },
    }))
    .await;
    let import = |url: &'static str, name: &'static str| {
        write(serde_json::json!({
            "drive": fixture.drive, "app": app, "op": "importFile",
            "parent": row, "url": url, "filename": name,
        }))
    };

    // Notion's link carries a signature that changes; the bytes do not.
    let file = import(
        "https://files.example/diagram.png?X-Amz-Signature=a",
        "diagram.png",
    )
    .await;
    let held = store.get_resource(&file.as_str().into()).await.unwrap();
    assert_eq!(held.get(urls::PARENT).unwrap().to_string(), row);
    // The app chose to import it: the File is the app's in the history too.
    let commit = held.get(urls::LAST_COMMIT).unwrap().to_string();
    let commit = store.get_resource(&commit.as_str().into()).await.unwrap();
    let app_agent = store
        .get_app_agent_info(&AppAgentKey::new(&fixture.drive, &app))
        .unwrap()
        .unwrap()
        .agent;
    assert_eq!(commit.get(urls::SIGNER).unwrap().to_string(), app_agent);
    assert_eq!(held.get(urls::FILENAME).unwrap().to_string(), "diagram.png");
    assert_eq!(held.get(urls::MIMETYPE).unwrap().to_string(), "image/png");
    let download = held.get(urls::DOWNLOAD_URL).unwrap().to_string();

    let markdown = format!("# Plan\n\nSee the diagram:\n\n![Diagram]({download})");
    write(serde_json::json!({
        "drive": fixture.drive, "app": app, "op": "setMarkdown",
        "subject": row, "markdown": markdown,
    }))
    .await;
    let read = || async {
        let response = post_json(
            &service,
            &fixture,
            "/app-document-markdown",
            serde_json::json!({ "subject": row }),
        )
        .await;
        serde_json::from_str::<serde_json::Value>(&body_of(response)).unwrap()["markdown"]
            .as_str()
            .unwrap()
            .to_string()
    };
    assert_eq!(
        read().await,
        markdown,
        "the body gives the image back as written"
    );
    // The address in the body serves the bytes, with their type.
    let path = download.split_once("/download/").unwrap().1;
    let served = test::call_service(
        &service,
        test::TestRequest::get()
            .uri(&format!("/download/{path}"))
            .to_request(),
    )
    .await;
    assert_eq!(served.status(), 200);
    assert_eq!(served.headers().get("content-type").unwrap(), "image/png");
    assert_eq!(test::read_body(served).await.as_ref(), PNG);

    // The same image again (a later sync, a new signature): the same File,
    // and nothing about it changes.
    let again = import(
        "https://files.example/diagram.png?X-Amz-Signature=b",
        "renamed.png",
    )
    .await;
    assert_eq!(again, file);
    let held = store.get_resource(&file.as_str().into()).await.unwrap();
    assert_eq!(held.get(urls::FILENAME).unwrap().to_string(), "diagram.png");

    // Bytes that are someone else's File, under a parent of theirs.
    let mut theirs = crate::handlers::upload::store_file(
        store,
        "http://localhost:9883",
        &fixture.drive,
        "theirs.bin",
        None,
        b"other bytes",
    )
    .await
    .unwrap();
    theirs.save(store).await.unwrap();
    let theirs = theirs.get_subject().clone();
    let mine = import("https://files.example/other.bin", "mine.bin").await;
    let untouched = store.get_resource(&theirs).await.unwrap();
    assert_eq!(
        untouched.get(urls::PARENT).unwrap().to_string(),
        fixture.drive
    );
    assert_eq!(
        untouched.get(urls::FILENAME).unwrap().to_string(),
        "theirs.bin"
    );
    let own = store.get_resource(&mine.as_str().into()).await.unwrap();
    assert_ne!(own.get_subject(), untouched.get_subject());
    assert_eq!(own.get(urls::PARENT).unwrap().to_string(), row);
    assert_eq!(own.get(urls::FILENAME).unwrap().to_string(), "mine.bin");
    assert_eq!(
        own.get(urls::DOWNLOAD_URL).unwrap().to_string(),
        untouched.get(urls::DOWNLOAD_URL).unwrap().to_string(),
        "one blob, one address"
    );
    // And again: its own File, not a third.
    assert_eq!(
        import("https://files.example/other.bin", "mine.bin").await,
        mine
    );
}
