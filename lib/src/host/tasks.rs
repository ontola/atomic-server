//! My tasks: everything assigned to this device's agent, in every drive the
//! device stores, and marking one done. The twin of the web app's My tasks
//! (`browser/data-browser/src/hooks/useMyTasks.ts`,
//! `src/helpers/tasks/myTasks.ts` and `src/helpers/tasks/done.ts`), so both
//! list the same things in the same order.
//!
//! Any resource is a task through the shared `task/v1` vocabulary: a table
//! row, a document, a message. It is assigned when its `task/v1/assignees`
//! names the agent (in either spelling of its scheme). The legacy free-text
//! `assignee` is not read, as on the web.

mod routines;

use super::{
    rows::{name_of, row_resource, with_icon, DriveCache},
    LocalWritePusher,
};
use crate::{
    aggregate::{civil_from_days, days_from_civil, days_from_iso_date},
    errors::AtomicResult,
    identifiers::{canonicalize_scheme, to_legacy_scheme},
    runtime::AtomicNode,
    storelike::Query,
    urls,
    utils::random_string,
    Db, Resource, Storelike, Subject, Value,
};
use serde_json::{json, Value as Json};
use std::collections::{HashMap, HashSet};

/// The Agents responsible for a resource.
pub const ASSIGNEES: &str = "https://atomicdata.dev/task/v1/assignees";
/// The task's status: one of the four tags below.
pub const STATUS: &str = crate::urls::TASK_STATUS;
/// When it is due, a `date` (`YYYY-MM-DD`).
pub const DUE_DATE: &str = "https://atomicdata.dev/task/v1/due-date";
/// When it was marked done (ms).
pub const COMPLETED_AT: &str = crate::urls::TASK_COMPLETED_AT;
/// How often it repeats, as one of the interval tags.
pub const REPEAT: &str = crate::urls::TASK_REPEAT;
pub const REPEAT_ON: &str = "https://atomicdata.dev/task/v1/repeat-on";
pub const TODO: &str = "https://atomicdata.dev/task/v1/todo";
pub const DOING: &str = "https://atomicdata.dev/task/v1/doing";
pub const BLOCKED: &str = "https://atomicdata.dev/task/v1/blocked";
pub const DONE: &str = "https://atomicdata.dev/task/v1/done";

/// The web's query page for My tasks: a person's open tasks are more than the
/// default page.
pub const MY_TASKS_LIMIT: usize = 1000;

/// Both spellings of an agent subject (`atomic:` and `did:ad:`), to query by
/// (`agentSpellings`).
pub fn agent_spellings(agent: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for s in [
        agent.to_string(),
        canonicalize_scheme(agent),
        to_legacy_scheme(agent),
    ] {
        if !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

/// Whether `resource`'s assignees name `agent`, in either spelling
/// (`isAssignedTo`).
pub fn is_assigned_to(resource: &Resource, agent: &str) -> bool {
    let me = canonicalize_scheme(agent);
    resource
        .get_subjects(ASSIGNEES)
        .iter()
        .any(|a| canonicalize_scheme(a) == me)
}

/// The time, and the zone whose calendar the periods of a repeating task
/// follow. The host passes it in: this crate has no timezone data.
#[derive(Clone, Copy)]
pub struct Clock {
    /// Now, in ms since the epoch.
    pub now: i64,
    /// Days since the epoch of the local calendar day an instant (ms) is in.
    pub local_day: fn(i64) -> i64,
}

/// How often a task repeats (`frequency`).
#[derive(Clone, Copy)]
enum Frequency {
    Daily,
    Weekly,
    /// A number of whole months, counted from January.
    Months(i64),
}

fn frequency(resource: &Resource) -> Option<Frequency> {
    let repeat = resource.get_subjects(REPEAT);
    Some(
        match repeat
            .first()?
            .strip_prefix("https://atomicdata.dev/task/v1/")?
        {
            "daily" => Frequency::Daily,
            "weekly" => Frequency::Weekly,
            "monthly" => Frequency::Months(1),
            "quarterly" => Frequency::Months(3),
            "yearly" => Frequency::Months(12),
            _ => return None,
        },
    )
}

/// The last day of the calendar period `day` is in (`periodEnd`), both in days
/// since the epoch. Weeks start on Monday.
fn period_end(repeat: Frequency, day: i64) -> i64 {
    match repeat {
        Frequency::Daily => day,
        // Day 0 was a Thursday.
        Frequency::Weekly => day + 6 - (day + 3).rem_euclid(7),
        Frequency::Months(n) => {
            let (year, month, _) = civil_from_days(day);
            let next = (i64::from(month) - 1) / n * n + n;
            days_from_civil(year + next / 12, next % 12 + 1, 1) - 1
        }
    }
}

fn calendar_date(day: i64) -> String {
    let (year, month, day) = civil_from_days(day);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Mirrors routineDue. Moving a deadline does not change the check-in period.
fn routine_due(repeat: Frequency, today: i64, first_due: Option<&str>) -> i64 {
    let end = period_end(repeat, today);
    let Some(anchor) = first_due.filter(|date| date.len() == 10).and_then(|date| {
        let days = days_from_iso_date(date)?;
        (calendar_date(days) == date).then_some(days)
    }) else {
        return end;
    };
    match repeat {
        Frequency::Daily => today,
        _ if anchor > today => anchor,
        Frequency::Weekly => end - 6 + (anchor + 3).rem_euclid(7),
        Frequency::Months(n) => {
            let (year, end_month, _) = civil_from_days(end);
            let (_, month, day) = civil_from_days(anchor);
            let due_month = i64::from(end_month) - n + 1 + (i64::from(month) - 1) % n;
            let last = days_from_civil(year + due_month / 12, due_month % 12 + 1, 1) - 1;
            days_from_civil(year, due_month, i64::from(day)).min(last)
        }
    }
}

/// Whether a resource is done (`isResourceDone`): its task status decides
/// when it has one, so a reopened task is open even with a stale
/// `completed-at`; without a status it is done once it has `completed-at`. A
/// repeating task is only done in the period it was checked in.
pub fn is_done(resource: &Resource, clock: Clock) -> bool {
    let statuses = resource.get_subjects(STATUS);
    if !statuses.is_empty() && !statuses.iter().any(|s| s == DONE) {
        return false;
    }
    if statuses.is_empty() || frequency(resource).is_some() {
        return checked(resource, clock);
    }
    true
}

/// Whether `completed-at` counts today: it is there, and in the current period
/// of a repeating task.
fn checked(resource: &Resource, clock: Clock) -> bool {
    let Ok(stamp) = resource.get(COMPLETED_AT) else {
        return false;
    };
    let Some(repeat) = frequency(resource) else {
        return true;
    };
    stamp.to_int().is_ok_and(|at| {
        period_end(repeat, (clock.local_day)(at))
            == period_end(repeat, (clock.local_day)(clock.now))
    })
}

/// A due date as `YYYY-MM-DD`, "" when it is not a date (`dueDateKey`).
fn due_key(resource: &Resource) -> String {
    let Ok(value) = resource.get(DUE_DATE) else {
        return String::new();
    };
    let text = value.to_string();
    let key: String = text.chars().take(10).collect();
    let b = key.as_bytes();
    let is_date = b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit());
    if is_date {
        key
    } else {
        String::new()
    }
}

/// A one-line title for something assigned that has no name, such as a
/// message: the start of its text without Markdown marks (`textSnippet`).
fn text_snippet(text: &str, max: usize) -> String {
    let stripped: String = text
        .chars()
        .filter(|c| !matches!(c, '#' | '*' | '_' | '`' | '>' | '~' | '[' | ']'))
        .collect();
    let line = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= max {
        return line;
    }
    let cut: String = line.chars().take(max - 1).collect();
    format!("{}…", cut.trim_end())
}

fn text(resource: &Resource, property: &str) -> String {
    resource
        .get(property)
        .map(|v| v.to_string())
        .unwrap_or_default()
}

/// The subjects of every resource on this device whose assignees name
/// `agent`, in every drive: one indexed property/value lookup per spelling,
/// as the web asks its local database. Trashed ones are left out.
async fn assigned_subjects(store: &Db, agent: &str) -> AtomicResult<Vec<String>> {
    let mut found: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for value in agent_spellings(agent) {
        let mut query = Query::new_prop_val(ASSIGNEES, &value);
        query.limit = Some(MY_TASKS_LIMIT);
        query.include_nested = false;
        query.exclude_trashed = true;
        for subject in store.query(&query).await?.subjects {
            let subject = subject.to_string();
            if seen.insert(canonicalize_scheme(&subject)) {
                found.push(subject);
            }
        }
    }
    Ok(found)
}

/// The open tasks of `agent` across every drive on this device, in the web's
/// order: by due date (none last), then the oldest first. A repeating task is
/// due on its chosen day or at period end, and has no status until checked. Each is
/// `{subject, title, class_name, class_url, status, due, progress, created_at,
/// open, drive, drive_name, parent_name, emoji?, icon_file?, image_url?}`:
/// `status` the tag's subject ("" without one), `due` `YYYY-MM-DD` ("" without
/// one), `progress` how far a routine of several check-ins is (`1/2`, else ""), `open` what a tap shows (a message opens its chat or the resource it
/// comments on), `parent_name` the name of its parent when that is not the
/// drive (the table of a row). Done ones are left out, as on the web.
pub async fn my_tasks(store: &Db, agent: &str, clock: Clock) -> AtomicResult<Vec<Json>> {
    let mut drives = DriveCache::default();
    let mut names: HashMap<String, String> = HashMap::new();
    let mut tasks: Vec<(String, i64, Json)> = Vec::new();
    for subject in assigned_subjects(store, agent).await? {
        let Some(resource) = row_resource(store, &Subject::from(subject.as_str())).await else {
            continue;
        };
        // The index can lag a change that unassigned it.
        let progress = routines::progress(&resource, agent, clock);
        if !is_assigned_to(&resource, agent)
            || progress
                .as_ref()
                .map_or_else(|| is_done(&resource, clock), |p| p.hidden())
        {
            continue;
        }
        let mut name = name_of(&resource);
        if name.is_empty() {
            name = text_snippet(&text(&resource, urls::DESCRIPTION), 80);
        }
        let parent = text(&resource, urls::PARENT);
        let open = if resource.has_class(urls::MESSAGE) {
            let about = text(&resource, urls::ABOUT);
            if about.is_empty() {
                parent.clone()
            } else {
                about
            }
        } else {
            subject.clone()
        };
        let drive = drives.of(store, &resource);
        let mut name_of_subject = |s: &str| -> String {
            if s.is_empty() {
                return String::new();
            }
            names
                .entry(s.to_string())
                .or_insert_with(|| {
                    store
                        .get_resource_shallow(&Subject::from(s))
                        .map(|r| name_of(&r))
                        .unwrap_or_default()
                })
                .clone()
        };
        let drive_name = name_of_subject(&drive);
        let parent_name = if parent.is_empty() || parent == drive {
            String::new()
        } else {
            name_of_subject(&parent)
        };
        let repeat = frequency(&resource);
        let due = match repeat {
            Some(repeat) => {
                let anchor = resource.get(REPEAT_ON).ok().map(ToString::to_string);
                let due = routine_due(repeat, (clock.local_day)(clock.now), anchor.as_deref());
                calendar_date(due)
            }
            None => due_key(&resource),
        };
        let created_at = resource
            .get(urls::CREATED_AT)
            .ok()
            .and_then(|v| v.to_int().ok())
            .unwrap_or(0);
        let status = resource
            .get_subjects(STATUS)
            .into_iter()
            .next()
            .filter(|_| repeat.is_none())
            .unwrap_or_default();
        let row = with_icon(
            store,
            json!({
                "subject": subject,
                "title": name,
                "class_name": super::rows::class_name_of(store, &resource).await,
                "class_url": super::rows::first_class(&resource),
                "status": status,
                "due": due,
                "progress": progress.map(|p| p.label()).unwrap_or_default(),
                "created_at": created_at,
                "open": open,
                "drive": drive,
                "drive_name": drive_name,
                "parent_name": parent_name,
            }),
            &resource,
        );
        tasks.push((due, created_at, row));
    }
    // By due date with undated ones last, then the oldest first: the web's
    // groups (overdue, today, this week, later, no date) in its order.
    tasks.sort_by(|a, b| {
        (a.0.is_empty(), &a.0, a.1, a.2["subject"].as_str()).cmp(&(
            b.0.is_empty(),
            &b.0,
            b.1,
            b.2["subject"].as_str(),
        ))
    });
    Ok(tasks.into_iter().map(|t| t.2).collect())
}

/// Marks `subject` done or open again and saves it (`setDone`). A resource
/// with a task status gets Done, or Todo when reopened; `completed-at` is
/// stamped (once, or once per period of a repeating task) when done and cleared
/// when reopened. One without a status is done by `completed-at` alone. Returns whether anything was written.
pub async fn set_done(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    done: bool,
    clock: Clock,
) -> AtomicResult<bool> {
    let resource = node.db().get_resource(&Subject::from(subject)).await?;
    let check = routines::CheckIn {
        id: &random_string(32),
        at: clock.now,
    };
    write_done(node, pusher, resource, done, check, clock).await
}

/// Marks `subject` done for a tap at `at` (ms) that arrives later, from a
/// device without a store of its own. It counts for the period of the tap,
/// like a backdated check-in on the web (`recordRoutineAction`). `id` names
/// the tap: a repeated call writes nothing. Returns false when there is
/// nothing to write, also when the task is gone or no longer this agent's.
pub async fn check_off(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    id: &str,
    at: i64,
    clock: Clock,
) -> AtomicResult<bool> {
    let store = node.db();
    let subject = Subject::from(subject);
    // Asked first: a full read of a task this device lacks goes to the network.
    if !store.has_stored_resource(&subject) {
        return Ok(false);
    }
    let resource = store.get_resource(&subject).await?;
    let agent = store.get_default_agent()?.subject.to_string();
    let check = routines::CheckIn {
        id,
        at: at.clamp(1, clock.now),
    };
    let refused = if frequency(&resource).is_some() {
        !routines::accepts(&resource, &check, clock)
    } else {
        is_done(&resource, clock)
    };
    if refused || !is_assigned_to(&resource, &agent) {
        return Ok(false);
    }
    write_done(node, pusher, resource, true, check, clock).await
}

async fn write_done(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    mut resource: Resource,
    done: bool,
    check: routines::CheckIn<'_>,
    clock: Clock,
) -> AtomicResult<bool> {
    let (mut changed, done, at) = if frequency(&resource).is_some() {
        let actor = node.db().get_default_agent()?.subject.to_string();
        match routines::check(&mut resource, &actor, clock, &check, done)? {
            routines::Edit::Unchanged => return Ok(false),
            routines::Edit::Individual => {
                super::save_and_push(node, pusher, &mut resource).await?;
                return Ok(true);
            }
            routines::Edit::Shared(completed) => {
                (true, completed.is_some(), completed.unwrap_or(check.at))
            }
        }
    } else {
        (false, done, check.at)
    };
    let statuses = resource.get_subjects(STATUS);
    let is_done_status = statuses.iter().any(|s| s == DONE);
    if !statuses.is_empty() && is_done_status != done {
        let tag = if done { DONE } else { TODO };
        resource.set_unsafe(STATUS.into(), Value::ResourceArray(vec![tag.into()]))?;
        changed = true;
    }
    if done && !checked(&resource, clock) {
        resource.set_unsafe(COMPLETED_AT.into(), Value::Timestamp(at))?;
        changed = true;
    } else if !done && resource.get(COMPLETED_AT).is_ok() {
        resource.remove_propval(COMPLETED_AT)?;
        changed = true;
    }
    if changed {
        super::save_and_push(node, pusher, &mut resource).await?;
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{test_support::Device, NoPush};

    fn me(d: &Device) -> String {
        d.store.get_default_agent().unwrap().subject.to_string()
    }

    /// A resource under `parent` assigned to `assignees`, with optional task
    /// fields.
    async fn task(
        d: &Device,
        parent: &str,
        name: &str,
        assignees: &[&str],
        status: Option<&str>,
        due: Option<&str>,
    ) -> String {
        let mut props = vec![(
            ASSIGNEES,
            Value::ResourceArray(assignees.iter().map(|a| (*a).into()).collect()),
        )];
        if let Some(s) = status {
            props.push((STATUS, Value::ResourceArray(vec![s.into()])));
        }
        if let Some(due) = due {
            props.push((DUE_DATE, Value::Date(due.into())));
        }
        d.store
            .create_resource(urls::DOCUMENT_V2, parent, name, Some(props))
            .await
            .unwrap()
    }

    /// A clock in UTC.
    fn at(now: i64) -> Clock {
        Clock {
            now,
            local_day: |ms| ms.div_euclid(DAY),
        }
    }

    const DAY: i64 = 86_400_000;

    fn day(y: i64, m: i64, d: i64) -> i64 {
        days_from_civil(y, m, d)
    }

    #[test]
    fn periods_end_as_on_the_web() {
        let ends = |repeat, from: i64, to: i64| assert_eq!(period_end(repeat, from), to);
        ends(Frequency::Daily, day(2026, 3, 23), day(2026, 3, 23));
        // Monday to Sunday.
        ends(Frequency::Weekly, day(2026, 3, 23), day(2026, 3, 29));
        ends(Frequency::Weekly, day(2026, 3, 29), day(2026, 3, 29));
        ends(Frequency::Months(1), day(2024, 2, 1), day(2024, 2, 29));
        ends(Frequency::Months(3), day(2026, 3, 31), day(2026, 3, 31));
        ends(Frequency::Months(3), day(2026, 4, 1), day(2026, 6, 30));
        ends(Frequency::Months(3), day(2026, 12, 1), day(2026, 12, 31));
        ends(Frequency::Months(12), day(2026, 1, 1), day(2026, 12, 31));
    }

    #[test]
    fn repeat_dates_match_web_calendar_deadlines() {
        let week = |today, date| routine_due(Frequency::Weekly, today, date);
        let friday = Some("2026-12-25");
        assert_eq!(
            week(day(2026, 12, 23), Some("2026-11-31")),
            day(2026, 12, 27)
        );
        assert_eq!(week(day(2026, 12, 23), None), day(2026, 12, 27));
        assert_eq!(
            week(day(2026, 12, 23), Some("2026-12-28")),
            day(2026, 12, 28)
        );
        assert_eq!(week(day(2026, 12, 27), friday), day(2026, 12, 25));
        assert_eq!(week(day(2026, 12, 28), friday), day(2027, 1, 1));
        let due = |n, today, date| routine_due(Frequency::Months(n), today, Some(date));
        assert_eq!(due(1, day(2028, 2, 1), "2027-01-31"), day(2028, 2, 29));
        assert_eq!(due(3, day(2027, 4, 1), "2026-11-15"), day(2027, 5, 15));
        assert_eq!(due(12, day(2027, 1, 1), "2024-02-29"), day(2027, 2, 28));
    }

    #[tokio::test]
    async fn a_repeating_task_opens_again_and_can_be_checked_every_period() {
        let d = Device::new().await;
        let me = me(&d);
        for (name, status) in [("Row", Some(DOING)), ("Chore", None)] {
            let subject = task(&d, &d.drive, name, &[&me], status, None).await;
            let mut r = d
                .store
                .get_resource(&Subject::from(subject.as_str()))
                .await
                .unwrap();
            r.set_unsafe(
                REPEAT.into(),
                Value::ResourceArray(vec!["https://atomicdata.dev/task/v1/weekly".into()]),
            )
            .unwrap();
            if status.is_none() {
                r.set_unsafe(REPEAT_ON.into(), Value::Date("2026-12-25".into()))
                    .unwrap();
            }
            d.node.save_locally(&mut r).await.unwrap();

            let sunday = at(day(2026, 12, 27) * DAY);
            let monday = at(day(2026, 12, 28) * DAY);
            for clock in [sunday, monday] {
                let list = my_tasks(&d.store, &me, clock).await.unwrap();
                assert_eq!(titles(&list), vec![name]);
                assert_eq!(list[0]["status"], "");
                assert!(set_done(&d.node, &NoPush, &subject, true, clock)
                    .await
                    .unwrap());
                assert!(my_tasks(&d.store, &me, clock).await.unwrap().is_empty());
                // A second check in the same period writes nothing.
                assert!(!set_done(&d.node, &NoPush, &subject, true, clock)
                    .await
                    .unwrap());
            }
            let list = my_tasks(&d.store, &me, at(day(2027, 1, 4) * DAY))
                .await
                .unwrap();
            assert_eq!(list[0]["progress"], "");
            assert_eq!(
                list[0]["due"],
                if status.is_none() {
                    "2027-01-08"
                } else {
                    "2027-01-10"
                }
            );
            let r = d
                .store
                .get_resource(&Subject::from(subject.as_str()))
                .await
                .unwrap();
            assert_eq!(r.get(COMPLETED_AT).unwrap().to_int().unwrap(), monday.now);
            // Out of the way for the next one.
            assert!(
                set_done(&d.node, &NoPush, &subject, true, at(day(2027, 1, 4) * DAY))
                    .await
                    .unwrap()
            );
            let mut r = d
                .store
                .get_resource(&Subject::from(subject.as_str()))
                .await
                .unwrap();
            r.remove_propval(ASSIGNEES).unwrap();
            d.node.save_locally(&mut r).await.unwrap();
        }
    }

    #[tokio::test]
    async fn phone_checks_extend_a_shared_web_goal_and_can_be_undone() {
        let d = Device::new().await;
        let agent = me(&d);
        let subject = task(&d, &d.drive, "Gym", &[&agent], Some(TODO), None).await;
        let key = Subject::from(subject.as_str());
        let mut r = d.store.get_resource(&key).await.unwrap();
        let today = at(day(2026, 12, 23) * DAY);
        r.set_unsafe(
            REPEAT.into(),
            Value::ResourceArray(vec!["https://atomicdata.dev/task/v1/weekly".into()]),
        )
        .unwrap();
        r.push_list_item(
            routines::LOG,
            json!({
                "kind": "plan", "id": "goal", "rule": "weekly",
                "target": 2, "unit": "", "personal": false,
                "at": today.now - DAY,
            }),
        )
        .unwrap();
        r.push_list_item(
            routines::LOG,
            json!({
                "kind": "check", "id": "first", "plan": "goal",
                "agent": "atomic:agent:other", "amount": 1, "at": today.now - DAY,
                "recordedAt": today.now - DAY,
            }),
        )
        .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        let list = my_tasks(&d.store, &agent, today).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["progress"], "1/2");
        assert!(set_done(&d.node, &NoPush, &subject, true, today)
            .await
            .unwrap());
        assert!(my_tasks(&d.store, &agent, today).await.unwrap().is_empty());
        let r = d.store.get_resource(&key).await.unwrap();
        let Value::Json(events) = r.get(routines::LOG).unwrap() else {
            panic!()
        };
        assert_eq!(events[2]["agent"], agent);
        assert_eq!(events[2]["at"].as_f64(), Some(today.now as f64));
        assert_eq!(events[2]["plan"], "goal");
        assert!(set_done(&d.node, &NoPush, &subject, false, today)
            .await
            .unwrap());
        let r = d.store.get_resource(&key).await.unwrap();
        let Value::Json(log) = r.get(routines::LOG).unwrap() else {
            panic!()
        };
        assert_eq!(log[3]["entry"], events[2]["id"]);
        assert_eq!(my_tasks(&d.store, &agent, today).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn personal_skips_and_quantities_are_scoped_by_agent_and_day() {
        let d = Device::new().await;
        let agent = me(&d);
        let other = "atomic:agent:other";
        let subject = task(&d, &d.drive, "Water", &[&agent, other], Some(TODO), None).await;
        let key = Subject::from(subject.as_str());
        let mut r = d.store.get_resource(&key).await.unwrap();
        let today = at(day(2026, 12, 23) * DAY);
        r.set_unsafe(
            REPEAT.into(),
            Value::ResourceArray(vec!["https://atomicdata.dev/task/v1/daily".into()]),
        )
        .unwrap();
        r.push_list_item(
            routines::LOG,
            json!({
                "kind": "plan", "id": "goal", "rule": "daily",
                "target": 1, "unit": "L", "personal": true,
                "at": today.now,
            }),
        )
        .unwrap();
        r.push_list_item(
            routines::LOG,
            json!({
                "kind": "skip", "id": "skipped", "plan": "goal",
                "agent": other, "at": today.now, "recordedAt": today.now,
                "amount": 0,
            }),
        )
        .unwrap();
        r.push_list_item(
            routines::LOG,
            json!({
                "kind": "check", "id": "first", "plan": "goal",
                "agent": agent, "at": today.now, "recordedAt": today.now,
                "amount": 0.25,
            }),
        )
        .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        assert!(my_tasks(&d.store, other, today).await.unwrap().is_empty());
        let list = my_tasks(&d.store, &agent, today).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["progress"], "0.25/1 L");
        assert!(set_done(&d.node, &NoPush, &subject, true, today)
            .await
            .unwrap());
        let r = d.store.get_resource(&key).await.unwrap();
        let Value::Json(log) = r.get(routines::LOG).unwrap() else {
            panic!()
        };
        assert_eq!(log[3]["amount"], 0.75);
        assert!(r.get(COMPLETED_AT).is_err());
        assert_eq!(r.get_subjects(STATUS), vec![TODO.to_string()]);
        assert!(my_tasks(&d.store, &agent, today).await.unwrap().is_empty());
        for actor in [agent.as_str(), other] {
            assert_eq!(
                my_tasks(&d.store, actor, at(today.now + DAY))
                    .await
                    .unwrap()
                    .len(),
                1
            );
        }
    }

    /// A weekly task with this log, not saved yet.
    async fn weekly(d: &Device, events: &[Json]) -> (Subject, Resource) {
        routine(d, "weekly", events).await
    }

    async fn routine(d: &Device, rule: &str, events: &[Json]) -> (Subject, Resource) {
        let subject = task(d, &d.drive, "Gym", &[&me(d)], Some(TODO), None).await;
        let key = Subject::from(subject.as_str());
        let mut r = d.store.get_resource(&key).await.unwrap();
        r.set_unsafe(
            REPEAT.into(),
            Value::ResourceArray(vec![format!("https://atomicdata.dev/task/v1/{rule}").into()]),
        )
        .unwrap();
        for event in events {
            r.push_list_item(routines::LOG, event.clone()).unwrap();
        }
        (key, r)
    }

    fn plan(id: &str, rule: &str, target: i64, personal: bool, at: i64) -> Json {
        json!({
            "kind": "plan", "id": id, "rule": rule, "target": target,
            "unit": "", "personal": personal, "at": at,
        })
    }

    fn check(id: &str, plan: &str, agent: &str, at: i64) -> Json {
        json!({
            "kind": "check", "id": id, "plan": plan, "agent": agent,
            "amount": 1, "at": at, "recordedAt": at,
        })
    }

    async fn log(d: &Device, key: &Subject) -> Vec<Json> {
        let r = d.store.get_resource(key).await.unwrap();
        let Value::Json(Json::Array(log)) = r.get(routines::LOG).unwrap() else {
            panic!()
        };
        log.clone()
    }

    #[tokio::test]
    async fn unchecking_reopens_the_task() {
        let today = at(day(2026, 12, 23) * DAY);
        let other = "atomic:agent:other";
        // Two people checked before their devices synced; two visits of two;
        // and a personal goal, where only the agent's own checks are undone.
        for (target, personal, undone) in [
            (1, false, vec!["third", "second", "first"]),
            (2, false, vec!["third", "second"]),
            (1, true, vec!["third", "first"]),
        ] {
            let d = Device::new().await;
            let agent = me(&d);
            let (key, mut r) = weekly(
                &d,
                &[
                    plan("goal", "weekly", target, personal, today.now - DAY),
                    check("first", "goal", &agent, today.now - 3),
                    check("second", "goal", other, today.now - 2),
                    check("third", "goal", &agent, today.now - 1),
                ],
            )
            .await;
            d.node.save_locally(&mut r).await.unwrap();
            assert!(my_tasks(&d.store, &agent, today).await.unwrap().is_empty());
            assert!(set_done(&d.node, &NoPush, key.as_str(), false, today)
                .await
                .unwrap());
            assert_eq!(my_tasks(&d.store, &agent, today).await.unwrap().len(), 1);
            let entries: Vec<_> = log(&d, &key).await[4..]
                .iter()
                .map(|e| e["entry"].as_str().unwrap().to_owned())
                .collect();
            assert_eq!(entries, undone);
        }
    }

    /// An older client changed Repeat without the log: the web shows the task
    /// as open, whatever `completed-at` says.
    #[tokio::test]
    async fn a_plan_for_another_interval_leaves_the_task_open() {
        let today = at(day(2026, 12, 23) * DAY);
        for last in [
            plan("monthly", "monthly", 1, false, today.now - 1),
            json!({"kind": "stop", "id": "stopped", "at": today.now - 1}),
        ] {
            let d = Device::new().await;
            let agent = me(&d);
            let (key, mut r) = weekly(
                &d,
                &[
                    plan("initial-weekly", "weekly", 1, false, today.now - 3),
                    check("legacy", "initial-weekly", "", today.now - 2),
                    last,
                ],
            )
            .await;
            r.set_unsafe(STATUS.into(), Value::ResourceArray(vec![DONE.into()]))
                .unwrap();
            r.set_unsafe(COMPLETED_AT.into(), Value::Timestamp(today.now))
                .unwrap();
            d.node.save_locally(&mut r).await.unwrap();
            assert_eq!(my_tasks(&d.store, &agent, today).await.unwrap().len(), 1);
            assert!(set_done(&d.node, &NoPush, key.as_str(), true, today)
                .await
                .unwrap());
            assert!(my_tasks(&d.store, &agent, today).await.unwrap().is_empty());
            let log = log(&d, &key).await;
            assert_eq!(log.len(), 5);
            assert_eq!(log[3]["kind"], "plan");
            assert_eq!(log[3]["rule"], "weekly");
            assert_ne!(log[3]["id"], "initial-weekly");
            assert_eq!(log[4]["agent"], agent);
            assert_eq!(log[4]["plan"], log[3]["id"]);
        }
    }

    #[tokio::test]
    async fn malformed_and_repeated_events_do_not_count() {
        let today = at(day(2026, 12, 23) * DAY);
        let d = Device::new().await;
        let agent = me(&d);
        let first = check("first", "goal", &agent, today.now - 1);
        let mut fraction = plan("fraction", "weekly", 1, false, today.now);
        fraction["target"] = json!(0.5);
        let mut unrecorded = check("unrecorded", "goal", &agent, today.now - 1);
        unrecorded.as_object_mut().unwrap().remove("recordedAt");
        let (key, mut r) = weekly(
            &d,
            &[
                plan("goal", "weekly", 2, false, today.now - DAY),
                first.clone(),
                first,
                unrecorded,
                fraction,
                plan("hourly", "hourly", 1, false, today.now),
                json!({"kind": "stop", "id": "", "at": today.now}),
            ],
        )
        .await;
        r.set_unsafe(STATUS.into(), Value::ResourceArray(vec![DONE.into()]))
            .unwrap();
        r.set_unsafe(COMPLETED_AT.into(), Value::Timestamp(today.now))
            .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        assert_eq!(my_tasks(&d.store, &agent, today).await.unwrap().len(), 1);
        assert!(set_done(&d.node, &NoPush, key.as_str(), true, today)
            .await
            .unwrap());
        assert_eq!(log(&d, &key).await[7]["plan"], "goal");
        assert!(my_tasks(&d.store, &agent, today).await.unwrap().is_empty());
    }

    async fn completed_at(d: &Device, key: &Subject) -> Option<i64> {
        let r = d.store.get_resource(key).await.unwrap();
        r.get(COMPLETED_AT).ok().map(|v| v.to_int().unwrap())
    }

    #[tokio::test]
    async fn a_late_check_counts_for_the_day_of_the_tap() {
        let today = at(day(2026, 12, 23) * DAY + DAY / 2);
        let yesterday = today.now - DAY;
        // With and without a log: a new routine has none yet.
        for events in [
            vec![plan("goal", "daily", 1, false, today.now - 3 * DAY)],
            vec![],
        ] {
            let d = Device::new().await;
            let agent = me(&d);
            let (key, mut r) = routine(&d, "daily", &events).await;
            d.node.save_locally(&mut r).await.unwrap();
            let check = |id, tap| check_off(&d.node, &NoPush, key.as_str(), id, tap, today);

            assert!(check("late", yesterday).await.unwrap());
            assert_eq!(my_tasks(&d.store, &agent, today).await.unwrap().len(), 1);
            assert!(my_tasks(&d.store, &agent, at(yesterday))
                .await
                .unwrap()
                .is_empty());
            let events = log(&d, &key).await;
            let event = events.last().unwrap();
            assert_eq!(event["id"], "late");
            assert_eq!(event["agent"], agent);
            assert_eq!(event["at"].as_f64(), Some(yesterday as f64));
            assert_eq!(event["recordedAt"].as_f64(), Some(today.now as f64));
            assert_eq!(completed_at(&d, &key).await, None);

            // The same tap again, also for a day that is still open: nothing.
            assert!(!check("late", yesterday).await.unwrap());
            assert!(!check("late", today.now).await.unwrap());
            assert_eq!(log(&d, &key).await.len(), events.len());

            // A clock that runs ahead does not check off tomorrow.
            assert!(check("ahead", today.now + DAY).await.unwrap());
            assert_eq!(completed_at(&d, &key).await, Some(today.now));
            assert_eq!(
                my_tasks(&d.store, &agent, at(today.now + DAY))
                    .await
                    .unwrap()
                    .len(),
                1
            );
        }
    }

    #[tokio::test]
    async fn an_older_check_leaves_the_newer_period_done() {
        let d = Device::new().await;
        let agent = me(&d);
        let today = at(day(2026, 12, 23) * DAY + DAY / 2);
        let goal = plan("goal", "daily", 1, false, today.now - DAY);
        let (key, mut r) = routine(&d, "daily", &[goal]).await;
        d.node.save_locally(&mut r).await.unwrap();
        let check = |id, tap| check_off(&d.node, &NoPush, key.as_str(), id, tap, today);
        assert!(check("today", today.now - 5).await.unwrap());
        assert!(check("yesterday", today.now - DAY).await.unwrap());
        assert_eq!(completed_at(&d, &key).await, Some(today.now - 5));
        let r = d.store.get_resource(&key).await.unwrap();
        assert_eq!(r.get_subjects(STATUS), vec![DONE]);
        assert!(my_tasks(&d.store, &agent, today).await.unwrap().is_empty());
        // Before the schedule started: refused, as on the web.
        assert!(!check("before", today.now - 2 * DAY).await.unwrap());
        assert_eq!(log(&d, &key).await.len(), 3);
    }

    #[tokio::test]
    async fn two_late_checks_reach_a_goal_of_two() {
        let d = Device::new().await;
        let agent = me(&d);
        let today = at(day(2026, 12, 23) * DAY);
        let goal = plan("goal", "weekly", 2, false, today.now - DAY);
        let (key, mut r) = weekly(&d, &[goal]).await;
        d.node.save_locally(&mut r).await.unwrap();
        for (id, left) in [("one", 1), ("one", 1), ("two", 0)] {
            check_off(&d.node, &NoPush, key.as_str(), id, today.now - 9, today)
                .await
                .unwrap();
            let list = my_tasks(&d.store, &agent, today).await.unwrap();
            assert_eq!(list.len(), left);
            if left > 0 {
                assert_eq!(list[0]["progress"], "1/2");
            }
        }
        assert_eq!(completed_at(&d, &key).await, Some(today.now - 9));
    }

    #[tokio::test]
    async fn a_late_check_of_an_ordinary_task_keeps_the_time_of_the_tap() {
        let d = Device::new().await;
        let me = me(&d);
        let row = task(&d, &d.drive, "Row", &[&me], Some(TODO), None).await;
        let theirs = task(&d, &d.drive, "Theirs", &["did:ad:agent:other"], None, None).await;
        let gone = task(&d, &d.drive, "Gone", &[&me], None, None).await;
        d.store
            .get_resource(&Subject::from(gone.as_str()))
            .await
            .unwrap()
            .destroy(&d.store)
            .await
            .unwrap();
        let now = at(9_000);
        for (subject, tap, written) in [
            (row.as_str(), 5_000, true),
            (row.as_str(), 6_000, false),
            (theirs.as_str(), 5_000, false),
            (gone.as_str(), 5_000, false),
            ("https://example.com/never-seen", 5_000, false),
        ] {
            let wrote = check_off(&d.node, &NoPush, subject, "tap", tap, now)
                .await
                .unwrap();
            assert_eq!(wrote, written, "{subject}");
        }
        let key = Subject::from(row.as_str());
        assert_eq!(completed_at(&d, &key).await, Some(5_000));
        let r = d.store.get_resource(&key).await.unwrap();
        assert_eq!(r.get_subjects(STATUS), vec![DONE]);
        assert_eq!(
            completed_at(&d, &Subject::from(theirs.as_str())).await,
            None
        );
    }

    fn titles(list: &[Json]) -> Vec<&str> {
        list.iter().map(|t| t["title"].as_str().unwrap()).collect()
    }

    #[test]
    fn both_spellings_of_an_agent_are_asked() {
        let s = agent_spellings("did:ad:agent:abc");
        assert_eq!(s, vec!["did:ad:agent:abc", "atomic:agent:abc"]);
        assert_eq!(
            agent_spellings("https://x.test/a"),
            vec!["https://x.test/a"]
        );
    }

    #[test]
    fn a_message_without_a_name_gets_the_start_of_its_text() {
        assert_eq!(text_snippet("  **Fix** the\n `door` ", 80), "Fix the door");
        assert_eq!(text_snippet("abcdefghij", 5), "abcd…");
    }

    #[tokio::test]
    async fn open_tasks_of_the_agent_are_listed_by_due_date_then_age() {
        let d = Device::new().await;
        let me = me(&d);
        let other = "did:ad:agent:someoneelse";
        let table = d
            .store
            .create_resource(urls::TABLE, &d.drive, "Sprint", None)
            .await
            .unwrap();
        let undated = task(&d, &table, "Undated", &[&me], Some(TODO), None).await;
        task(&d, &table, "Later", &[&me], Some(DOING), Some("2030-01-02")).await;
        task(
            &d,
            &d.drive,
            "Soon",
            &[other, &me],
            None,
            Some("2020-05-01"),
        )
        .await;
        // Not mine, and done ones: left out.
        task(&d, &table, "Theirs", &[other], Some(TODO), None).await;
        task(&d, &table, "Finished", &[&me], Some(DONE), None).await;

        let list = my_tasks(&d.store, &me, at(0)).await.unwrap();
        assert_eq!(titles(&list), vec!["Soon", "Later", "Undated"], "{list:?}");
        let undated_row = &list[2];
        assert_eq!(undated_row["subject"], undated);
        assert_eq!(undated_row["status"], TODO);
        assert_eq!(undated_row["due"], "");
        assert_eq!(undated_row["open"], undated);
        assert_eq!(undated_row["drive"], d.drive);
        assert_eq!(undated_row["parent_name"], "Sprint");
        assert_eq!(list[1]["status"], DOING);
        assert_eq!(list[1]["due"], "2030-01-02");
        // Straight in the drive: the drive names where it is.
        assert_eq!(list[0]["parent_name"], "");
        assert_eq!(list[0]["status"], "");
    }

    #[tokio::test]
    async fn the_other_spelling_of_the_agent_is_found_too() {
        let d = Device::new().await;
        let me = me(&d);
        let other_spelling = if me.starts_with("did:ad:") {
            canonicalize_scheme(&me)
        } else {
            to_legacy_scheme(&me)
        };
        assert_ne!(other_spelling, me);
        task(&d, &d.drive, "Spelled", &[&other_spelling], None, None).await;
        let list = my_tasks(&d.store, &me, at(0)).await.unwrap();
        assert_eq!(titles(&list), vec!["Spelled"]);
    }

    #[tokio::test]
    async fn an_assigned_message_shows_its_text_and_opens_what_it_is_about() {
        let d = Device::new().await;
        let me = me(&d);
        let doc = d
            .store
            .create_resource(urls::DOCUMENT_V2, &d.drive, "Plan", None)
            .await
            .unwrap();
        // A message has no name: its text says what it is.
        d.store
            .create_resource(
                urls::MESSAGE,
                &doc,
                "",
                Some(vec![
                    (
                        urls::DESCRIPTION,
                        Value::Markdown("Please **check** the numbers".into()),
                    ),
                    (ASSIGNEES, Value::ResourceArray(vec![me.as_str().into()])),
                ]),
            )
            .await
            .unwrap();

        let list = my_tasks(&d.store, &me, at(0)).await.unwrap();
        assert_eq!(titles(&list), vec!["Please check the numbers"]);
        assert_eq!(list[0]["open"], doc);
        assert_eq!(list[0]["parent_name"], "Plan");
    }

    #[tokio::test]
    async fn marking_done_sets_the_status_and_stamps_completed_at_once() {
        let d = Device::new().await;
        let me = me(&d);
        let with_status = task(&d, &d.drive, "Row", &[&me], Some(DOING), None).await;
        let without = task(&d, &d.drive, "Doc", &[&me], None, None).await;

        assert!(set_done(&d.node, &NoPush, &with_status, true, at(5_000))
            .await
            .unwrap());
        assert!(set_done(&d.node, &NoPush, &without, true, at(6_000))
            .await
            .unwrap());
        let read = |s: String| {
            let store = d.store.clone();
            async move {
                store
                    .get_resource(&Subject::from(s.as_str()))
                    .await
                    .unwrap()
            }
        };
        let row = read(with_status.clone()).await;
        assert_eq!(row.get_subjects(STATUS), vec![DONE]);
        assert_eq!(row.get(COMPLETED_AT).unwrap().to_int().unwrap(), 5_000);
        let doc = read(without.clone()).await;
        assert!(doc.get(STATUS).is_err());
        assert_eq!(doc.get(COMPLETED_AT).unwrap().to_int().unwrap(), 6_000);
        assert!(my_tasks(&d.store, &me, at(0)).await.unwrap().is_empty());

        // Again: nothing to write, the first stamp stays.
        assert!(!set_done(&d.node, &NoPush, &with_status, true, at(9_000))
            .await
            .unwrap());

        // Reopened: Todo, and the stamp is gone.
        assert!(set_done(&d.node, &NoPush, &with_status, false, at(10_000))
            .await
            .unwrap());
        let row = read(with_status.clone()).await;
        assert_eq!(row.get_subjects(STATUS), vec![TODO]);
        assert!(row.get(COMPLETED_AT).is_err());
        assert_eq!(
            titles(&my_tasks(&d.store, &me, at(0)).await.unwrap()),
            vec!["Row"]
        );
    }

    #[tokio::test]
    async fn a_status_decides_over_a_stale_completed_at() {
        let d = Device::new().await;
        let me = me(&d);
        let s = task(&d, &d.drive, "Reopened", &[&me], Some(TODO), None).await;
        let mut r = d
            .store
            .get_resource(&Subject::from(s.as_str()))
            .await
            .unwrap();
        r.set_unsafe(COMPLETED_AT.into(), Value::Timestamp(1))
            .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        assert_eq!(
            titles(&my_tasks(&d.store, &me, at(0)).await.unwrap()),
            vec!["Reopened"]
        );
    }

    /// A table with a task workflow maps its own select column (here
    /// "stage") to Todo, Doing and Done, for display. The web's `setDone`
    /// moves the row to the mapped Done option and stamps `completed-at`, as
    /// for any resource, so this side sees it as done without knowing the
    /// mapping; reopened, it is open again.
    #[tokio::test]
    async fn a_row_completed_on_the_web_in_a_mapped_table_is_done_here() {
        let d = Device::new().await;
        let me = me(&d);
        let stage = "https://example.com/stage";
        let table = d
            .store
            .create_resource(urls::TABLE, &d.drive, "Releases", None)
            .await
            .unwrap();
        let row = task(&d, &table, "Ship it", &[&me], None, None).await;
        let mut r = d
            .store
            .get_resource(&Subject::from(row.as_str()))
            .await
            .unwrap();
        // What the web writes on Done: the mapped column and the stamp.
        r.set_unsafe(
            stage.into(),
            Value::ResourceArray(vec!["https://example.com/shipped".into()]),
        )
        .unwrap();
        r.set_unsafe(COMPLETED_AT.into(), Value::Timestamp(5_000))
            .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        assert!(my_tasks(&d.store, &me, at(0)).await.unwrap().is_empty());

        // Reopened on the web: back to the mapped Todo, the stamp removed.
        r.set_unsafe(
            stage.into(),
            Value::ResourceArray(vec!["https://example.com/queued".into()]),
        )
        .unwrap();
        r.remove_propval(COMPLETED_AT).unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        assert_eq!(
            titles(&my_tasks(&d.store, &me, at(0)).await.unwrap()),
            vec!["Ship it"]
        );
    }
}
