//! Scheduled plugins run as their authorizing actor. Atomic writes and external
//! integration actions have separate grants. Unapproved actions persist a wait;
//! resuming reuses the original input and completed external receipts.

use std::sync::Arc;

use atomic_lib::agents::ForAgent;
use atomic_lib::db::plugin_schedule::{AutoApplyGrant, PluginScheduleKey, CODE_CHANGED};
use atomic_lib::db::trees::Tree;
use atomic_lib::{Db, Storelike};

use crate::appstate::AppState;
use crate::errors::{AtomicServerError, AtomicServerResult};
pub use crate::plugins::app_schema::{drive_terms, DriveTerms};
use crate::plugins::apply::ApplyOptions;
use crate::plugins::installation::pinned_release;
use crate::plugins::js_runtime;
use crate::plugins::manifest::Manifest;
use crate::plugins::other_servers::{Servers, IN_MANIFEST};
use crate::plugins::plan::plan_verdict;
use crate::plugins::run_log;
use crate::plugins::run_places::{Place, WithoutHost};
use crate::plugins::store_host::StoreApplyHost;

/// How often to look for work. Well below the minimum interval a plugin may
/// ask for, so a run is late by seconds rather than by a whole period.
const TICK_SECONDS: u64 = 15;

/// What a schedule or trigger says when the server stopped during its run.
pub(crate) const INTERRUPTED: &str = "Run interrupted; reconcile its effects before reactivating";

/// The source of a plugin, resolved through the drive's ontology.
pub async fn plugin_source(store: &Db, drive: &str, plugin: &str) -> Option<String> {
    let property = drive_terms(store, drive)
        .await?
        .properties
        .remove("plugin-source")?;
    let plugin_resource = store.get_resource(&plugin.into()).await.ok()?;

    plugin_resource
        .get(&property)
        .ok()
        .map(|value| value.to_string())
}

pub async fn plugin_schema_bindings(
    store: &Db,
    drive: &str,
    plugin: &str,
) -> Result<std::collections::BTreeMap<String, String>, String> {
    let Some(terms) = drive_terms(store, drive).await else {
        return Ok(Default::default());
    };
    let Some(property) = terms.property("plugin-schemas") else {
        return Ok(Default::default());
    };
    let resource = store
        .get_resource(&plugin.into())
        .await
        .map_err(|e| e.to_string())?;
    let Ok(value) = resource.get(property) else {
        return Ok(Default::default());
    };
    serde_json::from_str(&value.to_string()).map_err(|e| format!("invalid schema bindings: {e}"))
}

/// One pass over everything due.
///
/// Returns how many ran, so the caller (and a test) can tell a quiet tick from
/// a broken one.
pub(crate) static EXECUTION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub async fn run_due(appstate: &AppState) -> usize {
    let _execution = EXECUTION_LOCK.lock().await;
    let now = atomic_lib::utils::now();

    let due = match appstate.store.due_plugin_schedules(now) {
        Ok(due) => due,
        Err(e) => {
            tracing::warn!("could not read plugin schedules: {e}");

            return 0;
        }
    };

    let mut ran = 0;

    for (key, mut schedule) in due {
        // Left due for the node that holds the lease (`plugins::lease`).
        if !appstate
            .leases
            .holds(&appstate.store, &key.drive, &key.plugin)
            .await
        {
            continue;
        }
        if schedule.running || schedule.pending_verdict.is_some() {
            if let Some(at) = schedule.last_run_at {
                let journal = super::journal::Journal::new(
                    &appstate.store,
                    &key.drive,
                    &key.plugin,
                    &format!("cron:{at}"),
                );
                match journal.terminal() {
                    Ok(Some(_)) => {
                        schedule.running = false;
                        schedule.pending_verdict = None;
                        schedule.last_error = None;
                        schedule.advance(now);
                        if let Err(e) = appstate.store.set_plugin_schedule(&key, &schedule) {
                            tracing::warn!(%e, "could not acknowledge completed scheduled run");
                        }
                        continue;
                    }
                    Err(e) => {
                        tracing::warn!(%e, "could not read scheduled completion receipt");
                        continue;
                    }
                    Ok(None) => {}
                }
            }
        }
        if refusal_is_over(
            Code::current(&appstate.store, "schedule", &key.drive, &key.plugin),
            schedule.last_error.as_ref(),
            schedule.auto_apply.as_ref(),
            schedule.run_as.as_ref(),
        )
        .await
        {
            schedule.last_error = None;
            if let Err(e) = appstate.store.set_plugin_schedule(&key, &schedule) {
                tracing::warn!(plugin = %key.plugin, "could not save schedule: {e}");
                continue;
            }
        }
        // Advanced before the run, not after: a plugin that hangs or panics
        // must not be picked up again on the next tick and every tick after.
        let action_waits = schedule
            .pending_verdict
            .as_deref()
            .and_then(super::actions::waits);
        if schedule.running || (schedule.pending_verdict.is_some() && action_waits.is_none()) {
            continue;
        }
        let resuming = action_waits.is_some();
        if let Some(waits) = action_waits {
            if schedule.last_error.is_some() {
                continue;
            }
            let actor = schedule
                .run_as
                .as_deref()
                .or_else(|| schedule.auto_apply.as_ref().map(|g| g.agent.as_str()))
                .unwrap_or_default();
            match super::actions::waits_ready(
                Arc::new(appstate.store.clone()),
                &key.drive,
                actor,
                &waits,
            )
            .await
            {
                Ok(false) => continue,
                Ok(true) => {}
                Err(e) => {
                    schedule.record_error(e);
                    let _ = appstate.store.set_plugin_schedule(&key, &schedule);
                    continue;
                }
            }
        }
        // Before the run is claimed: a server that stops while this waits must
        // not find an interrupted run when it starts again.
        let Some(place) = super::run_places::take(&key.drive).await else {
            // Stays due for the next tick.
            continue;
        };
        // That can take a while. Changed or turned off meanwhile, or taken
        // over by another node: the next tick looks again.
        let unchanged = appstate
            .store
            .get_plugin_schedule(&key)
            .is_ok_and(|stored| stored.as_ref() == Some(&schedule));
        if !unchanged
            || !appstate
                .leases
                .holds(&appstate.store, &key.drive, &key.plugin)
                .await
        {
            continue;
        }
        if !resuming {
            schedule.advance(now);
        }
        let run_at = schedule.last_run_at.unwrap_or(now);
        schedule.running = true;
        schedule.last_error = Some(INTERRUPTED.into());
        if let Err(error) = appstate.store.set_plugin_schedule(&key, &schedule) {
            tracing::warn!(plugin = %key.plugin, %error, "could not claim scheduled run");
            continue;
        }

        let outcome = run_one(appstate, &place, &key).await;
        drop(place);
        match outcome {
            Ok(verdict) if super::actions::waits(&verdict).is_some() => {
                schedule.record_verdict(verdict);
                schedule.next_run_at = now;
            }
            Ok(verdict) => match schedule.auto_apply.clone() {
                None => schedule.record_verdict(verdict),
                Some(grant) => {
                    schedule.pending_verdict = Some(verdict.clone());
                    if let Err(error) = appstate.store.set_plugin_schedule(&key, &schedule) {
                        tracing::warn!(%error, "could not persist proposal before apply");
                        continue;
                    }
                    match auto_apply(appstate, &key, &verdict, &grant, run_at).await {
                        Ok(summary) => {
                            tracing::info!(plugin = %key.plugin, "{summary}");
                            schedule.pending_verdict = None;
                            schedule.last_error = None;
                        }
                        Err(e) => {
                            tracing::warn!(plugin = %key.plugin, "auto-apply failed: {e}");
                            // The verdict is kept, so what the run proposed is
                            // still reviewable by hand.
                            schedule.record_verdict(verdict);
                            schedule.last_error = Some(e);
                        }
                    }
                }
            },
            Err(e) => {
                tracing::warn!(plugin = %key.plugin, "scheduled run failed: {e}");
                schedule.record_error(e);
            }
        }

        if resuming && schedule.pending_verdict.is_none() {
            schedule.advance(now);
        }
        schedule.running = false;
        if let Err(e) = appstate.store.set_plugin_schedule(&key, &schedule) {
            tracing::warn!(plugin = %key.plugin, "could not save schedule: {e}");
        }

        ran += 1;
    }

    ran
}

/// Plans a verdict and writes it, for a plugin that has been granted that.
///
/// Everything the grant allows is checked against the granting agent's rights,
/// not the server's: the commit is signed with the server's key because that
/// is the only one it holds, and without this a plugin would be a way to write
/// anywhere.
///
/// The vocabulary needed to log the run is resolved before anything is
/// written. A run that wrote and could not say so would be worse than one that
/// refused.
pub(crate) async fn auto_apply(
    appstate: &AppState,
    key: &PluginScheduleKey,
    verdict: &str,
    grant: &AutoApplyGrant,
    now: i64,
) -> Result<String, String> {
    apply_recorded(
        appstate,
        &key.drive,
        &key.plugin,
        "cron",
        &format!("cron:{now}"),
        verdict,
        grant,
        now,
        async |_| {},
    )
    .await
}

/// Plans a verdict, journals it, applies it as the grant's agent and records
/// the run. `kind` names the trigger in the run log; `journal_key` names the
/// journal. `wrote` sees every subject the apply touched, before the run
/// record is written, so the record itself cannot look like a change worth
/// reacting to.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn apply_recorded(
    appstate: &AppState,
    drive: &str,
    plugin: &str,
    kind: &str,
    journal_key: &str,
    verdict: &str,
    grant: &AutoApplyGrant,
    now: i64,
    wrote: impl AsyncFnOnce(&crate::plugins::apply::ApplyReport),
) -> Result<String, String> {
    let terms = drive_terms(&appstate.store, drive)
        .await
        .ok_or("this drive has no plugin vocabulary")?;

    if terms.class("plugin-run").is_none() {
        return Err("this drive has no plugin-run class, so the run could not be recorded".into());
    }

    let parsed: serde_json::Value =
        serde_json::from_str(verdict).map_err(|e| format!("the verdict is not JSON: {e}"))?;

    let mut host = StoreApplyHost::unattended(
        &appstate.store,
        drive,
        plugin,
        ForAgent::AgentSubject(atomic_lib::Subject::from_raw(&grant.agent, None)),
        servers_shown(&appstate.store, kind, drive, plugin, grant)?,
    )
    .await?;

    let plan = plan_verdict(&parsed, &mut host).await;
    let journal = super::journal::Journal::new(&appstate.store, drive, plugin, journal_key);
    let plan = journal.plan(&plan)?;

    // A blocked plan is still logged: "it silently did nothing" and "it never
    // ran" have to be tellable apart.
    let report = if plan.blocked {
        None
    } else {
        Some(
            super::apply::apply_plan_recorded(
                &plan,
                &mut host,
                ApplyOptions::default(),
                Some(&journal),
            )
            .await?,
        )
    };

    if let Some(report) = &report {
        wrote(report).await;
    }

    let summary = match &report {
        None => "the plan was blocked, so nothing was written".to_string(),
        Some(report) => {
            let error = report.outcomes.iter().find_map(|o| o.error.as_deref());
            format!(
                "applied {} change(s), {} failed{}",
                report.applied,
                report.failed,
                error.map(|e| format!(": {e}")).unwrap_or_default()
            )
        }
    };

    run_log::record_run(&mut host, &terms, plugin, kind, now, &plan, report.as_ref())
        .await
        .map_err(|e| format!("{summary}, but the run could not be recorded: {e}"))?;

    if plan.blocked
        || report
            .as_ref()
            .is_some_and(|r| r.failed > 0 || r.stopped_early)
    {
        return Err(summary);
    }
    journal.finish(&summary)?;
    Ok(summary)
}

/// What a run needs before the plugin's code starts: the source it will
/// execute (the pinned one under auto-apply), the schema bindings and the
/// validated host that reads as the authorized agent.
pub(crate) struct PreparedRun {
    pub source: String,
    pub schemas: std::collections::BTreeMap<String, String>,
    pub agent: String,
    pub host: js_runtime::StoreHost,
}

/// `what` is the consumer ("trigger", "schedule"): its approved code is checked
/// here, and the error shown when nobody authorized its reads names it.
/// `place` is the run's own: reading the manifest runs the source too.
pub(crate) async fn prepare_run(
    appstate: &AppState,
    place: &Place,
    drive: &str,
    plugin: &str,
    auto_apply: Option<&AutoApplyGrant>,
    run_as: Option<&String>,
    what: &str,
) -> Result<PreparedRun, String> {
    let installed = plugin_source(&appstate.store, drive, plugin)
        .await
        .ok_or("the plugin has no source")?;
    let release = |id: &String| {
        appstate
            .store
            .get_plugin_release(id)
            .map_err(|e| e.to_string())
    };
    let source = match auto_apply {
        Some(grant) => match &grant.release {
            Some(id) => release(id)?
                .source
                .ok_or("the pinned release is not a JS release")?,
            None => grant
                .source
                .clone()
                .ok_or("reactivate auto-apply to pin the approved source")?,
        },
        None => installed,
    };
    let schemas = match auto_apply {
        Some(grant) => match &grant.release {
            Some(id) => release(id)?.schemas,
            None => Default::default(),
        },
        None => plugin_schema_bindings(&appstate.store, drive, plugin).await?,
    };
    let agent = run_as
        .or_else(|| auto_apply.map(|g| &g.agent))
        .ok_or_else(|| format!("reactivate this {what} to authorize its reads"))?
        .clone();
    let running = code_hash(Some(&agent), Some(&source), &schemas);
    match approved_code(&appstate.store, what, drive, plugin)? {
        // Turned on before approvals were kept: what runs first is approved.
        None => set_approved_code(&appstate.store, what, drive, plugin, &running)?,
        // Auto-apply runs its own approved release, so that is not compared.
        Some(approved) if auto_apply.is_none() && approved != running => {
            return Err(CODE_CHANGED.into())
        }
        Some(_) => {}
    }
    let manifest = js_runtime::describe_manifest(WithoutHost::In(place), &source).await?;
    // The code is the approved one, but what it declares is worked out again.
    let contacts = approved_contacts(&appstate.store, what, drive, plugin)?;
    if let Some(contacts) = &contacts {
        Manifest::check_contacts(manifest.as_ref(), contacts)
            .map_err(|e| format!("{e}; turn this {what} on again to allow it"))?;
    }
    let host = js_runtime::StoreHost {
        db: Arc::new(appstate.store.fetching_only_vocabulary()),
        plugin: plugin.to_string(),
        drive: drive.to_string(),
        for_agent: ForAgent::AgentSubject(agent.as_str().into()),
        manifest,
        contacts,
    };
    host.validate_binding().await?;
    Ok(PreparedRun {
        source,
        schemas,
        agent,
        host,
    })
}

/// Identifies what an unattended run executes, and whom it reads as (no agent:
/// the code alone).
fn code_hash(
    agent: Option<&str>,
    source: Option<&str>,
    schemas: &std::collections::BTreeMap<String, String>,
) -> String {
    let identity = serde_json::json!([agent, source, schemas]).to_string();
    blake3::hash(identity.as_bytes()).to_hex().to_string()
}

/// Kept beside the schedule or trigger rather than in it, so an earlier server
/// version can still read those. Stays when it is turned off; turning it on
/// replaces it.
fn approved_code_key(what: &str, drive: &str, plugin: &str) -> Vec<u8> {
    format!(
        "plugin-approved-code/v1/{}",
        serde_json::json!([what, drive, plugin])
    )
    .into_bytes()
}

fn approved_code(
    store: &Db,
    what: &str,
    drive: &str,
    plugin: &str,
) -> Result<Option<String>, String> {
    let stored = store
        .kv
        .get(Tree::PluginMeta, &approved_code_key(what, drive, plugin))
        .map_err(|e| e.to_string())?;
    Ok(stored.map(|hash| String::from_utf8_lossy(&hash).into_owned()))
}

fn set_approved_code(
    store: &Db,
    what: &str,
    drive: &str,
    plugin: &str,
    hash: &str,
) -> Result<(), String> {
    let key = approved_code_key(what, drive, plugin);
    store
        .kv
        .insert(Tree::PluginMeta, &key, hash.as_bytes())
        .map_err(|e| e.to_string())
}

/// The origins the person allowed when they approved the code. Beside that
/// approval, for the same reason. None from a client that did not send them.
fn approved_contacts_key(what: &str, drive: &str, plugin: &str) -> Vec<u8> {
    format!(
        "plugin-approved-contacts/v1/{}",
        serde_json::json!([what, drive, plugin])
    )
    .into_bytes()
}

fn approved_contacts(
    store: &Db,
    what: &str,
    drive: &str,
    plugin: &str,
) -> Result<Option<Vec<String>>, String> {
    store
        .kv
        .get(
            Tree::PluginMeta,
            &approved_contacts_key(what, drive, plugin),
        )
        .map_err(|e| e.to_string())?
        .map(|stored| serde_json::from_slice(&stored).map_err(|e| e.to_string()))
        .transpose()
}

/// The servers the person was shown when they turned this on: those they
/// allowed for a draft, or those the manifest of an installed release names.
fn servers_shown(
    store: &Db,
    kind: &str,
    drive: &str,
    plugin: &str,
    grant: &AutoApplyGrant,
) -> Result<Servers, String> {
    let what = if kind == "query" {
        "trigger"
    } else {
        "schedule"
    };
    if let Some(contacts) = approved_contacts(store, what, drive, plugin)? {
        return Ok(Servers::new(contacts, drive, IN_MANIFEST));
    }
    let manifest = match &grant.release {
        Some(id) => {
            let release = store.get_plugin_release(id).map_err(|e| e.to_string())?;
            Manifest::parse(release.manifest)?
        }
        None => None,
    };
    Ok(Servers::of_manifest(manifest.as_ref(), drive))
}

/// The code and schemas of one schedule or trigger (`what`), read once, to
/// compare with what a person approved for it.
pub(crate) struct Code<'a> {
    store: &'a Db,
    what: &'static str,
    drive: &'a str,
    plugin: &'a str,
    source: Option<String>,
    /// Bindings that cannot be read can still be shown as changed. A run stops
    /// on them by itself.
    schemas: Result<std::collections::BTreeMap<String, String>, String>,
}

impl<'a> Code<'a> {
    /// What the plugin holds now.
    pub(crate) async fn current(
        store: &'a Db,
        what: &'static str,
        drive: &'a str,
        plugin: &'a str,
    ) -> Self {
        Self {
            store,
            what,
            drive,
            plugin,
            source: plugin_source(store, drive, plugin).await,
            schemas: plugin_schema_bindings(store, drive, plugin).await,
        }
    }

    /// The same, holding the reviewed code that `grant` pins.
    pub(crate) fn reviewed(self, grant: &AutoApplyGrant) -> Result<Self, String> {
        let id = grant.release.as_ref().ok_or("the grant has no release")?;
        let release = self
            .store
            .get_plugin_release(id)
            .map_err(|e| e.to_string())?;
        Ok(Self {
            source: release.source,
            schemas: Ok(release.schemas),
            ..self
        })
    }

    fn hash_for(&self, agent: Option<&str>) -> String {
        let source = self.source.as_deref();
        match &self.schemas {
            Ok(schemas) => code_hash(agent, source, schemas),
            Err(e) => code_hash(agent, source, &[("invalid".into(), e.clone())].into()),
        }
    }

    /// Identifies this code, whoever it runs as.
    pub(crate) fn hash(&self) -> String {
        self.hash_for(None)
    }

    /// Refuses when a person approves (`seen`) other code than this.
    pub(crate) fn expect(&self, seen: Option<&str>) -> AtomicServerResult<()> {
        if seen.is_some_and(|seen| seen != self.hash()) {
            return Err(AtomicServerError::bad_request(
                "The code changed again. Look at the current code before you approve it.",
            ));
        }
        Ok(())
    }

    /// Whether this is not the code that was approved to run as `run_as`.
    /// Without an approval nothing changed: the first run records one.
    pub(crate) fn changed(&self, run_as: Option<&String>) -> Result<bool, String> {
        Ok(
            approved_code(self.store, self.what, self.drive, self.plugin)?
                .is_some_and(|approved| approved != self.hash_for(run_as.map(String::as_str))),
        )
    }

    /// Records that `agent` approved this code, and which origins it may
    /// contact when the person was asked. Later runs execute only that, as
    /// `agent`. Call it before storing the schedule or trigger itself.
    pub(crate) fn approve(&self, agent: &str, contacts: Option<&[String]>) -> Result<(), String> {
        self.set_contacts(contacts)?;
        let hash = self.hash_for(Some(agent));
        set_approved_code(self.store, self.what, self.drive, self.plugin, &hash)
    }

    /// Replaces the origins this approved code may contact.
    pub(crate) fn set_contacts(&self, contacts: Option<&[String]>) -> Result<(), String> {
        let key = approved_contacts_key(self.what, self.drive, self.plugin);
        match contacts {
            Some(contacts) => {
                let list = serde_json::to_vec(contacts).map_err(|e| e.to_string())?;
                self.store.kv.insert(Tree::PluginMeta, &key, &list)
            }
            None => self.store.kv.remove(Tree::PluginMeta, &key).map(|_| ()),
        }
        .map_err(|e| e.to_string())
    }

    /// The origins that bind this code, of those a request says the person
    /// allowed. Refuses when the code names another. An Installation was
    /// approved as a whole, so none bind it.
    pub(crate) async fn allowed_contacts(
        &self,
        contacts: Option<Vec<String>>,
    ) -> AtomicServerResult<Option<Vec<String>>> {
        let Some(contacts) = binding_contacts(self.store, self.plugin, contacts).await? else {
            return Ok(None);
        };
        if let Some(source) = &self.source {
            let manifest = js_runtime::describe_manifest(WithoutHost::Check, source)
                .await
                .map_err(AtomicServerError::bad_request)?;
            Manifest::check_contacts(manifest.as_ref(), &contacts)
                .map_err(AtomicServerError::bad_request)?;
        }
        Ok(Some(contacts))
    }

    /// `agent` changed the settings: code that is still approved then runs as
    /// `agent`, with the origins allowed now if they were sent. False for other
    /// code, which keeps waiting as it was.
    pub(crate) fn hand_over(
        &self,
        run_as: Option<&String>,
        agent: &str,
        contacts: Option<&[String]>,
    ) -> Result<bool, String> {
        if self.changed(run_as)? {
            return Ok(false);
        }
        if approved_code(self.store, self.what, self.drive, self.plugin)?.is_some() {
            let hash = self.hash_for(Some(agent));
            set_approved_code(self.store, self.what, self.drive, self.plugin, &hash)?;
        }
        if contacts.is_some() {
            self.set_contacts(contacts)?;
        }
        Ok(true)
    }
}

/// `contacts`, unless `plugin` is an Installation: that runs the release that
/// was approved when it was installed.
pub(crate) async fn binding_contacts(
    store: &Db,
    plugin: &str,
    contacts: Option<Vec<String>>,
) -> AtomicServerResult<Option<Vec<String>>> {
    if contacts.is_none() || pinned_release(&store.get_resource(&plugin.into()).await?).is_some() {
        return Ok(None);
    }
    Ok(contacts)
}

/// Whether `last_error` is a refusal that no longer holds: the plugin has its
/// approved code again. Under auto-apply the approved release runs.
pub(crate) async fn refusal_is_over(
    code: impl std::future::Future<Output = Code<'_>>,
    last_error: Option<&String>,
    auto_apply: Option<&AutoApplyGrant>,
    run_as: Option<&String>,
) -> bool {
    last_error.is_some_and(|e| e == CODE_CHANGED)
        && (auto_apply.is_some() || code.await.changed(run_as) == Ok(false))
}

async fn run_one(
    appstate: &AppState,
    place: &Place,
    key: &PluginScheduleKey,
) -> Result<String, String> {
    let runtime = js_runtime::embedded_runtime().map_err(|e| e.to_string())?;

    let schedule = appstate
        .store
        .get_plugin_schedule(key)
        .map_err(|e| e.to_string())?
        .ok_or("schedule no longer exists")?;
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
        schedule.auto_apply.as_ref(),
        schedule.run_as.as_ref(),
        "schedule",
    )
    .await?;

    let input = serde_json::json!({
        "trigger": {"kind":"cron", "id":format!("cron:{}",schedule.last_run_at.unwrap_or(0)), "at":schedule.last_run_at.unwrap_or_else(atomic_lib::utils::now), "subject":key.plugin},
        "schemas": schemas,
        "cursor": latest_cursor(&appstate.store, &key.drive, &key.plugin).await,
    })
    .to_string();

    let context_key = format!(
        "integration-cron-context/v1/{}",
        serde_json::json!([key.drive, key.plugin])
    );
    let identity = serde_json::json!([agent, source, schemas]);
    let input = if schedule
        .pending_verdict
        .as_deref()
        .and_then(super::actions::waits)
        .is_some()
    {
        let bytes = appstate
            .store
            .kv
            .get(
                atomic_lib::db::trees::Tree::PluginMeta,
                context_key.as_bytes(),
            )
            .map_err(|e| e.to_string())?
            .ok_or("saved action continuation unavailable")?;
        let saved: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if saved["identity"] != identity {
            return Err(
                "scheduled action source, account or schema changed; review before continuing"
                    .into(),
            );
        }
        saved["input"]
            .as_str()
            .ok_or("invalid saved continuation")?
            .to_string()
    } else {
        appstate
            .store
            .kv
            .insert(
                atomic_lib::db::trees::Tree::PluginMeta,
                context_key.as_bytes(),
                &serde_json::to_vec(&serde_json::json!({"identity":identity,"input":input}))
                    .map_err(|e| e.to_string())?,
            )
            .map_err(|e| e.to_string())?;
        appstate.store.flush().map_err(|e| e.to_string())?;
        input
    };

    runtime
        .run_triggered(
            &source,
            &input,
            super::host_abi::JsAbi::new(host, appstate.host_abi.clone()),
        )
        .await
        .map_err(|e| e.to_string())?
}

/// Restore only a checkpoint attached to a fully successful recorded run.
pub async fn latest_cursor(store: &Db, drive: &str, plugin: &str) -> Option<String> {
    let terms = drive_terms(store, drive).await?;
    let cursor = terms.property("run-cursor")?;
    let status = terms.property("run-status")?;
    let at = terms.property("started-at")?;
    let plugin = store.get_resource(&plugin.into()).await.ok()?;
    plugin
        .get_children(store)
        .await
        .ok()?
        .iter()
        .filter(|run| {
            run.get(status)
                .ok()
                .is_some_and(|v| v.to_string() == "applied")
        })
        .filter_map(|run| {
            Some((
                run.get(at).ok()?.to_int().ok()?,
                run.get(cursor).ok()?.to_string(),
            ))
        })
        .max_by_key(|(at, _)| *at)
        .map(|(_, cursor)| cursor)
}

/// How much unattended plugin work is stored, for the log. Counts only.
pub fn stored_work(store: &Db) -> String {
    use atomic_lib::db::trees::Tree;
    let count = |rows: atomic_lib::db::kv_store::KvIter| {
        rows.map(|row| row.map(|_| 1))
            .sum::<Result<usize, _>>()
            .map_or("an unknown number of".to_string(), |n| n.to_string())
    };
    format!(
        "{} schedules, {} triggers, {} syncs, {} background jobs",
        count(store.kv.iter_tree(Tree::PluginSchedule)),
        count(store.kv.iter_tree(Tree::PluginTrigger)),
        count(
            store
                .kv
                .scan_prefix(Tree::PluginMeta, super::sync_worker::PREFIX)
        ),
        super::background::granted(store),
    )
}

/// Starts the loop. Does nothing but sleep on a server with no schedules.
pub fn spawn(appstate: AppState) {
    actix_web::rt::spawn(async move {
        loop {
            actix_web::rt::time::sleep(std::time::Duration::from_secs(TICK_SECONDS)).await;

            let ran = run_due(&appstate).await;

            if ran > 0 {
                tracing::info!("ran {ran} scheduled plugin(s)");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::test_fixture::{children_named, fixture, write_plugin, Fixture};
    use atomic_lib::urls;

    /// Grants auto-apply (or not) and makes the schedule due right now.
    async fn arm(fixture: &Fixture, auto_apply: bool) -> PluginScheduleKey {
        let key = PluginScheduleKey::new(&fixture.drive, &fixture.plugin);
        let mut schedule = atomic_lib::db::plugin_schedule::PluginSchedule::new(3600, 0).unwrap();
        schedule.next_run_at = 0;
        schedule.run_as = Some(
            fixture
                .appstate
                .store
                .get_default_agent()
                .unwrap()
                .subject
                .to_string(),
        );

        if auto_apply {
            schedule.auto_apply = Some(AutoApplyGrant {
                agent: fixture
                    .appstate
                    .store
                    .get_default_agent()
                    .unwrap()
                    .subject
                    .to_string(),
                granted_at: 0,
                reviewed_run: None,
                release: Some(
                    fixture
                        .appstate
                        .store
                        .publish_plugin_release(&atomic_lib::db::plugin_release::PluginRelease {
                            source: Some(
                                plugin_source(
                                    &fixture.appstate.store,
                                    &fixture.drive,
                                    &fixture.plugin,
                                )
                                .await
                                .unwrap(),
                            ),
                            manifest: serde_json::Value::Null,
                            runtime: atomic_lib::db::plugin_release::RUNTIME.into(),
                            schemas: Default::default(),
                            ..Default::default()
                        })
                        .unwrap(),
                ),
                source: plugin_source(&fixture.appstate.store, &fixture.drive, &fixture.plugin)
                    .await,
            });
        }

        fixture
            .appstate
            .store
            .set_plugin_schedule(&key, &schedule)
            .unwrap();

        key
    }

    #[actix_rt::test]
    async fn abandoned_schedule_is_acknowledged_without_applying_its_saved_plan() {
        let mut f = fixture("abandoned_schedule").await;
        write_plugin(&mut f, "Must stay absent").await;
        let key = arm(&f, false).await;
        assert_eq!(run_due(&f.appstate).await, 1);
        let mut schedule = f.appstate.store.get_plugin_schedule(&key).unwrap().unwrap();
        let journal = super::super::journal::Journal::new(
            &f.appstate.store,
            &key.drive,
            &key.plugin,
            &format!("cron:{}", schedule.last_run_at.unwrap()),
        );
        journal.abandon("operator", "No longer needed").unwrap();
        schedule.next_run_at = 0;
        f.appstate
            .store
            .set_plugin_schedule(&key, &schedule)
            .unwrap();
        assert_eq!(run_due(&f.appstate).await, 0);
        assert!(f
            .appstate
            .store
            .get_plugin_schedule(&key)
            .unwrap()
            .unwrap()
            .pending_verdict
            .is_none());
        assert!(journal.finished().unwrap().is_none());
        assert_eq!(children_named(&f, &f.drive, "Must stay absent").await, 0);
    }

    #[actix_rt::test]
    async fn the_log_counts_stored_work_without_naming_it() {
        let mut f = fixture("stored_plugin_work").await;
        write_plugin(&mut f, "Counted").await;
        assert_eq!(
            stored_work(&f.appstate.store),
            "0 schedules, 0 triggers, 0 syncs, 0 background jobs"
        );
        arm(&f, true).await;
        assert_eq!(
            stored_work(&f.appstate.store),
            "1 schedules, 0 triggers, 0 syncs, 0 background jobs"
        );
    }

    #[actix_rt::test]
    async fn finished_schedule_acknowledges_without_replaying_or_reading_old_waits() {
        let mut f = fixture("finished_schedule").await;
        write_plugin(&mut f, "Finished once").await;
        let key = arm(&f, true).await;
        assert_eq!(run_due(&f.appstate).await, 1);
        let mut saved = f.appstate.store.get_plugin_schedule(&key).unwrap().unwrap();
        let journal = super::super::journal::Journal::new(
            &f.appstate.store,
            &key.drive,
            &key.plugin,
            &format!("cron:{}", saved.last_run_at.unwrap()),
        );
        let finished = journal.finished().unwrap().unwrap();
        saved.running = true;
        saved.next_run_at = 0;
        saved.pending_verdict =
            Some(r#"{"integrationWaits":[{"connection":"gone","id":"gone"}]}"#.into());
        f.appstate.store.set_plugin_schedule(&key, &saved).unwrap();
        assert_eq!(run_due(&f.appstate).await, 0);
        let recovered = f.appstate.store.get_plugin_schedule(&key).unwrap().unwrap();
        assert!(!recovered.running);
        assert!(recovered.pending_verdict.is_none());
        assert!(recovered.last_error.is_none());
        assert_eq!(children_named(&f, &f.drive, "Finished once").await, 1);
        assert_eq!(journal.finished().unwrap().unwrap(), finished);
        assert_eq!(run_due(&f.appstate).await, 0);
    }

    /// A scheduled run that waited for an integration action, which a person
    /// has approved by now, and how often that action was sent.
    async fn approved_action(name: &str, auto_apply: bool) -> (Fixture, PluginScheduleKey, usize) {
        use atomic_lib::Value;
        let mut f = fixture(name).await;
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
        let key = arm(&f, auto_apply).await;
        assert_eq!(run_due(&f.appstate).await, 1);
        assert_eq!(children_named(&f, &f.drive, "After approval").await, 0);
        assert!(super::super::actions::waits(
            f.appstate
                .store
                .get_plugin_schedule(&key)
                .unwrap()
                .unwrap()
                .pending_verdict
                .as_deref()
                .unwrap()
        )
        .is_some());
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
        (f, key, provider.0)
    }

    #[actix_rt::test]
    async fn a_waiting_run_continues_only_with_the_code_it_started_with() {
        let (f, key, _) = approved_action("scheduled_action_changed", false).await;
        let store = &f.appstate.store;
        let mut plugin = store.get_resource(&f.plugin.as_str().into()).await.unwrap();
        plugin
            .set_unsafe(
                f.terms.property("plugin-source").unwrap().into(),
                atomic_lib::Value::String("export function run() { return {}; }".into()),
            )
            .unwrap();
        plugin.save(store).await.unwrap();
        run_due(&f.appstate).await;
        let schedule = store.get_plugin_schedule(&key).unwrap().unwrap();
        assert!(
            super::super::actions::waits(schedule.pending_verdict.as_deref().unwrap()).is_some()
        );
        let error = schedule.last_error.unwrap();
        assert!(error.contains("turn it on again"), "{error}");

        // Approving the new code does not drop the run: a new one would not
        // know which action was already carried out.
        let code = Code::current(store, "schedule", &key.drive, &key.plugin).await;
        code.approve(schedule.run_as.as_ref().unwrap(), None)
            .unwrap();
        run_due(&f.appstate).await;
        let schedule = store.get_plugin_schedule(&key).unwrap().unwrap();
        assert_eq!(
            super::super::actions::waits(schedule.pending_verdict.as_deref().unwrap())
                .unwrap()
                .len(),
            1
        );
        let error = schedule.last_error.unwrap();
        assert!(error.contains("review before continuing"), "{error}");
    }

    #[actix_rt::test]
    async fn integration_approval_resumes_same_scheduled_run_without_repeating_write() {
        let (f, key, writes) = approved_action("scheduled_action_continuation", true).await;
        run_due(&f.appstate).await;
        run_due(&f.appstate).await;
        assert_eq!(writes, 1);
        assert!(f
            .appstate
            .store
            .get_plugin_schedule(&key)
            .unwrap()
            .unwrap()
            .pending_verdict
            .is_none());
        assert_eq!(children_named(&f, &f.drive, "After approval").await, 1);
    }

    #[actix_rt::test]
    async fn review_of_an_older_source_cannot_authorize_the_current_draft() {
        use crate::plugins::test_fixture::genesis;
        use atomic_lib::{urls, Value};
        let mut fixture = fixture("reviewed_source").await;
        write_plugin(&mut fixture, "Current").await;
        let source = plugin_source(&fixture.appstate.store, &fixture.drive, &fixture.plugin)
            .await
            .unwrap();
        let run = genesis(
            &fixture.appstate.store,
            vec![
                (
                    urls::PARENT,
                    Value::AtomicUrl(fixture.plugin.as_str().into()),
                ),
                (
                    fixture.terms.property("run-status").unwrap(),
                    Value::String("applied".into()),
                ),
                (
                    fixture.terms.property("plugin-source").unwrap(),
                    Value::String("older source".into()),
                ),
            ],
        )
        .await;
        assert!(crate::handlers::plugin_schedule::reviewed_run(
            &fixture.appstate,
            &fixture.drive,
            &fixture.plugin
        )
        .await
        .is_err());
        let mut resource = fixture
            .appstate
            .store
            .get_resource(&run.as_str().into())
            .await
            .unwrap();
        resource
            .set_unsafe(
                fixture.terms.property("plugin-source").unwrap().into(),
                Value::String(source.clone()),
            )
            .unwrap();
        resource.save(&fixture.appstate.store).await.unwrap();
        assert_eq!(
            crate::handlers::plugin_schedule::reviewed_run(
                &fixture.appstate,
                &fixture.drive,
                &fixture.plugin
            )
            .await
            .unwrap(),
            (run.clone(), source)
        );
        // Reviewing the same code does not authorize different schema bindings.
        let schemas_property = fixture.terms.property("plugin-schemas").unwrap();
        let mut plugin = fixture
            .appstate
            .store
            .get_resource(&fixture.plugin.as_str().into())
            .await
            .unwrap();
        plugin
            .set_unsafe(
                schemas_property.into(),
                Value::Json(serde_json::json!({"row": "https://example.com/other-class"})),
            )
            .unwrap();
        plugin.save(&fixture.appstate.store).await.unwrap();
        assert!(crate::handlers::plugin_schedule::reviewed_run(
            &fixture.appstate,
            &fixture.drive,
            &fixture.plugin
        )
        .await
        .is_err());
    }

    #[actix_rt::test]
    async fn editing_a_draft_does_not_change_the_approved_source() {
        let mut fixture = fixture("pinned_plugin").await;
        write_plugin(&mut fixture, "Approved output").await;
        arm(&fixture, true).await;
        let mut plugin = fixture
            .appstate
            .store
            .get_resource(&fixture.plugin.as_str().into())
            .await
            .unwrap();
        plugin
            .set_unsafe(
                fixture.terms.property("plugin-source").unwrap().into(),
                atomic_lib::Value::String(
                    "export function run() { throw new Error('unapproved code'); }".into(),
                ),
            )
            .unwrap();
        plugin.save(&fixture.appstate.store).await.unwrap();
        assert_eq!(run_due(&fixture.appstate).await, 1);
        assert_eq!(
            children_named(&fixture, &fixture.drive, "Approved output").await,
            1
        );
    }

    #[actix_rt::test]
    async fn pending_or_interrupted_runs_are_not_replayed() {
        let mut fixture = fixture("pending_plugin").await;
        write_plugin(&mut fixture, "Must not replay").await;
        let key = arm(&fixture, true).await;
        let mut schedule = fixture
            .appstate
            .store
            .get_plugin_schedule(&key)
            .unwrap()
            .unwrap();
        schedule.running = true;
        fixture
            .appstate
            .store
            .set_plugin_schedule(&key, &schedule)
            .unwrap();
        assert_eq!(run_due(&fixture.appstate).await, 0);
        schedule.running = false;
        schedule.pending_verdict = Some("original proposal".into());
        fixture
            .appstate
            .store
            .set_plugin_schedule(&key, &schedule)
            .unwrap();
        assert_eq!(run_due(&fixture.appstate).await, 0);
        assert_eq!(
            fixture
                .appstate
                .store
                .get_plugin_schedule(&key)
                .unwrap()
                .unwrap()
                .pending_verdict,
            schedule.pending_verdict
        );
        assert_eq!(
            children_named(&fixture, &fixture.drive, "Must not replay").await,
            0
        );
    }

    #[actix_rt::test]
    async fn an_unattended_run_waits_for_review_by_default() {
        let mut fixture = fixture("plugin_no_grant").await;
        write_plugin(&mut fixture, "Waited for").await;

        let key = arm(&fixture, false).await;

        assert_eq!(run_due(&fixture.appstate).await, 1);

        let schedule = fixture
            .appstate
            .store
            .get_plugin_schedule(&key)
            .unwrap()
            .unwrap();

        assert!(
            schedule.pending_verdict.is_some(),
            "the verdict is kept for review: {:?}",
            schedule.last_error,
        );
        assert_eq!(
            children_named(&fixture, &fixture.drive.clone(), "Waited for").await,
            0,
            "nothing may be written without a grant",
        );
    }

    #[actix_rt::test]
    async fn a_revoked_installation_cannot_resume_a_granted_schedule() {
        let mut fixture = fixture("revoked_schedule").await;
        write_plugin(&mut fixture, "Must not appear").await;
        let key = arm(&fixture, true).await;
        fixture
            .appstate
            .store
            .delete_app_agent(&atomic_lib::db::app_agent::AppAgentKey::new(
                &fixture.drive,
                &fixture.plugin,
            ))
            .unwrap();
        assert_eq!(run_due(&fixture.appstate).await, 1);
        let schedule = fixture
            .appstate
            .store
            .get_plugin_schedule(&key)
            .unwrap()
            .unwrap();
        assert!(schedule.last_error.unwrap().contains("revoked"));
        assert_eq!(
            children_named(&fixture, &fixture.drive, "Must not appear").await,
            0
        );
    }

    #[actix_rt::test]
    async fn a_granted_run_writes_as_the_app_not_as_the_server() {
        let mut fixture = fixture("plugin_signs_as_app").await;
        write_plugin(&mut fixture, "Signed by the app").await;

        // The app's own key, which is what `app_signing_for` looks for. Keyed
        // on the plugin itself here; in the product it hangs off the app the
        // plugin sits under, which the same lookup walks up to find.
        let app_agent = atomic_lib::agents::Agent::new(Some("the app")).unwrap();
        fixture
            .appstate
            .store
            .set_app_agent(
                &atomic_lib::db::app_agent::AppAgentKey::new(&fixture.drive, &fixture.plugin),
                &atomic_lib::db::app_agent::AppAgent::new(
                    app_agent.subject.to_string(),
                    app_agent.build_secret().unwrap(),
                    0,
                ),
            )
            .unwrap();

        // The app key must independently be authorized for its target drive.
        let mut drive = fixture
            .appstate
            .store
            .get_resource(&fixture.drive.as_str().into())
            .await
            .unwrap();
        let mut writers = drive
            .get(atomic_lib::urls::WRITE)
            .ok()
            .and_then(|v| v.to_subjects(None).ok())
            .unwrap_or_default();
        writers.push(app_agent.subject.to_string());
        drive
            .set_unsafe(
                atomic_lib::urls::WRITE.into(),
                atomic_lib::Value::ResourceArray(writers.into_iter().map(Into::into).collect()),
            )
            .unwrap();
        drive.save(&fixture.appstate.store).await.unwrap();
        let key = arm(&fixture, true).await;

        assert_eq!(run_due(&fixture.appstate).await, 1);
        assert_eq!(
            fixture
                .appstate
                .store
                .get_plugin_schedule(&key)
                .unwrap()
                .unwrap()
                .last_error,
            None,
        );

        // The signer is the author: a commit carries one identity, so if the
        // server signed this, the history says the server decided it.
        let written = fixture
            .appstate
            .store
            .get_resource(&fixture.drive.as_str().into())
            .await
            .unwrap()
            .get_children(&fixture.appstate.store)
            .await
            .unwrap()
            .into_iter()
            .find(|child| {
                child
                    .get(urls::NAME)
                    .is_ok_and(|name| name.to_string() == "Signed by the app")
            })
            .expect("the run should have written its resource");

        let last_commit = written.get(urls::LAST_COMMIT).unwrap().to_string();
        let commit = fixture
            .appstate
            .store
            .get_resource(&last_commit.as_str().into())
            .await
            .unwrap();

        assert_eq!(
            commit.get(urls::SIGNER).unwrap().to_string(),
            app_agent.subject.to_string(),
            "the commit was signed by something other than the app",
        );

        let server_agent = fixture
            .appstate
            .store
            .get_default_agent()
            .unwrap()
            .subject
            .to_string();

        assert_ne!(commit.get(urls::SIGNER).unwrap().to_string(), server_agent,);
    }

    /// ontola/atomic-plugins#41. A node that received an app by sync has its
    /// agent resource but not its key. The run must refuse, not fall back to
    /// signing as this node's own agent.
    #[actix_rt::test]
    async fn an_app_whose_key_is_not_on_this_node_does_not_run() {
        let mut fixture = fixture("app_key_elsewhere").await;
        write_plugin(&mut fixture, "Must not be written as the server").await;
        let app_agent = crate::plugins::test_fixture::issue_app_identity(&fixture).await;
        assert!(matches!(
            fixture
                .appstate
                .store
                .get_app_agent_state(&atomic_lib::db::app_agent::AppAgentKey::new(
                    &fixture.drive,
                    &fixture.plugin,
                ))
                .unwrap(),
            atomic_lib::db::app_agent::AppAgentState::Legacy
        ));
        let key = arm(&fixture, true).await;

        assert_eq!(run_due(&fixture.appstate).await, 1);

        let error = fixture
            .appstate
            .store
            .get_plugin_schedule(&key)
            .unwrap()
            .unwrap()
            .last_error
            .expect("the run should have been refused");
        assert!(error.contains("holds no key"), "{error}");
        assert!(error.contains(&app_agent.subject.to_string()), "{error}");
        assert_eq!(
            children_named(
                &fixture,
                &fixture.drive,
                "Must not be written as the server"
            )
            .await,
            0
        );
    }

    /// The same app, with its key handed to this node, runs as itself: the
    /// refusal above is about the missing key, not about the identity.
    #[actix_rt::test]
    async fn the_same_app_runs_once_its_key_is_on_this_node() {
        let mut fixture = fixture("app_key_here").await;
        write_plugin(&mut fixture, "Written as the app").await;
        let app_agent = crate::plugins::test_fixture::issue_app_identity(&fixture).await;
        let store = &fixture.appstate.store;
        store
            .set_app_agent(
                &atomic_lib::db::app_agent::AppAgentKey::new(&fixture.drive, &fixture.plugin),
                &atomic_lib::db::app_agent::AppAgent::new(
                    app_agent.subject.to_string(),
                    app_agent.build_secret().unwrap(),
                    0,
                ),
            )
            .unwrap();
        let mut drive = store
            .get_resource(&fixture.drive.as_str().into())
            .await
            .unwrap();
        let mut writers = drive
            .get(urls::WRITE)
            .ok()
            .and_then(|v| v.to_subjects(None).ok())
            .unwrap_or_default();
        writers.push(app_agent.subject.to_string());
        drive
            .set_unsafe(
                urls::WRITE.into(),
                atomic_lib::Value::ResourceArray(writers.into_iter().map(Into::into).collect()),
            )
            .unwrap();
        drive.save(store).await.unwrap();
        let key = arm(&fixture, true).await;

        assert_eq!(run_due(&fixture.appstate).await, 1);
        assert_eq!(
            store.get_plugin_schedule(&key).unwrap().unwrap().last_error,
            None
        );
        assert_eq!(
            children_named(&fixture, &fixture.drive, "Written as the app").await,
            1
        );
    }

    /// A plugin that was never issued an app agent keeps the legacy signer.
    /// The refusal is for apps that have an identity somewhere, not for every
    /// plugin without a key.
    #[actix_rt::test]
    async fn a_plugin_with_no_app_identity_still_runs_as_the_server() {
        let mut fixture = fixture("no_app_identity").await;
        write_plugin(&mut fixture, "Written as the server").await;
        let key = arm(&fixture, true).await;

        assert_eq!(run_due(&fixture.appstate).await, 1);
        assert_eq!(
            fixture
                .appstate
                .store
                .get_plugin_schedule(&key)
                .unwrap()
                .unwrap()
                .last_error,
            None
        );
        assert_eq!(
            children_named(&fixture, &fixture.drive, "Written as the server").await,
            1
        );
    }

    #[actix_rt::test]
    async fn a_grant_writes_only_where_its_agent_could_have() {
        let mut fixture = fixture("plugin_wrong_agent").await;
        write_plugin(&mut fixture, "Should not exist").await;

        let key = arm(&fixture, true).await;

        // The commit is signed by the server's own agent either way — it is
        // the only key the server holds. So if rights were not checked against
        // the agent named in the grant, a plugin would be a way to write
        // anywhere on the server.
        let mut schedule = fixture
            .appstate
            .store
            .get_plugin_schedule(&key)
            .unwrap()
            .unwrap();
        schedule.auto_apply.as_mut().unwrap().agent =
            "https://atomicdata.dev/agents/nobody".to_string();
        fixture
            .appstate
            .store
            .set_plugin_schedule(&key, &schedule)
            .unwrap();

        assert_eq!(run_due(&fixture.appstate).await, 1);

        assert_eq!(
            children_named(&fixture, &fixture.drive.clone(), "Should not exist").await,
            0,
        );

        let after = fixture
            .appstate
            .store
            .get_plugin_schedule(&key)
            .unwrap()
            .unwrap();

        assert!(after.last_error.is_some(), "the refusal must be visible");
        assert!(
            after.pending_verdict.is_some(),
            "and what it proposed stays reviewable by hand",
        );
    }

    #[actix_rt::test]
    async fn a_granted_run_writes_and_records_what_it_wrote() {
        let mut fixture = fixture("plugin_granted").await;
        write_plugin(&mut fixture, "Made unattended").await;

        let key = arm(&fixture, true).await;

        assert_eq!(run_due(&fixture.appstate).await, 1);

        let schedule = fixture
            .appstate
            .store
            .get_plugin_schedule(&key)
            .unwrap()
            .unwrap();

        assert_eq!(schedule.last_error, None, "the run should have applied");
        assert_eq!(
            schedule.pending_verdict, None,
            "nothing is left waiting once it has been applied",
        );
        assert_eq!(
            children_named(&fixture, &fixture.drive.clone(), "Made unattended").await,
            1,
        );

        // And the account of having written it.
        let runs = fixture
            .appstate
            .store
            .get_resource(&fixture.plugin.as_str().into())
            .await
            .unwrap()
            .get_children(&fixture.appstate.store)
            .await
            .unwrap();

        let status_property = fixture.terms.property("run-status").unwrap();
        let statuses: Vec<String> = runs
            .iter()
            .filter_map(|run| run.get(status_property).ok().map(|v| v.to_string()))
            .collect();

        assert_eq!(statuses, vec!["applied".to_string()]);
    }

    /// Nobody is there to ask: what a run saves by itself is only on servers
    /// that the person allowed, or that the approved release declares.
    #[actix_rt::test]
    async fn a_run_that_applies_itself_saves_only_what_is_on_allowed_servers() {
        use atomic_lib::Value;
        const PICTURES: &str = "https://pictures.example";
        for (name, allowed, declared, refused) in [
            ("plugin_elsewhere", None, None, true),
            (
                "plugin_elsewhere_other",
                Some("https://other.example"),
                None,
                true,
            ),
            ("plugin_elsewhere_allowed", Some(PICTURES), None, false),
            ("plugin_elsewhere_declared", None, Some(PICTURES), false),
        ] {
            let mut f = fixture(name).await;
            let store = f.appstate.store.clone();
            write_plugin(&mut f, "Row").await;
            let source = plugin_source(&store, &f.drive, &f.plugin).await.unwrap();
            let icon = format!(
                r#""https://atomicdata.dev/properties/icon": "{PICTURES}/a.png", "https://atomicdata.dev/properties/name""#
            );
            let source = source.replacen(r#""https://atomicdata.dev/properties/name""#, &icon, 1);
            let mut plugin = store.get_resource(&f.plugin.as_str().into()).await.unwrap();
            let property = f.terms.property("plugin-source").unwrap();
            plugin
                .set_unsafe(property.into(), Value::String(source))
                .unwrap();
            plugin.save(&store).await.unwrap();
            let key = arm(&f, true).await;
            let mut schedule = store.get_plugin_schedule(&key).unwrap().unwrap();
            let grant = schedule.auto_apply.as_mut().unwrap();
            if let Some(origin) = allowed {
                Code::current(&store, "schedule", &f.drive, &f.plugin)
                    .await
                    .approve(&grant.agent, Some(&[origin.to_string()]))
                    .unwrap();
            }
            if let Some(origin) = declared {
                let mut release = store
                    .get_plugin_release(grant.release.as_ref().unwrap())
                    .unwrap();
                release.manifest =
                    serde_json::json!({ "schemaVersion": 2, "network": { "origins": [origin] } });
                grant.release = Some(store.publish_plugin_release(&release).unwrap());
                store.set_plugin_schedule(&key, &schedule).unwrap();
            }

            assert_eq!(run_due(&f.appstate).await, 1);
            let error = store.get_plugin_schedule(&key).unwrap().unwrap().last_error;
            assert_eq!(
                children_named(&f, &f.drive, "Row").await,
                usize::from(!refused),
                "{name}: {error:?}"
            );
            match error {
                Some(error) => assert!(refused && error.contains("pictures.example"), "{error}"),
                None => assert!(!refused, "{name}"),
            }
        }
    }
}
