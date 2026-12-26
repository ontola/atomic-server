//! What a person approved is what runs: the code of a schedule or trigger,
//! the releases a plugin's outside requests are checked against, and the code
//! of an Installation.

use actix_web::{test, web::Data, App};
use atomic_lib::{db::plugin_release::PluginRelease, urls, Storelike, Value};
use serde_json::{json, Value as Json};

use super::app_endpoints_test::{body_of, post_json};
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

/// Turns the schedule on, the way a person does.
async fn turn_on(f: &Fixture, interval: u64) -> Json {
    let (status, body) = post(f, "/plugin-schedule", json!({"intervalSeconds": interval})).await;
    assert_eq!(status, 200, "{body}");
    serde_json::from_str(&body).unwrap()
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
        let refused = run_now(&f).await;
        assert!(refused.pending_verdict.is_none(), "{shortname}");
        let error = refused.last_error.unwrap();
        assert!(error.contains("turn it on again"), "{error}");

        // The same request approves what the plugin is now, and the old
        // refusal is gone.
        let info = turn_on(&f, 3600).await;
        assert!(info["lastError"].is_null(), "{info}");
        assert_eq!(info["codeChanged"], false);
        let ran = run_now(&f).await;
        assert!(ran.pending_verdict.is_some(), "{shortname}: {ran:?}");
    }

    // A new interval is a new approval too.
    set(&f, "plugin-source", Value::String(format!("{OTHER} // 2"))).await;
    turn_on(&f, 7200).await;
    assert!(run_now(&f).await.pending_verdict.is_some());
}

/// Automatic writes rest on a review of the current code, so the person who
/// allowed them can take that back without approving the same code twice.
#[actix_rt::test]
async fn code_reviewed_for_automatic_writes_is_approved() {
    let mut f = fixture("schedule_reviewed_code").await;
    write_plugin(&mut f, "Earlier").await;
    turn_on(&f, 3600).await;
    set(&f, "plugin-source", Value::String(OTHER.into())).await;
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
                Value::String(OTHER.into()),
            ),
        ],
    )
    .await;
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
    let key = atomic_lib::db::plugin_trigger::PluginTriggerKey::new(&f.drive, &f.plugin);
    for _ in 0..200 {
        let trigger = f.appstate.store.get_plugin_trigger(&key).unwrap().unwrap();
        let info = json!(atomic_lib::db::plugin_trigger::PluginTriggerInfo::from(
            &trigger
        ));
        if !info[field].is_null() {
            return info;
        }
        actix_rt::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the trigger never had a {field}");
}

#[actix_rt::test]
async fn a_trigger_runs_the_code_it_was_turned_on_with() {
    let mut f = fixture("trigger_approved_code").await;
    write_plugin(&mut f, "Approved").await;
    let body = json!({"onEnter": true,
        "filters": [{"property": urls::DESCRIPTION, "value": "watched"}]});
    let (status, answer) = post(&f, "/plugin-trigger", body.clone()).await;
    assert_eq!(status, 200, "{answer}");
    set(&f, "plugin-source", Value::String(OTHER.into())).await;
    crate::plugins::triggers::spawn(f.appstate.clone());
    genesis(
        &f.appstate.store,
        vec![
            (urls::PARENT, Value::AtomicUrl(f.drive.as_str().into())),
            (urls::DESCRIPTION, Value::String("watched".into())),
        ],
    )
    .await;
    let refused = trigger_with(&f, "lastError").await;
    assert_eq!(refused["codeChanged"], true, "{refused}");
    assert!(refused["pendingVerdict"].is_null());

    // Turned on again, the event that was refused runs with the new code.
    let (status, answer) = post(&f, "/plugin-trigger", body).await;
    assert_eq!(status, 200, "{answer}");
    let ran = trigger_with(&f, "pendingVerdict").await;
    assert_eq!(ran["codeChanged"], false, "{ran}");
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
