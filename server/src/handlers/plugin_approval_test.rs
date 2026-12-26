//! A schedule or trigger runs the code a person approved.

use actix_web::{test, web::Data, App};
use atomic_lib::{urls, Storelike, Value};
use serde_json::{json, Value as Json};

use super::app_endpoints_test::{body_of, post_json};
use crate::plugins::scheduler::run_due;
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
