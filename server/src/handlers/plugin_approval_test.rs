//! What a person approved is what runs: the code of a schedule or trigger,
//! the releases a plugin's outside requests are checked against, and the code
//! of an Installation.

use actix_web::{test, web::Data, App};
use atomic_lib::{db::plugin_release::PluginRelease, urls, Storelike, Value};
use serde_json::{json, Value as Json};

use super::app_endpoints_test::{body_of, post_json, share, signed_v2};
use crate::plugins::scheduler::{plugin_source, run_due};
use crate::plugins::test_fixture::{fixture, genesis, write_plugin, Fixture};

const OTHER: &str = "export function run() { return { intents: [] }; }";

/// Posts `body` as this node's agent, about the fixture's plugin.
async fn post(f: &Fixture, path: &str, mut body: Json) -> (u16, String) {
    let target = match body.get_mut("operation") {
        Some(operation) if operation.is_object() => operation,
        _ => &mut body,
    };
    target["drive"] = json!(f.drive);
    target["plugin"] = json!(f.plugin);
    let service = test::init_service(
        App::new()
            .app_data(Data::new(f.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let response = post_json(&service, f, path, body).await;
    (response.status().as_u16(), body_of(response))
}

/// A post that has to succeed, and what it answers.
async fn posted(f: &Fixture, path: &str, body: Json) -> Json {
    let (status, body) = post(f, path, body).await;
    assert_eq!(status, 200, "{body}");
    serde_json::from_str(&body).unwrap()
}

/// What the plugin page sees of the schedule or trigger.
async fn seen(f: &Fixture, path: &str) -> Json {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("drive", &f.drive)
        .append_pair("plugin", &f.plugin)
        .finish();
    let service = test::init_service(
        App::new()
            .app_data(Data::new(f.appstate.clone()))
            .configure(crate::routes::config_routes),
    )
    .await;
    let path = format!("{path}?{query}");
    let get = actix_web::http::Method::GET;
    let request = signed_v2(&path, &f.appstate, get, "", "").to_request();
    let body = body_of(test::call_service(&service, request).await);
    serde_json::from_str(&body).unwrap_or_else(|e| panic!("{e}: {body}"))
}

/// Sets the schedule's interval, the way a person does. The first time that
/// turns it on.
async fn turn_on(f: &Fixture, interval: u64) -> Json {
    posted(f, "/plugin-schedule", json!({"intervalSeconds": interval})).await
}

/// Goes on as someone else who may edit the drive. Returns who that is.
async fn as_a_colleague(f: &Fixture) -> String {
    let store = &f.appstate.store;
    let colleague = store.create_agent(Some("Colleague")).await.unwrap();
    share(f, &f.drive, &colleague, urls::WRITE).await;
    let subject = colleague.subject.to_string();
    store.set_default_agent(colleague);
    subject
}

/// Records a run with this source whose changes a person applied.
async fn review(f: &Fixture, source: &str) {
    genesis(
        &f.appstate.store,
        vec![
            (urls::PARENT, Value::AtomicUrl(f.plugin.as_str().into())),
            (
                f.terms.property("run-status").unwrap(),
                Value::String("applied".into()),
            ),
            (
                f.terms.property("plugin-source").unwrap(),
                Value::String(source.into()),
            ),
        ],
    )
    .await;
}

async fn set(f: &Fixture, shortname: &str, value: Value) {
    let store = &f.appstate.store;
    let mut plugin = store.get_resource(&f.plugin.as_str().into()).await.unwrap();
    plugin
        .set_unsafe(f.terms.property(shortname).unwrap().into(), value)
        .unwrap();
    plugin.save(store).await.unwrap();
}

/// Makes the schedule due, runs it, and says what became of it.
async fn run_now(f: &Fixture) -> atomic_lib::db::plugin_schedule::PluginSchedule {
    let store = &f.appstate.store;
    let key = atomic_lib::db::plugin_schedule::PluginScheduleKey::new(&f.drive, &f.plugin);
    let mut schedule = store.get_plugin_schedule(&key).unwrap().unwrap();
    schedule.next_run_at = 0;
    schedule.pending_verdict = None;
    store.set_plugin_schedule(&key, &schedule).unwrap();
    assert_eq!(run_due(&f.appstate).await, 1);
    store.get_plugin_schedule(&key).unwrap().unwrap()
}

#[actix_rt::test]
async fn a_schedule_runs_the_code_and_schemas_it_was_turned_on_with() {
    let mut f = fixture("schedule_approved_code").await;
    write_plugin(&mut f, "Approved").await;
    turn_on(&f, 3600).await;
    assert!(run_now(&f).await.pending_verdict.is_some());

    for (shortname, value) in [
        ("plugin-source", Value::String(OTHER.into())),
        (
            "plugin-schemas",
            Value::Json(json!({"row": "https://example.com/other"})),
        ),
    ] {
        set(&f, shortname, value).await;
        // Visible before a run was refused.
        let changed = seen(&f, "/plugin-schedule").await;
        assert_eq!(changed["codeChanged"], true, "{changed}");
        assert!(changed["lastError"].is_null(), "{changed}");
        let refused = run_now(&f).await;
        assert!(refused.pending_verdict.is_none(), "{shortname}");
        let error = refused.last_error.unwrap();
        assert!(error.contains("turn it on again"), "{error}");

        // Approving what the page showed also ends the old refusal.
        let approval = json!({"intervalSeconds": 3600, "approveCode": changed["codeHash"]});
        let info = posted(&f, "/plugin-schedule", approval).await;
        assert!(info["lastError"].is_null(), "{info}");
        assert_eq!(info["codeChanged"], false);
        let ran = run_now(&f).await;
        assert!(ran.pending_verdict.is_some(), "{shortname}: {ran:?}");
    }
}

#[actix_rt::test]
async fn another_interval_does_not_approve_new_code() {
    let mut f = fixture("schedule_new_interval").await;
    write_plugin(&mut f, "Approved").await;
    turn_on(&f, 3600).await;
    let approved = plugin_source(&f.appstate.store, &f.drive, &f.plugin)
        .await
        .unwrap();
    let first = f.appstate.store.get_default_agent().unwrap().subject;

    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    let colleague = as_a_colleague(&f).await;
    let info = turn_on(&f, 7200).await;
    assert_eq!(info["intervalSeconds"], 7200);
    assert_eq!(info["codeChanged"], true, "{info}");
    let refused = run_now(&f).await;
    assert_eq!(refused.run_as, Some(first.to_string()));
    assert!(refused.pending_verdict.is_none());
    let info = turn_on(&f, 3600).await;
    assert!(info["lastError"].is_string(), "{info}");

    // The approved code again: nothing to approve, and it goes on as whoever
    // sets it.
    set(&f, "plugin-source", Value::String(approved)).await;
    let info = turn_on(&f, 7200).await;
    assert_eq!(info["codeChanged"], false, "{info}");
    assert!(info["lastError"].is_null(), "{info}");
    let ran = run_now(&f).await;
    assert_eq!(ran.run_as, Some(colleague));
    assert!(ran.pending_verdict.is_some(), "{ran:?}");
}

#[actix_rt::test]
async fn an_approval_is_for_the_code_that_was_shown() {
    let mut f = fixture("approval_of_shown_code").await;
    write_plugin(&mut f, "Approved").await;
    let mut trigger = watching();
    turn_on(&f, 3600).await;
    posted(&f, "/plugin-trigger", trigger.clone()).await;
    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    let shown = seen(&f, "/plugin-schedule").await["codeHash"].clone();
    assert_eq!(seen(&f, "/plugin-trigger").await["codeHash"], shown);

    set(&f, "plugin-source", Value::String(format!("{OTHER} // 2"))).await;
    trigger["onLeave"] = json!(true);
    trigger["approveCode"] = shown.clone();
    let schedule = json!({"intervalSeconds": 7200, "approveCode": shown});
    for (path, body) in [("/plugin-schedule", schedule), ("/plugin-trigger", trigger)] {
        let before = seen(&f, path).await;
        let (status, answer) = post(&f, path, body).await;
        assert_eq!(status, 400, "{answer}");
        assert!(answer.contains("changed again"), "{answer}");
        assert_eq!(seen(&f, path).await, before);
        assert_eq!(before["codeChanged"], true, "{before}");
    }
}

#[actix_rt::test]
async fn a_schedule_says_when_a_run_waits_for_an_action() {
    let mut f = fixture("schedule_waits_for_action").await;
    write_plugin(&mut f, "Waiting").await;
    assert_eq!(turn_on(&f, 3600).await["waitsForAction"], false);
    let store = &f.appstate.store;
    let key = atomic_lib::db::plugin_schedule::PluginScheduleKey::new(&f.drive, &f.plugin);
    let mut schedule = store.get_plugin_schedule(&key).unwrap().unwrap();
    for (verdict, waits) in [
        (json!({"intents": []}), false),
        (json!({"integrationWaits": [{"id": "a"}]}), true),
    ] {
        schedule.pending_verdict = Some(verdict.to_string());
        store.set_plugin_schedule(&key, &schedule).unwrap();
        assert_eq!(seen(&f, "/plugin-schedule").await["waitsForAction"], waits);
    }
}

/// Automatic writes rest on a review of the current code, so the person who
/// allowed them can take that back without approving the same code twice.
#[actix_rt::test]
async fn code_reviewed_for_automatic_writes_is_approved() {
    let mut f = fixture("schedule_reviewed_code").await;
    write_plugin(&mut f, "Earlier").await;
    turn_on(&f, 3600).await;
    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    review(&f, OTHER).await;
    for enabled in [true, false] {
        let (status, body) = post(&f, "/plugin-auto-apply", json!({"enabled": enabled})).await;
        assert_eq!(status, 200, "{body}");
    }
    let ran = run_now(&f).await;
    assert!(ran.pending_verdict.is_some(), "{ran:?}");
}

/// A schedule stored before approvals were kept goes on working.
#[actix_rt::test]
async fn a_schedule_from_before_approvals_keeps_its_code_from_its_first_run() {
    let mut f = fixture("schedule_without_approval").await;
    write_plugin(&mut f, "Stored earlier").await;
    let mut schedule = atomic_lib::db::plugin_schedule::PluginSchedule::new(3600, 0).unwrap();
    let agent = f.appstate.store.get_default_agent().unwrap().subject;
    schedule.run_as = Some(agent.to_string());
    let key = atomic_lib::db::plugin_schedule::PluginScheduleKey::new(&f.drive, &f.plugin);
    f.appstate
        .store
        .set_plugin_schedule(&key, &schedule)
        .unwrap();
    assert!(run_now(&f).await.pending_verdict.is_some());

    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    assert!(run_now(&f)
        .await
        .last_error
        .unwrap()
        .contains("turn it on again"));
}

/// The trigger's state once `field` is filled in.
async fn trigger_with(f: &Fixture, field: &str) -> Json {
    for _ in 0..200 {
        let info = seen(f, "/plugin-trigger").await;
        if !info[field].is_null() {
            return info;
        }
        actix_rt::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the trigger never had a {field}");
}

/// A trigger on every resource that [`arrive`] adds.
fn watching() -> Json {
    json!({"onEnter": true,
        "filters": [{"property": urls::DESCRIPTION, "value": "watched"}]})
}

async fn arrive(f: &Fixture) {
    genesis(
        &f.appstate.store,
        vec![
            (urls::PARENT, Value::AtomicUrl(f.drive.as_str().into())),
            (urls::DESCRIPTION, Value::String("watched".into())),
        ],
    )
    .await;
}

#[actix_rt::test]
async fn a_trigger_runs_the_code_it_was_turned_on_with() {
    let mut f = fixture("trigger_approved_code").await;
    write_plugin(&mut f, "Approved").await;
    let mut body = watching();
    posted(&f, "/plugin-trigger", body.clone()).await;
    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    assert_eq!(seen(&f, "/plugin-trigger").await["codeChanged"], true);
    crate::plugins::triggers::spawn(f.appstate.clone());
    arrive(&f).await;
    let refused = trigger_with(&f, "lastError").await;
    assert_eq!(refused["codeChanged"], true, "{refused}");
    assert!(refused["pendingVerdict"].is_null());

    // Approved, the event that was refused runs with the new code.
    body["approveCode"] = refused["codeHash"].clone();
    posted(&f, "/plugin-trigger", body).await;
    let ran = trigger_with(&f, "pendingVerdict").await;
    assert_eq!(ran["codeChanged"], false, "{ran}");
}

#[actix_rt::test]
async fn a_trigger_goes_on_when_it_has_its_approved_code_again() {
    let mut f = fixture("trigger_code_restored").await;
    write_plugin(&mut f, "Approved").await;
    let approved = plugin_source(&f.appstate.store, &f.drive, &f.plugin)
        .await
        .unwrap();
    posted(&f, "/plugin-trigger", watching()).await;
    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    crate::plugins::triggers::spawn(f.appstate.clone());
    arrive(&f).await;
    trigger_with(&f, "lastError").await;
    set(&f, "plugin-source", Value::String(approved)).await;
    let ran = trigger_with(&f, "pendingVerdict").await;
    assert!(ran["lastError"].is_null(), "{ran}");
}

#[actix_rt::test]
async fn other_trigger_settings_do_not_approve_new_code() {
    let mut f = fixture("trigger_new_settings").await;
    write_plugin(&mut f, "Approved").await;
    let approved = plugin_source(&f.appstate.store, &f.drive, &f.plugin)
        .await
        .unwrap();
    let key = atomic_lib::db::plugin_trigger::PluginTriggerKey::new(&f.drive, &f.plugin);
    let run_as = || {
        let trigger = f.appstate.store.get_plugin_trigger(&key).unwrap();
        trigger.unwrap().run_as
    };
    let mut body = watching();
    posted(&f, "/plugin-trigger", body.clone()).await;
    let first = run_as();

    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    let colleague = Some(as_a_colleague(&f).await);
    body["onLeave"] = json!(true);
    let info = posted(&f, "/plugin-trigger", body.clone()).await;
    assert_eq!(info["onLeave"], true);
    assert_eq!(info["codeChanged"], true, "{info}");
    assert_eq!(run_as(), first);

    // Automatic writes rest on a review of this code. Turning them off again
    // keeps that approval, and gives none to code that came later.
    review(&f, OTHER).await;
    body["autoApply"] = json!(true);
    posted(&f, "/plugin-trigger", body.clone()).await;
    assert_eq!(run_as(), colleague);
    body["autoApply"] = json!(false);
    let info = posted(&f, "/plugin-trigger", body.clone()).await;
    assert_eq!(info["codeChanged"], false, "{info}");
    body["autoApply"] = json!(true);
    posted(&f, "/plugin-trigger", body.clone()).await;
    set(&f, "plugin-source", Value::String(approved)).await;
    let info = seen(&f, "/plugin-trigger").await;
    assert_eq!(info["codeChanged"], false, "the reviewed release runs");
    body["autoApply"] = json!(false);
    let info = posted(&f, "/plugin-trigger", body).await;
    assert_eq!(info["codeChanged"], true, "{info}");
}

fn release(source: &str) -> PluginRelease {
    PluginRelease::js(
        source.into(),
        json!({
            "schemaVersion": 1,
            "operations": [
                {"id": "list", "method": "GET", "url": "http://127.0.0.1:9/x", "effect": "read"},
                {"id": "add", "method": "POST", "url": "http://127.0.0.1:9/x", "effect": "write"},
            ],
        }),
        Default::default(),
    )
}

const NOT_USED: &str = "does not use this release";

/// Whether a request under `release` gets past the release check, on both
/// routes. It then stops at the address check, before anything is sent, and a
/// repeated write at the record of the first.
async fn accepts(f: &Fixture, release: &str) -> bool {
    let mut accepted = Vec::new();
    for (path, operation, method) in [
        ("/plugin-external-read", "list", "GET"),
        ("/plugin-external-apply", "add", "POST"),
    ] {
        let intent = json!({"id": release, "operation": operation, "method": method,
            "url": "http://127.0.0.1:9/x"});
        let (status, body) = post(
            f,
            path,
            json!({"release": release, "run": "r", "intent": intent}),
        )
        .await;
        assert_ne!(status, 200, "{body}");
        let refused = body.contains(NOT_USED);
        assert!(
            refused || body.contains("Loopback") || body.contains("uncertain"),
            "{path}: {body}"
        );
        accepted.push(!refused);
    }
    assert_eq!(accepted[0], accepted[1]);
    accepted[0]
}

#[actix_rt::test]
async fn outside_requests_need_a_release_the_plugin_uses() {
    let mut f = fixture("external_release").await;
    write_plugin(&mut f, "Draft").await;
    let store = f.appstate.store.clone();
    let source = plugin_source(&store, &f.drive, &f.plugin).await.unwrap();
    let current = store.publish_plugin_release(&release(&source)).unwrap();
    let other = store.publish_plugin_release(&release(OTHER)).unwrap();

    // A draft: the release of its current source.
    assert!(accepts(&f, &current).await);
    assert!(!accepts(&f, &other).await);
    for (id, refused) in [(&current, false), (&other, true)] {
        let preview = json!({"release": id, "config": {}});
        let (_, body) = post(&f, "/plugin-sync-preview", preview).await;
        assert_eq!(body.contains(NOT_USED), refused, "{body}");
    }

    // A connection: the release it is bound to, also after an update.
    let bind = |id: &str| Value::Json(json!({"release": id, "config": {}}));
    set(&f, "plugin-connection", bind(&other)).await;
    assert!(accepts(&f, &other).await);
    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    set(&f, "plugin-connection", bind(&current)).await;
    assert!(accepts(&f, &current).await);

    // What started under an earlier release can still be looked up and settled.
    let third = store
        .publish_plugin_release(&release(&format!("{OTHER} // 3")))
        .unwrap();
    set(&f, "plugin-connection", bind(&third)).await;
    assert!(!accepts(&f, &current).await);
    let operation = json!({"release": current, "run": "r", "intent": current});
    let (status, body) = post(&f, "/plugin-external-status", operation.clone()).await;
    assert_eq!(status, 200, "{body}");
    assert!(body.contains("127.0.0.1:9"), "{body}");
    let (status, body) = post(
        &f,
        "/plugin-external-confirm",
        json!({"operation": operation, "receipt": {"status": 201, "body": ""},
            "evidence": "seen at the provider"}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
}

#[actix_rt::test]
async fn a_connection_that_cannot_be_read_says_so() {
    let mut f = fixture("external_unreadable").await;
    write_plugin(&mut f, "Draft").await;
    let other = f.appstate.store.publish_plugin_release(&release(OTHER));
    set(&f, "plugin-connection", Value::Json(json!({"config": {}}))).await;
    let preview = json!({"release": other.unwrap(), "config": {}});
    let (status, body) = post(&f, "/plugin-sync-preview", preview).await;
    assert_eq!(status, 400, "{body}");
    assert!(body.contains("connection of this plugin"), "{body}");
}

/// Takes more steps than one request does, then finishes.
const LONG_SYNC: &str = r#"export function run(input) {
  if (input.phase === "preview") return {kind: "preview", proposal: {}, problems: []};
  const step = (input.cursor ?? 0) + 1;
  if (step === 41) return {kind: "effect", cursor: step,
    effect: {kind: "checkpoint", id: "done", records: []}};
  return step > 41 ? {kind: "complete"} : {kind: "continue", cursor: step};
}"#;

#[actix_rt::test]
async fn an_approved_sync_finishes_with_its_own_release() {
    let mut f = fixture("sync_own_release").await;
    write_plugin(&mut f, "Draft").await;
    let store = f.appstate.store.clone();
    let publish = |source: &str| store.publish_plugin_release(&release(source)).unwrap();
    let first = publish(LONG_SYNC);
    let newer = publish(&format!("{LONG_SYNC} // newer"));
    let bind = |id: &str| Value::Json(json!({"release": id, "config": {}}));
    let preview = |id: &str| json!({"release": id, "config": {}});
    let run = |session: &Json| json!({"run": session["run"]});

    // Not approved yet: only the release the plugin uses now.
    set(&f, "plugin-connection", bind(&first)).await;
    let session = posted(&f, "/plugin-sync-preview", preview(&first)).await;
    set(&f, "plugin-connection", bind(&newer)).await;
    let (status, body) = post(&f, "/plugin-sync-apply", run(&session)).await;
    assert_eq!(status, 400, "{body}");
    assert!(body.contains(NOT_USED), "{body}");

    set(&f, "plugin-connection", bind(&first)).await;
    let session = posted(&f, "/plugin-sync-preview", preview(&first)).await;
    let halfway = posted(&f, "/plugin-sync-apply", run(&session)).await;
    assert_eq!(halfway["status"], "running", "{halfway}");
    set(&f, "plugin-connection", bind(&newer)).await;
    let done = posted(&f, "/plugin-sync-apply", run(&session)).await;
    assert_eq!(done["status"], "complete", "{done}");
    assert_eq!(done["release"], json!(first));
    posted(&f, "/plugin-sync-preview", preview(&newer)).await;
}

/// The release a draft holds, without a connection.
#[actix_rt::test]
async fn a_sync_that_was_not_approved_needs_the_current_source() {
    let mut f = fixture("sync_draft_source").await;
    write_plugin(&mut f, "Draft").await;
    set(&f, "plugin-source", Value::String(LONG_SYNC.into())).await;
    let id = f.appstate.store.publish_plugin_release(&release(LONG_SYNC));
    let preview = json!({"release": id.unwrap(), "config": {}});
    let session = posted(&f, "/plugin-sync-preview", preview).await;
    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    let (status, body) = post(&f, "/plugin-sync-apply", json!({"run": session["run"]})).await;
    assert_eq!(status, 400, "{body}");
    assert!(body.contains(NOT_USED), "{body}");
}

/// An active Installation of a JS release.
async fn install(f: &Fixture, id: &str) -> String {
    genesis(
        &f.appstate.store,
        vec![
            (
                urls::IS_A,
                Value::ResourceArray(vec![urls::INSTALLATION.into()]),
            ),
            (urls::PARENT, Value::AtomicUrl(f.drive.as_str().into())),
            (urls::NAME, Value::String("importer".into())),
            (urls::NAMESPACE, Value::String("acme".into())),
            (urls::RELEASE_PROP, Value::String(id.into())),
            (urls::RELEASE_ID, Value::String(id.into())),
            (urls::INSTALLATION_STATUS, Value::String("active".into())),
            (urls::GRANTS, Value::Json(json!([]))),
        ],
    )
    .await
}

#[actix_rt::test]
async fn an_installation_uses_and_runs_only_the_release_it_pins() {
    let mut f = fixture("installation_release").await;
    let store = f.appstate.store.clone();
    let pinned = store.publish_plugin_release(&release(OTHER)).unwrap();
    f.plugin = install(&f, &pinned).await;
    let edited = format!("{OTHER} // edited");
    let other = store.publish_plugin_release(&release(&edited)).unwrap();
    // Source kept on the Installation itself does not count.
    set(&f, "plugin-source", Value::String(edited.clone())).await;
    assert!(accepts(&f, &pinned).await);
    assert!(!accepts(&f, &other).await);

    let run = |source: &str| json!({"source": source, "input": "{\"trigger\":{\"kind\":\"manual\",\"at\":0}}"});
    let (status, body) = post(&f, "/plugin-run", run(OTHER)).await;
    assert_eq!(status, 200, "{body}");
    assert!(body.contains("intents"), "{body}");
    let (status, body) = post(&f, "/plugin-run", run(&edited)).await;
    assert_eq!(status, 400, "{body}");
    assert!(body.contains("installed"), "{body}");
}

#[actix_rt::test]
async fn a_draft_runs_code_that_is_not_saved_yet() {
    let mut f = fixture("draft_unsaved_run").await;
    write_plugin(&mut f, "Saved").await;
    let (status, body) = post(
        &f,
        "/plugin-run",
        json!({"source": OTHER, "input": "{\"trigger\":{\"kind\":\"manual\",\"at\":0}}"}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert!(body.contains("intents"), "{body}");
}

/// Declares one server it reads from, and proposes nothing.
const READS_ORDERS: &str = r#"
export const manifest = { schemaVersion: 2, operations: [
    { id: "orders", method: "GET", url: "https://api.example.com/orders", effect: "read" },
] };
export function run() { return { intents: [] }; }"#;

fn run_of(source: &str) -> Json {
    json!({"source": source, "input": "{\"trigger\":{\"kind\":\"manual\",\"at\":0}}"})
}

/// Every way to start a draft or let it run unattended, in the order in which
/// each can succeed.
fn ways_to_start() -> [(&'static str, Json); 4] {
    [
        ("/plugin-run", run_of(READS_ORDERS)),
        ("/plugin-schedule", json!({"intervalSeconds": 3600})),
        ("/plugin-trigger", watching()),
        ("/plugin-auto-apply", json!({"enabled": true})),
    ]
}

#[actix_rt::test]
async fn a_draft_contacts_only_what_was_allowed() {
    let mut f = fixture("draft_contacts").await;
    write_plugin(&mut f, "Reads").await;
    set(&f, "plugin-source", Value::String(READS_ORDERS.into())).await;
    review(&f, READS_ORDERS).await;
    for (path, mut body) in ways_to_start() {
        let stored = path != "/plugin-run";
        let state = path.replace("auto-apply", "schedule");
        let before = if stored {
            seen(&f, &state).await
        } else {
            Json::Null
        };
        for contacts in [json!([]), json!(["https://other.example"])] {
            body["contacts"] = contacts;
            let (status, answer) = post(&f, path, body.clone()).await;
            assert_eq!(status, 400, "{path}: {answer}");
            assert!(answer.contains("api.example.com"), "{path}: {answer}");
        }
        if stored {
            assert_eq!(seen(&f, &state).await, before, "{path}");
        }
        body["contacts"] = json!(["https://api.example.com"]);
        posted(&f, path, body).await;
    }
    assert!(run_now(&f).await.last_error.is_none());
}

#[actix_rt::test]
async fn a_client_that_sends_no_contacts_works_as_before() {
    let mut f = fixture("draft_without_contacts").await;
    write_plugin(&mut f, "Reads").await;
    set(&f, "plugin-source", Value::String(READS_ORDERS.into())).await;
    review(&f, READS_ORDERS).await;
    for (path, body) in ways_to_start() {
        posted(&f, path, body).await;
    }
    assert!(run_now(&f).await.last_error.is_none());
}

/// What the approved code declares is worked out again at every run.
#[actix_rt::test]
async fn an_unattended_run_is_held_to_what_was_allowed_with_its_code() {
    let mut f = fixture("unattended_contacts").await;
    write_plugin(&mut f, "Reads").await;
    set(&f, "plugin-source", Value::String(READS_ORDERS.into())).await;
    let mut body = json!({"intervalSeconds": 3600, "contacts": ["https://api.example.com"]});
    posted(&f, "/plugin-schedule", body.clone()).await;
    assert!(run_now(&f).await.pending_verdict.is_some());

    crate::plugins::scheduler::Code::current(&f.appstate.store, "schedule", &f.drive, &f.plugin)
        .await
        .set_contacts(Some(&[]))
        .unwrap();
    // Another interval says nothing about what is allowed.
    turn_on(&f, 7200).await;
    let refused = run_now(&f).await;
    assert!(refused.pending_verdict.is_none());
    let error = refused.last_error.unwrap();
    assert!(error.contains("api.example.com"), "{error}");
    assert!(error.contains("turn this schedule on again"), "{error}");

    body["intervalSeconds"] = json!(7200);
    posted(&f, "/plugin-schedule", body).await;
    assert!(run_now(&f).await.pending_verdict.is_some());
}

#[actix_rt::test]
async fn an_installation_was_approved_with_what_it_contacts() {
    let mut f = fixture("installation_contacts").await;
    let store = f.appstate.store.clone();
    let pinned = store
        .publish_plugin_release(&release(READS_ORDERS))
        .unwrap();
    f.plugin = install(&f, &pinned).await;
    let mut run = run_of(READS_ORDERS);
    run["contacts"] = json!([]);
    let answer = posted(&f, "/plugin-run", run).await;
    assert!(answer["error"].is_null(), "{answer}");
}
