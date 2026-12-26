//! Running a plugin because the data changed.
//!
//! A trigger is a consumer of the drive's event stream
//! (`atomic_lib::db::drive_events`). A commit that moves a resource into or out
//! of a trigger's query carries that edge in its event row, written in the
//! commit's own batch. The trigger keeps a cursor like an app's checkpoint and
//! moves it past an edge only once that edge is handled, so a restart neither
//! repeats an edge nor loses one.
//!
//! One thing keeps a running trigger safe that the stream does not: a plugin
//! does not re-trigger itself. The resources its own run wrote are remembered
//! and skipped, or an importer that creates a row matching its own query would
//! run forever. A plugin that fires in a tight loop anyway is stopped by a cap
//! and says so, rather than quietly eating the server.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use atomic_lib::db::plugin_trigger::{PluginTrigger, PluginTriggerKey};
use tokio::sync::Mutex;

use crate::appstate::AppState;
use crate::plugins::js_runtime;
use crate::plugins::scheduler::{
    apply_recorded, prepare_run, refusal_is_over, Code, PreparedRun, INTERRUPTED,
};

/// How many times one plugin may be triggered inside [`RATE_WINDOW_MS`].
///
/// Not a performance budget. A plugin whose writes feed its own query is the
/// failure this catches, and it is the kind that saturates a machine in
/// seconds if nothing stops it.
const RATE_LIMIT: usize = 30;
const RATE_WINDOW_MS: i64 = 60_000;

#[derive(Default)]
struct Guard {
    /// Subjects a plugin's own run wrote, so it does not answer its own echo.
    written: HashSet<(String, String)>,
    /// When each plugin fired, for the cap.
    fires: HashMap<String, VecDeque<i64>>,
}

impl Guard {
    /// Whether this edge should run, recording it when it should. A repeat of
    /// the same edge is not possible here: the cursor passes each one once.
    fn admit(&mut self, plugin: &str, subject: &str, now: i64) -> Result<(), String> {
        if self
            .written
            .remove(&(plugin.to_string(), subject.to_string()))
        {
            return Err("this plugin wrote it itself".to_string());
        }

        let fires = self.fires.entry(plugin.to_string()).or_default();

        while fires.front().is_some_and(|at| now - at > RATE_WINDOW_MS) {
            fires.pop_front();
        }

        if fires.len() >= RATE_LIMIT {
            return Err(format!(
                "stopped after {RATE_LIMIT} runs in a minute — its own writes are probably \
                 matching its own query",
            ));
        }

        fires.push_back(now);

        Ok(())
    }

    fn remember_writes(&mut self, plugin: &str, subjects: impl Iterator<Item = String>) {
        for subject in subjects {
            self.written.insert((plugin.to_string(), subject));
        }
    }
}

/// Starts listening. Does nothing on a server with no triggers.
pub fn spawn(appstate: AppState) {
    // Watched queries are stored, but a trigger whose watch entry was lost
    // would never fire again and nothing would say so. Re-registering at
    // startup is cheap and makes the two consistent by construction.
    match appstate.store.watch_plugin_trigger_queries() {
        Ok(0) => {}
        Ok(n) => tracing::info!("watching {n} plugin trigger quer(ies)"),
        Err(e) => tracing::warn!("could not re-watch plugin trigger queries: {e}"),
    }

    if let Err(e) = appstate.store.drop_orphaned_trigger_verdicts() {
        tracing::warn!("could not clear proposals of the old trigger queue: {e}");
    }

    let guard = Arc::new(Mutex::new(Guard::default()));
    let mut events = appstate.store.subscribe_events();

    actix_web::rt::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
        loop {
            drain(&appstate, &guard).await;
            tokio::select! {
                _ = tick.tick() => {},
                event = events.recv() => {
                    if matches!(event, Err(tokio::sync::broadcast::error::RecvError::Closed)) { break; }
                    // Lag only loses a wake-up, never the persisted work.
                }
            }
        }
    });
}

/// Handles each trigger's pending edges in order, until every trigger is
/// caught up or blocked.
async fn drain(appstate: &AppState, guard: &Arc<Mutex<Guard>>) {
    let _worker = appstate.store.lock_plugin("trigger-delivery").await;
    let mut attempted = 0;
    loop {
        let triggers = match appstate.store.plugin_triggers() {
            Ok(triggers) => triggers,
            Err(e) => {
                tracing::error!("cannot read plugin triggers: {e}");
                return;
            }
        };
        let mut progressed = false;
        for (key, trigger) in triggers {
            if attempted >= 100 {
                return;
            }
            let mut event = match appstate.store.next_trigger_event(&key, &trigger) {
                Ok(Some(event)) => event,
                Ok(None) => continue,
                Err(e) => {
                    tracing::error!("cannot read the event stream of a trigger: {e}");
                    continue;
                }
            };
            // Another node holds the lease: leave the edge where it is.
            if !appstate
                .leases
                .holds(&appstate.store, &key.drive, &key.plugin)
                .await
            {
                continue;
            }
            let seq = event.seq;
            attempted += deliver(appstate, guard, &key, &trigger, &mut event).await;
            // Acknowledged (the cursor passed it) means the next edge may go.
            let done = appstate
                .store
                .event_checkpoint(&key.drive, &format!("trigger/{}", key.plugin));
            progressed |= done >= seq;
        }
        if !progressed {
            return;
        }
    }
}

/// One edge of one trigger. Returns 1 when a run was attempted. Returning
/// without acknowledging leaves the edge where it is for the next round.
async fn deliver(
    appstate: &AppState,
    guard: &Arc<Mutex<Guard>>,
    key: &PluginTriggerKey,
    trigger: &PluginTrigger,
    event: &mut atomic_lib::db::plugin_trigger::QueuedEvent,
) -> usize {
    let journal = super::journal::Journal::new(
        &appstate.store,
        &key.drive,
        &key.plugin,
        &format!("query:{}", event.id),
    );
    match journal.terminal() {
        Ok(Some(_)) => {
            let mut stored = trigger.clone();
            if stored.pending_verdict == event.verdict {
                stored.pending_verdict = None;
                stored.last_error = None;
                if let Err(e) = appstate.store.set_plugin_trigger(key, &stored) {
                    record_error(appstate, key, trigger, e.to_string());
                    return 0;
                }
            }
            if let Err(e) = appstate.store.acknowledge_plugin_event(event) {
                record_error(appstate, key, trigger, e.to_string());
            }
            return 0;
        }
        Err(e) => {
            record_error(appstate, key, trigger, e);
            return 0;
        }
        Ok(None) => {}
    }
    if refusal_is_over(
        Code::current(&appstate.store, "trigger", &key.drive, &key.plugin),
        trigger.last_error.as_ref(),
        trigger.auto_apply.as_ref(),
        trigger.run_as.as_ref(),
    )
    .await
    {
        let mut stored = trigger.clone();
        stored.last_error = None;
        if let Err(e) = appstate.store.set_plugin_trigger(key, &stored) {
            tracing::warn!(plugin = %key.plugin, "could not save trigger: {e}");
        }
        // The next round runs it.
        return 0;
    }
    let mut resuming_action = false;
    if let Some(waits) = event.verdict.as_deref().and_then(super::actions::waits) {
        let actor = trigger
            .run_as
            .as_deref()
            .or_else(|| trigger.auto_apply.as_ref().map(|g| g.agent.as_str()))
            .unwrap_or_default();
        match super::actions::waits_ready(
            Arc::new(appstate.store.clone()),
            &key.drive,
            actor,
            &waits,
        )
        .await
        {
            Ok(false) => return 0,
            Err(e) => {
                record_error(appstate, key, trigger, e);
                return 0;
            }
            Ok(true) => {
                event.verdict = None;
                event.waiting_for_review = false;
                resuming_action = true;
            }
        }
    }
    if event.waiting_for_review {
        if trigger.pending_verdict.is_none() {
            let _ = appstate.store.acknowledge_plugin_event(event);
            return 0;
        }
        if trigger.auto_apply.is_none() {
            return 0;
        }
        event.waiting_for_review = false;
    }
    if trigger.last_error.is_some()
        || (trigger.pending_verdict.is_some() && event.verdict.is_none() && !resuming_action)
    {
        return 0;
    }
    // Without a saved verdict the plugin's code is about to run. A marker that
    // names this event means an earlier run of it started and never ended: the
    // server stopped meanwhile. A person decides whether it runs again.
    let executes = event.verdict.is_none();
    if executes {
        match appstate.store.trigger_started(key) {
            Ok(started) if started.as_ref() == Some(&event.id) => {
                // Only once the error is stored: without either, it would run.
                if record_error(appstate, key, trigger, INTERRUPTED.into()) {
                    clear_started(appstate, key);
                }
                return 0;
            }
            Ok(_) => {}
            Err(e) => {
                record_error(appstate, key, trigger, e.to_string());
                return 0;
            }
        }
    }
    // Also for a saved verdict: its plugin's manifest is read again. Before the
    // marker: a server that stops while this waits has not started the run.
    // And before the guard counts it, which is once for each run.
    let Some(place) = super::run_places::take(&key.drive).await else {
        return 0;
    };
    // That can take a while. Changed or turned off meanwhile, or taken over by
    // another node: the next round looks again.
    if !unchanged(appstate, key, trigger)
        || !appstate
            .leases
            .holds(&appstate.store, &key.drive, &key.plugin)
            .await
    {
        return 0;
    }
    if executes && !resuming_action {
        let admitted =
            guard
                .lock()
                .await
                .admit(&key.plugin, &event.subject, atomic_lib::utils::now());
        match admitted {
            Ok(()) => {}
            Err(reason) if reason.starts_with("stopped after") => {
                record_error(appstate, key, trigger, reason);
                return 0;
            }
            Err(_) => {
                let _ = appstate.store.acknowledge_plugin_event(event);
                return 0;
            }
        }
    }
    if executes {
        if let Err(e) = appstate.store.set_trigger_started(key, &event.id) {
            let error = format!("could not record that the run starts: {e}");
            record_error(appstate, key, trigger, error);
            return 0;
        }
    }
    let outcome = run(appstate, guard, key, trigger, event, place).await;
    if executes {
        clear_started(appstate, key);
    }
    match outcome {
        Ok(_) if !event.waiting_for_review => {
            if let Err(e) = appstate.store.acknowledge_plugin_event(event) {
                record_error(appstate, key, trigger, e.to_string());
            }
        }
        Ok(_) => {}
        Err(e) => {
            record_error(appstate, key, trigger, e);
        }
    }
    1
}

/// Whether the stored trigger is still `trigger`.
fn unchanged(appstate: &AppState, key: &PluginTriggerKey, trigger: &PluginTrigger) -> bool {
    let stored = appstate.store.get_plugin_trigger(key).ok().flatten();
    stored.is_some_and(|s| serde_json::to_value(s).ok() == serde_json::to_value(trigger).ok())
}

/// The event's verdict: the saved one, or what the plugin says now.
async fn propose(
    appstate: &AppState,
    place: &super::run_places::Place,
    key: &PluginTriggerKey,
    trigger: &PluginTrigger,
    event: &mut atomic_lib::db::plugin_trigger::QueuedEvent,
) -> Result<String, String> {
    let subject = event.subject.as_str();
    let edge = event.edge;
    let now = event.at;
    let runtime = js_runtime::embedded_runtime().map_err(|e| e.to_string())?;
    // The subject is the resource that moved, not the plugin: what a query
    // trigger is *about* is that row.
    let PreparedRun {
        source,
        schemas,
        agent,
        host,
    } = prepare_run(
        appstate,
        place,
        &key.drive,
        &key.plugin,
        trigger.auto_apply.as_ref(),
        trigger.run_as.as_ref(),
        "trigger",
    )
    .await?;

    let input = serde_json::json!({"trigger":{"kind":"query","id":event.id,"at":now,"subject":subject,"edge":edge.as_str()},"schemas":schemas}).to_string();

    let authorization = serde_json::json!([agent, source]).to_string();
    if event
        .authorization
        .as_ref()
        .is_some_and(|old| old != &authorization)
    {
        return Err("the event's approved source or account changed; resolve its saved proposal before continuing".into());
    }
    event.authorization = Some(authorization);
    match &event.verdict {
        Some(verdict) => Ok(verdict.clone()),
        None => runtime
            .run_triggered(
                &source,
                &input,
                super::host_abi::JsAbi::new(host, appstate.host_abi.clone()),
            )
            .await
            .map_err(|e| e.to_string())?,
    }
}

async fn run(
    appstate: &AppState,
    guard: &Arc<Mutex<Guard>>,
    key: &PluginTriggerKey,
    trigger: &PluginTrigger,
    event: &mut atomic_lib::db::plugin_trigger::QueuedEvent,
    place: super::run_places::Place,
) -> Result<String, String> {
    let now = event.at;
    let verdict = propose(appstate, &place, key, trigger, event).await?;
    // Applying it runs no JavaScript.
    drop(place);
    event.verdict = Some(verdict.clone());
    let action_wait = super::actions::waits(&verdict).is_some();
    event.waiting_for_review = action_wait || trigger.auto_apply.is_none();
    appstate
        .store
        .save_plugin_event(event)
        .map_err(|e| e.to_string())?;

    let mut stored = trigger.clone();
    stored.pending_verdict = Some(verdict.clone());
    appstate
        .store
        .set_plugin_trigger(key, &stored)
        .map_err(|e| e.to_string())?;
    if action_wait {
        return Ok("waiting for integration action approval".into());
    }
    let Some(grant) = trigger.auto_apply.clone() else {
        return Ok("proposal saved for review; trigger paused until resolved".into());
    };

    let summary = apply_recorded(
        appstate,
        &key.drive,
        &key.plugin,
        "query",
        &format!("query:{}", event.id),
        &verdict,
        &grant,
        now,
        async |report| {
            guard.lock().await.remember_writes(
                &key.plugin,
                report
                    .outcomes
                    .iter()
                    .map(|outcome| outcome.subject.clone()),
            );
        },
    )
    .await?;
    stored.pending_verdict = None;
    stored.last_error = None;
    appstate
        .store
        .set_plugin_trigger(key, &stored)
        .map_err(|e| e.to_string())?;
    Ok(summary)
}

fn clear_started(appstate: &AppState, key: &PluginTriggerKey) {
    if let Err(e) = appstate.store.clear_trigger_started(key) {
        tracing::warn!(plugin = %key.plugin, "could not record that the run ended: {e}");
    }
}

/// Keeps a failure where someone will find it. Returns whether it was stored.
fn record_error(
    appstate: &AppState,
    key: &PluginTriggerKey,
    trigger: &PluginTrigger,
    error: String,
) -> bool {
    let mut stored = appstate
        .store
        .get_plugin_trigger(key)
        .ok()
        .flatten()
        .unwrap_or_else(|| trigger.clone());
    stored.last_error = Some(error);

    if let Err(e) = appstate.store.set_plugin_trigger(key, &stored) {
        tracing::warn!(plugin = %key.plugin, "could not record the trigger failure: {e}");
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::scheduler::{drive_terms, plugin_source};
    use crate::plugins::test_fixture::{children_named, fixture, write_plugin, Fixture};
    use atomic_lib::agents::ForAgent;
    use atomic_lib::db::plugin_schedule::AutoApplyGrant;
    use atomic_lib::db::QueryFilter;
    use atomic_lib::storelike::PropVal;
    use atomic_lib::{urls, Resource, Storelike, Value};

    /// The query the trigger watches: anything on the drive marked `watched`.
    fn watched_query(fixture: &Fixture) -> QueryFilter {
        QueryFilter {
            filters: vec![PropVal {
                property: Some(urls::DESCRIPTION.to_string()),
                value: Some(Value::Markdown("watched".to_string())),
                ..Default::default()
            }],
            sort_by: None,
            drive: fixture.drive.as_str().into(),
        }
    }

    async fn arm(fixture: &Fixture, auto_apply: bool) -> PluginTriggerKey {
        let key = PluginTriggerKey::new(&fixture.drive, &fixture.plugin);
        let mut trigger = PluginTrigger::new(watched_query(fixture), true, false).unwrap();

        trigger.run_as = Some(
            fixture
                .appstate
                .store
                .get_default_agent()
                .unwrap()
                .subject
                .to_string(),
        );
        if auto_apply {
            trigger.auto_apply = Some(AutoApplyGrant {
                agent: fixture
                    .appstate
                    .store
                    .get_default_agent()
                    .unwrap()
                    .subject
                    .to_string(),
                granted_at: 0,
                reviewed_run: None,
                release: None,
                source: plugin_source(&fixture.appstate.store, &fixture.drive, &fixture.plugin)
                    .await,
            });
        }

        fixture
            .appstate
            .store
            .set_plugin_trigger(&key, &trigger)
            .unwrap();

        key
    }

    /// Edges the trigger has not finished.
    fn pending(f: &Fixture, key: &PluginTriggerKey) -> usize {
        let trigger = f.appstate.store.get_plugin_trigger(key).unwrap().unwrap();
        f.appstate
            .store
            .pending_trigger_events(key, &trigger)
            .unwrap()
    }

    /// The edge the trigger is at.
    fn next_event(
        f: &Fixture,
        key: &PluginTriggerKey,
    ) -> atomic_lib::db::plugin_trigger::QueuedEvent {
        let trigger = f.appstate.store.get_plugin_trigger(key).unwrap().unwrap();
        f.appstate
            .store
            .next_trigger_event(key, &trigger)
            .unwrap()
            .unwrap()
    }

    /// Writes a resource that enters the watched query.
    async fn add_watched(fixture: &Fixture, name: &str) -> String {
        let mut resource = Resource::new("did:ad:placeholder".into());

        for (property, value) in [
            (
                urls::PARENT,
                Value::AtomicUrl(fixture.drive.as_str().into()),
            ),
            (urls::NAME, Value::String(name.to_string())),
            (urls::DESCRIPTION, Value::Markdown("watched".to_string())),
        ] {
            resource.set_unsafe(property.into(), value).unwrap();
        }

        resource
            .save_as_genesis(&fixture.appstate.store)
            .await
            .unwrap();

        resource.get_subject().to_string()
    }

    /// Waits for the listener to catch up, or gives up.
    ///
    /// The listener is a spawned task reacting to a broadcast, so there is no
    /// handle to await. Polling for the effect beats sleeping for a guess: a
    /// fixed sleep is either flaky or slow, and usually both.
    async fn wait_for(fixture: &Fixture, name: &str, expected: usize) -> usize {
        for _ in 0..100 {
            let found = children_named(fixture, &fixture.drive.clone(), name).await;

            if found >= expected {
                return found;
            }

            actix_web::rt::time::sleep(std::time::Duration::from_millis(50)).await;
        }

        children_named(fixture, &fixture.drive.clone(), name).await
    }

    #[actix_rt::test]
    async fn abandoned_event_is_acknowledged_without_applying_its_saved_plan() {
        let mut f = fixture("abandoned_event").await;
        write_plugin(&mut f, "Must stay absent").await;
        let key = arm(&f, false).await;
        add_watched(&f, "Arrival").await;
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        let event = next_event(&f, &key);
        let journal = super::super::journal::Journal::new(
            &f.appstate.store,
            &key.drive,
            &key.plugin,
            &format!("query:{}", event.id),
        );
        journal.abandon("operator", "No longer needed").unwrap();
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(pending(&f, &key), 0);
        assert!(journal.finished().unwrap().is_none());
        assert_eq!(children_named(&f, &f.drive, "Must stay absent").await, 0);
    }

    #[actix_rt::test]
    async fn finished_event_acknowledges_without_replaying_or_reading_old_waits() {
        let mut f = fixture("finished_event").await;
        write_plugin(&mut f, "Finished event once").await;
        let key = arm(&f, true).await;
        add_watched(&f, "Arrival").await;
        let mut event = next_event(&f, &key);
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        let journal = super::super::journal::Journal::new(
            &f.appstate.store,
            &key.drive,
            &key.plugin,
            &format!("query:{}", event.id),
        );
        let finished = journal.finished().unwrap().unwrap();
        event.waiting_for_review = true;
        event.verdict = Some(r#"{"integrationWaits":[{"connection":"gone","id":"gone"}]}"#.into());
        f.appstate.store.save_plugin_event(&event).unwrap();
        let mut trigger = f.appstate.store.get_plugin_trigger(&key).unwrap().unwrap();
        trigger.pending_verdict = event.verdict.clone();
        f.appstate.store.set_plugin_trigger(&key, &trigger).unwrap();
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(pending(&f, &key), 0);
        assert!(f
            .appstate
            .store
            .get_plugin_trigger(&key)
            .unwrap()
            .unwrap()
            .pending_verdict
            .is_none());
        assert_eq!(children_named(&f, &f.drive, "Finished event once").await, 1);
        assert_eq!(journal.finished().unwrap().unwrap(), finished);
    }

    #[actix_rt::test]
    #[ignore = "subprocess helper"]
    async fn child_persists_arrival_then_exits_without_cleanup() {
        let Ok(path) = std::env::var("ATOMIC_TRIGGER_CRASH_REPORT") else {
            return;
        };
        let mut f = fixture("trigger_hard_restart").await;
        write_plugin(&mut f, "After hard restart").await;
        arm(&f, true).await;
        add_watched(&f, "Arrived before crash").await;
        f.appstate.store.flush().unwrap();
        std::fs::write(
            path,
            serde_json::to_vec(&serde_json::json!({
                "data": f.appstate.config.store_path.parent().unwrap(),
                "config": f.appstate.config.config_dir,
                "drive": f.drive, "plugin": f.plugin,
            }))
            .unwrap(),
        )
        .unwrap();
        // exit bypasses destructors and the database's graceful shutdown.
        std::process::exit(73);
    }

    #[actix_rt::test]
    async fn a_hard_restart_delivers_a_saved_arrival_once() {
        use clap::Parser;
        let report = std::env::temp_dir().join(format!(
            "atomic-trigger-{}.json",
            atomic_lib::utils::random_string(16)
        ));
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "plugins::triggers::tests::child_persists_arrival_then_exits_without_cleanup",
                "--exact",
                "--ignored",
            ])
            .env("ATOMIC_TRIGGER_CRASH_REPORT", &report)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(73));
        let meta: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&report).unwrap()).unwrap();
        let opts = crate::config::Opts::parse_from([
            "atomic-server",
            "--data-dir",
            meta["data"].as_str().unwrap(),
            "--config-dir",
            meta["config"].as_str().unwrap(),
        ]);
        let appstate = AppState::init(crate::config::build_config(opts).unwrap())
            .await
            .unwrap();
        let drive = meta["drive"].as_str().unwrap().to_string();
        let f = Fixture {
            terms: drive_terms(&appstate.store, &drive).await.unwrap(),
            appstate,
            drive,
            plugin: meta["plugin"].as_str().unwrap().into(),
        };
        let key = PluginTriggerKey::new(&f.drive, &f.plugin);
        assert_eq!(pending(&f, &key), 1);
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(children_named(&f, &f.drive, "After hard restart").await, 1);
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(children_named(&f, &f.drive, "After hard restart").await, 1);
        assert_eq!(pending(&f, &key), 0);
        std::fs::remove_file(report).unwrap();
    }

    async fn set_source(f: &Fixture, source: &str) {
        let mut plugin = f
            .appstate
            .store
            .get_resource(&f.plugin.as_str().into())
            .await
            .unwrap();
        plugin
            .set(
                f.terms.property("plugin-source").unwrap().into(),
                Value::String(source.into()),
                &f.appstate.store,
            )
            .await
            .unwrap();
        plugin.save(&f.appstate.store).await.unwrap();
    }

    fn last_error(f: &Fixture, key: &PluginTriggerKey) -> Option<String> {
        let trigger = f.appstate.store.get_plugin_trigger(key).unwrap().unwrap();
        trigger.last_error
    }

    #[actix_rt::test]
    async fn an_interrupted_run_waits_for_a_person_and_then_runs_once() {
        let mut f = fixture("trigger_interrupted").await;
        write_plugin(&mut f, "After interruption").await;
        let working = plugin_source(&f.appstate.store, &f.drive, &f.plugin)
            .await
            .unwrap();
        set_source(&f, "export function run() { while (true) {} }").await;
        let key = arm(&f, true).await;
        add_watched(&f, "Arrival").await;
        let id = next_event(&f, &key).id;

        // Dropped as soon as the run has started, like a server that stops.
        let started = async {
            while f.appstate.store.trigger_started(&key).unwrap().is_none() {
                tokio::task::yield_now().await;
            }
        };
        tokio::select! {
            _ = drained(&f.appstate) => panic!("the run ended"),
            _ = started => {}
        }
        assert_eq!(f.appstate.store.trigger_started(&key).unwrap(), Some(id));
        assert_eq!(last_error(&f, &key), None);

        // The next start does not take the event again, also not the one after.
        for _ in 0..2 {
            drained(&f.appstate).await;
            assert_eq!(last_error(&f, &key).as_deref(), Some(INTERRUPTED));
            assert_eq!(f.appstate.store.trigger_started(&key).unwrap(), None);
            assert_eq!(pending(&f, &key), 1);
        }

        // The plugin is fixed and reactivated.
        set_source(&f, &working).await;
        arm(&f, true).await;
        drained(&f.appstate).await;
        drained(&f.appstate).await;
        assert_eq!(last_error(&f, &key), None);
        assert_eq!(children_named(&f, &f.drive, "After interruption").await, 1);
        assert_eq!(pending(&f, &key), 0);
        assert_eq!(f.appstate.store.trigger_started(&key).unwrap(), None);
    }

    /// Another drive on the same server, that uses the same plugin vocabulary.
    async fn another_drive(f: &Fixture) -> Fixture {
        let store = &f.appstate.store;
        let first = store.get_resource(&f.drive.as_str().into()).await.unwrap();
        let agent = store.get_default_agent().unwrap().subject.to_string();
        let own = |property| (property, Value::ResourceArray(vec![agent.as_str().into()]));
        let drive = crate::plugins::test_fixture::genesis(
            store,
            vec![
                (urls::IS_A, Value::ResourceArray(vec![urls::DRIVE.into()])),
                (urls::NAME, Value::String("Another drive".into())),
                (
                    urls::DEFAULT_ONTOLOGY,
                    first.get(urls::DEFAULT_ONTOLOGY).unwrap().clone(),
                ),
                own(urls::READ),
                own(urls::WRITE),
            ],
        )
        .await;
        Fixture {
            terms: drive_terms(store, &drive).await.unwrap(),
            appstate: f.appstate.clone(),
            drive,
            plugin: String::new(),
        }
    }

    #[actix_rt::test]
    async fn a_drive_that_has_its_share_does_not_hold_up_another() {
        let mut busy = fixture("trigger_share").await;
        let mut other = another_drive(&busy).await;
        write_plugin(&mut busy, "After waiting").await;
        write_plugin(&mut other, "Meanwhile").await;
        let key = arm(&busy, true).await;
        arm(&other, true).await;
        add_watched(&busy, "Arrival").await;
        add_watched(&other, "Arrival").await;

        let taken = crate::plugins::run_places::take_all(&busy.drive).await;
        let guard = Arc::new(Mutex::new(Guard::default()));
        // More often than one plugin may run in a minute: not having a place
        // counts for nothing.
        for _ in 0..=RATE_LIMIT {
            drain(&busy.appstate, &guard).await;
        }
        assert_eq!(children_named(&other, &other.drive, "Meanwhile").await, 1);
        // The busy drive's event is neither started, failed nor lost.
        let store = &busy.appstate.store;
        assert_eq!(store.trigger_started(&key).unwrap(), None);
        assert_eq!(last_error(&busy, &key), None);
        assert_eq!(pending(&busy, &key), 1);

        drop(taken);
        drain(&busy.appstate, &guard).await;
        assert_eq!(last_error(&busy, &key), None);
        assert_eq!(children_named(&busy, &busy.drive, "After waiting").await, 1);
        assert_eq!(pending(&busy, &key), 0);
    }

    /// People who publish or check a lot must not stop anyone's triggers.
    #[actix_rt::test]
    async fn a_trigger_does_not_wait_for_what_people_check() {
        let mut f = fixture("trigger_check_place").await;
        write_plugin(&mut f, "Not held up").await;
        let key = arm(&f, true).await;
        add_watched(&f, "Arrival").await;
        let _checking = crate::plugins::run_places::WithoutHost::Check
            .enter()
            .await
            .unwrap();
        drained(&f.appstate).await;
        assert_eq!(last_error(&f, &key), None);
        assert_eq!(children_named(&f, &f.drive, "Not held up").await, 1);
    }

    #[actix_rt::test]
    async fn a_saved_verdict_resumes_although_the_run_was_marked_as_started() {
        let mut f = fixture("trigger_resume_marked").await;
        write_plugin(&mut f, "Resumed").await;
        let key = arm(&f, false).await;
        add_watched(&f, "Arrival").await;
        drained(&f.appstate).await;
        // As left by a server that stopped while it applied the verdict.
        let event = next_event(&f, &key);
        assert!(event.verdict.is_some());
        f.appstate
            .store
            .set_trigger_started(&key, &event.id)
            .unwrap();
        let waiting = f.appstate.store.get_plugin_trigger(&key).unwrap().unwrap();
        arm(&f, true).await;
        let mut trigger = f.appstate.store.get_plugin_trigger(&key).unwrap().unwrap();
        trigger.pending_verdict = waiting.pending_verdict;
        f.appstate.store.set_plugin_trigger(&key, &trigger).unwrap();

        drained(&f.appstate).await;
        assert_eq!(last_error(&f, &key), None);
        assert_eq!(children_named(&f, &f.drive, "Resumed").await, 1);
        assert_eq!(pending(&f, &key), 0);
    }

    #[actix_rt::test]
    async fn a_failed_run_leaves_no_started_marker() {
        let mut f = fixture("trigger_failed_marker").await;
        write_plugin(&mut f, "Never").await;
        set_source(&f, "export function run() { throw new Error('no luck'); }").await;
        let key = arm(&f, true).await;
        add_watched(&f, "Arrival").await;
        drained(&f.appstate).await;
        assert!(last_error(&f, &key).unwrap().contains("no luck"));
        assert_eq!(f.appstate.store.trigger_started(&key).unwrap(), None);
    }

    #[actix_rt::test]
    async fn scripts_receive_the_persisted_event_identity() {
        let mut f = fixture("trigger_identity").await;
        write_plugin(&mut f, "placeholder").await;
        let source = format!(
            r#"export function run(ctx) {{
            if (!ctx.trigger.id) throw new Error('missing durable event identity');
            return {{ intents: [{{op:'create',localId:'event',parent:{:?},isA:[],set:{{
                'https://atomicdata.dev/properties/name':ctx.trigger.id
            }}}}],problems:[] }};
        }}"#,
            f.drive
        );
        let mut plugin = f
            .appstate
            .store
            .get_resource(&f.plugin.as_str().into())
            .await
            .unwrap();
        plugin
            .set(
                f.terms.property("plugin-source").unwrap().into(),
                Value::String(source),
                &f.appstate.store,
            )
            .await
            .unwrap();
        plugin.save(&f.appstate.store).await.unwrap();
        let key = arm(&f, true).await;
        add_watched(&f, "arrived").await;
        let id = next_event(&f, &key).id;
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(children_named(&f, &f.drive, &id).await, 1);
    }

    #[actix_rt::test]
    async fn enabling_automatic_delivery_keeps_the_waiting_event() {
        let mut f = fixture("trigger_enable_with_backlog").await;
        write_plugin(&mut f, "Kept waiting event").await;
        let key = arm(&f, false).await;
        add_watched(&f, "waiting").await;
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        let previous = f.appstate.store.get_plugin_trigger(&key).unwrap().unwrap();
        arm(&f, true).await;
        let mut updated = f.appstate.store.get_plugin_trigger(&key).unwrap().unwrap();
        updated.pending_verdict = previous.pending_verdict;
        f.appstate.store.set_plugin_trigger(&key, &updated).unwrap();
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(children_named(&f, &f.drive, "Kept waiting event").await, 1);
        assert_eq!(pending(&f, &key), 0);
    }

    #[actix_rt::test]
    async fn queued_arrivals_survive_no_listener_and_a_pending_review() {
        let mut f = fixture("plugin_durable_arrivals").await;
        write_plugin(&mut f, "Durable notification").await;
        let key = arm(&f, false).await;
        add_watched(&f, "first").await;
        add_watched(&f, "second").await;
        assert_eq!(pending(&f, &key), 2);
        let guard = Arc::new(Mutex::new(Guard::default()));
        drain(&f.appstate, &guard).await;
        drain(&f.appstate, &guard).await;
        assert_eq!(pending(&f, &key), 2);
        // Resolve the first review, then approve future execution. A fresh
        // worker has no in-memory state from the previous delivery attempt.
        arm(&f, true).await;
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(
            children_named(&f, &f.drive, "Durable notification").await,
            1
        );
        assert_eq!(pending(&f, &key), 0);
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(
            children_named(&f, &f.drive, "Durable notification").await,
            1
        );
        assert!(f
            .appstate
            .store
            .get_plugin_trigger(&key)
            .unwrap()
            .unwrap()
            .last_error
            .is_none());
    }

    #[actix_rt::test]
    async fn integration_approval_resumes_same_event_without_repeating_write() {
        let mut f = fixture("action_continuation").await;
        write_plugin(&mut f, "After approval").await;
        let original = plugin_source(&f.appstate.store, &f.drive, &f.plugin)
            .await
            .unwrap();
        let release = f
            .appstate
            .store
            .publish_plugin_release(&atomic_lib::db::plugin_release::PluginRelease {
                source: Some(include_str!("../../../testdata/plugin-for-testing/plugin.js").into()),
                manifest: serde_json::from_str(include_str!(
                    "../../../testdata/plugin-for-testing/manifest.json"
                ))
                .unwrap(),
                runtime: atomic_lib::db::plugin_release::RUNTIME.into(),
                schemas: Default::default(),
                ..Default::default()
            })
            .unwrap();
        let mut plugin = f
            .appstate
            .store
            .get_resource(&f.plugin.as_str().into())
            .await
            .unwrap();
        plugin
            .set_unsafe(
                f.terms.property("plugin-connection").unwrap().into(),
                Value::Json(
                    serde_json::json!({"release":release,"config":{"collection":"records"}}),
                ),
            )
            .unwrap();
        plugin
            .set_unsafe(
                f.terms.property("automation-integrations").unwrap().into(),
                Value::ResourceArray(vec![f.plugin.as_str().into()]),
            )
            .unwrap();
        let source=format!("{}\nexport function run(ctx) {{ctx.integration({{connection:{},release:{},call:{{action:'create_record',arguments:{{title:'Synthetic'}},id:ctx.trigger.id}}}});return original(ctx);}}",original.replace("function run(","function original("),serde_json::json!(f.plugin),serde_json::json!(release));
        plugin
            .set_unsafe(
                f.terms.property("plugin-source").unwrap().into(),
                Value::String(source),
            )
            .unwrap();
        plugin.save(&f.appstate.store).await.unwrap();
        let key = arm(&f, true).await;
        add_watched(&f, "Arrival").await;
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(children_named(&f, &f.drive, "After approval").await, 0);
        assert_eq!(pending(&f, &key), 1);
        let host = js_runtime::StoreHost {
            db: Arc::new(f.appstate.store.clone()),
            drive: f.drive.clone(),
            plugin: f.plugin.clone(),
            for_agent: ForAgent::AgentSubject(
                f.appstate
                    .store
                    .get_default_agent()
                    .unwrap()
                    .subject
                    .clone(),
            ),
            manifest: None,
            contacts: None,
        };
        let p = super::super::actions::proposals(&host)
            .await
            .unwrap()
            .remove(0);
        struct Provider(usize);
        #[async_trait::async_trait]
        impl super::super::external::ExternalHost for Provider {
            async fn execute(
                &mut self,
                _: &super::super::external::ExternalIntent,
            ) -> Result<super::super::external::Receipt, String> {
                self.0 += 1;
                Ok(super::super::external::Receipt {
                    status: 201,
                    body: "{}".into(),
                })
            }
        }
        let mut provider = Provider(0);
        super::super::external::execute(
            &f.appstate.store,
            &serde_json::json!([f.drive, f.plugin]).to_string(),
            &p.release,
            &p.id,
            &p.intent,
            &mut provider,
        )
        .await
        .unwrap();
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        drain(&f.appstate, &Arc::new(Mutex::new(Guard::default()))).await;
        assert_eq!(provider.0, 1);
        assert_eq!(pending(&f, &key), 0);
        assert_eq!(children_named(&f, &f.drive, "After approval").await, 1);
    }

    #[actix_rt::test]
    async fn a_resource_entering_the_query_runs_the_plugin() {
        let mut fixture = fixture("plugin_trigger_enter").await;
        write_plugin(&mut fixture, "Saw an arrival").await;
        arm(&fixture, true).await;
        spawn(fixture.appstate.clone());

        add_watched(&fixture, "Arrived").await;

        assert_eq!(wait_for(&fixture, "Saw an arrival", 1).await, 1);
    }

    #[actix_rt::test]
    async fn without_a_grant_a_triggered_run_writes_nothing() {
        let mut fixture = fixture("plugin_trigger_no_grant").await;
        write_plugin(&mut fixture, "Should not exist").await;
        let key = arm(&fixture, false).await;
        spawn(fixture.appstate.clone());

        add_watched(&fixture, "Arrived").await;

        // Give the listener the same budget the passing case gets, so this is
        // "it ran and refused to write" rather than "we did not wait".
        assert_eq!(wait_for(&fixture, "Should not exist", 1).await, 0);
        assert!(fixture
            .appstate
            .store
            .get_plugin_trigger(&key)
            .unwrap()
            .unwrap()
            .pending_verdict
            .is_some());
    }

    #[actix_rt::test]
    async fn a_plugin_does_not_answer_its_own_echo() {
        let mut guard = Guard::default();
        guard.remember_writes("p", ["did:ad:written".to_string()].into_iter());

        assert!(guard.admit("p", "did:ad:written", 1_000).is_err());
        // Only the once: the next genuine change to that resource must run.
        assert!(guard.admit("p", "did:ad:written", 100_000).is_ok());
    }

    #[test]
    fn a_plugin_feeding_its_own_query_is_stopped() {
        let mut guard = Guard::default();

        for i in 0..RATE_LIMIT {
            assert!(
                guard.admit("p", &format!("s{i}"), 1_000).is_ok(),
                "run {i} should be allowed",
            );
        }

        let stopped = guard.admit("p", "one-too-many", 1_000);

        assert!(stopped.is_err());
        assert!(stopped.unwrap_err().contains("its own query"));
        // Another plugin is unaffected; the cap is per plugin, not per server.
        assert!(guard.admit("other", "s", 1_000).is_ok());
    }

    // -- Leases: several nodes, one drive. The nodes share one db here (their
    // sync is instant); each has its own node id and clock.

    use crate::plugins::lease::{head, Lease, Leases, ManualClock, TTL_MS};

    fn node(f: &Fixture, id: &str, clock: &Arc<ManualClock>) -> AppState {
        let mut appstate = f.appstate.clone();
        appstate.leases = Arc::new(Leases::with(id, clock.clone()));
        appstate
    }

    async fn drained(appstate: &AppState) {
        drain(appstate, &Arc::new(Mutex::new(Guard::default()))).await;
    }

    async fn lease_head(f: &Fixture) -> Lease {
        let found = f
            .appstate
            .store
            .query(&atomic_lib::storelike::Query::new_prop_val(
                urls::LEASE_OF,
                &f.plugin,
            ))
            .await
            .unwrap();
        head(found.resources.iter().filter_map(Lease::read)).expect("a lease exists")
    }

    /// A drive that has a peer, so leases are in play.
    async fn shared_drive(name: &str, creates: &str) -> Fixture {
        let mut f = fixture(name).await;
        write_plugin(&mut f, creates).await;
        arm(&f, true).await;
        atomic_lib::sync::peer::add_known_peer_for_drive(
            &f.appstate.store,
            "peer-b",
            "b",
            &f.drive,
        );
        f
    }

    #[actix_rt::test]
    async fn a_single_node_takes_the_lease_and_runs_triggers() {
        let f = shared_drive("lease_single", "Ran once").await;
        let clock = Arc::new(ManualClock::new(1_000_000));
        let a = node(&f, "node-a", &clock);

        add_watched(&f, "Arrived").await;
        drained(&a).await;

        assert_eq!(children_named(&f, &f.drive.clone(), "Ran once").await, 1);
        let lease = lease_head(&f).await;
        assert_eq!(lease.holder, "node-a");
        assert_eq!(lease.generation, 0);
        assert_eq!(lease.expires_at, 1_000_000 + TTL_MS);
    }

    #[actix_rt::test]
    async fn a_second_node_leaves_the_work_while_the_lease_is_valid() {
        let f = shared_drive("lease_second", "Ran by holder").await;
        let clock = Arc::new(ManualClock::new(1_000_000));
        let (a, b) = (node(&f, "node-a", &clock), node(&f, "node-b", &clock));
        add_watched(&f, "First").await;
        drained(&a).await;

        clock.advance(TTL_MS - 1);
        add_watched(&f, "Second").await;
        drained(&b).await;

        assert_eq!(
            children_named(&f, &f.drive.clone(), "Ran by holder").await,
            1
        );
        assert_eq!(lease_head(&f).await.holder, "node-a");
        // The edge stays pending, for whoever holds the lease next.
        next_event(&f, &PluginTriggerKey::new(&f.drive, &f.plugin));
    }

    #[actix_rt::test]
    async fn after_expiry_the_second_node_takes_over_and_resumes() {
        let f = shared_drive("lease_takeover", "Ran after takeover").await;
        let clock = Arc::new(ManualClock::new(1_000_000));
        let (a, b) = (node(&f, "node-a", &clock), node(&f, "node-b", &clock));
        add_watched(&f, "First").await;
        drained(&a).await;
        let first = lease_head(&f).await;

        add_watched(&f, "Second").await;
        clock.advance(TTL_MS + 1);
        drained(&b).await;

        assert_eq!(
            children_named(&f, &f.drive.clone(), "Ran after takeover").await,
            2
        );
        let lease = lease_head(&f).await;
        assert_eq!(lease.holder, "node-b");
        assert_eq!(lease.generation, 1);
        assert_eq!(lease.previous.as_deref(), Some(first.subject.as_str()));

        // The old holder comes back, sees the new lease and stays out.
        add_watched(&f, "Third").await;
        drained(&a).await;
        assert_eq!(
            children_named(&f, &f.drive.clone(), "Ran after takeover").await,
            2
        );
    }

    #[actix_rt::test]
    async fn the_holder_renews_before_the_lease_runs_out() {
        let f = shared_drive("lease_renew", "Ran renewed").await;
        let clock = Arc::new(ManualClock::new(1_000_000));
        let a = node(&f, "node-a", &clock);
        add_watched(&f, "First").await;
        drained(&a).await;

        clock.advance(TTL_MS - 1_000);
        add_watched(&f, "Second").await;
        drained(&a).await;

        let lease = lease_head(&f).await;
        assert_eq!(lease.generation, 0, "renewed in place, not taken over");
        assert_eq!(lease.expires_at, 1_000_000 + TTL_MS - 1_000 + TTL_MS);
    }
}
