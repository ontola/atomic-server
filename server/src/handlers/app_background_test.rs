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
// One scripted step: what a test asks the run to try.
async function act(ctx, step) {
  switch (step.op) {
    case 'create':
      return (await ctx.store.newResource({ parent: step.parent ?? ctx.target, isA: step.isA, propVals: { [NAME]: 'made in the background', ...step.propVals } }))['@id'];
    case 'query': return ctx.store.query({ property: NAME, value: step.value });
    case 'save': {
      const resource = await ctx.store.getResource(step.subject);
      for (const [property, value] of Object.entries(step.propVals)) resource.set(property, value);
      for (const property of step.remove ?? []) resource.remove(property);
      await resource.save();
      return 'saved';
    }
    case 'read': return ctx.store.documents.read(step.subject);
    case 'setMarkdown':
      await ctx.store.documents.setMarkdown(step.subject, step.markdown, { ifVersion: step.ifVersion });
      return 'written';
    case 'import': return (await ctx.store.files.importFromUrl({ url: step.url, parent: step.parent })).subject;
    case 'fetch': return net.fetch(step.request).status;
    case 'http': return ctx.http(step.request).status;
    case 'get': return store.get(step.subject).subject;
    // Waits until the test renames the target, or it can no longer be read.
    case 'gate':
      for (let i = 0; i < 200; i++) {
        await sleep(50);
        try { if ((await ctx.store.getResource(ctx.target)).get(NAME) !== 'Account') break; } catch { break; }
      }
      return 'open';
  }
}
export async function run(ctx) {
  const target = await ctx.store.getResource(ctx.target);
  const todo = String(target.get(DESCRIPTION) ?? '');
  if (todo === 'never') return new Promise(() => undefined);
  if (todo === 'throw') throw new Error('The service is down');
  if (todo.startsWith('[')) {
    const steps = [];
    for (const step of JSON.parse(todo)) {
      try { steps.push(await act(ctx, step)); } catch (error) { steps.push({ code: error.code ?? null, message: String(error.message) }); }
    }
    return { continue: false, status: { steps, request: ctx.request ?? null } };
  }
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
            },
            "importHosts": ["files.example"]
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
    let first = json!({ "ttlMs": 60_000, "owner": "first" });
    let second = json!({ "ttlMs": 60_000, "owner": "second" });
    let (_, claimed) = ask(&setup, "claim", first.clone()).await;
    assert_eq!(claimed["claimed"], true);
    assert_eq!(claimed["foreground"], true);
    // A second open view is refused, and cannot end the first one's claim.
    let (_, refused) = ask(&setup, "claim", second.clone()).await;
    assert_eq!(refused["claimed"], false);
    ask(&setup, "release", json!({ "owner": "second" })).await;
    let (_, renewed) = ask(&setup, "claim", first).await;
    assert_eq!(renewed["claimed"], true);
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 0);
    ask(&setup, "release", json!({ "owner": "first" })).await;
    let (_, claimed) = ask(&setup, "claim", second).await;
    assert_eq!(claimed["claimed"], true);
    ask(&setup, "release", json!({ "owner": "second" })).await;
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
        (
            json!({ "background": { "intervalSeconds": 60, "reason": "x", "importHosts": ["https://files.example/a"] } }),
            false,
            "importHosts",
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

// ---- What a run may do, checked at every call ----

/// Tells the module what to try: the steps become the target's description.
async fn script(setup: &Setup, steps: serde_json::Value) {
    edit(setup, &setup.key.target, |target| {
        target
            .set_unsafe(urls::DESCRIPTION.into(), Value::String(steps.to_string()))
            .unwrap();
    })
    .await;
}

/// A change by this node's own agent, as a person with every right makes it.
async fn edit(setup: &Setup, subject: &str, change: impl FnOnce(&mut atomic_lib::Resource)) {
    let db = &setup.fixture.appstate.store;
    let mut resource = db.get_resource(&subject.into()).await.unwrap();
    change(&mut resource);
    resource.save(db).await.unwrap();
}

/// Runs the script as one slice and answers what each step came to.
async fn steps(setup: &Setup, steps: serde_json::Value) -> Vec<serde_json::Value> {
    script(setup, steps).await;
    let (status, answer) = ask(setup, "start", json!({})).await;
    assert_eq!(status, 200, "{answer}");
    slice(setup).await;
    last_steps(setup).await
}

async fn last_steps(setup: &Setup) -> Vec<serde_json::Value> {
    let (_, state) = ask(setup, "state", json!({})).await;
    assert!(state["lastError"].is_null(), "{state}");
    state["result"]["steps"].as_array().cloned().unwrap()
}

/// Another resource in the drive that lists the Installation's agent in
/// `write`: a table a person shared with the plugin, outside its own data.
async fn shared_table(setup: &Setup) -> String {
    let db = &setup.fixture.appstate.store;
    let table = genesis(
        db,
        vec![
            (
                urls::PARENT,
                Value::AtomicUrl(setup.fixture.drive.as_str().into()),
            ),
            (urls::NAME, Value::String("Shared".into())),
        ],
    )
    .await;
    let agent = db
        .get_app_agent_info(&AppAgentKey::new(&setup.key.drive, &setup.key.app))
        .unwrap()
        .unwrap()
        .agent;
    edit(setup, &table, |table| {
        table.push(urls::WRITE, agent.into(), true).unwrap();
    })
    .await;
    table
}

async fn set_status(setup: &Setup, status: &str) {
    edit(setup, &setup.key.app, |installation| {
        installation
            .set_unsafe(
                urls::INSTALLATION_STATUS.into(),
                Value::String(status.into()),
            )
            .unwrap();
    })
    .await;
}

fn refused(step: &serde_json::Value, code: &str) -> bool {
    step["code"] == code
}

/// A paused or revoked Installation runs no slice, and says why; the same
/// change while a slice is running refuses its next write.
#[actix_rt::test]
async fn a_paused_or_revoked_installation_stops_at_the_next_call() {
    for status in ["paused", "revoked"] {
        let setup = setup(&format!("background_{status}"), "once").await;
        ask(&setup, "enable", json!({})).await;
        set_status(&setup, status).await;
        assert!(!slice(&setup).await);
        assert_eq!(made(&setup).await, 0, "{status}");
        let (_, state) = ask(&setup, "state", json!({})).await;
        let why = state["paused"].as_str().unwrap_or_default();
        assert!(why.contains(status), "{state}");
        // A revoked identity does not come back; a pause can end.
        if status == "revoked" {
            continue;
        }
        // Active again is not consent again: the person turns it on anew.
        set_status(&setup, "active").await;
        assert_eq!(ask(&setup, "start", json!({})).await.0, 400);
        assert!(!slice(&setup).await);
        assert_eq!(made(&setup).await, 0);
        ask(&setup, "enable", json!({})).await;
        assert!(!slice(&setup).await);
        assert_eq!(made(&setup).await, 1);
    }

    let setup = setup("background_paused_midway", "once").await;
    ask(&setup, "enable", json!({})).await;
    script(
        &setup,
        json!([{ "op": "create" }, { "op": "gate" }, { "op": "create" }]),
    )
    .await;
    ask(&setup, "start", json!({})).await;
    tokio::join!(slice(&setup), async {
        while made(&setup).await == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        set_status(&setup, "paused").await;
    });
    assert_eq!(made(&setup).await, 1);
    let steps = last_steps(&setup).await;
    assert!(
        steps[2]["message"].as_str().unwrap().contains("paused"),
        "{steps:?}"
    );
}

/// The person who turned it on loses their write in the middle of a slice:
/// the next write is refused, and so is the next slice.
#[actix_rt::test]
async fn the_actor_losing_write_midway_stops_the_next_write() {
    let setup = setup("background_actor_midway", "once").await;
    let appstate = &setup.fixture.appstate;
    let colleague = Agent::new(Some("colleague")).unwrap();
    for subject in [&setup.key.app, &setup.key.target] {
        share(&setup.fixture, subject, &colleague, urls::WRITE).await;
    }
    script(
        &setup,
        json!([{ "op": "create" }, { "op": "gate" }, { "op": "create" }]),
    )
    .await;
    background::enable(
        appstate,
        &setup.key,
        &colleague.subject.to_string().into(),
        None,
        Vec::new(),
    )
    .await
    .unwrap();
    tokio::join!(slice(&setup), async {
        while made(&setup).await == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        // Their write is taken away, and the gate opens.
        let installation = appstate
            .store
            .get_app_agent_info(&AppAgentKey::new(&setup.key.drive, &setup.key.app))
            .unwrap()
            .unwrap()
            .agent;
        edit(&setup, &setup.key.target, |target| {
            target
                .set_unsafe(
                    urls::WRITE.into(),
                    Value::ResourceArray(vec![installation.into()]),
                )
                .unwrap();
            target
                .set_unsafe(urls::NAME.into(), Value::String("Account, open".into()))
                .unwrap();
        })
        .await;
    });
    assert_eq!(made(&setup).await, 1);
    let steps = last_steps(&setup).await;
    assert_eq!(steps[1], "open", "{steps:?}");
    assert!(refused(&steps[2], "forbidden"), "{steps:?}");

    assert_eq!(ask(&setup, "start", json!({})).await.0, 200);
    assert!(!slice(&setup).await);
    assert_eq!(made(&setup).await, 1);
    let (_, state) = ask(&setup, "state", json!({})).await;
    let why = state["paused"].as_str().unwrap_or_default();
    assert!(why.contains("may no longer write"), "{state}");
}

/// Through a grant outside its own data a run changes data, never who may
/// read or write it or where it is; and outside the Installation's
/// `writeScope` it writes nothing at all.
#[actix_rt::test]
async fn a_run_keeps_to_data_and_to_the_write_scope() {
    let setup = setup("background_scope", "once").await;
    ask(&setup, "enable", json!({})).await;
    let table = shared_table(&setup).await;
    let stranger = Agent::new(Some("stranger")).unwrap().subject.to_string();
    let done = steps(
        &setup,
        json!([
            { "op": "save", "subject": table, "propVals": { urls::DESCRIPTION: "data" } },
            { "op": "save", "subject": table, "propVals": { urls::WRITE: [stranger] } },
            { "op": "save", "subject": table, "propVals": { urls::READ: [urls::PUBLIC_AGENT] } },
            { "op": "save", "subject": table, "propVals": { urls::PARENT: setup.key.target } },
        ]),
    )
    .await;
    assert_eq!(done[0], "saved", "{done:?}");
    for step in &done[1..] {
        assert!(refused(step, "forbidden"), "{done:?}");
    }
    let db = &setup.fixture.appstate.store;
    let held = db.get_resource(&table.as_str().into()).await.unwrap();
    assert_eq!(
        held.get(urls::PARENT).unwrap().to_string(),
        setup.fixture.drive
    );
    assert!(held.get(urls::READ).is_err());
    assert!(!held
        .get(urls::WRITE)
        .unwrap()
        .to_string()
        .contains(&stranger));

    // The Installation is held to the target: the table is outside.
    let target = setup.key.target.clone();
    edit(&setup, &setup.key.app, |installation| {
        installation
            .set_unsafe(
                urls::WRITE_SCOPE.into(),
                Value::ResourceArray(vec![target.into()]),
            )
            .unwrap();
    })
    .await;
    let done = steps(
        &setup,
        json!([
            { "op": "create" },
            { "op": "save", "subject": table, "propVals": { urls::DESCRIPTION: "more data" } },
            { "op": "create", "parent": table },
            { "op": "query" },
        ]),
    )
    .await;
    assert!(
        done[0].as_str().unwrap().starts_with("did:ad:")
            || done[0].as_str().unwrap().starts_with("atomic:"),
        "{done:?}"
    );
    // It would find everything that has a name.
    assert!(
        done[3]["message"]
            .as_str()
            .unwrap()
            .contains("`value` is undefined"),
        "{done:?}"
    );
    for step in &done[1..3] {
        let message = step["message"].as_str().unwrap_or_default();
        assert!(message.contains("outside its write scope"), "{done:?}");
    }
    let held = db.get_resource(&table.as_str().into()).await.unwrap();
    assert_eq!(held.get(urls::DESCRIPTION).unwrap().to_string(), "data");
}

/// Nobody can be asked during a run: it imports only from the hosts that the
/// person was shown when they turned it on.
#[actix_rt::test]
async fn a_run_imports_files_only_from_hosts_allowed_beforehand() {
    crate::handlers::app_write::TEST_FILES
        .with(|files| *files.borrow_mut() = Some(|_| Some((b"some bytes".to_vec(), "text/plain"))));
    let setup = setup("background_import_hosts", "once").await;
    let (status, state) = ask(&setup, "state", json!({})).await;
    assert_eq!(status, 200);
    assert_eq!(state["declared"]["importHosts"], json!(["files.example"]));
    // Only what the package declares can be allowed.
    let (status, _) = ask(
        &setup,
        "enable",
        json!({ "importHosts": ["other.example"] }),
    )
    .await;
    assert_eq!(status, 400);

    let import = |url: &str| json!([{ "op": "import", "url": url, "parent": setup.key.target }]);
    let refused = |done: &[serde_json::Value], host: &str| {
        assert_eq!(done[0]["code"], "forbidden", "{done:?}");
        let message = done[0]["message"].as_str().unwrap();
        assert!(message.contains(host), "{message}");
        assert!(message.contains("allowed first"), "{message}");
    };

    // Turned on without the hosts, as before this was asked.
    ask(&setup, "enable", json!({})).await;
    let done = steps(&setup, import("https://files.example/a.txt")).await;
    refused(&done, "files.example");

    ask(
        &setup,
        "enable",
        json!({ "importHosts": ["files.example"] }),
    )
    .await;
    let done = steps(&setup, import("https://files.example/a.txt")).await;
    assert!(done[0].is_string(), "{done:?}");
    let done = steps(&setup, import("https://other.example/a.txt")).await;
    refused(&done, "other.example");
}

/// A run writes a body and imports a file as the view would, signed by the
/// Installation's agent. A body is only replaced over the version the run
/// read: a person's edit in between is a conflict, and stays.
#[actix_rt::test]
async fn a_run_writes_bodies_and_imports_files_as_the_installation() {
    crate::handlers::app_write::TEST_FILES.with(|files| {
        *files.borrow_mut() = Some(|url| {
            (url == "https://files.example/a.txt").then(|| (b"some bytes".to_vec(), "text/plain"))
        })
    });
    let setup = setup("background_bodies", "once").await;
    let db = &setup.fixture.appstate.store;
    ask(
        &setup,
        "enable",
        json!({ "importHosts": ["files.example"] }),
    )
    .await;
    let page = genesis(
        db,
        vec![
            (
                urls::IS_A,
                Value::ResourceArray(vec![urls::DOCUMENT_V2.into()]),
            ),
            (
                urls::PARENT,
                Value::AtomicUrl(setup.key.target.as_str().into()),
            ),
            (urls::NAME, Value::String("Page".into())),
        ],
    )
    .await;
    let done = steps(
        &setup,
        json!([
            { "op": "setMarkdown", "subject": page, "markdown": "# From the service" },
            { "op": "read", "subject": page },
            { "op": "import", "url": "https://files.example/a.txt", "parent": page },
        ]),
    )
    .await;
    assert_eq!(done[0], "written", "{done:?}");
    assert_eq!(done[1]["markdown"], "# From the service", "{done:?}");
    let version = done[1]["version"].as_str().unwrap().to_string();
    let file = done[2].as_str().unwrap_or_else(|| panic!("{done:?}"));

    let installation = db
        .get_app_agent_info(&AppAgentKey::new(&setup.key.drive, &setup.key.app))
        .unwrap()
        .unwrap()
        .agent;
    let node = db.get_default_agent().unwrap().subject.to_string();
    let file = db.get_resource(&file.into()).await.unwrap();
    assert_eq!(file.get(urls::PARENT).unwrap().to_string(), page);
    for subject in [page.clone(), file.get_subject().to_string()] {
        let history = atomic_lib::envelopes::attribute_history(db, &subject)
            .await
            .unwrap();
        let history = serde_json::to_string(&history).unwrap();
        assert!(history.contains(&installation), "{subject}: {history}");
    }
    let last = file.get(urls::LAST_COMMIT).unwrap().to_string();
    let commit = db.get_resource(&last.as_str().into()).await.unwrap();
    let signer = commit.get(urls::SIGNER).unwrap().to_string();
    assert_eq!(signer, installation, "not {node}");

    // A person edits the page; the run still holds the version it read.
    edit(&setup, &page, |page| {
        let doc = page.live_doc().unwrap();
        atomic_lib::document_markdown::write_document_text(doc.doc(), "Typed by a person").unwrap();
    })
    .await;
    let done = steps(
        &setup,
        json!([
            { "op": "setMarkdown", "subject": page, "markdown": "# Again", "ifVersion": version },
            { "op": "read", "subject": page },
        ]),
    )
    .await;
    assert!(refused(&done[0], "conflict"), "{done:?}");
    assert_eq!(done[1]["markdown"], "Typed by a person", "{done:?}");
    // With the version it has now, the write goes through.
    let done = steps(
        &setup,
        json!([{
            "op": "setMarkdown", "subject": page, "markdown": "# Again",
            "ifVersion": done[1]["version"],
        }, { "op": "read", "subject": page }]),
    )
    .await;
    assert_eq!(done[0], "written", "{done:?}");
    assert_eq!(done[1]["markdown"], "# Again", "{done:?}");
}

/// "Run now" is for anyone who may write here. What the run should do is
/// said only by the person whose rights it works with.
#[actix_rt::test]
async fn only_the_actor_gives_a_run_a_request() {
    let setup = setup("background_request", "[]").await;
    let appstate = &setup.fixture.appstate;
    ask(&setup, "enable", json!({})).await;
    let colleague = Agent::new(Some("colleague")).unwrap();
    for subject in [&setup.key.app, &setup.key.target] {
        share(&setup.fixture, subject, &colleague, urls::WRITE).await;
    }
    let colleague = colleague.subject.to_string().into();

    let refused = background::start(
        appstate,
        &setup.key,
        &colleague,
        Some(json!({ "full": true })),
    )
    .await
    .unwrap_err();
    assert!(refused.contains("Only the person who turned"), "{refused}");
    background::start(appstate, &setup.key, &colleague, None)
        .await
        .unwrap();
    slice(&setup).await;
    let (_, state) = ask(&setup, "state", json!({})).await;
    assert!(state["result"]["request"].is_null(), "{state}");

    let (status, answer) = ask(&setup, "start", json!({ "request": { "full": true } })).await;
    assert_eq!(status, 200, "{answer}");
    slice(&setup).await;
    let (_, state) = ask(&setup, "state", json!({})).await;
    assert_eq!(
        state["result"]["request"],
        json!({ "full": true }),
        "{state}"
    );
}

/// The key grant of a connection leaves this node in a request this node
/// signed, and no other way: a background run has no `net.fetch`, and no
/// run of the plugin can name the grant as one of its secrets.
#[actix_rt::test]
async fn net_fetch_cannot_carry_a_key_grant() {
    let mut setup = setup("background_no_fetch", "once").await;
    let (origin, seen) = stub_proxy(true).await;
    setup.fixture.appstate.config.opts.integration_proxy = origin.clone();
    let connection = "c".repeat(43);
    let (status, state) = ask(
        &setup,
        "enable",
        json!({ "proxy": { "origin": origin, "writes": true, "connections": [{
            "platform": "pets", "connectionId": connection, "connectionKey": "s1.grant",
        }]}}),
    )
    .await;
    assert_eq!(status, 200, "{state}");
    let secret = setup.key.secret(&connection);
    let request = json!({
        "method": "GET",
        "url": format!("{origin}/proxy/{connection}/pets/v1/pets"),
        "headers": { "x-connection-key": format!("secret:{}", secret.name) },
    });
    let done = steps(
        &setup,
        json!([{ "op": "fetch", "request": request }, { "op": "http", "request": request }]),
    )
    .await;
    for step in &done {
        assert!(refused(step, "unsupported"), "{done:?}");
    }

    // An ordinary run of the same Installation (a preview, a schedule) does
    // have `net.fetch`: the proxy is not among the origins it may reach, and
    // the grant is not a secret it can name.
    let db = &setup.fixture.appstate.store;
    assert_eq!(
        db.list_plugin_secrets(&setup.key.drive, &setup.key.app)
            .unwrap(),
        []
    );
    let core = crate::plugins::host_core::HostCore::for_run(
        std::sync::Arc::new(db.clone()),
        &setup.key.drive,
        &setup.key.app,
        db.get_default_agent().unwrap().into(),
        None,
    )
    .await
    .unwrap();
    let refused = core
        .fetch(
            crate::plugins::host_core::FetchRequest {
                operation: None,
                method: "GET".into(),
                url: request["url"].as_str().unwrap().into(),
                headers: vec![("x-connection-key".into(), format!("secret:{}", secret.name))],
                body: None,
            },
            "read",
        )
        .await
        .unwrap_err();
    assert!(refused.contains("no secret scoped to"), "{refused}");
    assert_eq!(*seen.lock().unwrap(), Vec::<String>::new());
}

/// Background writes spend the write budget of the person they are made for.
/// When it is spent the slice ends there, without an error, and the run goes
/// on when there is budget again.
#[actix_rt::test]
async fn a_spent_write_budget_ends_the_slice_and_the_run_goes_on() {
    let mut setup = setup("background_budget", "once").await;
    let (_, state) = ask(&setup, "enable", json!({})).await;
    script(
        &setup,
        json!([{ "op": "create" }, { "op": "create" }, { "op": "create" }, { "op": "create" }]),
    )
    .await;
    // Three writes a minute, for the person and for what runs as them alike:
    // the person makes the first.
    let limiter = std::sync::Arc::new(crate::rate_limit::WriteRateLimiter::new(3, 0));
    setup.fixture.appstate.write_rate_limiter = limiter.clone();
    let before = atomic_lib::utils::now();
    limiter
        .check(state["actor"].as_str().unwrap(), false)
        .unwrap();
    assert!(slice(&setup).await, "the run goes on");
    let after = atomic_lib::utils::now();
    assert_eq!(made(&setup).await, 2);
    let (_, state) = ask(&setup, "state", json!({})).await;
    assert!(state["lastError"].is_null(), "{state}");
    assert!(state["paused"].is_null(), "{state}");
    let steps = state["result"]["steps"].as_array().unwrap();
    assert!(refused(&steps[2], "rate-limited"), "{state}");
    assert!(refused(&steps[3], "rate-limited"), "{state}");
    // Not at once: when the budget has a write again, 20 s after the first at
    // 3 a minute. How long the slice took is in between.
    let next = state["nextRunAt"].as_i64().unwrap();
    assert!(next >= before + 20_000, "{before}: {state}");
    assert!(next <= after + 21_000, "{after}: {state}");
    // And until then it is a run that is not done, not an idle one.
    assert_eq!(state["queued"], true, "{state}");
}

/// A document under the target, which a run may write.
async fn page_in(setup: &Setup) -> String {
    let isa = Value::ResourceArray(vec![urls::DOCUMENT_V2.into()]);
    let parent = Value::AtomicUrl(setup.key.target.as_str().into());
    genesis(
        &setup.fixture.appstate.store,
        vec![
            (urls::IS_A, isa),
            (urls::PARENT, parent),
            (urls::NAME, Value::String("Page".into())),
        ],
    )
    .await
}

/// Turned on by a person who was shown `files.example`.
async fn turned_on(name: &str) -> (Setup, String) {
    let setup = setup(name, "once").await;
    let hosts = json!({ "importHosts": ["files.example"] });
    let (status, state) = ask(&setup, "enable", hosts).await;
    assert_eq!(status, 200, "{state}");
    let page = page_in(&setup).await;
    (setup, page)
}

const ICON: &str = "https://atomicdata.dev/properties/icon";

/// What the page looks up or loads when it shows a value is only on servers
/// that the person was shown. A refused write changes nothing.
#[actix_rt::test]
async fn a_run_saves_only_what_is_on_servers_allowed_beforehand() {
    let (setup, page) = turned_on("background_other_servers").await;
    let db = &setup.fixture.appstate.store;
    let there = |host: &str, path: &str| format!("https://{host}/{path}");
    let on = |host: &str| {
        let x = there(host, "x");
        vec![
            (ICON, json!(x)),
            (urls::CLASSTYPE_PROP, json!(x)),
            (urls::RECOMMENDS, json!([urls::NAME, x])),
            (urls::COLLECTION_VALUE, json!(x)),
            (urls::DOWNLOAD_URL, json!(x)),
            (urls::IMAGE_URL, json!(x)),
            (urls::DESCRIPTION, json!(format!("Look: ![a]({x})"))),
            (urls::DESCRIPTION, json!(format!("![a][b]\n\n[b]: {x}"))),
            (urls::DESCRIPTION, json!(format!("<img src=\"{x}\">"))),
            (
                urls::DESCRIPTION,
                json!(format!("[@id=\"https:/{host}/x\" label=\"Ann\"]")),
            ),
        ]
    };
    let own = setup.fixture.appstate.config.get_origin();
    let mut elsewhere = on("other.example");
    // This server is asked to look up what is there.
    elsewhere.push((
        urls::IMAGE_URL,
        json!(format!("{own}/path?path=https%3A%2F%2Fother.example%2Fx")),
    ));
    let elsewhere: Vec<_> = elsewhere
        .into_iter()
        .map(|(property, value)| json!({ property: value, urls::NAME: "Renamed" }))
        .collect();
    let mut tries: Vec<_> = elsewhere
        .iter()
        .map(|values| json!({ "op": "save", "subject": page, "propVals": values, "remove": [urls::IS_A] }))
        .collect();
    tries.push(json!({ "op": "create", "propVals": { ICON: there("other.example", "x") } }));
    tries.push(json!({ "op": "create", "isA": [there("other.example", "x")] }));
    tries.push(json!({ "op": "create", "parent": there("other.example", "x") }));
    for (step, done) in tries.iter().zip(steps(&setup, json!(tries)).await) {
        assert!(refused(&done, "forbidden"), "{step}: {done}");
        let message = done["message"].as_str().unwrap();
        assert!(message.contains("other.example"), "{step}: {message}");
        // Allowing a server does not make its resources this one's to write to.
        let says = if step["parent"].is_null() {
            "background.importHosts"
        } else {
            "not on this server"
        };
        assert!(message.contains(says), "{step}: {message}");
    }
    let now = db.get_resource(&page.as_str().into()).await.unwrap();
    assert_eq!(now.get(urls::NAME).unwrap().to_string(), "Page");
    assert!(now.get(urls::IS_A).is_ok());
    assert_eq!(made(&setup).await, 0);

    // The same on the host that was shown, and what is no contact at all.
    let mut fine = on("files.example");
    let link = there("other.example", "x");
    fine.extend([
        (urls::DESCRIPTION, json!(format!("[a]({link}), <{link}>"))),
        (urls::NAME, json!(link)),
        (ICON, json!("did:ad:nobodyhasthis")),
        (urls::IMAGE_URL, json!(format!("{own}/download/x.png?w=40"))),
    ]);
    let tries: Vec<_> = fine
        .into_iter()
        .map(|(property, value)| json!({ "op": "save", "subject": page, "propVals": { property: value } }))
        .collect();
    for (step, done) in tries.iter().zip(steps(&setup, json!(tries)).await) {
        assert_eq!(done, "saved", "{step}");
    }
}

/// What this node holds is no contact for a relation, but the browser loads an
/// address itself. What was there already, or goes away, is not new.
#[actix_rt::test]
async fn a_run_may_name_what_is_here_and_leave_what_was_there() {
    let (setup, page) = turned_on("background_held").await;
    let db = &setup.fixture.appstate.store;
    let there = "https://other.example/held";
    let mut held = atomic_lib::Resource::new(there.into());
    held.set_unsafe(urls::NAME.into(), Value::String("Held".into()))
        .unwrap();
    db.add_resource_opts(&held, false, true, true)
        .await
        .unwrap();
    let save =
        |values: serde_json::Value| json!({ "op": "save", "subject": page, "propVals": values });
    let done = steps(
        &setup,
        json!([
            save(json!({ urls::CLASSTYPE_PROP: there })),
            save(json!({ urls::DOWNLOAD_URL: there })),
        ]),
    )
    .await;
    assert_eq!(done[0], "saved", "{done:?}");
    assert!(refused(&done[1], "forbidden"), "{done:?}");

    // A person put these there.
    let (a, b) = ("https://other.example/a", "https://other.example/b");
    let picture = format!("![a]({a})");
    edit(&setup, &page, |page| {
        for (property, value) in [
            (ICON, Value::AtomicUrl(a.into())),
            (urls::RECOMMENDS, Value::ResourceArray(vec![a.into()])),
            (urls::DESCRIPTION, Value::Markdown(picture.clone())),
        ] {
            page.set_unsafe(property.into(), value).unwrap();
        }
        let doc = page.live_doc().unwrap();
        atomic_lib::document_markdown::write_document_text(doc.doc(), &picture).unwrap();
    })
    .await;
    let done = steps(
        &setup,
        json!([
            save(json!({ ICON: a, urls::NAME: "Again" })),
            save(json!({ urls::RECOMMENDS: [a, urls::NAME] })),
            save(json!({ urls::RECOMMENDS: [a, b] })),
            save(json!({ urls::DESCRIPTION: format!("{picture} edited") })),
            { "op": "save", "subject": page, "propVals": {}, "remove": [ICON] },
            { "op": "setMarkdown", "subject": page, "markdown": format!("{picture}\n\n![b]({b})") },
            { "op": "read", "subject": page },
        ]),
    )
    .await;
    for saved in [0, 1, 3, 4] {
        assert_eq!(done[saved], "saved", "{done:?}");
    }
    assert!(refused(&done[2], "forbidden"), "{done:?}");
    assert_eq!(
        done[6]["markdown"],
        format!("{picture}\n\n[b]({b})"),
        "{done:?}"
    );
}

/// Published sync packages save this address with every row. It is left out,
/// and the row is saved.
#[actix_rt::test]
async fn a_row_is_saved_without_its_address_at_the_service() {
    let (setup, page) = turned_on("background_open_target").await;
    let db = &setup.fixture.appstate.store;
    let target = "https://atomicdata.dev/syncables/v1/properties/syncable-open-target";
    let mut property = atomic_lib::Resource::new(target.into());
    for (name, value) in [
        (
            urls::IS_A,
            Value::ResourceArray(vec![urls::PROPERTY.into()]),
        ),
        (urls::SHORTNAME, Value::Slug("syncable-open-target".into())),
        (urls::DESCRIPTION, Value::Markdown("Where it is".into())),
        (
            urls::DATATYPE_PROP,
            Value::AtomicUrl(urls::ATOMIC_URL.into()),
        ),
    ] {
        property.set_unsafe(name.into(), value).unwrap();
    }
    db.add_resource_opts(&property, false, true, true)
        .await
        .unwrap();
    let row =
        |host: &str, name: &str| json!({ target: format!("https://{host}/row"), urls::NAME: name });
    let done = steps(
        &setup,
        json!([
            { "op": "create", "propVals": row("other.example", "Made") },
            { "op": "save", "subject": page, "propVals": row("files.example", "First") },
            { "op": "save", "subject": page, "propVals": row("other.example", "Second") },
        ]),
    )
    .await;
    assert_eq!(done[2], "saved", "{done:?}");
    let made = done[0].as_str().unwrap_or_else(|| panic!("{done:?}"));
    let made = db.get_resource(&made.into()).await.unwrap();
    assert_eq!(made.get(urls::NAME).unwrap().to_string(), "Made");
    assert!(made.get(target).is_err());
    let page = db.get_resource(&page.as_str().into()).await.unwrap();
    assert_eq!(page.get(urls::NAME).unwrap().to_string(), "Second");
    assert_eq!(
        page.get(target).unwrap().to_string(),
        "https://files.example/row"
    );
}

/// A sync goes on when a page has one picture elsewhere: it becomes a link.
#[actix_rt::test]
async fn a_picture_elsewhere_in_a_body_a_run_writes_becomes_a_link() {
    let (setup, page) = turned_on("background_pictures").await;
    let done = steps(
        &setup,
        json!([
            { "op": "setMarkdown", "subject": page, "markdown": "Before ![a](https://other.example/a.png) after\n\n> ![](https://other.example/b.png)\n\n- one\n  ![c](//other.example/c.png)\n\n![d](https://files.example/d.png)" },
            { "op": "read", "subject": page },
        ]),
    )
    .await;
    assert_eq!(done[0], "written", "{done:?}");
    let markdown = done[1]["markdown"].as_str().unwrap();
    for link in [
        "[a](https://other.example/a.png)",
        "[https://other.example/b.png](https://other.example/b.png)",
        "[c](//other.example/c.png)",
        "![d](https://files.example/d.png)",
    ] {
        assert!(markdown.contains(link), "{link}: {markdown}");
    }
    assert_eq!(markdown.matches("![").count(), 1, "{markdown}");
}

/// This node asks no other server for what a run names. Run it with
/// `ATOMIC_ALLOW_PRIVATE_FETCH=true`, or the address guard refuses first.
#[actix_rt::test]
async fn a_run_does_not_make_this_node_contact_another_server() {
    let (setup, page) = turned_on("background_no_contact").await;
    let (origin, seen) = stub_proxy(false).await;
    let there = |path: &str| format!("{origin}/a/b/c/{path}");
    let own = setup.fixture.appstate.config.get_origin();
    let isa = |class: String| json!({ urls::IS_A: [class] });
    let tries = json!([
        { "op": "get", "subject": there("read") },
        { "op": "get", "subject": format!("{own}/path?path={}%20{}", there("path"), urls::NAME) },
        { "op": "query", "value": there("query") },
        { "op": "save", "subject": there("subject"), "propVals": { urls::NAME: "x" } },
        { "op": "setMarkdown", "subject": there("body"), "markdown": "x" },
        { "op": "save", "subject": page, "propVals": { (there("property")): "x" } },
        { "op": "save", "subject": page, "propVals": { urls::PARENT: there("parent") } },
        { "op": "save", "subject": page, "propVals": isa(there("class")) },
        { "op": "save", "subject": page, "propVals": { urls::CLASSTYPE_PROP: there("relation") } },
        { "op": "create", "parent": there("under") },
        { "op": "create", "isA": [there("made")] },
        { "op": "create", "propVals": { (there("column")): "x" } },
        { "op": "import", "url": there("file"), "parent": page },
    ]);
    let done = steps(&setup, tries.clone()).await;
    for (step, done) in tries.as_array().unwrap().iter().zip(done) {
        assert!(
            step["op"] == "query" || done["message"].is_string(),
            "{step}: {done}"
        );
    }
    assert_eq!(*seen.lock().unwrap(), Vec::<String>::new());
}
