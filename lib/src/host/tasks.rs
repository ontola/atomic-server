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
//!
//! The task timer (`src/helpers/tasks/taskTimer.ts`) is here too: intervals in
//! the private Task time table, of which at most one is open. The web creates
//! that table on the first Play; until then there is nothing to start here.

mod add;
mod list;
mod routines;

pub use add::{
    add_task, add_to_drive, refine_task, schedule_values, Added, NewTable, NewTask, Refinement,
};
pub use list::{is_task, list_tasks, mark_done};

use super::{
    create::{child_builder, create_and_push},
    lists::agent_name,
    profiles::AgentProfiles,
    rows::{name_of, row_resource, with_icon, DriveCache},
    LocalWritePusher,
};
use crate::{
    agents::ForAgent,
    aggregate::{civil_from_days, days_from_civil, days_from_iso_date},
    datatype::DataType,
    errors::AtomicResult,
    identifiers::{canonicalize_scheme, to_legacy_scheme},
    runtime::AtomicNode,
    storelike::Query,
    urls,
    utils::random_string,
    verbs::LocalStore,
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

/// On a table: the select property that holds its rows' workflow state, and
/// the options of it that mean Todo, Doing and Done (`taskWorkflowOf`).
pub const STATUS_PROPERTY: &str = "https://atomicdata.dev/task/v1/status-property";
pub const TODO_STATUS: &str = "https://atomicdata.dev/task/v1/todo-status";
pub const DOING_STATUS: &str = "https://atomicdata.dev/task/v1/doing-status";
pub const DONE_STATUS: &str = "https://atomicdata.dev/task/v1/done-status";

/// The fields of an interval in the Task time table (`workSchema`).
pub const WORK_START: &str = "https://atomicdata.dev/work/v1/start";
pub const WORK_END: &str = "https://atomicdata.dev/work/v1/end";
pub const WORK_PROJECT: &str = "https://atomicdata.dev/work/v1/project";

/// How the `localId` of the Task time table starts: the timer's installation
/// names it, so renaming the table keeps it.
pub(super) const TIME_TABLE_LOCAL_ID: &str = "installation:atomic.task-time.v1:";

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

/// The next deadline of a task that repeats an interval after the last time it
/// was done on `day` (`dueAfter`), clamped to the end of a shorter month.
fn due_after(repeat: Frequency, day: i64) -> i64 {
    match repeat {
        Frequency::Daily => day + 1,
        Frequency::Weekly => day + 7,
        Frequency::Months(n) => {
            let (year, month, day) = civil_from_days(day);
            let month = i64::from(month) - 1 + n;
            let first = |month: i64| days_from_civil(year + month / 12, month % 12 + 1, 1);
            (first(month) + i64::from(day) - 1).min(first(month + 1) - 1)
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

/// Whether there is nothing left to do on a task now: it is done, or the goal
/// of a repeating one (`progress`) is met or skipped for this period.
fn is_closed(resource: &Resource, progress: Option<&routines::Progress>, clock: Clock) -> bool {
    progress.map_or_else(|| is_done(resource, clock), |p| p.hidden())
}

/// Where a task stands for `agent` now.
struct Standing {
    progress: Option<routines::Progress>,
    /// Nothing is left to do on it: see [`is_closed`] and [`tick_counts`].
    closed: bool,
    /// The task it is a subtask of.
    parent: Option<Resource>,
    /// The open subtask of a finished task is no work.
    parent_closed: bool,
}

impl Standing {
    async fn of(store: &Db, resource: &Resource, agent: &str, clock: Clock) -> Self {
        let progress = routines::progress(resource, agent, clock);
        let parent = parent_task(store, resource).await;
        let closed = is_closed(resource, progress.as_ref(), clock)
            && tick_counts(resource, parent.as_ref(), agent, clock);
        let parent_closed = parent
            .as_ref()
            .is_some_and(|p| is_closed(p, routines::progress(p, agent, clock).as_ref(), clock));
        Self {
            progress,
            closed,
            parent,
            parent_closed,
        }
    }
}

/// Whether a row with these class columns is a task (`isTaskRow`).
async fn is_task_row(store: &Db, resource: &Resource) -> bool {
    let tagged = resource
        .get_subjects(STATUS)
        .iter()
        .any(|s| [TODO, DOING, BLOCKED, DONE].contains(&s.as_str()));
    if tagged {
        return true;
    }
    let class = super::rows::first_class(resource);
    let Some(class) = row_resource(store, &Subject::from(class.as_str())).await else {
        return false;
    };
    [urls::REQUIRES, urls::RECOMMENDS]
        .iter()
        .flat_map(|p| class.get_subjects(p))
        .any(|column| column == STATUS || column == REPEAT)
}

/// Whether `child`, a child of the task row `parent`, has its class: its
/// comments' tasks, chat logs and files do not (`isSubtask`).
fn shares_class(child: &Resource, parent: &Resource) -> bool {
    let row = super::rows::first_class(parent);
    !row.is_empty() && child.get_subjects(urls::IS_A).iter().any(|c| same(c, &row))
}

/// The task `resource` is a subtask of (`parentTask`). `None` for any other
/// task, and when the parent is not on this device: it then stands on its own.
async fn parent_task(store: &Db, resource: &Resource) -> Option<Resource> {
    let parent = text(resource, urls::PARENT);
    if parent.is_empty() {
        return None;
    }
    let parent = row_resource(store, &Subject::from(parent.as_str())).await?;
    (shares_class(resource, &parent) && is_task_row(store, &parent).await).then_some(parent)
}

/// Whether the tick on a subtask counts now: under a repeating parent only when
/// it was made in the parent's current round (`subtaskIsDone`). A subtask that
/// repeats itself follows its own schedule.
fn tick_counts(resource: &Resource, parent: Option<&Resource>, agent: &str, clock: Clock) -> bool {
    let Some(parent) = parent.filter(|_| frequency(resource).is_none()) else {
        return true;
    };
    frequency(parent).is_none()
        || time(resource, COMPLETED_AT)
            .is_some_and(|at| routines::ticked_this_round(parent, at, agent, clock))
}

/// The most subtasks a row of [`my_tasks`] carries.
const SUBTASKS_LIMIT: usize = 50;

/// The subtasks of `task` in the web's order (`useSubtasks`), as
/// `{subject, title, done}`.
async fn subtasks(
    store: &Db,
    task: &Resource,
    agent: &str,
    clock: Clock,
) -> AtomicResult<Vec<Json>> {
    if !is_task_row(store, task).await {
        return Ok(Vec::new());
    }
    let mut query = Query::new_prop_val(urls::PARENT, task.get_subject().as_str());
    query.include_nested = false;
    query.exclude_trashed = true;
    let mut found: Vec<(f64, Json)> = Vec::new();
    for subject in store.query(&query).await?.subjects {
        let Some(child) = row_resource(store, &subject).await else {
            continue;
        };
        if !shares_class(&child, task) {
            continue;
        }
        let progress = routines::progress(&child, agent, clock);
        let done = progress
            .as_ref()
            .map_or_else(|| is_done(&child, clock), |p| p.done())
            && tick_counts(&child, Some(task), agent, clock);
        // One without either stays where a new one goes.
        let key = child
            .get(urls::SORT_ORDER)
            .ok()
            .and_then(|v| v.to_string().parse().ok())
            .or_else(|| time(&child, urls::CREATED_AT).map(|at| at as f64))
            .unwrap_or(f64::MAX);
        found.push((
            key,
            json!({"subject": subject.to_string(), "title": name_of(&child), "done": done}),
        ));
    }
    found.sort_by(|a, b| a.0.total_cmp(&b.0));
    found.truncate(SUBTASKS_LIMIT);
    Ok(found.into_iter().map(|(_, row)| row).collect())
}

/// Adds a subtask named `title` at the end of the task `parent` and returns its
/// subject (`addSubtask`): the class of the row and a name, none of the table's
/// defaults. Refused for a subtask, for a goal each person meets on their own,
/// and for anything that is not a task row.
pub async fn add_subtask(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    parent: &str,
    title: &str,
    clock: Clock,
) -> AtomicResult<String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("A subtask needs a name".into());
    }
    let store = node.db();
    let task = held(store, parent)
        .await?
        .ok_or("This task is not on this device.")?;
    if !is_task_row(store, &task).await
        || routines::personal(&task, clock)
        || parent_task(store, &task).await.is_some()
    {
        return Err("This task can't have subtasks.".into());
    }
    let mut builder = child_builder(parent, &super::rows::first_class(&task));
    builder.set(urls::NAME.into(), Value::String(title.into()));
    builder.set(urls::CREATED_AT.into(), Value::Timestamp(clock.now));
    create_and_push(node, pusher, &store.get_default_agent()?, builder).await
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
    let today = (clock.local_day)(clock.now);
    stamp.to_int().is_ok_and(|at| {
        let day = (clock.local_day)(at);
        if routines::from_last(resource) {
            today < due_after(repeat, day)
        } else {
            period_end(repeat, day) == period_end(repeat, today)
        }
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

/// When a task is due now, `YYYY-MM-DD` ("" without a date): for a repeating
/// one the deadline of this period.
fn due_of(resource: &Resource, progress: Option<&routines::Progress>, clock: Clock) -> String {
    let Some(repeat) = frequency(resource) else {
        return due_key(resource);
    };
    let anchor = resource.get(REPEAT_ON).ok().map(ToString::to_string);
    calendar_date(
        progress.and_then(|p| p.due()).unwrap_or_else(|| {
            routine_due(repeat, (clock.local_day)(clock.now), anchor.as_deref())
        }),
    )
}

/// A one-line title for something assigned that has no name, such as a
/// message: the start of its text without Markdown marks, a mention as
/// `@Name` (`textSnippet`).
pub(super) fn text_snippet(text: &str, max: usize) -> String {
    let stripped: String = crate::notify::plain_text(text)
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

pub(super) fn text(resource: &Resource, property: &str) -> String {
    resource
        .get(property)
        .map(|v| v.to_string())
        .unwrap_or_default()
}

/// What a task is called and what opening it shows (`useTaskLink`).
struct TaskLink {
    title: String,
    /// The task itself, or what it is about. The task bar above it still
    /// belongs to the task.
    open: String,
}

/// The [`TaskLink`] of `task`. Anything can be assigned, and not all of it has
/// a name: a message shows its text, the task of a comment the comment's, the
/// task of a checklist item the item's.
async fn task_link(store: &Db, task: &Resource, subject: &str) -> TaskLink {
    let about = text(task, urls::ABOUT);
    let parent = text(task, urls::PARENT);
    let or = |a: &str, b: &str| if a.is_empty() { b } else { a }.to_string();
    // Only what is on this device: a list never waits on the network.
    let target = about.split('#').next().unwrap_or_default();
    let held = !target.is_empty() && store.has_stored_resource(&Subject::from(target));

    let is_comment = about.contains('#');
    let comment = match is_comment && held {
        true => crate::notify::comment_of(store, task).await,
        false => None,
    };
    let item = match !is_comment && held {
        true => crate::notify::doc_item_of(store, task, subject).await,
        false => None,
    };
    let named = |s: &str, fallback: &str| or(&text_snippet(s, 80), fallback);
    let own = name_of(task);
    // An item is called what its line says, also when its task has a name.
    let line = item.as_ref().map(|i| text_snippet(&i.text, 80));
    let title = if let Some(line) = line.filter(|l| !l.is_empty()) {
        line
    } else if !own.is_empty() {
        own
    } else if is_comment {
        named(comment.as_ref().map_or("", |c| c.text.as_str()), "Comment")
    } else if item.is_some() {
        "Checklist item".to_string()
    } else {
        text_snippet(&text(task, urls::DESCRIPTION), 80)
    };
    let open = if is_comment {
        comment.map(|c| c.about).unwrap_or_default()
    } else if item.is_some() {
        about
    } else if task.has_class(urls::MESSAGE) || super::onboarding::step_of(task).is_some() {
        or(&about, &parent)
    } else if task.get_subjects(STATUS).is_empty() {
        String::new()
    } else {
        about
    };
    TaskLink {
        title,
        open: or(&open, subject),
    }
}

/// The subjects of every resource on this device whose assignees name
/// `agent`, in every drive: one indexed property/value lookup per spelling,
/// as the web asks its local database. Trashed ones are left out. Done ones are
/// among them and the order says nothing, so any limit could hide an open task.
pub(super) async fn assigned_subjects(store: &Db, agent: &str) -> AtomicResult<Vec<String>> {
    let mut found: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for value in agent_spellings(agent) {
        let mut query = Query::new_prop_val(ASSIGNEES, &value);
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
/// due on its chosen day, at period end or an interval after the last time, and
/// has no status until checked. Each is
/// `{subject, title, class_name, class_url, status, due, progress, repeat,
/// created_at, open, drive, drive_name, parent_name, subtasks, onboarding,
/// emoji?, icon_file?, image_url?}`:
/// `status` the tag's subject ("" without one), `due` `YYYY-MM-DD` ("" without
/// one), `progress` how far a routine of several check-ins is (`1/2`, else ""),
/// `repeat` whether it repeats, so that its due date cannot be moved,
/// `open` what a tap shows (the commented resource or the chat of a comment,
/// the document of a checklist item; see [`task_link`]), `parent_name` the name
/// of its parent when that is not the drive (the table of a row, the task of a
/// subtask), `subtasks` its own as `{subject, title, done}`, at most 50 (empty
/// without any), `onboarding`
/// the step a practice task is about (null for any other task; see
/// [`super::onboarding`]). Done ones are left out, as on the web.
pub async fn my_tasks(store: &Db, agent: &str, clock: Clock) -> AtomicResult<Vec<Json>> {
    let mut drives = DriveCache::default();
    let mut names: HashMap<String, String> = HashMap::new();
    let mut tasks: Vec<(String, i64, Json)> = Vec::new();
    for subject in assigned_subjects(store, agent).await? {
        let Some(resource) = row_resource(store, &Subject::from(subject.as_str())).await else {
            continue;
        };
        // The index can lag a change that unassigned it.
        if !is_assigned_to(&resource, agent) {
            continue;
        }
        let standing = Standing::of(store, &resource, agent, clock).await;
        if standing.closed || standing.parent_closed {
            continue;
        }
        let progress = standing.progress;
        let link = task_link(store, &resource, &subject).await;
        let parent = text(&resource, urls::PARENT);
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
        let due = due_of(&resource, progress.as_ref(), clock);
        let subtasks = subtasks(store, &resource, agent, clock).await?;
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
                "title": link.title,
                "class_name": super::rows::class_name_of(store, &resource).await,
                "class_url": super::rows::first_class(&resource),
                "status": status,
                "due": due,
                "progress": progress.map(|p| p.label()).unwrap_or_default(),
                "repeat": repeat.is_some(),
                "created_at": created_at,
                "open": link.open,
                "drive": drive,
                "drive_name": drive_name,
                "parent_name": parent_name,
                "subtasks": subtasks,
                "onboarding": super::onboarding::step_of(&resource),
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
    let mut tasks: Vec<Json> = tasks.into_iter().map(|t| t.2).collect();
    order_practice_tasks(&mut tasks);
    Ok(tasks)
}

/// Whether `resource`, of `class`, is a task to a list (`ResourceGlyph` and
/// `isTaskRow` on the web), a wider question than [`is_task_row`]: its class is `task` or has the shared status or
/// repeat column, or it has a task status itself. Being assigned alone does not
/// turn a document or a message into one. A drive's own class can be missing on
/// this device; then what the row holds decides.
fn shows_as_task(resource: &Resource, class: Option<&Resource>) -> bool {
    let has_status = || {
        let statuses = resource.get_subjects(STATUS);
        statuses
            .iter()
            .any(|s| [TODO, DOING, BLOCKED, DONE].contains(&s.as_str()))
    };
    has_status()
        || match class {
            Some(class) => class_has_tasks(class),
            None => {
                Subject::from(super::rows::first_class(resource).as_str()).is_did()
                    && [REPEAT, DUE_DATE, COMPLETED_AT]
                        .iter()
                        .any(|p| resource.get(p).is_ok())
            }
        }
}

/// Whether the resources of `class` are tasks, see [`shows_as_task`].
fn class_has_tasks(class: &Resource) -> bool {
    text(class, urls::SHORTNAME) == "task"
        || [urls::REQUIRES, urls::RECOMMENDS]
            .iter()
            .flat_map(|p| class.get_subjects(p))
            .any(|p| p == STATUS || p == REPEAT)
}

/// Adds what a list shows of its tasks to `rows` ([`super::lists`]): `task`
/// `{done, due, progress, assignees}` on each row that is one ([`shows_as_task`]),
/// with `due` "" once there is nothing left to do now and `assignees` the names
/// this device knows. Those rows, and rows whose class has no name here, also
/// get the `parent_name` of the table or folder they are in ("" straight in the
/// drive). Read from the stored propvals now, never from an index, so a task
/// checked a moment ago is done.
pub async fn add_task_details(
    store: &Db,
    profiles: &AgentProfiles,
    rows: &mut [Json],
    clock: Clock,
) {
    let me = store
        .get_default_agent()
        .map(|a| a.subject.to_string())
        .unwrap_or_default();
    let mut drives = DriveCache::default();
    let mut others: HashMap<String, Option<Resource>> = HashMap::new();
    let mut people: HashMap<String, Option<String>> = HashMap::new();
    let read = |s: &str| store.get_resource_shallow(&Subject::from(s)).ok();
    for row in rows {
        let Some(resource) = row["subject"].as_str().and_then(read) else {
            continue;
        };
        let class = super::rows::first_class(&resource);
        let class = others
            .entry(class.clone())
            .or_insert_with(|| read(&class))
            .as_ref();
        let is_task = shows_as_task(&resource, class);
        if !is_task && class.is_some_and(|c| !name_of(c).is_empty()) {
            continue;
        }
        let parent = text(&resource, urls::PARENT);
        let straight_in_drive = same(&parent, &drives.of(store, &resource));
        row["parent_name"] = match others
            .entry(parent.clone())
            .or_insert_with(|| read(&parent))
        {
            Some(parent) if !straight_in_drive => json!(name_of(parent)),
            _ => json!(""),
        };
        if !is_task {
            continue;
        }
        let progress = routines::progress(&resource, &me, clock);
        let mut assignees = Vec::new();
        for agent in resource.get_subjects(ASSIGNEES) {
            if !people.contains_key(&agent) {
                let name = agent_name(store, profiles, &agent).await;
                people.insert(agent.clone(), name);
            }
            assignees.extend(people[&agent].clone());
        }
        let mut closed = is_closed(&resource, progress.as_ref(), clock);
        if closed {
            let parent = parent_task(store, &resource).await;
            closed = tick_counts(&resource, parent.as_ref(), &me, clock);
        }
        row["task"] = json!({
            "done": progress.as_ref().map_or(closed, |p| p.done()),
            "due": if closed { String::new() } else { due_of(&resource, progress.as_ref(), clock) },
            "progress": progress.map(|p| p.label()).unwrap_or_default(),
            "assignees": assignees,
        });
    }
}

/// `orderPracticeTasks`: older boards started with two demos (the timer and
/// checking off). They go last among the undated practice tasks, in the places
/// those have; every other task stays where it is.
fn order_practice_tasks(tasks: &mut [Json]) {
    let slots: Vec<usize> = (0..tasks.len())
        .filter(|i| tasks[*i]["due"] == "" && tasks[*i]["onboarding"].is_string())
        .collect();
    let mut practice: Vec<Json> = slots.iter().map(|i| tasks[*i].clone()).collect();
    practice.sort_by_key(|t| matches!(t["onboarding"].as_str(), Some("timer" | "finish")));
    for (slot, task) in slots.into_iter().zip(practice) {
        tasks[slot] = task;
    }
}

/// Marks `subject` done or open again and saves it (`setDone`). A resource
/// with a task status gets Done, or Todo when reopened; `completed-at` is
/// stamped (once, or once per period of a repeating task) when done and cleared
/// when reopened. One without a status is done by `completed-at` alone. A row
/// of a table with a task workflow also moves to its Done option, or from there
/// back to Todo. Marking the timed task done pauses its timer. Returns whether
/// the task was changed.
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
        skip: false,
    };
    write_done(node, pusher, resource, done, check, clock).await
}

/// Marks `subject` done for a tap at `at` (ms) that arrives later, from a
/// device without a store of its own. It counts for the period of the tap,
/// like a backdated check-in on the web (`recordRoutineAction`). `id` names
/// the tap: a repeated call writes nothing. Returns false when there is
/// nothing to write, also when the task is gone or no longer this agent's. A
/// subtask of this agent's task is theirs to tick too.
pub async fn check_off(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    id: &str,
    at: i64,
    clock: Clock,
) -> AtomicResult<bool> {
    let at = at.clamp(1, clock.now);
    let check = routines::CheckIn {
        id,
        at,
        skip: false,
    };
    late_check(node, pusher, subject, check, clock).await
}

/// Opens `subject` again for a tap at `at` (ms) that arrives later, the
/// counterpart of [`check_off`]. Returns false and writes nothing when the task
/// is open, when it was done after the tap (that is the newer word), or when it
/// is not this agent's to tick. So a repeated call does nothing.
pub async fn reopen(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    at: i64,
    clock: Clock,
) -> AtomicResult<bool> {
    let store = node.db();
    let Some(resource) = held(store, subject).await? else {
        return Ok(false);
    };
    let agent = store.get_default_agent()?.subject.to_string();
    let parent = parent_task(store, &resource).await;
    let (done, last) = match routines::progress(&resource, &agent, clock) {
        Some(progress) => (progress.done(), progress.last_check_at()),
        None => (is_done(&resource, clock), time(&resource, COMPLETED_AT)),
    };
    let mine = |task: &Resource| is_assigned_to(task, &agent);
    if !done
        || !tick_counts(&resource, parent.as_ref(), &agent, clock)
        || last.is_some_and(|last| last > at.clamp(1, clock.now))
        || !(mine(&resource) || parent.as_ref().is_some_and(mine))
    {
        return Ok(false);
    }
    set_done(node, pusher, subject, false, clock).await
}

/// Leaves out the period of a repeating task that `at` is in, as Skip does on
/// the web. `id` names the tap, as in [`check_off`]. Returns false when there
/// is nothing to write, also when the task does not repeat.
pub async fn skip(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    id: &str,
    at: i64,
    clock: Clock,
) -> AtomicResult<bool> {
    let at = at.clamp(1, clock.now);
    let check = routines::CheckIn { id, at, skip: true };
    late_check(node, pusher, subject, check, clock).await
}

/// Takes back the [`skip`] `id`.
pub async fn undo_skip(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    id: &str,
    clock: Clock,
) -> AtomicResult<bool> {
    let Some(mut resource) = held(node.db(), subject).await? else {
        return Ok(false);
    };
    let agent = node.db().get_default_agent()?.subject.to_string();
    if !routines::undo_skip(&mut resource, &agent, id, clock)? {
        return Ok(false);
    }
    super::save_and_push(node, pusher, &mut resource).await?;
    Ok(true)
}

/// Moves the shared due date of an open task from `from` to `to` ("" is no
/// date), as `setDueDate` on the web. Returns false and writes nothing when
/// the date is no longer `from`: someone moved it since, or this was applied
/// before. A repeating task has no date to move. A subtask has a date of its
/// own: its parent's stays.
pub async fn snooze(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    from: &str,
    to: &str,
    clock: Clock,
) -> AtomicResult<bool> {
    let store = node.db();
    let Some(mut resource) = held(store, subject).await? else {
        return Ok(false);
    };
    let agent = store.get_default_agent()?.subject.to_string();
    if from == to
        || due_key(&resource) != from
        || frequency(&resource).is_some()
        || !is_assigned_to(&resource, &agent)
        || (is_done(&resource, clock)
            && tick_counts(
                &resource,
                parent_task(store, &resource).await.as_ref(),
                &agent,
                clock,
            ))
    {
        return Ok(false);
    }
    if to.is_empty() {
        resource.remove_propval(DUE_DATE)?;
    } else {
        resource.set_unsafe(DUE_DATE.into(), Value::new(to, &DataType::Date)?)?;
    }
    super::save_and_push(node, pusher, &mut resource).await?;
    Ok(true)
}

async fn late_check(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    check: routines::CheckIn<'_>,
    clock: Clock,
) -> AtomicResult<bool> {
    let store = node.db();
    let Some(resource) = held(store, subject).await? else {
        return Ok(false);
    };
    let agent = store.get_default_agent()?.subject.to_string();
    let parent = parent_task(store, &resource).await;
    let refused = if frequency(&resource).is_some() {
        !routines::accepts(&resource, &check, clock)
    } else {
        check.skip
            || match &parent {
                // A stamp from an earlier round is open again, unless it is of
                // this very tap or a later one.
                Some(_) => {
                    time(&resource, COMPLETED_AT).is_some_and(|last| last >= check.at)
                        || (is_done(&resource, clock)
                            && tick_counts(&resource, parent.as_ref(), &agent, clock))
                }
                None => is_done(&resource, clock),
            }
    };
    let mine = |task: &Resource| is_assigned_to(task, &agent);
    // A subtask of my task is mine to tick, but not to leave out.
    let through_parent = !check.skip && parent.as_ref().is_some_and(mine);
    if refused || !(mine(&resource) || through_parent) {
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
    let store = node.db();
    let actor = store.get_default_agent()?.subject.to_string();
    let changed = mark(store, &mut resource, &actor, done, &check, clock).await?;
    if changed {
        super::save_and_push(node, pusher, &mut resource).await?;
    }
    if done && !check.skip {
        let subject = resource.get_subject().to_string();
        // The task is done whatever happens to its timer.
        if let Err(e) = pause_timer_of(node, pusher, Some(&subject), check.at, clock).await {
            tracing::warn!("Could not pause the timer of a finished task: {e}");
        }
    }
    Ok(changed)
}

/// Writes done or open into `resource` as `actor`: a check-in of a repeating
/// task, and what [`project_done`] makes the task show. Returns whether
/// anything changed; saving is up to the caller.
async fn mark(
    store: &Db,
    resource: &mut Resource,
    actor: &str,
    done: bool,
    check: &routines::CheckIn<'_>,
    clock: Clock,
) -> AtomicResult<bool> {
    let mut changed = false;
    // What this makes of the task itself, and since when; a personal goal
    // leaves it as it is.
    let mut state = Some((done, check.at));
    if frequency(resource).is_some() {
        (changed, state) = match routines::check(resource, actor, clock, check, done)? {
            routines::Edit::Unchanged => (false, None),
            routines::Edit::Individual => (true, None),
            routines::Edit::Shared(completed) => (
                true,
                Some((completed.is_some(), completed.unwrap_or(check.at))),
            ),
        };
    }
    // A tick from an earlier round of the parent is still on a subtask that is
    // open now: this one needs its own time.
    if done && resource.get(COMPLETED_AT).is_ok() {
        let parent = parent_task(store, resource).await;
        if !tick_counts(resource, parent.as_ref(), actor, clock) {
            resource.set_unsafe(COMPLETED_AT.into(), Value::Timestamp(check.at))?;
            changed = true;
        }
    }
    if let Some((done, at)) = state {
        changed |= project_done(store, resource, done, at, clock).await?;
    }
    Ok(changed)
}

/// Puts done or open in what the task shows: its table's Done option, its
/// status and `completed-at` (`projectCompletion`). Returns whether any of it
/// changed; saving is up to the caller. `at` is when it was done.
async fn project_done(
    store: &Db,
    resource: &mut Resource,
    done: bool,
    at: i64,
    clock: Clock,
) -> AtomicResult<bool> {
    let mut changed = false;
    if let Some(workflow) = workflow_of(store, resource).await? {
        let in_done = resource
            .get_subjects(&workflow.status)
            .contains(&workflow.done);
        if in_done != done {
            let option = if done { workflow.done } else { workflow.todo };
            resource.set_unsafe(workflow.status, Value::ResourceArray(vec![option.into()]))?;
            changed = true;
        }
    }
    let statuses = resource.get_subjects(STATUS);
    let is_done_status = statuses.iter().any(|s| s == DONE);
    if !statuses.is_empty() && is_done_status != done {
        let tag = if done { DONE } else { TODO };
        resource.set_unsafe(STATUS.into(), Value::ResourceArray(vec![tag.into()]))?;
        changed = true;
    }
    if done && !checked(resource, clock) {
        resource.set_unsafe(COMPLETED_AT.into(), Value::Timestamp(at))?;
        changed = true;
    } else if !done && resource.get(COMPLETED_AT).is_ok() {
        resource.remove_propval(COMPLETED_AT)?;
        changed = true;
    }
    Ok(changed)
}

/// A table's task workflow: which options of which property mean Todo, Doing
/// and Done (`TaskWorkflow`).
struct Workflow {
    status: String,
    todo: String,
    doing: String,
    done: String,
}

/// The workflow of the table `task` is a row of, `None` when it has none (all
/// three roles must be picked) or when the table is not on this device: its
/// column only shows the state, `completed-at` is what makes a task done.
async fn workflow_of(store: &Db, task: &Resource) -> AtomicResult<Option<Workflow>> {
    let parent = text(task, urls::PARENT);
    let Some(table) = held(store, &parent).await? else {
        return Ok(None);
    };
    let [status, todo, doing, done] =
        [STATUS_PROPERTY, TODO_STATUS, DOING_STATUS, DONE_STATUS].map(|p| text(&table, p));
    if [&status, &todo, &doing, &done].iter().any(|s| s.is_empty()) {
        return Ok(None);
    }
    if status == STATUS {
        return Err(format!(
            "{parent} maps task/v1/status, which keeps its own Todo, Doing and Done."
        )
        .into());
    }
    Ok(Some(Workflow {
        status,
        todo,
        doing,
        done,
    }))
}

/// A full read of a resource this device holds, `None` for any other (never
/// fetched).
pub(super) async fn held(store: &Db, subject: &str) -> AtomicResult<Option<Resource>> {
    let subject = Subject::from(subject);
    if subject.as_str().is_empty() || !store.has_stored_resource(&subject) {
        return Ok(None);
    }
    store.get_resource(&subject).await.map(Some)
}

/// Moves a task from Todo to Doing when work on it starts, if the person may
/// edit it: by its table's workflow, or else by the canonical status. Any
/// other status (review, blocked, several) stays (`startMappedTask`).
async fn start_mapped_task(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    task: &mut Resource,
) -> AtomicResult<()> {
    let store = node.db();
    let (status, todo, doing) = match workflow_of(store, task).await? {
        Some(w) => (w.status, w.todo, w.doing),
        None => (STATUS.to_string(), TODO.to_string(), DOING.to_string()),
    };
    if task.get_subjects(&status) != [todo] {
        return Ok(());
    }
    // Asked of a view without an agent of its own: the store's own agent may
    // write everything in its store, also what the drive's server refuses.
    let me = ForAgent::AgentSubject(store.get_default_agent()?.subject);
    if crate::hierarchy::check_write(&LocalStore(store, me.clone()), task, &me)
        .await
        .is_err()
    {
        return Ok(());
    }
    task.set_unsafe(status, Value::ResourceArray(vec![doing.into()]))?;
    super::save_and_push(node, pusher, task).await
}

/// One timer change at a time: two quick taps must not both find the old
/// interval closed and leave two open ones.
static TIMER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) fn same(a: &str, b: &str) -> bool {
    canonicalize_scheme(a) == canonicalize_scheme(b)
}

/// Whether only `me` may read, write or append to `resource` (`onlyMe`).
pub(super) fn only_me(resource: &Resource, me: &str) -> bool {
    [urls::READ, urls::WRITE, urls::APPEND]
        .iter()
        .flat_map(|p| resource.get_subjects(p))
        .all(|s| same(&s, me))
}

/// The Task time table in the private drive and its newest interval, which has
/// no end while its timer runs (`findTimeLog`).
async fn find_time_log(store: &Db) -> AtomicResult<(Option<Resource>, Option<Resource>)> {
    let home = store.private_drive_subject()?;
    let children = |parent: &str| {
        let mut query = Query::new_prop_val(urls::PARENT, parent);
        query.drive = Some(Subject::from(home.as_str()));
        query.include_nested = false;
        query.exclude_trashed = true;
        query
    };
    let tables = children(&home).filter(urls::IS_A, Value::AtomicUrl(urls::TABLE.into()));
    let mut table = None;
    for subject in store.query(&tables).await?.subjects {
        let Some(candidate) = held(store, subject.as_str()).await? else {
            continue;
        };
        if text(&candidate, urls::LOCAL_ID).starts_with(TIME_TABLE_LOCAL_ID) {
            table = Some(candidate);
            break;
        }
    }
    let Some(table) = table else {
        return Ok((None, None));
    };
    let mut rows = children(table.get_subject().as_str());
    rows.sort_by = Some(WORK_START.into());
    rows.sort_desc = true;
    rows.limit = Some(1);
    let latest = match store.query(&rows).await?.subjects.first() {
        Some(subject) => held(store, subject.as_str()).await?,
        None => None,
    };
    Ok((Some(table), latest))
}

fn time(row: &Resource, property: &str) -> Option<i64> {
    row.get(property).ok().and_then(|v| v.to_int().ok())
}

/// An interval as the app shows it: `{task, title, drive, started_at, ended_at,
/// paused, done}`, `drive` the one the task is in ("" when nothing says),
/// `ended_at` null while it runs, `done` whether the task is. `None` when the
/// row names no task or start.
async fn timer_json(store: &Db, row: &Resource, clock: Clock) -> Option<Json> {
    let task = text(row, urls::ABOUT);
    let started_at = time(row, WORK_START)?;
    if task.is_empty() {
        return None;
    }
    let ended_at = time(row, WORK_END);
    // The task may not be on this device: the interval kept its name and drive.
    let (title, drive, done) = match row_resource(store, &Subject::from(task.as_str())).await {
        Some(r) => {
            let me = store.get_default_agent().ok()?.subject.to_string();
            let parent = parent_task(store, &r).await;
            let done = is_closed(&r, routines::progress(&r, &me, clock).as_ref(), clock)
                && tick_counts(&r, parent.as_ref(), &me, clock);
            let drive = DriveCache::default().of(store, &r);
            (task_link(store, &r, &task).await.title, drive, done)
        }
        None => (String::new(), String::new(), false),
    };
    let title = if title.is_empty() {
        name_of(row)
    } else {
        title
    };
    let drive = if drive.is_empty() {
        text(row, WORK_PROJECT)
    } else {
        drive
    };
    Some(json!({
        "task": task,
        "title": title,
        "drive": drive,
        "started_at": started_at,
        "ended_at": ended_at,
        "paused": ended_at.is_some(),
        "done": done,
    }))
}

/// The task timer: the newest interval of this person's Task time table, as
/// [`timer_json`] has it. `None` when no timer was ever started.
pub async fn task_timer(store: &Db, clock: Clock) -> AtomicResult<Option<Json>> {
    match find_time_log(store).await? {
        (_, Some(latest)) => Ok(timer_json(store, &latest, clock).await),
        _ => Ok(None),
    }
}

/// Ends the open interval `row`.
async fn close_interval(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    row: &mut Resource,
    now: i64,
) -> AtomicResult<()> {
    let Some(start) = time(row, WORK_START) else {
        return Ok(());
    };
    row.set_unsafe(WORK_END.into(), Value::Timestamp(now.max(start)))?;
    super::save_and_push(node, pusher, row).await
}

/// Pauses the running timer at `at`, only if it is on `task` when that is
/// given. One that started after an earlier `at` keeps running.
async fn pause_timer_of(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    task: Option<&str>,
    at: i64,
    clock: Clock,
) -> AtomicResult<Option<Json>> {
    let _one_at_a_time = TIMER.lock().await;
    let (_, Some(mut latest)) = find_time_log(node.db()).await? else {
        return Ok(None);
    };
    let wanted = task.is_none_or(|t| same(t, &text(&latest, urls::ABOUT)));
    let ran = at >= clock.now || time(&latest, WORK_START).is_some_and(|start| start <= at);
    if wanted && ran && time(&latest, WORK_END).is_none() {
        close_interval(node, pusher, &mut latest, at).await?;
    }
    Ok(timer_json(node.db(), &latest, clock).await)
}

/// Pauses the running timer and returns it as [`task_timer`] does; a paused
/// one stays as it is (`pauseTaskTimer`). Finishes the practice task about
/// this timer when it was the one timed.
pub async fn pause_task_timer(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    clock: Clock,
) -> AtomicResult<Option<Json>> {
    let mut timer = pause_timer_of(node, pusher, None, clock.now, clock).await?;
    if let Some(timer) = timer.as_mut() {
        let task = timer["task"].as_str().unwrap_or_default();
        // The timer is paused either way.
        match super::onboarding::timer_paused(node, pusher, task, clock).await {
            Ok(true) => timer["done"] = json!(true),
            Ok(false) => {}
            Err(e) => tracing::warn!("Could not finish the timer practice task: {e}"),
        }
    }
    Ok(timer)
}

/// Starts a new interval on `subject` after closing the open one, and returns
/// it as [`task_timer`] does. The one that already runs for it is returned as
/// it is. A task that was in Todo moves to Doing (not when its timer resumes).
///
/// `None` when this person has no Task time table yet: the web's first Play
/// creates that from its Time tracker template (`startTaskTimer`).
pub async fn start_task_timer(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    subject: &str,
    clock: Clock,
) -> AtomicResult<Option<Json>> {
    let _one_at_a_time = TIMER.lock().await;
    let store = node.db();
    let agent = store.get_default_agent()?;
    let me = agent.subject.to_string();
    let (Some(table), latest) = find_time_log(store).await? else {
        return Ok(None);
    };
    let on_task = latest
        .as_ref()
        .is_some_and(|l| same(&text(l, urls::ABOUT), subject));
    let open = latest.as_ref().is_some_and(|l| time(l, WORK_END).is_none());
    if let (true, true, Some(latest)) = (on_task, open, &latest) {
        return Ok(timer_json(store, latest, clock).await);
    }

    let home = store.private_drive_subject()?;
    let private = held(store, &home)
        .await?
        .is_some_and(|d| text(&d, urls::PARENT).is_empty() && only_me(&d, &me));
    if !private {
        return Err("Task timers need your unshared personal drive.".into());
    }
    let row_class = text(&table, urls::CLASSTYPE_PROP);
    if !only_me(&table, &me) || row_class.is_empty() {
        return Err("The task time log is not private.".into());
    }
    let mut task = held(store, subject)
        .await?
        .ok_or("This task is not on this device.")?;

    // The newest interval is the one that started last, so a clock that was
    // set back must not put this one behind the previous.
    let mut start = clock.now;
    if let Some(mut latest) = latest {
        if open {
            close_interval(node, pusher, &mut latest, clock.now).await?;
        }
        start = start.max(time(&latest, WORK_START).unwrap_or(0) + 1);
    }
    let link = task_link(store, &task, subject).await;
    let mut row = child_builder(table.get_subject().as_str(), &row_class);
    row.set(urls::NAME.into(), Value::String(link.title));
    row.set(urls::CREATED_AT.into(), Value::Timestamp(start));
    row.set(WORK_START.into(), Value::Timestamp(start));
    row.set(urls::ABOUT.into(), Value::AtomicUrl(subject.into()));
    let drive = text(&task, urls::DRIVE_PROP);
    if !drive.is_empty() {
        row.set(WORK_PROJECT.into(), Value::AtomicUrl(drive.into()));
    }
    let row = create_and_push(node, pusher, &agent, row).await?;

    if !on_task {
        // The timer runs either way.
        if let Err(e) = start_mapped_task(node, pusher, &mut task).await {
            tracing::warn!("Could not move a started task to Doing: {e}");
        }
    }
    match held(store, &row).await? {
        Some(row) => Ok(timer_json(store, &row, clock).await),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{
        test_support::{at, Device},
        NoPush,
    };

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
    async fn an_open_task_is_found_behind_a_thousand_done_ones() {
        let d = Device::new().await;
        let me = me(&d);
        let done = (0..1000).map(|i| (format!("did:ad:a{i:04}"), DONE));
        // The index is read in the order of the subjects.
        for (subject, status) in done.chain([("did:ad:b".to_string(), TODO)]) {
            let mut r = Resource::new(subject);
            for (property, value) in [
                (urls::PARENT, Value::AtomicUrl(d.drive.as_str().into())),
                (ASSIGNEES, Value::ResourceArray(vec![me.as_str().into()])),
                (STATUS, Value::ResourceArray(vec![status.into()])),
            ] {
                r.set_unsafe(property.into(), value).unwrap();
            }
            // Without a commit: a thousand signed ones are slow.
            d.store
                .add_resource_opts(&r, false, true, true)
                .await
                .unwrap();
        }
        assert_eq!(assigned_subjects(&d.store, &me).await.unwrap().len(), 1001);
        let open = my_tasks(&d.store, &me, at(0)).await.unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0]["status"], TODO);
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

    #[test]
    fn an_interval_after_the_last_time_is_clamped_to_the_month() {
        let due = |repeat, from, to| assert_eq!(due_after(repeat, from), to);
        due(Frequency::Daily, day(2026, 12, 31), day(2027, 1, 1));
        due(Frequency::Weekly, day(2026, 12, 27), day(2027, 1, 3));
        due(Frequency::Months(1), day(2027, 1, 31), day(2027, 2, 28));
        due(Frequency::Months(1), day(2028, 1, 31), day(2028, 2, 29));
        due(Frequency::Months(1), day(2026, 12, 31), day(2027, 1, 31));
        due(Frequency::Months(3), day(2026, 11, 30), day(2027, 2, 28));
        due(Frequency::Months(3), day(2026, 9, 15), day(2026, 12, 15));
        due(Frequency::Months(12), day(2028, 2, 29), day(2029, 2, 28));
    }

    fn after_last(personal: bool, at: i64) -> Json {
        let mut plan = plan("last", "weekly", 1, personal, at);
        plan["from"] = json!("last");
        plan
    }

    /// The due date in My tasks, `None` while the task is not in it.
    async fn due(d: &Device, now: i64) -> Option<String> {
        let list = my_tasks(&d.store, &me(d), at(now)).await.unwrap();
        list.first().map(|t| t["due"].as_str().unwrap().to_owned())
    }

    async fn stamp(d: &Device, key: &Subject) -> Option<i64> {
        let r = d.store.get_resource(key).await.unwrap();
        r.get(COMPLETED_AT).ok().map(|v| v.to_int().unwrap())
    }

    /// Checked on Sunday: open again the next Sunday, not on Monday, and late
    /// counts from the day it was done.
    #[tokio::test]
    async fn a_task_can_repeat_an_interval_after_the_last_time() {
        let d = Device::new().await;
        let sunday = day(2026, 12, 27) * DAY;
        let (key, mut r) = weekly(&d, &[after_last(false, sunday - 2 * DAY)]).await;
        // A day in the week does not apply.
        r.set_unsafe(REPEAT_ON.into(), Value::Date("2026-12-23".into()))
            .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        let set = |done, now| set_done(&d.node, &NoPush, key.as_str(), done, at(now));

        // Never done: due on the day it started, then overdue.
        assert_eq!(due(&d, sunday).await.as_deref(), Some("2026-12-25"));
        assert!(set(true, sunday).await.unwrap());
        assert_eq!(due(&d, sunday + DAY).await, None);
        assert!(!set(true, sunday + DAY).await.unwrap());
        assert_eq!(due(&d, sunday + 6 * DAY).await, None);
        for later in [7, 9, 40] {
            let due = due(&d, sunday + later * DAY).await;
            assert_eq!(due.as_deref(), Some("2027-01-03"));
        }
        assert!(set(true, sunday + 9 * DAY).await.unwrap());
        assert_eq!(due(&d, sunday + 15 * DAY).await, None);
        assert_eq!(
            due(&d, sunday + 16 * DAY).await.as_deref(),
            Some("2027-01-12")
        );
        assert_eq!(stamp(&d, &key).await, Some(sunday + 9 * DAY));
    }

    /// Tapped on the watch without a connection, then switched to this kind of
    /// repeat before the phone handled the tap.
    #[tokio::test]
    async fn a_late_check_from_before_the_plan_starts_the_interval() {
        let sunday = day(2026, 12, 27) * DAY;
        let monday = at(sunday + DAY);
        for (event, written, expected) in [
            (after_last(false, monday.now), true, None),
            (
                plan("calendar", "weekly", 1, false, monday.now),
                false,
                Some("2027-01-03"),
            ),
        ] {
            let d = Device::new().await;
            let (key, mut r) = weekly(&d, &[event]).await;
            d.node.save_locally(&mut r).await.unwrap();
            let wrote = check_off(&d.node, &NoPush, key.as_str(), "tap", sunday, monday);
            assert_eq!(wrote.await.unwrap(), written);
            assert_eq!(due(&d, monday.now).await.as_deref(), expected);
            let week = due(&d, sunday + 7 * DAY).await;
            assert_eq!(week.as_deref(), Some("2027-01-03"));
        }
    }

    /// A skip counts as the last time, from its own day. A tap that arrives
    /// late, from before it, changes nothing.
    #[tokio::test]
    async fn a_skip_moves_a_task_an_interval_after_the_skip() {
        let d = Device::new().await;
        let sunday = day(2026, 12, 27) * DAY;
        let (key, mut r) = weekly(&d, &[after_last(false, sunday - 2 * DAY)]).await;
        d.node.save_locally(&mut r).await.unwrap();
        let now = at(sunday + DAY);
        let skip = |id, tap| skip(&d.node, &NoPush, key.as_str(), id, tap, now);
        assert!(skip("skip", sunday).await.unwrap());
        assert!(!skip("late", sunday - DAY).await.unwrap());
        assert_eq!(due(&d, sunday + 6 * DAY).await, None);
        assert_eq!(
            due(&d, sunday + 7 * DAY).await.as_deref(),
            Some("2027-01-03")
        );
        assert_eq!(stamp(&d, &key).await, None);
        assert!(undo_skip(&d.node, &NoPush, key.as_str(), "skip", now)
            .await
            .unwrap());
        assert_eq!(due(&d, sunday + DAY).await.as_deref(), Some("2026-12-25"));
    }

    /// Unchecking undoes the last day only. A check of the day before still
    /// counts, and so does one from before the task got this kind of repeat.
    #[tokio::test]
    async fn unchecking_an_interval_keeps_earlier_days() {
        let d = Device::new().await;
        let agent = me(&d);
        let now = day(2026, 12, 28) * DAY + 10;
        let (key, mut r) = weekly(
            &d,
            &[
                plan("goal", "weekly", 1, false, now - 9 * DAY),
                check("sunday", "goal", &agent, now - DAY),
                after_last(false, now - 5),
                check("two", "last", &agent, now - 2),
                check("one", "last", "atomic:agent:other", now - 3),
            ],
        )
        .await;
        d.node.save_locally(&mut r).await.unwrap();
        for (undone, stamped) in [
            (vec!["two", "one"], Some(now - DAY)),
            (vec!["sunday"], None),
        ] {
            let before = log(&d, &key).await.len();
            assert_eq!(due(&d, now).await, None);
            assert!(set_done(&d.node, &NoPush, key.as_str(), false, at(now))
                .await
                .unwrap());
            let entries: Vec<_> = log(&d, &key).await[before..]
                .iter()
                .map(|e| e["entry"].as_str().unwrap().to_owned())
                .collect();
            assert_eq!(entries, undone);
            assert_eq!(stamp(&d, &key).await, stamped);
        }
        assert_eq!(due(&d, now).await.as_deref(), Some("2026-12-28"));
    }

    #[tokio::test]
    async fn an_interval_counts_a_skip_and_only_your_own_when_personal() {
        let now = day(2026, 12, 28) * DAY;
        let other = "atomic:agent:other";
        let mut skip = check("skip", "last", other, now - DAY);
        skip["kind"] = json!("skip");
        skip["amount"] = json!(0);
        for (personal, expected) in [(false, None), (true, Some("2026-12-25"))] {
            let d = Device::new().await;
            let agent = me(&d);
            // Logged later, done earlier: it does not move the last time back.
            let events = [
                after_last(personal, now - 3 * DAY),
                skip.clone(),
                check("late", "last", other, now - 3 * DAY),
            ];
            let (key, mut r) = weekly(&d, &events).await;
            d.node.save_locally(&mut r).await.unwrap();
            assert_eq!(due(&d, now).await.as_deref(), expected);
            let week = due(&d, now + 6 * DAY).await;
            assert_eq!(week.as_deref(), expected.or(Some("2027-01-03")));
            assert!(set_done(&d.node, &NoPush, key.as_str(), true, at(now))
                .await
                .unwrap());
            assert_eq!(log(&d, &key).await[3]["agent"], agent);
            assert_eq!(stamp(&d, &key).await, (!personal).then_some(now));
        }
    }

    /// Another `from`, or one with a larger goal, is no plan: the one before
    /// it stays. A calendar plan after this kind starts empty.
    #[tokio::test]
    async fn only_the_known_kind_of_interval_counts() {
        let sunday = day(2026, 12, 27) * DAY;
        let changed = |key: &str, value: Json| {
            let mut plan = after_last(false, sunday);
            plan["id"] = json!("bad");
            plan[key] = value;
            plan
        };
        let calendar = plan("calendar", "weekly", 1, false, sunday);
        for (event, monday) in [
            (changed("from", json!("first")), None),
            (changed("from", Json::Null), None),
            (changed("target", json!(2)), None),
            (changed("unit", json!("L")), None),
            (calendar, Some("2027-01-03")),
        ] {
            let d = Device::new().await;
            let events = [
                after_last(false, sunday - DAY),
                check("done", "last", &me(&d), sunday),
                event,
            ];
            let (_, mut r) = weekly(&d, &events).await;
            d.node.save_locally(&mut r).await.unwrap();
            assert_eq!(due(&d, sunday + DAY).await.as_deref(), monday);
        }
    }

    /// A row class of the drive, as the web app makes one for a table.
    async fn row_class(d: &Device, shortname: &str, columns: &[&str]) -> String {
        let columns = columns.iter().map(|c| (*c).into()).collect();
        d.store
            .create_resource(
                urls::CLASS,
                &d.drive,
                "",
                Some(vec![
                    (urls::SHORTNAME, Value::Slug(shortname.into())),
                    (urls::RECOMMENDS, Value::ResourceArray(columns)),
                ]),
            )
            .await
            .unwrap()
    }

    async fn new(d: &Device, class: &str, parent: &str, name: &str) -> String {
        d.store
            .create_resource(class, parent, name, None)
            .await
            .unwrap()
    }

    /// The row of `subject` with its details, as recents and search give it.
    async fn detailed(d: &Device, subject: &str, clock: Clock) -> Json {
        let mut rows = vec![json!({ "subject": subject })];
        add_task_details(&d.store, &AgentProfiles::none(), &mut rows, clock).await;
        rows.remove(0)
    }

    #[tokio::test]
    async fn a_list_row_of_a_task_says_what_my_tasks_does() {
        let d = Device::new().await;
        let today = at(day(2026, 3, 23) * DAY);
        let table = new(&d, urls::TABLE, &d.drive, "Household").await;
        let class = row_class(&d, "chore", &[STATUS]).await;
        let mira = new(&d, urls::AGENT, &d.drive, "Mira").await;
        let subject = d
            .store
            .create_resource(
                &class,
                &table,
                "Empty the dishwasher",
                Some(vec![
                    (DUE_DATE, Value::Date("2026-03-24".into())),
                    (
                        ASSIGNEES,
                        Value::ResourceArray(vec![
                            mira.as_str().into(),
                            "did:ad:agent:nobodyknows".into(),
                        ]),
                    ),
                ]),
            )
            .await
            .unwrap();
        // Its column makes it a task, before it has a status.
        let open = detailed(&d, &subject, today).await;
        assert_eq!(open["parent_name"], "Household");
        assert_eq!(
            open["task"],
            json!({ "done": false, "due": "2026-03-24", "progress": "", "assignees": ["Mira"] })
        );

        // Read when asked: checked off it is done, and not due any more.
        assert!(set_done(&d.node, &NoPush, &subject, true, today)
            .await
            .unwrap());
        let done = detailed(&d, &subject, today).await;
        assert_eq!(done["task"]["done"], true);
        assert_eq!(done["task"]["due"], "");
    }

    #[tokio::test]
    async fn a_list_row_of_a_routine_is_done_for_its_period_only() {
        let d = Device::new().await;
        let monday = day(2026, 3, 23) * DAY;
        let (key, mut r) = weekly(&d, &[plan("goal", "weekly", 2, false, monday)]).await;
        d.node.save_locally(&mut r).await.unwrap();
        let task = async |now| detailed(&d, key.as_str(), at(now)).await["task"].clone();
        let expect = |done: bool, due: &str, progress: &str| json!({ "done": done, "due": due, "progress": progress, "assignees": ["Test device"] });
        let mine = async |now| set_done(&d.node, &NoPush, key.as_str(), true, at(now)).await;

        mine(monday).await.unwrap();
        assert_eq!(task(monday).await, expect(false, "2026-03-29", "1/2"));
        mine(monday + DAY).await.unwrap();
        assert_eq!(task(monday + DAY).await, expect(true, "", "2/2"));
        // A week later nothing was written, and it is open again.
        assert_eq!(
            task(monday + 7 * DAY).await,
            expect(false, "2026-04-05", "0/2")
        );
    }

    #[tokio::test]
    async fn only_tasks_get_a_task_state_and_unknown_classes_a_place() {
        let d = Device::new().await;
        let now = at(0);
        // Assigned, but a document.
        let doc = task(&d, &d.drive, "Plan", &[&me(&d)], None, Some("2026-03-24")).await;
        let row = detailed(&d, &doc, now).await;
        assert!(row.get("task").is_none() && row.get("parent_name").is_none());

        let folder = new(&d, urls::FOLDER, &d.drive, "Clients").await;
        let missing = "did:ad:aclassthisdevicelacks";
        let acme = new(&d, missing, &folder, "Acme").await;
        let row = detailed(&d, &acme, now).await;
        assert!(row.get("task").is_none());
        assert_eq!(row["parent_name"], "Clients");
        let loose = new(&d, missing, &d.drive, "Loose").await;
        assert_eq!(detailed(&d, &loose, now).await["parent_name"], "");

        // A task whose class did not arrive: its due date tells.
        let mut r = d.store.get_resource(&acme.as_str().into()).await.unwrap();
        r.set_unsafe(DUE_DATE.into(), Value::Date("2026-03-24".into()))
            .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        assert_eq!(detailed(&d, &acme, now).await["task"]["done"], false);

        // Gone from this device: the row stays as it was.
        let mut rows = vec![json!({ "subject": "did:ad:gone" })];
        add_task_details(&d.store, &AgentProfiles::none(), &mut rows, now).await;
        assert_eq!(rows, [json!({ "subject": "did:ad:gone" })]);
    }

    /// Times search over 400 tasks with and without their details. Run with
    /// `--ignored --nocapture`.
    #[tokio::test]
    #[ignore = "timing; adds 400 resources"]
    async fn search_cost_of_task_details() {
        let d = Device::new().await;
        let class = row_class(&d, "chore", &[STATUS]).await;
        let mut tables = Vec::new();
        for i in 0..5 {
            tables.push(new(&d, urls::TABLE, &d.drive, &format!("Table {i}")).await);
        }
        for i in 0..400 {
            let props = vec![
                (
                    ASSIGNEES,
                    Value::ResourceArray(vec![me(&d).as_str().into()]),
                ),
                (STATUS, Value::ResourceArray(vec![TODO.into()])),
                (DUE_DATE, Value::Date("2026-03-24".into())),
            ];
            let name = format!("Quokka report {i}");
            d.store
                .create_resource(&class, &tables[i % 5], &name, Some(props))
                .await
                .unwrap();
        }
        let profiles = AgentProfiles::none();
        for query in ["q", "quokka", "quokka report 12"] {
            let mut spent = [std::time::Duration::ZERO; 2];
            const REPS: u32 = 50;
            for _ in 0..REPS {
                let start = std::time::Instant::now();
                let mut rows = super::super::lists::search(&d.store, None, query, 20).unwrap();
                spent[0] += start.elapsed();
                let start = std::time::Instant::now();
                add_task_details(&d.store, &profiles, &mut rows, at(0)).await;
                spent[1] += start.elapsed();
                assert!(rows.iter().all(|r| r["task"].is_object()));
            }
            println!(
                "[timing] {query:?}: search {:?}, task details {:?}",
                spent[0] / REPS,
                spent[1] / REPS
            );
        }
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

    /// The same cases as `tickedThisRound` in task-routines.test.ts.
    #[tokio::test]
    async fn a_subtask_tick_counts_for_one_round_of_its_parent() {
        let d = Device::new().await;
        // Hours into the week of Monday 21 December 2026.
        let hour = |h: i64| day(2026, 12, 21) * DAY + h * 3_600_000;
        let (tue, wed, thu, fri) = (36, 60, 84, 108);
        let next_monday = 180;
        const WEEK: i64 = 168;
        type Case<'a> = (&'a str, i64, bool, &'a [i64], &'a [i64], i64, i64, bool);
        let cases: &[Case] = &[
            // name, target, personal, checks, undone, tick, now, counts
            ("this week", 1, false, &[], &[], tue, wed, true),
            ("last week", 1, false, &[], &[], -12, wed, false),
            ("while done", 1, false, &[wed], &[], tue, thu, true),
            ("after done", 1, false, &[wed], &[], thu, fri, true),
            ("next week", 1, false, &[wed], &[], tue, next_monday, false),
            ("first of two", 2, false, &[wed], &[], tue, thu, false),
            ("second of two", 2, false, &[wed], &[], thu, fri, true),
            ("both done", 2, false, &[wed, fri], &[], thu, fri + 1, true),
            (
                "round before",
                2,
                false,
                &[wed, fri],
                &[],
                tue,
                fri + 1,
                false,
            ),
            ("undone", 2, false, &[wed], &[wed], tue, thu, true),
            (
                "checked twice",
                1,
                false,
                &[wed, wed + 1],
                &[],
                tue,
                thu,
                true,
            ),
            ("personal", 2, true, &[wed], &[], tue, thu, true),
        ];
        type LastCase<'a> = (&'a str, &'a [i64], &'a [i64], &'a [i64], i64, i64, bool);
        let after_last_cases: &[LastCase] = &[
            // name, checks, skips, undone, tick, now, counts
            ("never done", &[], &[], &[], -300, wed, true),
            ("while done", &[wed], &[], &[], tue, next_monday, true),
            ("after done", &[wed], &[], &[], thu, next_monday, true),
            ("open again", &[wed], &[], &[], tue, 216, false),
            ("after done, open again", &[wed], &[], &[], thu, 216, false),
            ("new round", &[wed], &[], &[], 216, fri + WEEK, true),
            (
                "overdue",
                &[wed],
                &[],
                &[],
                thu + WEEK,
                thu + 5 * WEEK,
                true,
            ),
            (
                "overdue, not ticked",
                &[wed],
                &[],
                &[],
                tue,
                thu + 5 * WEEK,
                false,
            ),
            ("done late", &[wed, 500], &[], &[], thu + WEEK, 501, true),
            (
                "done late, round before",
                &[wed, 500],
                &[],
                &[],
                thu,
                501,
                false,
            ),
            ("done early", &[wed, fri], &[], &[], thu, fri + 1, true),
            (
                "done early, round before",
                &[wed, fri],
                &[],
                &[],
                tue,
                fri + 1,
                false,
            ),
            ("checked twice", &[wed, wed + 1], &[], &[], tue, thu, true),
            ("undone", &[wed], &[], &[wed], tue, thu, true),
            (
                "second undone",
                &[wed, 280],
                &[],
                &[280],
                thu + WEEK,
                282,
                true,
            ),
            (
                "second undone, round before",
                &[wed, 280],
                &[],
                &[280],
                tue,
                282,
                false,
            ),
            ("skipped", &[], &[wed], &[], tue, thu, true),
            ("skipped, open again", &[], &[wed], &[], tue, 216, false),
            ("done after a skip", &[280], &[wed], &[], thu, 281, false),
        ];
        let calendar = cases.iter().map(|c| {
            let (name, target, personal, checks, undone, tick, now, counts) = *c;
            let plan = plan("p", "weekly", target, personal, hour(-200));
            (plan, (name, checks, &[][..], undone, tick, now, counts))
        });
        let last = after_last_cases
            .iter()
            .map(|c| (after_last(false, hour(-200)), *c));
        for (plan, (name, checks, skips, undone, tick, now, counts)) in calendar.chain(last) {
            let id = plan["id"].as_str().unwrap().to_owned();
            let mut events = vec![plan];
            for h in checks {
                events.push(check(&format!("c{h}"), &id, &me(&d), hour(*h)));
            }
            for h in skips {
                let mut skip = check(&format!("c{h}"), &id, &me(&d), hour(*h));
                skip["kind"] = json!("skip");
                skip["amount"] = json!(0);
                events.push(skip);
            }
            for h in undone {
                events.push(json!({
                    "kind": "undo", "id": format!("u{h}"), "agent": me(&d),
                    "at": hour(*h + 1), "entry": format!("c{h}"),
                }));
            }
            let (_, parent) = weekly(&d, &events).await;
            assert_eq!(
                routines::ticked_this_round(&parent, hour(tick), &me(&d), at(hour(now))),
                counts,
                "{name}"
            );
        }
        // A personal interval has a round of its own for each person.
        let events = [
            after_last(true, hour(-200)),
            check("mine", "last", &me(&d), hour(wed)),
        ];
        let (_, parent) = weekly(&d, &events).await;
        for (agent, counts) in [(me(&d).as_str(), false), ("atomic:agent:other", true)] {
            let now = at(hour(216));
            assert_eq!(
                routines::ticked_this_round(&parent, hour(tue), agent, now),
                counts
            );
        }
    }

    /// A table of tasks and a row of it, assigned to this device's agent.
    async fn board(d: &Device) -> (String, String) {
        let class = d
            .store
            .create_resource(
                urls::CLASS,
                &d.drive,
                "Task",
                Some(vec![
                    (urls::SHORTNAME, Value::Slug("task".into())),
                    (urls::DESCRIPTION, Value::Markdown("A task".into())),
                    (urls::RECOMMENDS, Value::ResourceArray(vec![STATUS.into()])),
                ]),
            )
            .await
            .unwrap();
        let table = d
            .store
            .create_resource(urls::TABLE, &d.drive, "Project tasks", None)
            .await
            .unwrap();
        let row = d
            .store
            .create_resource(
                &class,
                &table,
                "Prepare the holiday",
                Some(vec![(
                    ASSIGNEES,
                    Value::ResourceArray(vec![me(d).as_str().into()]),
                )]),
            )
            .await
            .unwrap();
        (class, row)
    }

    async fn edit(d: &Device, subject: &str, property: &str, value: Value) {
        let mut r = read(d, subject).await;
        r.set_unsafe(property.into(), value).unwrap();
        d.node.save_locally(&mut r).await.unwrap();
    }

    async fn add(d: &Device, parent: &str, title: &str, now: i64) -> AtomicResult<String> {
        add_subtask(&d.node, &NoPush, parent, title, at(now)).await
    }

    fn names(task: &Json) -> Vec<(&str, bool)> {
        task["subtasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| (s["title"].as_str().unwrap(), s["done"] == true))
            .collect()
    }

    #[tokio::test]
    async fn a_task_lists_its_subtasks_in_order() {
        let d = Device::new().await;
        let (_, row) = board(&d).await;
        let list = |now| {
            let (store, me) = (d.store.clone(), me(&d));
            async move { my_tasks(&store, &me, at(now)).await.unwrap() }
        };
        assert_eq!(list(1).await[0]["subtasks"], json!([]));

        let passports = add(&d, &row, " Check passports ", 1_000).await.unwrap();
        add(&d, &row, "Service the car", 2_000).await.unwrap();
        let bags = add(&d, &row, "Pack", 3_000).await.unwrap();
        // The task of a comment on the row is a child too, of no class.
        task_about(&d, &row, &format!("{row}#entry")).await;
        let made = read(&d, &passports).await;
        assert_eq!(made.get(urls::PARENT).unwrap().to_string(), row);
        assert!(made.get(STATUS).is_err() && made.get(ASSIGNEES).is_err());

        edit(&d, &bags, urls::SORT_ORDER, Value::Float(1_500.5)).await;
        assert!(set_done(&d.node, &NoPush, &passports, true, at(4_000))
            .await
            .unwrap());
        let tasks = list(5_000).await;
        let row_of = |tasks: &[Json]| {
            tasks
                .iter()
                .find(|t| t["title"] == "Prepare the holiday")
                .cloned()
                .unwrap()
        };
        assert_eq!(
            names(&row_of(&tasks)),
            [
                ("Check passports", true),
                ("Pack", false),
                ("Service the car", false)
            ]
        );

        // One level, and only under a task.
        assert!(add(&d, &passports, "Deeper", 6_000).await.is_err());
        let drive = d.drive.clone();
        assert!(add(&d, &drive, "Loose", 6_000).await.is_err());
        assert!(add(&d, &row, "  ", 6_000).await.is_err());

        for i in 0..60 {
            add(&d, &row, &format!("More {i}"), 7_000 + i)
                .await
                .unwrap();
        }
        assert_eq!(names(&row_of(&list(9_000).await)).len(), 50);
    }

    #[tokio::test]
    async fn an_open_subtask_leaves_my_tasks_while_its_parent_is_done() {
        let d = Device::new().await;
        let me = me(&d);
        let (_, row) = board(&d).await;
        let sitter = add(&d, &row, "Find a cat sitter", 1_000).await.unwrap();
        let mine = || Value::ResourceArray(vec![me.as_str().into()]);
        edit(&d, &sitter, ASSIGNEES, mine()).await;

        let list = my_tasks(&d.store, &me, at(2_000)).await.unwrap();
        let found = list.iter().find(|t| t["subject"] == sitter).unwrap();
        assert_eq!(found["parent_name"], "Prepare the holiday");
        assert_eq!(list.len(), 2);

        for (done, open) in [(true, 0), (false, 2)] {
            set_done(&d.node, &NoPush, &row, done, at(3_000))
                .await
                .unwrap();
            let list = my_tasks(&d.store, &me, at(4_000)).await.unwrap();
            assert_eq!(list.len(), open);
            assert!(read(&d, &sitter).await.get(COMPLETED_AT).is_err());
        }

        // In the Trash with its parent, and gone with it.
        crate::trash::trash(&d.store, &row, &d.drive).await.unwrap();
        assert!(my_tasks(&d.store, &me, at(5_000)).await.unwrap().is_empty());
        read(&d, &row).await.destroy(&d.store).await.unwrap();
        assert!(!d.store.has_stored_resource(&Subject::from(sitter.as_str())));
    }

    #[tokio::test]
    async fn a_subtask_is_ticked_again_every_round_of_a_repeating_task() {
        let d = Device::new().await;
        let me = me(&d);
        let (_, row) = board(&d).await;
        let weekly = "https://atomicdata.dev/task/v1/weekly";
        edit(&d, &row, REPEAT, Value::ResourceArray(vec![weekly.into()])).await;
        let sub = add(&d, &row, "Water the ferns", 1_000).await.unwrap();
        let (wed, monday) = (day(2026, 12, 23) * DAY, day(2026, 12, 28) * DAY);
        let done = |now: i64| {
            let (store, me) = (d.store.clone(), me.clone());
            async move {
                let list = my_tasks(&store, &me, at(now)).await.unwrap();
                names(&list[0])[0].1
            }
        };
        let tick = |value: bool, now: i64| set_done(&d.node, &NoPush, &sub, value, at(now));

        assert!(tick(true, wed).await.unwrap());
        assert!(done(wed + 1).await);
        assert!(!tick(true, wed + 2).await.unwrap(), "ticked already");
        // The parent counts, but the new week begins with nothing written.
        set_done(&d.node, &NoPush, &row, true, at(wed + 3))
            .await
            .unwrap();
        assert!(!done(monday).await);
        assert!(tick(true, monday).await.unwrap());
        assert_eq!(time(&read(&d, &sub).await, COMPLETED_AT), Some(monday));
        assert!(done(monday + 1).await);
        assert!(tick(false, monday + 2).await.unwrap());
        assert!(!done(monday + 3).await);

        // A Done status from an earlier week is stamped again too.
        edit(&d, &sub, STATUS, Value::ResourceArray(vec![DONE.into()])).await;
        edit(&d, &sub, COMPLETED_AT, Value::Timestamp(wed)).await;
        assert!(!done(monday + 4).await);
        assert!(tick(true, monday + 5).await.unwrap());
        assert_eq!(time(&read(&d, &sub).await, COMPLETED_AT), Some(monday + 5));
    }

    #[tokio::test]
    async fn a_late_tap_ticks_a_subtask_of_a_task_of_mine_once() {
        let d = Device::new().await;
        let (_, row) = board(&d).await;
        let sub = add(&d, &row, "Pack", 1_000).await.unwrap();
        let tap = |at_: i64, now: i64| check_off(&d.node, &NoPush, &sub, "tap", at_, at(now));
        assert!(tap(2_000, 9_000).await.unwrap());
        assert_eq!(time(&read(&d, &sub).await, COMPLETED_AT), Some(2_000));
        assert!(!tap(2_000, 9_000).await.unwrap());

        edit(&d, &row, ASSIGNEES, Value::ResourceArray(vec![])).await;
        let other = add(&d, &row, "Not mine", 3_000).await.unwrap();
        assert!(
            !check_off(&d.node, &NoPush, &other, "tap", 4_000, at(9_000))
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn late_ticks_and_unticks_of_a_subtask_end_in_the_last_one() {
        let d = Device::new().await;
        let (_, row) = board(&d).await;
        let sub = add(&d, &row, "Pack", 1_000).await.unwrap();
        let now = at(9_000);
        let tick = |id: &'static str, tap: i64| check_off(&d.node, &NoPush, &sub, id, tap, now);
        let untick = |tap: i64| reopen(&d.node, &NoPush, &sub, tap, now);
        let stamp = || async { time(&read(&d, &sub).await, COMPLETED_AT) };

        assert!(!untick(1_500).await.unwrap(), "open already");
        assert!(tick("a", 2_000).await.unwrap());
        // From before it was ticked, here or elsewhere: that is newer.
        assert!(!untick(1_999).await.unwrap());
        assert_eq!(stamp().await, Some(2_000));
        assert!(untick(3_000).await.unwrap());
        assert!(!untick(3_000).await.unwrap(), "the same item again");
        assert_eq!(stamp().await, None);

        // The phone stopped before it removed the items: all of them again.
        for _ in 0..2 {
            tick("a", 2_000).await.unwrap();
            untick(3_000).await.unwrap();
            tick("b", 4_000).await.unwrap();
            assert_eq!(stamp().await, Some(4_000));
        }
        assert!(!untick(3_000).await.unwrap());
        // A watch whose clock runs ahead: both count as now.
        assert!(untick(20_000).await.unwrap());
        assert!(tick("c", 20_001).await.unwrap());
        assert!(untick(20_002).await.unwrap());

        // Ticking them all left the task open, and so does this.
        assert!(!is_done(&read(&d, &row).await, now));
        assert!(tick("d", 5_000).await.unwrap());
        edit(&d, &row, ASSIGNEES, Value::ResourceArray(vec![])).await;
        assert!(!untick(6_000).await.unwrap(), "not mine");
        assert!(!reopen(&d.node, &NoPush, "did:ad:gone", 6_000, now)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn a_late_untick_stays_within_its_round() {
        let d = Device::new().await;
        let (_, row) = board(&d).await;
        let weekly = || Value::ResourceArray(vec!["https://atomicdata.dev/task/v1/weekly".into()]);
        edit(&d, &row, REPEAT, weekly()).await;
        let sub = add(&d, &row, "Water the ferns", 1_000).await.unwrap();
        let (wed, monday) = (day(2026, 12, 23) * DAY, day(2026, 12, 28) * DAY);
        let untick = |tap: i64, now: i64| reopen(&d.node, &NoPush, &sub, tap, at(now));
        set_done(&d.node, &NoPush, &sub, true, at(wed))
            .await
            .unwrap();
        // The new week opened it already.
        assert!(!untick(wed + 1, monday).await.unwrap());
        assert!(untick(wed + 1, wed + 2).await.unwrap());

        // One that repeats by itself: the check-in is undone in its log.
        edit(&d, &sub, REPEAT, weekly()).await;
        let tick =
            |id: &'static str, tap: i64| check_off(&d.node, &NoPush, &sub, id, tap, at(wed + 9));
        assert!(tick("a", wed + 5).await.unwrap());
        assert!(!untick(wed + 4, wed + 9).await.unwrap());
        assert!(untick(wed + 6, wed + 9).await.unwrap());
        assert!(!untick(wed + 6, wed + 9).await.unwrap());
        let key = Subject::from(sub.as_str());
        assert_eq!(log(&d, &key).await.last().unwrap()["kind"], "undo");
        assert_eq!(completed_at(&d, &key).await, None);
        // The same tap again is still known, a new one counts.
        assert!(!tick("a", wed + 5).await.unwrap());
        assert!(tick("b", wed + 7).await.unwrap());
    }

    #[tokio::test]
    async fn a_subtask_of_mine_is_put_off_without_its_parent() {
        let d = Device::new().await;
        let me = me(&d);
        let (_, row) = board(&d).await;
        let mine = || Value::ResourceArray(vec![me.as_str().into()]);
        let weekly = || Value::ResourceArray(vec!["https://atomicdata.dev/task/v1/weekly".into()]);
        let (wed, monday) = (day(2026, 12, 23) * DAY, day(2026, 12, 28) * DAY);
        // Named as its parent: still a task of its own.
        let sub = add(&d, &row, "Prepare the holiday", 1_000).await.unwrap();
        edit(&d, &sub, ASSIGNEES, mine()).await;
        edit(&d, &row, DUE_DATE, Value::Date("2026-12-30".into())).await;
        let snooze = |from: &'static str, to: &'static str, now: i64| {
            snooze(&d.node, &NoPush, &sub, from, to, at(now))
        };
        let due = |subject: &str| {
            let (d, subject) = (&d, subject.to_string());
            async move { due_key(&read(d, &subject).await) }
        };

        assert!(snooze("", "2026-12-24", wed).await.unwrap());
        assert_eq!(due(&sub).await, "2026-12-24");
        assert_eq!(due(&row).await, "2026-12-30");
        let list = my_tasks(&d.store, &me, at(wed)).await.unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["subject"], sub);
        // There is no period to leave out, and its parent's is not touched.
        assert!(!skip(&d.node, &NoPush, &sub, "tap", wed, at(wed))
            .await
            .unwrap());

        // Ticked in this round of a repeating parent it is done, in the next
        // one it is open and can be put off again.
        edit(&d, &row, REPEAT, weekly()).await;
        set_done(&d.node, &NoPush, &sub, true, at(wed))
            .await
            .unwrap();
        let shown = |now: i64| {
            let (store, sub) = (d.store.clone(), sub.clone());
            async move {
                let mut rows = vec![json!({ "subject": sub })];
                add_task_details(&store, &AgentProfiles::none(), &mut rows, at(now)).await;
                rows.remove(0)["task"].clone()
            }
        };
        assert_eq!(shown(wed).await["done"], true);
        assert!(!snooze("2026-12-24", "2026-12-25", wed + 1).await.unwrap());
        assert_eq!(shown(monday).await["done"], false);
        assert_eq!(shown(monday).await["due"], "2026-12-24");
        assert!(snooze("2026-12-24", "2026-12-29", monday).await.unwrap());

        // One that repeats itself has a period of its own.
        edit(&d, &sub, REPEAT, weekly()).await;
        let open = |now: i64| {
            let (store, me) = (d.store.clone(), me.clone());
            async move { my_tasks(&store, &me, at(now)).await.unwrap().len() }
        };
        assert_eq!(open(monday).await, 2);
        assert!(skip(&d.node, &NoPush, &sub, "tap", monday, at(monday))
            .await
            .unwrap());
        assert_eq!(open(monday).await, 1);
        assert!(read(&d, &row).await.get(routines::LOG).is_err());
        assert!(undo_skip(&d.node, &NoPush, &sub, "tap", at(monday))
            .await
            .unwrap());
        assert_eq!(open(monday).await, 2);
        // Somebody else's is not mine to skip, although its parent is mine.
        edit(&d, &sub, ASSIGNEES, Value::ResourceArray(vec![])).await;
        assert!(!skip(&d.node, &NoPush, &sub, "other", monday, at(monday))
            .await
            .unwrap());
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

    #[tokio::test]
    async fn a_skip_counts_once_for_the_period_of_the_tap() {
        let today = at(day(2026, 12, 23) * DAY + DAY / 2);
        let yesterday = today.now - DAY;
        // With and without a log: a new routine has none yet.
        for events in [
            vec![plan("goal", "daily", 2, false, today.now - 3 * DAY)],
            vec![],
        ] {
            let d = Device::new().await;
            let agent = me(&d);
            let (key, mut r) = routine(&d, "daily", &events).await;
            d.node.save_locally(&mut r).await.unwrap();
            let skip = |id, tap| skip(&d.node, &NoPush, key.as_str(), id, tap, today);
            let open = |clock| {
                let (d, agent) = (&d, &agent);
                async move { my_tasks(&d.store, agent, clock).await.unwrap().len() }
            };
            assert!(skip("late", yesterday).await.unwrap());
            assert_eq!((open(at(yesterday)).await, open(today).await), (0, 1));
            assert_eq!(
                my_tasks(&d.store, &agent, today).await.unwrap()[0]["repeat"],
                true
            );
            let length = log(&d, &key).await.len();
            // The same tap again, and another one for a day already left out.
            assert!(!skip("late", yesterday).await.unwrap());
            assert!(!skip("late", today.now).await.unwrap());
            assert!(!skip("again", yesterday).await.unwrap());
            assert_eq!(log(&d, &key).await.len(), length);

            assert!(skip("today", today.now).await.unwrap());
            assert_eq!(open(today).await, 0);
            assert_eq!(open(at(today.now + DAY)).await, 1);
            // It is left out, not done.
            assert_eq!(completed_at(&d, &key).await, None);
            let event = log(&d, &key).await.pop().unwrap();
            assert_eq!(event["kind"], "skip");
            assert_eq!(event["amount"].as_f64(), Some(0.0));

            let undo = |id| undo_skip(&d.node, &NoPush, key.as_str(), id, today);
            assert!(!undo("unknown").await.unwrap());
            assert!(undo("today").await.unwrap());
            assert!(!undo("today").await.unwrap());
            assert_eq!(open(today).await, 1);
        }
    }

    #[tokio::test]
    async fn a_done_period_is_not_skipped() {
        let d = Device::new().await;
        let today = at(day(2026, 12, 23) * DAY);
        let goal = plan("goal", "weekly", 1, false, today.now - DAY);
        let (key, mut r) = weekly(&d, &[goal]).await;
        d.node.save_locally(&mut r).await.unwrap();
        assert!(set_done(&d.node, &NoPush, key.as_str(), true, today)
            .await
            .unwrap());
        assert!(!skip(&d.node, &NoPush, key.as_str(), "s", today.now, today)
            .await
            .unwrap());
        assert_eq!(completed_at(&d, &key).await, Some(today.now));
        // Nor is there a date to move.
        assert!(
            !snooze(&d.node, &NoPush, key.as_str(), "", "2026-12-24", today)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn a_snooze_moves_the_date_it_was_made_for() {
        let d = Device::new().await;
        let me = me(&d);
        let now = at(9_000);
        let call = task(&d, &d.drive, "Call", &[&me], Some(TODO), Some("2026-12-23")).await;
        let undated = task(&d, &d.drive, "Undated", &[&me], None, None).await;
        let done = task(&d, &d.drive, "Done", &[&me], None, None).await;
        let theirs = task(&d, &d.drive, "Theirs", &["did:ad:agent:other"], None, None).await;
        set_done(&d.node, &NoPush, &done, true, now).await.unwrap();
        for (subject, from, to, written) in [
            (call.as_str(), "2026-12-23", "2026-12-25", true),
            // The same tap again: the date is no longer the one it was for.
            (call.as_str(), "2026-12-23", "2026-12-25", false),
            // A second tap on the row as the first left it.
            (call.as_str(), "2026-12-25", "2027-01-01", true),
            // Someone else moved it meanwhile.
            (call.as_str(), "2026-12-25", "2026-12-26", false),
            (undated.as_str(), "", "2026-12-28", true),
            (undated.as_str(), "2026-12-28", "", true),
            (undated.as_str(), "", "", false),
            (done.as_str(), "", "2026-12-28", false),
            (theirs.as_str(), "", "2026-12-28", false),
            ("https://example.com/never-seen", "", "2026-12-28", false),
        ] {
            let wrote = snooze(&d.node, &NoPush, subject, from, to, now)
                .await
                .unwrap();
            assert_eq!(wrote, written, "{subject} {from} {to}");
        }
        assert!(snooze(&d.node, &NoPush, &undated, "", "soon", now)
            .await
            .is_err());
        let list = my_tasks(&d.store, &me, now).await.unwrap();
        assert_eq!(titles(&list), vec!["Call", "Undated"]);
        assert_eq!(list[0]["due"], "2027-01-01");
        assert_eq!(list[0]["repeat"], false);
        assert_eq!(list[1]["due"], "");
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
        let mention = r#"[@ id="atomic:agent:x" label="Rik Test"] look"#;
        assert_eq!(text_snippet(mention, 80), "@Rik Test look");
    }

    #[test]
    fn the_demos_of_an_older_board_go_after_its_other_practice_tasks() {
        let row = |title: &str, due: &str, step: Option<&str>| json!({ "title": title, "due": due, "onboarding": step });
        let mut list = vec![
            row("Dated demo", "2030-01-02", Some("timer")),
            row("Timer", "", Some("timer")),
            row("Mine", "", None),
            row("Finish", "", Some("finish")),
            row("Name", "", Some("profile")),
            row("Create", "", Some("create")),
        ];
        order_practice_tasks(&mut list);
        assert_eq!(
            titles(&list),
            vec!["Dated demo", "Name", "Mine", "Create", "Timer", "Finish"]
        );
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

    async fn read(d: &Device, subject: &str) -> Resource {
        d.store.get_resource(&Subject::from(subject)).await.unwrap()
    }

    /// The table the web's first Play installs in the private drive.
    async fn time_table(d: &Device) -> String {
        let home = d.store.ensure_private_drive().await.unwrap();
        d.store
            .create_resource(
                urls::TABLE,
                &home,
                "My hours",
                Some(vec![
                    (
                        urls::LOCAL_ID,
                        Value::String(format!("{TIME_TABLE_LOCAL_ID}abc")),
                    ),
                    (urls::CLASSTYPE_PROP, Value::AtomicUrl(urls::FOLDER.into())),
                ]),
            )
            .await
            .unwrap()
    }

    /// The intervals in `table`, as (task, end), oldest first.
    async fn intervals(d: &Device, table: &str) -> Vec<(String, Option<i64>)> {
        let mut rows = Vec::new();
        for s in d
            .store
            .query(&Query::new_prop_val(urls::PARENT, table))
            .await
            .unwrap()
            .subjects
        {
            let r = read(d, s.as_str()).await;
            rows.push((
                time(&r, WORK_START),
                text(&r, urls::ABOUT),
                time(&r, WORK_END),
            ));
        }
        rows.sort();
        rows.into_iter()
            .map(|(_, about, end)| (about, end))
            .collect()
    }

    #[tokio::test]
    async fn without_a_time_table_there_is_no_timer_to_start() {
        let d = Device::new().await;
        let me = me(&d);
        let t = task(&d, &d.drive, "Row", &[&me], Some(TODO), None).await;
        assert!(task_timer(&d.store, at(0)).await.unwrap().is_none());
        let started = start_task_timer(&d.node, &NoPush, &t, at(1_000))
            .await
            .unwrap();
        assert!(started.is_none());
        assert!(pause_task_timer(&d.node, &NoPush, at(1_000))
            .await
            .unwrap()
            .is_none());
        // The app opens the web page instead, which starts it: still Todo.
        assert_eq!(read(&d, &t).await.get_subjects(STATUS), vec![TODO]);
    }

    #[tokio::test]
    async fn a_timer_starts_pauses_resumes_and_moves_to_another_task() {
        let d = Device::new().await;
        let me = me(&d);
        let table = time_table(&d).await;
        let a = task(&d, &d.drive, "First", &[&me], Some(TODO), None).await;
        let b = task(&d, &d.drive, "Second", &[&me], Some(BLOCKED), None).await;
        let start = |s: String, now: i64| {
            let node = &d.node;
            async move { start_task_timer(node, &NoPush, &s, at(now)).await.unwrap() }
        };

        let timer = start(a.clone(), 1_000).await.unwrap();
        assert_eq!(
            timer,
            json!({
                "task": a, "title": "First", "drive": d.drive, "started_at": 1_000,
                "ended_at": null, "paused": false, "done": false,
            })
        );
        assert_eq!(
            task_timer(&d.store, at(0)).await.unwrap(),
            Some(timer.clone())
        );
        // Work on it started, so it is in Doing.
        assert_eq!(read(&d, &a).await.get_subjects(STATUS), vec![DOING]);
        // The row is what the web writes.
        let row = d
            .store
            .query(&Query::new_prop_val(urls::PARENT, &table))
            .await
            .unwrap()
            .subjects;
        let row = read(&d, row[0].as_str()).await;
        assert_eq!(name_of(&row), "First");
        assert_eq!(text(&row, WORK_PROJECT), d.drive);
        assert_eq!(time(&row, urls::CREATED_AT), Some(1_000));
        assert!(row.has_class(urls::FOLDER));

        // Again on the same task: the same interval.
        assert_eq!(start(a.clone(), 2_000).await, Some(timer));
        assert_eq!(intervals(&d, &table).await.len(), 1);

        let paused = pause_task_timer(&d.node, &NoPush, at(3_000))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(paused["paused"], true);
        assert_eq!(paused["ended_at"], 3_000);
        // Paused again: the end stays.
        let again = pause_task_timer(&d.node, &NoPush, at(9_000)).await.unwrap();
        assert_eq!(again, Some(paused));

        // Resumed: a new interval. Set back to Todo meanwhile, it stays there.
        set_status(&d, &a, TODO).await;
        assert_eq!(start(a.clone(), 4_000).await.unwrap()["paused"], false);
        assert_eq!(read(&d, &a).await.get_subjects(STATUS), vec![TODO]);

        // Another task closes it. Blocked is not Todo, so it stays.
        assert_eq!(start(b.clone(), 5_000).await.unwrap()["task"], b);
        assert_eq!(read(&d, &b).await.get_subjects(STATUS), vec![BLOCKED]);
        assert_eq!(
            intervals(&d, &table).await,
            vec![
                (a.clone(), Some(3_000)),
                (a.clone(), Some(5_000)),
                (b.clone(), None)
            ]
        );
    }

    /// Timed on another device, in a drive this one does not hold.
    #[tokio::test]
    async fn the_timer_of_a_task_not_held_has_its_name_and_drive() {
        let d = Device::new().await;
        let table = time_table(&d).await;
        let interval = |start: i64, project: Option<&str>| {
            let mut row = child_builder(&table, urls::FOLDER);
            row.set(urls::NAME.into(), Value::String("Elsewhere".into()));
            row.set(WORK_START.into(), Value::Timestamp(start));
            row.set(WORK_END.into(), Value::Timestamp(start + 500));
            row.set(
                urls::ABOUT.into(),
                Value::AtomicUrl("did:ad:far-task".into()),
            );
            if let Some(project) = project {
                row.set(WORK_PROJECT.into(), Value::AtomicUrl(project.into()));
            }
            row
        };
        let agent = d.store.get_default_agent().unwrap();
        create_and_push(
            &d.node,
            &NoPush,
            &agent,
            interval(1_000, Some("did:ad:far-drive")),
        )
        .await
        .unwrap();
        let timer = task_timer(&d.store, at(0)).await.unwrap().unwrap();
        assert_eq!(timer["title"], "Elsewhere");
        assert!(same(timer["drive"].as_str().unwrap(), "did:ad:far-drive"));
        assert_eq!(timer["paused"], true);

        create_and_push(&d.node, &NoPush, &agent, interval(2_000, None))
            .await
            .unwrap();
        let timer = task_timer(&d.store, at(0)).await.unwrap().unwrap();
        assert_eq!(timer["started_at"], 2_000);
        assert_eq!(timer["drive"], "");
    }

    #[tokio::test]
    async fn a_late_check_pauses_a_timer_from_before_the_tap() {
        // Tapped at 5_000, handled at 9_000.
        for (started, ended) in [(1_000, Some(5_000)), (6_000, None)] {
            let d = Device::new().await;
            let me = me(&d);
            let table = time_table(&d).await;
            let t = task(&d, &d.drive, "Row", &[&me], Some(TODO), None).await;
            start_task_timer(&d.node, &NoPush, &t, at(started))
                .await
                .unwrap();
            assert!(check_off(&d.node, &NoPush, &t, "tap", 5_000, at(9_000))
                .await
                .unwrap());
            assert_eq!(intervals(&d, &table).await, vec![(t.clone(), ended)]);
            assert_eq!(read(&d, &t).await.get_subjects(STATUS), vec![DONE]);
        }
    }

    async fn set_status(d: &Device, subject: &str, tag: &str) {
        let mut r = read(d, subject).await;
        r.set_unsafe(STATUS.into(), Value::ResourceArray(vec![tag.into()]))
            .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
    }

    #[tokio::test]
    async fn two_quick_starts_leave_one_open_interval() {
        let d = Device::new().await;
        let me = me(&d);
        let table = time_table(&d).await;
        let a = task(&d, &d.drive, "A", &[&me], None, None).await;
        let b = task(&d, &d.drive, "B", &[&me], None, None).await;
        let (x, y) = tokio::join!(
            start_task_timer(&d.node, &NoPush, &a, at(1_000)),
            start_task_timer(&d.node, &NoPush, &b, at(1_000)),
        );
        x.unwrap();
        y.unwrap();
        let open = intervals(&d, &table).await;
        assert_eq!(open.len(), 2);
        assert_eq!(open.iter().filter(|(_, end)| end.is_none()).count(), 1);
        // And it is the one the timer shows, though the clock stood still.
        let timer = task_timer(&d.store, at(0)).await.unwrap().unwrap();
        assert_eq!(timer["paused"], false, "{timer}");
    }

    #[tokio::test]
    async fn a_shared_time_table_is_not_written_to() {
        let d = Device::new().await;
        let me = me(&d);
        let table = time_table(&d).await;
        let mut r = read(&d, &table).await;
        r.set_unsafe(
            urls::READ.into(),
            Value::ResourceArray(vec!["did:ad:agent:someoneelse".into()]),
        )
        .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        let t = task(&d, &d.drive, "Row", &[&me], None, None).await;
        let err = start_task_timer(&d.node, &NoPush, &t, at(1_000))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("not private"), "{err}");
        assert!(intervals(&d, &table).await.is_empty());
    }

    #[tokio::test]
    async fn finishing_the_timed_task_pauses_its_timer_only() {
        let d = Device::new().await;
        let me = me(&d);
        time_table(&d).await;
        let a = task(&d, &d.drive, "A", &[&me], Some(TODO), None).await;
        let b = task(&d, &d.drive, "B", &[&me], None, None).await;
        start_task_timer(&d.node, &NoPush, &a, at(1_000))
            .await
            .unwrap();

        set_done(&d.node, &NoPush, &b, true, at(2_000))
            .await
            .unwrap();
        let timer = task_timer(&d.store, at(0)).await.unwrap().unwrap();
        assert_eq!(timer["paused"], false);

        set_done(&d.node, &NoPush, &a, true, at(3_000))
            .await
            .unwrap();
        let timer = task_timer(&d.store, at(0)).await.unwrap().unwrap();
        assert_eq!(timer["ended_at"], 3_000);
        assert_eq!(timer["done"], true);
    }

    #[tokio::test]
    async fn a_table_workflow_moves_its_own_column() {
        let d = Device::new().await;
        let me = me(&d);
        time_table(&d).await;
        let stage = "https://example.com/stage";
        let option = |o: &str| format!("https://example.com/{o}");
        let map = |p: &'static str, v: String| (p, Value::AtomicUrl(v.into()));
        let table = d
            .store
            .create_resource(
                urls::TABLE,
                &d.drive,
                "Releases",
                Some(vec![
                    map(STATUS_PROPERTY, stage.into()),
                    map(TODO_STATUS, option("queued")),
                    map(DOING_STATUS, option("building")),
                    map(DONE_STATUS, option("shipped")),
                ]),
            )
            .await
            .unwrap();
        let row = task(&d, &table, "Ship it", &[&me], None, None).await;
        let mut r = read(&d, &row).await;
        r.set_unsafe(
            stage.into(),
            Value::ResourceArray(vec![option("queued").into()]),
        )
        .unwrap();
        d.node.save_locally(&mut r).await.unwrap();

        start_task_timer(&d.node, &NoPush, &row, at(1_000))
            .await
            .unwrap();
        let r = read(&d, &row).await;
        assert_eq!(r.get_subjects(stage), vec![option("building")]);

        set_done(&d.node, &NoPush, &row, true, at(2_000))
            .await
            .unwrap();
        let r = read(&d, &row).await;
        assert_eq!(r.get_subjects(stage), vec![option("shipped")]);
        assert_eq!(time(&r, COMPLETED_AT), Some(2_000));
        assert!(r.get(STATUS).is_err());

        set_done(&d.node, &NoPush, &row, false, at(3_000))
            .await
            .unwrap();
        let r = read(&d, &row).await;
        assert_eq!(r.get_subjects(stage), vec![option("queued")]);
        assert!(r.get(COMPLETED_AT).is_err());
    }

    /// A classless task `about` something, as assigning a comment or a
    /// checklist item makes.
    async fn task_about(d: &Device, parent: &str, about: &str) -> String {
        let agent = d.store.get_default_agent().unwrap();
        let mut builder = crate::commit::CommitBuilder::new("placeholder".into());
        builder.set(urls::PARENT.into(), Value::AtomicUrl(parent.into()));
        builder.set(urls::ABOUT.into(), Value::AtomicUrl(about.into()));
        builder.set(
            ASSIGNEES.into(),
            Value::ResourceArray(vec![me(d).as_str().into()]),
        );
        create_and_push(&d.node, &NoPush, &agent, builder)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn an_assigned_comment_shows_its_text_and_opens_its_chat() {
        let d = Device::new().await;
        let me = me(&d);
        let chat = d.new_chat("Team").await;
        let entry = crate::chat_log::Entry::new(me.clone(), "Can you **check** this?", 1_000);
        d.add_page(&chat, &[("1-00000001", entry)]).await;
        let page = d
            .store
            .query(&Query::new_prop_val(urls::PARENT, &chat))
            .await
            .unwrap()
            .subjects[0]
            .to_string();
        let t = task_about(&d, &d.drive, &format!("{page}#1-00000001")).await;
        let gone = task_about(&d, &d.drive, "did:ad:notonthisdevice#1-00000001").await;

        let list = my_tasks(&d.store, &me, at(0)).await.unwrap();
        let find = |s: &str| list.iter().find(|t| t["subject"] == s).unwrap();
        assert_eq!(find(&t)["title"], "Can you check this?");
        assert_eq!(find(&t)["open"], chat);
        // Not here (yet): it says what it is, and opens the task itself.
        assert_eq!(find(&gone)["title"], "Comment");
        assert_eq!(find(&gone)["open"], gone);
    }

    #[tokio::test]
    async fn an_assigned_checklist_item_shows_its_line_and_opens_its_document() {
        use loro::{LoroList, LoroMap, LoroText};
        let d = Device::new().await;
        let me = me(&d);
        let doc = d
            .store
            .create_resource(urls::DOCUMENT_V2, &d.drive, "Plan", None)
            .await
            .unwrap();
        let t = task_about(&d, &doc, &doc).await;
        let list = my_tasks(&d.store, &me, at(0)).await.unwrap();
        assert_eq!(list[0]["title"], "Checklist item");
        assert_eq!(list[0]["open"], doc);
        // It is shown in the document, not below it in the sidebar.
        let below = crate::host::lists::list_children(&d.store, &doc, 10)
            .await
            .unwrap();
        assert_eq!(below["children"], serde_json::json!([]));

        // The item in the document points back at its task.
        let resource = read(&d, &doc).await;
        let state = resource.build_state_doc().unwrap();
        let vv = state.oplog_vv();
        let node = |list: &LoroList, name: &str, task: Option<&str>| {
            let map = list.push_container(LoroMap::new()).unwrap();
            map.insert("nodeName", name).unwrap();
            let attrs = map.insert_container("attributes", LoroMap::new()).unwrap();
            if let Some(task) = task {
                attrs.insert("task", task).unwrap();
            }
            map.insert_container("children", LoroList::new()).unwrap()
        };
        let root = state.doc().get_map("doc");
        root.insert("nodeName", "doc").unwrap();
        root.insert_container("attributes", LoroMap::new()).unwrap();
        let children = root.insert_container("children", LoroList::new()).unwrap();
        let item = node(&node(&children, "taskList", None), "taskItem", Some(&t));
        let line = node(&item, "paragraph", None);
        let text = line.push_container(LoroText::new()).unwrap();
        text.insert(0, "Book the room").unwrap();
        state.commit();
        let mut builder = crate::commit::CommitBuilder::new(Subject::from(doc.as_str()));
        builder.set_loro_update(state.export_updates_since(&vv));
        let agent = d.store.get_default_agent().unwrap();
        let commit = builder.sign(&agent, &d.store, &resource).await.unwrap();
        crate::host::apply_and_push(&d.node, &NoPush, commit)
            .await
            .unwrap();

        let list = my_tasks(&d.store, &me, at(0)).await.unwrap();
        assert_eq!(titles(&list), vec!["Book the room"]);
        assert_eq!(list[0]["parent_name"], "Plan");

        // Its line is what it is called, also when the task has a name.
        let mut task = read(&d, &t).await;
        task.set_unsafe(urls::NAME.into(), Value::String("Old name".into()))
            .unwrap();
        d.node.save_locally(&mut task).await.unwrap();
        let list = my_tasks(&d.store, &me, at(0)).await.unwrap();
        assert_eq!(titles(&list), vec!["Book the room"]);
    }
}
