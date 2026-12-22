//! Background runs (`plugins::background`), against a real store and the real
//! QuickJS runtime: what a person has to do before anything runs, what a run
//! may then do, and everything that stops it.

use actix_web::{test, web::Data, App};
use atomic_lib::{
    agents::Agent,
    db::app_agent::{AppAgent, AppAgentKey},
    urls, Storelike, Value,
};
use serde_json::json;

use super::app_endpoints_test::{body_of, post_json, share};
use crate::plugins::{
    background::{self, Key},
    test_fixture::{children_named, fixture, genesis, Fixture},
};

/// A module whose `run` does what its target's description says.
const MODULE: &str = r#"
const NAME = 'https://atomicdata.dev/properties/name';
const DESCRIPTION = 'https://atomicdata.dev/properties/description';
export function view() {}
export async function run(ctx) {
  const target = await ctx.store.getResource(ctx.target);
  const todo = String(target.get(DESCRIPTION) ?? '');
  if (todo === 'never') return new Promise(() => undefined);
  if (todo === 'throw') throw new Error('The service is down');
  const started = Date.now();
  await sleep(30);
  await new Promise(resolve => setTimeout(resolve, 20));
  const waited = Date.now() - started;
  if (todo.startsWith('proxy')) {
    const read = await ctx.store.proxy.request({ platform: 'pets', path: '/v1/pets', query: { limit: '2' } });
    const attempt = async request => {
      try { return (await ctx.store.proxy.request(request)).status; } catch (error) { return String(error.message); }
    };
    const search = await attempt({ platform: 'pets', path: '/v1/search', method: 'POST', body: '{"q":"x"}' });
    const write = await attempt({ platform: 'pets', path: '/v1/pets', method: 'POST', body: '{"name":"Rex"}' });
    const remove = await attempt({ platform: 'pets', path: '/v1/pets/1', method: 'DELETE' });
    return { continue: false, status: { read: read.status, search, write, remove } };
  }
  const made = await ctx.store.query({ property: 'https://atomicdata.dev/properties/parent', value: ctx.target });
  const row = await ctx.store.newResource({ parent: ctx.target, propVals: { [NAME]: 'made in the background' } });
  row.set(DESCRIPTION, `slice ${made.length + 1}`);
  await row.save();
  return {
    continue: todo === 'twice' && made.length === 0,
    status: { waited, deadline: ctx.deadline - started, clock: typeof ctx.deadline, encoded: new TextEncoder().encode('é').length, host: new URL('https://example.com/a?b=1').searchParams.get('b') },
  };
}
"#;

struct Setup {
    fixture: Fixture,
    key: Key,
    release: String,
}

fn package(version: &str, extra: serde_json::Value, with_wasm: bool) -> Vec<u8> {
    use std::io::Write;
    let mut plugin_json = json!({
        "name": "module", "namespace": "example", "version": version,
        "description": "Works in the background", "author": "Ontola",
        "permissions": [{"permission": "custom-view", "reason": "its view is a page"}],
        "background": {
            "intervalSeconds": 5,
            "reason": "It keeps the rows up to date.",
            "proxy": {
                "writeReason": "It sends your edits."
            }
        }
    });
    for (key, value) in extra.as_object().expect("an object") {
        plugin_json[key] = value.clone();
    }
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let mut files = vec![
        ("plugin.json", plugin_json.to_string().into_bytes()),
        ("ui.js", MODULE.as_bytes().to_vec()),
    ];
    if with_wasm {
        files.push((
            "plugin.wasm",
            include_bytes!("../../../testdata/host-abi/module.wasm").to_vec(),
        ));
    }
    for (name, bytes) in files {
        zip.start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&bytes).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// An Installation of the package with its own agent, and a target in the
/// drive that lists that agent in `write`, as an account of a sync does.
async fn setup(name: &str, todo: &str) -> Setup {
    let fixture = fixture(name).await;
    let db = &fixture.appstate.store;
    let (release, _, _) =
        crate::plugins::release::publish_package(db, &package("1.0.0", json!({}), false), None)
            .await
            .unwrap();
    let agent = Agent::new(Some("installation")).unwrap();
    let installation = genesis(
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
            (urls::RELEASE_PROP, Value::String(release.clone())),
            (urls::RELEASE_ID, Value::String(release.clone())),
            (urls::INSTALLATION_STATUS, Value::String("active".into())),
            (urls::GRANTS, Value::Json(json!(["custom-view"]))),
        ],
    )
    .await;
    let target = genesis(
        db,
        vec![
            (
                urls::PARENT,
                Value::AtomicUrl(fixture.drive.as_str().into()),
            ),
            (urls::NAME, Value::String("Account".into())),
            (urls::DESCRIPTION, Value::String(todo.into())),
        ],
    )
    .await;
    share(&fixture, &installation, &agent, urls::WRITE).await;
    share(&fixture, &target, &agent, urls::WRITE).await;
    db.set_app_agent(
        &AppAgentKey::new(&fixture.drive, &installation),
        &AppAgent::new(agent.subject.to_string(), agent.build_secret().unwrap(), 0),
    )
    .unwrap();
    let key = Key::new(&fixture.drive, &installation, &target);
    Setup {
        fixture,
        key,
        release,
    }
}

async fn ask(setup: &Setup, op: &str, more: serde_json::Value) -> (u16, serde_json::Value) {
    let service = test::init_service(
        App::new()
            .app_data(Data::new(setup.fixture.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let mut body = json!({
        "drive": setup.key.drive, "app": setup.key.app, "target": setup.key.target, "op": op,
    });
    for (key, value) in more.as_object().expect("an object") {
        body[key] = value.clone();
    }
    let response = post_json(&service, &setup.fixture, "/app-background", body).await;
    let status = response.status().as_u16();
    (
        status,
        serde_json::from_str(&body_of(response)).unwrap_or_default(),
    )
}

async fn made(setup: &Setup) -> usize {
    children_named(&setup.fixture, &setup.key.target, "made in the background").await
}

async fn slice(setup: &Setup) -> bool {
    background::run_slice(&setup.fixture.appstate, &setup.key)
        .await
        .unwrap()
}

/// Nothing runs for a package that merely declares it. A signed request by
/// someone who may write turns it on; the run then writes directly, as the
/// Installation's agent, with a real clock, timers and web APIs.
#[actix_rt::test]
async fn nothing_runs_until_a_person_turns_it_on() {
    let setup = setup("background_enable", "once").await;
    let (status, state) = ask(&setup, "state", json!({})).await;
    assert_eq!(status, 200, "{state}");
    assert_eq!(state["enabled"], false);
    assert_eq!(state["declared"]["reason"], "It keeps the rows up to date.");
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 0);
    let (status, refused) = ask(&setup, "start", json!({})).await;
    assert_eq!(status, 400, "{refused}");

    let (status, state) = ask(&setup, "enable", json!({})).await;
    assert_eq!(status, 200, "{state}");
    assert_eq!(state["enabled"], true);
    // The package asks for 5 seconds; this node's minimum is a minute.
    assert_eq!(state["intervalSeconds"], background::MIN_INTERVAL_SECONDS);
    let actor = setup
        .fixture
        .appstate
        .store
        .get_default_agent()
        .unwrap()
        .subject
        .to_string();
    assert_eq!(state["actor"], actor);

    assert!(!slice(&setup).await, "it did not ask to continue");
    assert_eq!(made(&setup).await, 1);
    let (_, state) = ask(&setup, "state", json!({})).await;
    assert!(state["lastSucceededAt"].is_number(), "{state}");
    assert!(state["lastError"].is_null(), "{state}");
    let result = &state["result"];
    assert!(result["waited"].as_i64().unwrap() >= 45, "{result}");
    let deadline = result["deadline"].as_i64().unwrap();
    assert!(deadline > 0 && deadline <= background::SLICE_MS, "{result}");
    assert_eq!(result["encoded"], 2);
    assert_eq!(result["host"], "1");
    // Not due again before the interval.
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 1);
}

/// `{ continue: true }` makes the next slice due at once; a failure backs
/// off and is kept for the person; a promise nothing can settle is an error
/// that says so.
#[actix_rt::test]
async fn slices_continue_and_failures_back_off() {
    let setup = setup("background_continue", "twice").await;
    ask(&setup, "enable", json!({})).await;
    assert!(slice(&setup).await, "the first slice asks for another");
    let (_, state) = ask(&setup, "state", json!({})).await;
    assert!(state["lastSucceededAt"].is_null(), "not done yet: {state}");
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 2);

    for (todo, message) in [("throw", "The service is down"), ("never", "never settled")] {
        let setup = setup_named(todo).await;
        ask(&setup, "enable", json!({})).await;
        assert!(!slice(&setup).await);
        let (_, state) = ask(&setup, "state", json!({})).await;
        let error = state["lastError"].as_str().unwrap_or_default();
        assert!(error.contains(message), "{todo}: {state}");
        let next = state["nextRunAt"].as_i64().unwrap();
        let started = state["lastStartedAt"].as_i64().unwrap();
        assert!(next - started >= 60_000, "{state}");
        // "Run now" is a person's override of the wait.
        let (status, _) = ask(&setup, "start", json!({})).await;
        assert_eq!(status, 200);
        assert!(!slice(&setup).await);
        let (_, state) = ask(&setup, "state", json!({})).await;
        let later = state["nextRunAt"].as_i64().unwrap();
        assert!(
            later - next >= 60_000,
            "a second failure waits longer: {state}"
        );
    }
}

async fn setup_named(todo: &str) -> Setup {
    setup(&format!("background_{todo}"), todo).await
}

/// Turning it off, a view's claim, losing the right to write, and a new
/// release each stop the next slice, and each says why.
#[actix_rt::test]
async fn what_stops_a_run() {
    let setup = setup("background_stops", "once").await;
    let db = &setup.fixture.appstate.store;

    // A view runs the same work in its frame: no slice starts meanwhile.
    ask(&setup, "enable", json!({})).await;
    let (_, claimed) = ask(&setup, "claim", json!({ "ttlMs": 60_000 })).await;
    assert_eq!(claimed["claimed"], true);
    assert_eq!(claimed["foreground"], true);
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 0);
    ask(&setup, "release", json!({})).await;
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 1);

    // Off: the grant is gone, "run now" is refused, nothing runs.
    let (_, state) = ask(&setup, "disable", json!({})).await;
    assert_eq!(state["enabled"], false);
    assert_eq!(ask(&setup, "start", json!({})).await.0, 400);
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 1);

    // A new release is not the one the person approved.
    ask(&setup, "enable", json!({})).await;
    let (newer, _, _) =
        crate::plugins::release::publish_package(db, &package("1.0.1", json!({}), false), None)
            .await
            .unwrap();
    assert_ne!(newer, setup.release);
    let mut installation = db
        .get_resource(&setup.key.app.as_str().into())
        .await
        .unwrap();
    for property in [urls::RELEASE_ID, urls::RELEASE_PROP] {
        installation
            .set_unsafe(property.into(), Value::String(newer.clone()))
            .unwrap();
    }
    installation.save(db).await.unwrap();
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 1);
    let (_, state) = ask(&setup, "state", json!({})).await;
    assert!(
        state["paused"]
            .as_str()
            .unwrap_or_default()
            .contains("new version"),
        "{state}"
    );
    // Approving it again is turning it on again.
    ask(&setup, "enable", json!({})).await;
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 2);

    // The person who turned it on is pinned: someone else's grant is theirs,
    // and a grant whose actor may no longer write runs nothing.
    let stranger = Agent::new(Some("stranger")).unwrap();
    let mut record = background::load(db, &setup.key).unwrap();
    record.grant.as_mut().unwrap().actor = stranger.subject.to_string();
    record.status.next_run_at = Some(0);
    background::save(db, &setup.key, &record).unwrap();
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 2);
    let (_, state) = ask(&setup, "state", json!({})).await;
    assert!(
        state["paused"]
            .as_str()
            .unwrap_or_default()
            .contains("may no longer write"),
        "{state}"
    );
}

/// What stands in for the integration proxy: it records what it is sent, and
/// holds a request marked read-only to `GET` and `POST /v1/search`, as a
/// proxy does from its catalog. `enforces` is whether it says so.
async fn stub_proxy(enforces: bool) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use actix_web::{web, HttpRequest, HttpResponse};
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    let server = actix_web::HttpServer::new(move || {
        let log = log.clone();
        App::new().default_service(web::to(move |request: HttpRequest| {
            let log = log.clone();
            async move {
                let path = request.path().to_string();
                if path == "/catalog/apps" {
                    let features: &[&str] = if enforces {
                        &["read-only-requests"]
                    } else {
                        &[]
                    };
                    return HttpResponse::Ok()
                        .json(json!({ "version": 1, "features": features, "platforms": [] }));
                }
                let marked = request.headers().contains_key("x-atomic-read-only");
                let rest = path.splitn(5, '/').last().unwrap_or_default().to_string();
                log.lock().unwrap().push(format!(
                    "{} /{rest}{}",
                    request.method(),
                    if marked { " read-only" } else { "" }
                ));
                let read = request.method() == "GET"
                    || (request.method() == "POST" && rest == "v1/search");
                if enforces && marked && !read {
                    return HttpResponse::Forbidden().json(json!({ "error": "read_only" }));
                }
                HttpResponse::Ok().json(json!({}))
            }
        }))
    })
    .workers(1)
    .bind(("127.0.0.1", 0))
    .unwrap();
    let origin = format!("http://{}", server.addrs()[0]);
    actix_rt::spawn(server.run());
    (origin, seen)
}

async fn proxy_run(name: &str, enforces: bool, writes: bool) -> (serde_json::Value, Vec<String>) {
    let mut setup = setup(name, "proxy").await;
    let (origin, seen) = stub_proxy(enforces).await;
    setup.fixture.appstate.config.opts.integration_proxy = origin.clone();
    let (status, state) = ask(
        &setup,
        "enable",
        json!({ "proxy": {
            "origin": origin,
            "writes": writes,
            "connections": [{
                "platform": "pets",
                "connectionId": "c".repeat(43),
                "connectionKey": "s1.grant",
            }],
        }}),
    )
    .await;
    assert_eq!(status, 200, "{state}");
    assert!(!slice(&setup).await);
    let (_, state) = ask(&setup, "state", json!({})).await;
    assert!(state["lastError"].is_null(), "{state}");
    let seen = seen.lock().unwrap().clone();
    (state["result"].clone(), seen)
}

/// The package does not say what a read is. Without the person's separate
/// consent to write, every request is marked read-only and the proxy's
/// catalog decides; a proxy that does not say it does that is sent `GET`
/// only, so an older one cannot be used to write.
#[actix_rt::test]
async fn without_write_consent_the_proxy_decides_what_a_read_is() {
    let (result, seen) = proxy_run("background_proxy_reads", true, false).await;
    assert_eq!(result["read"], 200, "{result}");
    assert_eq!(result["search"], 200, "{result}");
    for refused in ["write", "remove"] {
        assert!(
            result[refused]
                .as_str()
                .unwrap_or_default()
                .contains("was not allowed"),
            "{result}"
        );
    }
    // The write was sent and refused there; a DELETE is never sent.
    assert_eq!(
        seen,
        [
            "GET /v1/pets read-only",
            "POST /v1/search read-only",
            "POST /v1/pets read-only"
        ]
    );

    let (result, seen) = proxy_run("background_proxy_old", false, false).await;
    assert_eq!(result["read"], 200, "{result}");
    for refused in ["search", "write", "remove"] {
        assert!(
            result[refused]
                .as_str()
                .unwrap_or_default()
                .contains("was not"),
            "{result}"
        );
    }
    assert_eq!(seen, ["GET /v1/pets read-only"]);

    // With the consent nothing is marked, also for an older proxy.
    let (result, seen) = proxy_run("background_proxy_writes", false, true).await;
    assert_eq!(
        result,
        json!({ "read": 200, "search": 200, "write": 200, "remove": 200 })
    );
    assert_eq!(
        seen,
        [
            "GET /v1/pets",
            "POST /v1/search",
            "POST /v1/pets",
            "DELETE /v1/pets/1"
        ]
    );
}

/// A grant never reaches outside the drive the request names.
#[actix_rt::test]
async fn a_target_outside_the_drive_is_refused() {
    let setup = setup("background_rights", "once").await;
    let elsewhere = genesis(
        &setup.fixture.appstate.store,
        vec![(urls::NAME, Value::String("In no drive".into()))],
    )
    .await;
    let (status, answer) = ask(&setup, "enable", json!({ "target": elsewhere })).await;
    assert_eq!(status, 400, "{answer}");
    let (_, state) = ask(&setup, "state", json!({})).await;
    assert_eq!(state["enabled"], false);
}

/// A package that declares background work must be view-only, and say
/// something a person can read; a node that does not know the field still
/// reads the rest of `plugin.json`.
#[actix_rt::test]
async fn the_declaration_is_validated() {
    let fixture = fixture("background_declaration").await;
    let db = &fixture.appstate.store;
    for (extra, with_wasm, why) in [
        (json!({}), true, "view-only"),
        (
            json!({ "background": { "intervalSeconds": 0, "reason": "x" } }),
            false,
            "intervalSeconds",
        ),
        (
            json!({ "background": { "intervalSeconds": 60, "reason": "" } }),
            false,
            "reason",
        ),
        (
            json!({ "background": { "intervalSeconds": 60, "reason": "x", "runs": "always" } }),
            false,
            "unknown field",
        ),
    ] {
        let error =
            crate::plugins::release::publish_package(db, &package("2.0.0", extra, with_wasm), None)
                .await
                .expect_err(why)
                .to_string();
        assert!(error.contains(why), "{why}: {error}");
    }
    // What a server before this field does with it: its manifest type has
    // no `deny_unknown_fields`, so the package installs there as a view.
    let manifest: atomic_lib::db::plugin_meta::PluginManifest = serde_json::from_slice(
        json!({
            "name": "module", "namespace": "example", "version": "1.0.0",
            "description": "d", "author": "a", "permissions": [],
            "background": { "intervalSeconds": 300, "reason": "r" }
        })
        .to_string()
        .as_bytes(),
    )
    .unwrap();
    assert_eq!(manifest.name, "module");
}
