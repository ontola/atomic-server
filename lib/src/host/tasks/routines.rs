//! The phone's checkbox appends to the same task log as the browser
//! (browser/lib/src/task-routines.ts). A period boundary never writes data.

use super::{
    canonicalize_scheme, frequency, period_end, AtomicResult, Clock, Resource, Value, COMPLETED_AT,
    REPEAT,
};
use crate::utils::random_string;
use serde_json::{json, Value as Json};
use std::collections::HashSet;

pub(super) const LOG: &str = "https://atomicdata.dev/task/v1/routine-log";

pub(super) struct Progress {
    plan: String,
    personal: bool,
    target: f64,
    measured: bool,
    amount: f64,
    last_check: Option<String>,
    skipped: bool,
}

impl Progress {
    fn done(&self) -> bool {
        self.amount >= self.target || (self.amount - self.target).abs() <= self.target * 1e-12
    }

    pub(super) fn hidden(&self) -> bool {
        self.done() || self.skipped
    }
}

fn rule(resource: &Resource) -> Option<String> {
    let repeat = resource.get_subjects(REPEAT);
    Some(repeat.first()?.rsplit('/').next()?.to_owned())
}

pub(super) fn progress(resource: &Resource, agent: &str, clock: Clock) -> Option<Progress> {
    let repeat = frequency(resource)?;
    let Value::Json(Json::Array(events)) = resource.get(LOG).ok()? else {
        return None;
    };
    let plan = events
        .iter()
        .rev()
        .find(|e| matches!(e["kind"].as_str(), Some("plan" | "stop")))?;
    if plan["kind"] != "plan" || plan["rule"] != rule(resource)? {
        return None;
    }
    let mut result = Progress {
        plan: plan["id"].as_str()?.to_owned(),
        personal: plan["personal"].as_bool()?,
        target: plan["target"].as_f64().filter(|n| *n > 0.0)?,
        measured: !plan["unit"].as_str()?.is_empty(),
        amount: 0.0,
        last_check: None,
        skipped: false,
    };
    let removed: HashSet<&str> = events
        .iter()
        .filter(|e| e["kind"] == "undo")
        .filter_map(|e| e["entry"].as_str())
        .collect();
    let end = period_end(repeat, (clock.local_day)(clock.now));
    let person = canonicalize_scheme(agent);
    let mut latest = 0;
    let mut last_check = 0;
    for event in events {
        if event["plan"] != result.plan {
            continue;
        }
        let (Some(id), Some(who), Some(at), Some(amount)) = (
            event["id"].as_str(),
            event["agent"].as_str(),
            event["at"].as_f64(),
            event["amount"].as_f64(),
        ) else {
            continue;
        };
        let at = at as i64;
        if removed.contains(id)
            || (result.personal && canonicalize_scheme(who) != person)
            || !(1..=8_640_000_000_000_000).contains(&at)
            || period_end(repeat, (clock.local_day)(at)) != end
        {
            continue;
        }
        match event["kind"].as_str() {
            Some("check") if amount > 0.0 => {
                result.amount += amount;
                if at >= last_check {
                    result.last_check = Some(id.to_owned());
                    last_check = at;
                }
            }
            Some("skip") if amount == 0.0 => {}
            _ => continue,
        }
        if at >= latest {
            result.skipped = event["kind"] == "skip";
            latest = at;
        }
    }
    Some(result)
}

/// Older tasks have at most one known timestamp. Attribution cannot be
/// inferred from their assignees. Keep the same IDs as the browser.
fn start_log(resource: &mut Resource, clock: Clock) -> AtomicResult<()> {
    let rule = rule(resource).ok_or("Missing repeat interval")?;
    let stamp = resource
        .get(COMPLETED_AT)
        .ok()
        .and_then(|v| v.to_int().ok())
        .filter(|at| *at > 0 && super::is_done(resource, Clock { now: *at, ..clock }));
    let id = format!("initial-{rule}");
    resource.push_list_item(
        LOG,
        json!({
            "kind": "plan", "id": id, "rule": rule,
            "at": stamp.unwrap_or(clock.now), "target": 1, "unit": "",
            "personal": false,
        }),
    )?;
    if let Some(at) = stamp {
        resource.push_list_item(
            LOG,
            json!({
                "kind": "check", "id": "legacy", "agent": "",
                "amount": 1, "at": at, "recordedAt": at,
                "plan": id,
            }),
        )?;
    }
    Ok(())
}

pub(super) enum Edit {
    Unchanged,
    Individual,
    Shared(bool),
}

/// One tap counts one visit. For a quantity, checking the box confirms the
/// remaining balance. Only shared goals update the table's global status.
pub(super) fn check(
    resource: &mut Resource,
    agent: &str,
    clock: Clock,
    done: bool,
) -> AtomicResult<Edit> {
    let before = match progress(resource, agent, clock) {
        Some(p) => p,
        None => {
            if super::is_done(resource, clock) == done {
                return Ok(Edit::Unchanged);
            }
            start_log(resource, clock)?;
            progress(resource, agent, clock).ok_or("Missing routine goal")?
        }
    };
    if done == before.done() {
        return Ok(Edit::Unchanged);
    }
    let id = random_string(32);
    let event = if done {
        let amount = if before.measured {
            before.target - before.amount
        } else {
            1.0
        };
        json!({
            "kind": "check", "agent": agent, "id": id,
            "plan": before.plan, "at": clock.now, "recordedAt": clock.now,
            "amount": amount,
        })
    } else {
        json!({
            "kind": "undo", "agent": agent, "id": id,
            "at": clock.now, "entry": before.last_check,
        })
    };
    resource.push_list_item(LOG, event)?;
    if before.personal {
        return Ok(Edit::Individual);
    }
    let after = progress(resource, agent, clock).ok_or("Missing routine goal")?;
    Ok(Edit::Shared(after.done()))
}
