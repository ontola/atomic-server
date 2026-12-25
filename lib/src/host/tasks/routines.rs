//! The phone's checkbox appends to the same task log as the browser
//! (browser/lib/src/task-routines.ts). A period boundary never writes data.

use super::{
    canonicalize_scheme, due_after, frequency, period_end, AtomicResult, Clock, Resource, Value,
    COMPLETED_AT, REPEAT,
};
use crate::utils::random_string;
use serde_json::{json, Value as Json};
use std::collections::HashSet;

pub(super) const LOG: &str = crate::urls::ROUTINE_LOG;

pub(super) struct Progress {
    plan: String,
    personal: bool,
    target: f64,
    unit: String,
    amount: f64,
    /// The id and time of the latest check-in.
    last_check: Option<(String, i64)>,
    skipped: bool,
    from_last: Option<FromLast>,
}

/// An interval after the last time: when that was, and the deadline.
#[derive(Clone, Copy)]
struct FromLast {
    at: Option<i64>,
    due: i64,
}

impl Progress {
    pub(super) fn done(&self) -> bool {
        self.amount >= self.target || (self.amount - self.target).abs() <= self.target * 1e-12
    }

    /// `1/2` or `0.25/1 L`, as on the web. Empty for one check per period.
    pub(super) fn label(&self) -> String {
        if self.target == 1.0 && !self.measured() {
            return String::new();
        }
        let amount = (self.amount * 1e9).round() / 1e9;
        format!("{amount}/{} {}", self.target, self.unit)
            .trim_end()
            .to_owned()
    }

    fn measured(&self) -> bool {
        !self.unit.is_empty()
    }

    /// The deadline, unless it follows the calendar.
    pub(super) fn due(&self) -> Option<i64> {
        self.from_last.map(|last| last.due)
    }

    pub(super) fn last_check_at(&self) -> Option<i64> {
        self.last_check.as_ref().map(|(_, at)| *at)
    }

    pub(super) fn hidden(&self) -> bool {
        self.done() || self.skipped
    }
}

fn rule(resource: &Resource) -> Option<String> {
    let repeat = resource.get_subjects(REPEAT);
    Some(repeat.first()?.rsplit('/').next()?.to_owned())
}

fn valid_time(value: &Json) -> bool {
    value
        .as_f64()
        .is_some_and(|at| at > 0.0 && at <= 8_640_000_000_000_000.0)
}

/// Mirrors `isEvent` and `validGoal`.
fn is_event(e: &Json) -> bool {
    let text = |key: &str| e[key].as_str();
    if text("id").is_none_or(str::is_empty) || !valid_time(&e["at"]) {
        return false;
    }
    match text("kind") {
        Some("plan") => {
            let (Some(unit), Some(target)) = (text("unit"), e["target"].as_f64()) else {
                return false;
            };
            matches!(
                text("rule"),
                Some("daily" | "weekly" | "monthly" | "quarterly" | "yearly")
            ) && e["personal"].is_boolean()
                && unit.encode_utf16().count() <= 24
                && target > 0.0
                && (!unit.trim().is_empty()
                    || (target.fract() == 0.0 && target <= 9_007_199_254_740_991.0))
                && e.get("from")
                    .is_none_or(|from| from == "last" && target == 1.0 && unit.is_empty())
        }
        Some("start") => text("first").is_some_and(|date| {
            super::days_from_iso_date(date).is_some_and(|day| super::calendar_date(day) == date)
        }),
        Some("stop") => true,
        Some("undo") => text("entry").is_some() && text("agent").is_some(),
        Some(kind @ ("skip" | "check")) => {
            text("plan").is_some()
                && text("agent").is_some()
                && valid_time(&e["recordedAt"])
                && e["amount"].as_f64().is_some_and(
                    |n| {
                        if kind == "skip" {
                            n == 0.0
                        } else {
                            n > 0.0
                        }
                    },
                )
        }
        _ => false,
    }
}

/// The valid events in the log, each id once (`routineEvents`).
fn stored(resource: &Resource) -> Vec<Json> {
    let mut seen = HashSet::new();
    match resource.get(LOG) {
        Ok(Value::Json(Json::Array(log))) => log
            .iter()
            .filter(|e| is_event(e) && seen.insert(e["id"].as_str()))
            .cloned()
            .collect(),
        _ => Vec::new(),
    }
}

/// Whether the task repeats an interval after the last time it was done,
/// instead of every calendar period.
pub(super) fn from_last(resource: &Resource) -> bool {
    stored(resource)
        .iter()
        .rfind(|e| e["kind"] == "plan" || e["kind"] == "stop")
        .is_some_and(|e| {
            e["from"] == "last" && rule(resource).is_some_and(|rule| e["rule"] == rule)
        })
}

/// The valid events (`routineState`), and how many of them are in the log. The
/// rest is the plan that a task without one for its interval starts with, to be
/// written on its first check. Same IDs as the browser.
fn events(resource: &Resource, clock: Clock) -> Option<(Vec<Json>, usize)> {
    frequency(resource)?;
    let rule = rule(resource)?;
    let mut events = stored(resource);
    let stored = events.len();
    let last = events
        .iter()
        .rfind(|e| e["kind"] == "plan" || e["kind"] == "stop");
    if last.is_some_and(|e| e["kind"] == "plan" && e["rule"] == rule) {
        return Some((events, stored));
    }
    // Older tasks have at most one known timestamp. Attribution cannot be
    // inferred from their assignees. Once there is a log, it decides.
    let stamp = resource
        .get(COMPLETED_AT)
        .ok()
        .and_then(|v| v.to_int().ok())
        .filter(|at| {
            last.is_none() && *at > 0 && super::is_done(resource, Clock { now: *at, ..clock })
        });
    let id = match last.and_then(|e| e["id"].as_str()) {
        Some(last) => format!("initial-{rule}-{last}"),
        None => format!("initial-{rule}"),
    };
    events.push(json!({
        "kind": "plan", "id": id, "rule": rule,
        "at": stamp.unwrap_or(clock.now), "target": 1, "unit": "",
        "personal": false,
    }));
    if let Some(at) = stamp {
        events.push(json!({
            "kind": "check", "id": "legacy", "agent": "",
            "amount": 1, "at": at, "recordedAt": at,
            "plan": id,
        }));
    }
    Some((events, stored))
}

pub(super) fn progress(resource: &Resource, agent: &str, clock: Clock) -> Option<Progress> {
    let repeat = frequency(resource)?;
    let (events, _) = events(resource, clock)?;
    let plan = events.iter().rfind(|e| e["kind"] == "plan")?;
    let mut result = Progress {
        plan: plan["id"].as_str()?.to_owned(),
        personal: plan["personal"].as_bool()?,
        target: plan["target"].as_f64()?,
        unit: plan["unit"].as_str()?.to_owned(),
        amount: 0.0,
        last_check: None,
        skipped: false,
        from_last: None,
    };
    let from_last = plan["from"] == "last";
    let removed: HashSet<&str> = events
        .iter()
        .filter(|e| e["kind"] == "undo")
        .filter_map(|e| e["entry"].as_str())
        .collect();
    let today = (clock.local_day)(clock.now);
    let end = period_end(repeat, today);
    let person = canonicalize_scheme(agent);
    let mut latest = 0;
    for event in &events {
        let skip = event["kind"] == "skip";
        if !(from_last || event["plan"] == result.plan) || !(skip || event["kind"] == "check") {
            continue;
        }
        let (id, who) = (event["id"].as_str()?, event["agent"].as_str()?);
        let at = event["at"].as_f64()? as i64;
        if removed.contains(id)
            || (result.personal && canonicalize_scheme(who) != person)
            || (!from_last && period_end(repeat, (clock.local_day)(at)) != end)
        {
            continue;
        }
        if !skip {
            result.amount += event["amount"].as_f64()?;
            if result
                .last_check
                .as_ref()
                .is_none_or(|(_, last)| at >= *last)
            {
                result.last_check = Some((id.to_owned(), at));
            }
        }
        if at >= latest {
            result.skipped = skip;
            latest = at;
        }
    }
    if from_last {
        // Only the latest check or skip counts, under any plan.
        let at = (latest > 0).then_some(latest);
        let due = match at {
            Some(at) => due_after(repeat, (clock.local_day)(at)),
            None => (clock.local_day)(plan["at"].as_f64()? as i64),
        };
        let closed = at.is_some() && today < due;
        result.amount = if closed && !result.skipped { 1.0 } else { 0.0 };
        result.skipped &= closed;
        result.from_last = Some(FromLast { at, due });
    }
    Some(result)
}

pub(super) enum Edit {
    Unchanged,
    Individual,
    /// When this period's goal was reached, `None` while it is open.
    Shared(Option<i64>),
}

/// The id a check-in gets in the log, and when it happened (ms).
pub(super) struct CheckIn<'a> {
    pub(super) id: &'a str,
    pub(super) at: i64,
    /// Leaves the period out instead of counting for its goal.
    pub(super) skip: bool,
}

/// Whether a late check-in can be logged: only once, and not before the day
/// the schedule started, unless it counts from the last time. As on the web.
pub(super) fn accepts(resource: &Resource, check: &CheckIn, clock: Clock) -> bool {
    let then = Clock {
        now: check.at,
        ..clock
    };
    let Some((events, _)) = events(resource, then) else {
        return false;
    };
    let day = |at: i64| (clock.local_day)(at);
    let start = events.iter().rfind(|e| e["kind"] == "plan");
    !events.iter().any(|e| e["id"] == check.id)
        && start.is_some_and(|plan| {
            let at = plan["at"].as_f64();
            plan["from"] == "last" || at.is_some_and(|at| day(at as i64) <= day(check.at))
        })
}

/// One tap counts one visit. For a quantity, checking the box confirms the
/// remaining balance. Only shared goals update the table's global status, to
/// that of the period of `clock`: a check-in can belong to an earlier one.
pub(super) fn check(
    resource: &mut Resource,
    agent: &str,
    clock: Clock,
    check: &CheckIn,
    done: bool,
) -> AtomicResult<Edit> {
    let then = Clock {
        now: check.at,
        ..clock
    };
    let before = progress(resource, agent, then).ok_or("Missing routine goal")?;
    if done == before.done() || (check.skip && before.skipped) {
        return Ok(Edit::Unchanged);
    }
    let (events, stored) = events(resource, then).ok_or("Missing repeat interval")?;
    for event in &events[stored..] {
        resource.push_list_item(LOG, event.clone())?;
    }
    if done {
        let amount = if check.skip {
            0.0
        } else if before.measured() {
            before.target - before.amount
        } else {
            1.0
        };
        let event = json!({
            "kind": if check.skip { "skip" } else { "check" },
            "agent": agent, "id": check.id,
            "plan": before.plan, "at": check.at, "recordedAt": clock.now,
            "amount": amount,
        });
        resource.push_list_item(LOG, event)?;
    }
    let personal = before.personal;
    let mut after = progress(resource, agent, clock).ok_or("Missing routine goal")?;
    // Two people can have checked the same task before their devices synced:
    // undo the latest checks until it is open again (`reopenRoutine`). For an
    // interval after the last time, only those of that day.
    let last_at = |p: &Progress| p.from_last.and_then(|last| last.at);
    let day = |p: &Progress| last_at(p).map(clock.local_day);
    while !done && after.done() && day(&after) == day(&before) {
        let (entry, _) = after.last_check.ok_or("Missing check-in")?;
        let event = json!({
            "kind": "undo", "agent": agent, "id": random_string(32),
            "at": clock.now, "entry": entry,
        });
        resource.push_list_item(LOG, event)?;
        after = progress(resource, agent, clock).ok_or("Missing routine goal")?;
    }
    // After an undo an earlier check can still count.
    if let (true, false, Some(at)) = (after.done(), personal, last_at(&after)) {
        resource.set_unsafe(COMPLETED_AT.into(), Value::Timestamp(at))?;
    }
    Ok(if personal {
        Edit::Individual
    } else {
        Edit::Shared(
            after
                .last_check
                .as_ref()
                .filter(|_| after.done())
                .map(|(_, at)| *at),
        )
    })
}

/// Whether a subtask's tick at `at` belongs to the round its parent is in
/// (`tickedThisRound`); always, when the parent does not repeat. A round begins
/// with the calendar period or after the latest check-in, whichever is later.
/// While the parent is done, the round is the one that got it there.
///
/// An interval after the last time has no period: its round begins on the day
/// the parent opened again, or after the previous time when it was done before
/// that day.
pub(super) fn ticked_this_round(parent: &Resource, at: i64, agent: &str, clock: Clock) -> bool {
    let (Some(repeat), Some((events, _))) = (frequency(parent), events(parent, clock)) else {
        return true;
    };
    let Some(plan) = events.iter().rfind(|e| e["kind"] == "plan") else {
        return true;
    };
    let period = |at: i64| period_end(repeat, (clock.local_day)(at));
    let removed: HashSet<&str> = events
        .iter()
        .filter(|e| e["kind"] == "undo")
        .filter_map(|e| e["entry"].as_str())
        .collect();
    if plan["from"] == "last" {
        let person = canonicalize_scheme(agent);
        let mut times: Vec<i64> = events
            .iter()
            .filter(|e| {
                (e["kind"] == "check" || e["kind"] == "skip")
                    && !e["id"].as_str().is_some_and(|id| removed.contains(id))
                    && (plan["personal"] == false
                        || e["agent"]
                            .as_str()
                            .is_some_and(|who| canonicalize_scheme(who) == person))
            })
            .filter_map(|e| Some(e["at"].as_f64()? as i64))
            .collect();
        times.sort_unstable();
        let day = clock.local_day;
        let Some(&last) = times.last() else {
            return true;
        };
        let closed = day(clock.now) < due_after(repeat, day(last));
        let previous = times.iter().rfind(|t| !closed || day(**t) < day(last));
        return previous.is_none_or(|previous| {
            let opened = due_after(repeat, day(*previous));
            if closed && day(last) < opened {
                at > *previous
            } else {
                day(at) >= opened
            }
        });
    }
    // One person's own check-ins say nothing about a shared subtask.
    let mut checks: Vec<(i64, f64)> = events
        .iter()
        .filter(|e| {
            plan["personal"] == false
                && e["kind"] == "check"
                && e["plan"] == plan["id"]
                && !e["id"].as_str().is_some_and(|id| removed.contains(id))
        })
        .filter_map(|e| Some((e["at"].as_f64()? as i64, e["amount"].as_f64()?)))
        .filter(|(at, _)| period(*at) == period(clock.now))
        .collect();
    checks.sort_by_key(|(at, _)| *at);
    let target = plan["target"].as_f64().unwrap_or(1.0);
    let (mut start, mut amount) = (0, 0.0);
    for (checked, part) in checks {
        amount += part;
        if amount >= target * (1.0 - 1e-12) {
            break;
        }
        start = checked;
    }
    at > start && period(at) == period(clock.now)
}

/// Whether each person has a goal of their own.
pub(super) fn personal(resource: &Resource, clock: Clock) -> bool {
    events(resource, clock).is_some_and(|(events, _)| {
        events
            .iter()
            .rfind(|e| e["kind"] == "plan")
            .is_some_and(|plan| plan["personal"] == true)
    })
}

/// Takes back the skip `id` of `agent`. False when there is none, or not any
/// more.
pub(super) fn undo_skip(
    resource: &mut Resource,
    agent: &str,
    id: &str,
    clock: Clock,
) -> AtomicResult<bool> {
    let events = events(resource, clock).map_or_else(Vec::new, |(events, _)| events);
    let skipped = events.iter().any(|e| {
        e["kind"] == "skip"
            && e["id"] == id
            && e["agent"].as_str().is_some_and(|a| super::same(a, agent))
    });
    if !skipped || events.iter().any(|e| e["entry"] == id) {
        return Ok(false);
    }
    let event = json!({
        "kind": "undo", "agent": agent, "id": random_string(32),
        "at": clock.now, "entry": id,
    });
    resource.push_list_item(LOG, event)?;
    Ok(true)
}
