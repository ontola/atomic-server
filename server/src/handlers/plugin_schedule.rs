//! Setting and reading a plugin's schedule.
//!
//! The same shape as `/plugin-secret`, and for the same reason: a plugin's
//! schema is created per drive, so a scheduler running in Rust cannot resolve
//! its property subjects. This is host state keyed by `(drive, plugin)`.

use actix_web::{web, HttpResponse};
use atomic_lib::{
    agents::ForAgent,
    db::plugin_schedule::{
        AutoApplyGrant, PluginSchedule, PluginScheduleInfo, PluginScheduleKey, CODE_CHANGED,
    },
    Storelike,
};

use crate::{
    appstate::AppState,
    errors::{AtomicServerError, AtomicServerResult},
    helpers::authorize_plugin_in_drive,
    plugins::scheduler::{drive_terms, Code},
};

#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SetScheduleBody {
    pub drive: String,
    pub plugin: String,
    /// How often to run. `null` stops it.
    pub interval_seconds: Option<u64>,
    /// The `codeHash` a person looked at and approves. Without it a change
    /// keeps what was approved before.
    #[serde(default)]
    pub approve_code: Option<String>,
    /// The origins the person allowed for this plugin. When present, a draft
    /// that names another one is refused.
    #[serde(default)]
    pub contacts: Option<Vec<String>>,
}

#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleQuery {
    pub drive: String,
    pub plugin: String,
}

#[tracing::instrument(skip(appstate, raw, req))]
pub async fn handle_set_schedule(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: SetScheduleBody = crate::helpers::parse_json(&raw)?;
    let agent =
        authorize_plugin_in_drive(&appstate, &req, &context, &raw, &body.drive, &body.plugin)
            .await?;

    let key = PluginScheduleKey::new(&body.drive, &body.plugin);
    let code = Code::current(&appstate.store, "schedule", &body.drive, &body.plugin).await;
    code.expect(body.approve_code.as_deref())?;

    match body.interval_seconds {
        None => appstate.store.delete_plugin_schedule(&key)?,
        Some(interval) => {
            refuse_if_unattended_is_impossible(&appstate, &body.drive, &body.plugin).await?;
            let contacts = code.allowed_contacts(body.contacts).await?;

            // A new schedule rather than a reset: changing the interval should
            // not discard a verdict nobody has reviewed yet.
            let existing = appstate.store.get_plugin_schedule(&key)?;
            let now = atomic_lib::utils::now();
            let mut schedule = PluginSchedule::new(interval, now)?;
            let agent = agent.to_string();
            // Turning it on approves the code. Changing it does not.
            let approved = match &existing {
                Some(previous) if body.approve_code.is_none() => {
                    code.hand_over(previous.run_as.as_ref(), &agent, contacts.as_deref())?
                }
                _ => {
                    code.approve(&agent, contacts.as_deref())?;
                    true
                }
            };
            schedule.run_as = if approved {
                Some(agent)
            } else {
                existing.as_ref().and_then(|s| s.run_as.clone())
            };

            if let Some(previous) = existing {
                schedule.running = previous.running;
                schedule.last_run_at = previous.last_run_at;
                schedule.pending_verdict = previous.pending_verdict;
                schedule.last_error = previous
                    .last_error
                    .filter(|e| !approved || e != CODE_CHANGED);
                // Consent is about what may be written, not how often — so
                // changing the interval does not silently revoke it.
                schedule.auto_apply = previous.auto_apply;
            }

            appstate.store.set_plugin_schedule(&key, &schedule)?;
        }
    }

    Ok(HttpResponse::Ok().json(read(&appstate, &key).await?))
}

#[tracing::instrument(skip(appstate, req))]
pub async fn handle_get_schedule(
    appstate: web::Data<AppState>,
    query: web::Query<ScheduleQuery>,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    authorize_plugin_in_drive(&appstate, &req, &context, &[], &query.drive, &query.plugin).await?;

    Ok(HttpResponse::Ok().json(
        read(
            &appstate,
            &PluginScheduleKey::new(&query.drive, &query.plugin),
        )
        .await?,
    ))
}

/// Clears the verdict a background run left, once it has been dealt with.
#[tracing::instrument(skip(appstate, req))]
pub async fn handle_clear_pending(
    appstate: web::Data<AppState>,
    query: web::Query<ScheduleQuery>,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    authorize_plugin_in_drive(&appstate, &req, &context, &[], &query.drive, &query.plugin).await?;

    let key = PluginScheduleKey::new(&query.drive, &query.plugin);

    if let Some(mut schedule) = appstate.store.get_plugin_schedule(&key)? {
        schedule.pending_verdict = None;
        appstate.store.set_plugin_schedule(&key, &schedule)?;
    }

    Ok(HttpResponse::Ok().json(read(&appstate, &key).await?))
}

#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AutoApplyBody {
    pub drive: String,
    pub plugin: String,
    pub enabled: bool,
    /// The origins the person allowed for this plugin. When present, a draft
    /// that names another one is refused.
    #[serde(default)]
    pub contacts: Option<Vec<String>>,
}

/// Lets a scheduled run write without anyone looking at the diff first.
///
/// Only offered once this plugin has produced a run someone actually reviewed
/// and applied. Granting it before that would mean approving code by its
/// description rather than by what it does — which is the one thing the whole
/// propose-then-approve model exists to avoid.
#[tracing::instrument(skip(appstate, raw, req))]
pub async fn handle_set_auto_apply(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: AutoApplyBody = crate::helpers::parse_json(&raw)?;
    let agent =
        authorize_plugin_in_drive(&appstate, &req, &context, &raw, &body.drive, &body.plugin)
            .await?;
    let key = PluginScheduleKey::new(&body.drive, &body.plugin);

    let mut schedule = appstate.store.get_plugin_schedule(&key)?.ok_or_else(|| {
        AtomicServerError::bad_request(
            "This plugin has no schedule, so there is nothing to apply automatically",
        )
    })?;

    if !body.enabled {
        schedule.auto_apply = None;
        appstate.store.set_plugin_schedule(&key, &schedule)?;

        return Ok(HttpResponse::Ok().json(read(&appstate, &key).await?));
    }

    let current = Code::current(&appstate.store, "schedule", &body.drive, &body.plugin).await;
    let contacts = current.allowed_contacts(body.contacts).await?;
    let grant = build_auto_apply_grant(&appstate, &agent, &body.drive, &body.plugin).await?;
    // The grant rests on a review of this code, so that is approved with it and
    // goes on when the grant is taken back. New code runs as who approved it.
    let code = current.reviewed(&grant)?;
    if schedule.run_as.is_none() || code.changed(schedule.run_as.as_ref())? {
        code.approve(&grant.agent, contacts.as_deref())?;
        schedule.run_as = Some(grant.agent.clone());
    } else if contacts.is_some() {
        code.set_contacts(contacts.as_deref())?;
    }
    schedule.last_error = schedule.last_error.filter(|e| e != CODE_CHANGED);
    schedule.auto_apply = Some(grant);

    appstate.store.set_plugin_schedule(&key, &schedule)?;

    Ok(HttpResponse::Ok().json(read(&appstate, &key).await?))
}

/// The grant that lets a plugin write unattended as `agent`: the reviewed run
/// it rests on and an immutable release of the approved source and schemas.
/// Shared by schedules and triggers, which take the same precondition.
pub(crate) async fn build_auto_apply_grant(
    appstate: &AppState,
    agent: &ForAgent,
    drive: &str,
    plugin: &str,
) -> AtomicServerResult<AutoApplyGrant> {
    let (reviewed, approved_source) = reviewed_run(appstate, drive, plugin).await?;
    let manifest = crate::plugins::js_runtime::describe_manifest(
        crate::plugins::run_places::WithoutHost::Check,
        &approved_source,
    )
    .await?;

    let ForAgent::AgentSubject(subject) = agent else {
        return Err(AtomicServerError::bad_request(
            "Only a signed-in agent can allow a plugin to write unattended",
        ));
    };

    Ok(AutoApplyGrant {
        agent: subject.to_string(),
        granted_at: atomic_lib::utils::now(),
        reviewed_run: Some(reviewed),
        release: Some(
            appstate.store.publish_plugin_release(
                &atomic_lib::db::plugin_release::PluginRelease {
                    source: Some(approved_source.clone()),
                    manifest: serde_json::json!(manifest),
                    runtime: atomic_lib::db::plugin_release::RUNTIME.into(),
                    schemas: crate::plugins::scheduler::plugin_schema_bindings(
                        &appstate.store,
                        drive,
                        plugin,
                    )
                    .await?,
                    ..Default::default()
                },
            )?,
        ),
        source: Some(approved_source),
    })
}

/// Refuses to arm a plugin whose secrets need a person present.
///
/// Checked when the schedule or trigger is set, not when it fires: a run at
/// 3am has nobody to tell, and "it silently stopped importing a week ago" is
/// the failure this exists to prevent.
pub async fn refuse_if_unattended_is_impossible(
    appstate: &AppState,
    drive: &str,
    plugin: &str,
) -> AtomicServerResult<()> {
    let blocked = appstate
        .store
        .plugin_secrets_needing_a_person(drive, plugin)?;

    if blocked.is_empty() {
        return Ok(());
    }

    Err(AtomicServerError::bad_request(format!(
        "This plugin cannot run unattended: {} can only be opened while you are here. \
         Run it manually, or store that credential so this node can open it.",
        blocked.join(", "),
    )))
}

/// The most recent run of this plugin whose changes a person applied.
///
/// Errors when there is none — the caller is asking to skip review, and the
/// evidence that review has happened at least once is the precondition.
pub async fn reviewed_run(
    appstate: &AppState,
    drive: &str,
    plugin: &str,
) -> AtomicServerResult<(String, String)> {
    let terms = drive_terms(&appstate.store, drive)
        .await
        .ok_or_else(|| AtomicServerError::bad_request("This drive has no plugin vocabulary yet"))?;
    let status_property = terms
        .property("run-status")
        .ok_or_else(|| AtomicServerError::bad_request("This drive has no run records yet"))?;
    let started_property = terms.property("started-at");
    let source_property = terms
        .property("plugin-source")
        .ok_or_else(|| AtomicServerError::bad_request("No plugin source property"))?;
    let current_source = crate::plugins::scheduler::plugin_source(&appstate.store, drive, plugin)
        .await
        .ok_or_else(|| AtomicServerError::bad_request("The plugin has no source"))?;

    let current_schemas =
        crate::plugins::scheduler::plugin_schema_bindings(&appstate.store, drive, plugin).await?;
    let plugin_resource = appstate.store.get_resource(&plugin.into()).await?;
    let runs = plugin_resource.get_children(&appstate.store).await?;

    let mut best: Option<(i64, String)> = None;

    for run in runs {
        let reviewed_schemas: std::collections::BTreeMap<String, String> = terms
            .property("plugin-schemas")
            .and_then(|p| run.get(p).ok())
            .and_then(|v| serde_json::from_str(&v.to_string()).ok())
            .unwrap_or_default();
        if reviewed_schemas != current_schemas {
            continue;
        }

        if run
            .get(source_property)
            .ok()
            .map(|v| v.to_string())
            .as_deref()
            != Some(current_source.as_str())
        {
            continue;
        }
        let Ok(status) = run.get(status_property) else {
            continue;
        };

        // `partial` counts: some changes were written, which means a person
        // saw the diff and said yes.
        if !matches!(status.to_string().as_str(), "applied" | "partial") {
            continue;
        }

        let at = started_property
            .and_then(|property| run.get(property).ok())
            .and_then(|value| value.to_int().ok())
            .unwrap_or_default();

        if best.as_ref().is_none_or(|(previous, _)| at >= *previous) {
            best = Some((at, run.get_subject().to_string()));
        }
    }

    best.map(|(_, subject)| (subject, current_source))
        .ok_or_else(|| {
            AtomicServerError::bad_request(
                "Run this plugin and apply its changes once before letting it write on its own",
            )
        })
}

async fn read(
    appstate: &AppState,
    key: &PluginScheduleKey,
) -> AtomicServerResult<Option<serde_json::Value>> {
    let Some(schedule) = appstate.store.get_plugin_schedule(key)? else {
        return Ok(None);
    };
    let mut info = serde_json::json!(PluginScheduleInfo::from(&schedule));
    let code = Code::current(&appstate.store, "schedule", &key.drive, &key.plugin).await;
    describe_code(
        &mut info,
        code,
        schedule.auto_apply.as_ref(),
        schedule.run_as.as_ref(),
    )?;
    Ok(Some(info))
}

/// Adds to what a caller sees of a schedule or trigger: which code it has now,
/// whether that waits for approval, and whether a run that already started waits
/// for an integration action.
pub(crate) fn describe_code(
    info: &mut serde_json::Value,
    code: Code<'_>,
    auto_apply: Option<&AutoApplyGrant>,
    run_as: Option<&String>,
) -> AtomicServerResult<()> {
    // Automatic writes run their own approved release.
    let changed = auto_apply.is_none() && code.changed(run_as)?;
    info["codeHash"] = code.hash().into();
    info["codeChanged"] = changed.into();
    info["waitsForAction"] = info["pendingVerdict"]
        .as_str()
        .is_some_and(|verdict| crate::plugins::actions::waits(verdict).is_some())
        .into();
    if !changed && info["lastError"] == CODE_CHANGED {
        info["lastError"] = serde_json::Value::Null;
    }
    Ok(())
}

/// Resume the saved plan under its original approval, never rerun the script.
pub async fn handle_resume(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: ScheduleQuery = crate::helpers::parse_json(&raw)?;
    authorize_plugin_in_drive(&appstate, &req, &context, &raw, &body.drive, &body.plugin).await?;
    let _execution = crate::plugins::scheduler::EXECUTION_LOCK.lock().await;
    let key = PluginScheduleKey::new(&body.drive, &body.plugin);
    let mut schedule = appstate
        .store
        .get_plugin_schedule(&key)?
        .ok_or_else(|| AtomicServerError::bad_request("No schedule to resume"))?;
    let verdict = schedule
        .pending_verdict
        .clone()
        .ok_or_else(|| AtomicServerError::bad_request("No saved proposal to resume"))?;
    let grant = schedule.auto_apply.clone().ok_or_else(|| {
        AtomicServerError::bad_request("Resume requires the original unattended approval")
    })?;
    let at = schedule
        .last_run_at
        .ok_or_else(|| AtomicServerError::bad_request("No original run timestamp"))?;
    schedule.running = true;
    appstate.store.set_plugin_schedule(&key, &schedule)?;
    let result = crate::plugins::scheduler::auto_apply(&appstate, &key, &verdict, &grant, at).await;
    schedule.running = false;
    match result {
        Ok(_) => {
            schedule.pending_verdict = None;
            schedule.last_error = None;
        }
        Err(error) => schedule.last_error = Some(error),
    }
    appstate.store.set_plugin_schedule(&key, &schedule)?;
    Ok(HttpResponse::Ok().json(read(&appstate, &key).await?))
}
