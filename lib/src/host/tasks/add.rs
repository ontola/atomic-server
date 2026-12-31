//! A new task in the person's own drive: the twin of the web's quick add
//! (`browser/table-page/src/TablePage/newTask.ts`).

use super::{
    child_builder, create_and_push, held, is_assigned_to, is_done, text, AtomicNode, AtomicResult,
    Clock, DataType, Db, LocalWritePusher, Query, Resource, Storelike, Subject, Value, ASSIGNEES,
    BLOCKED, DOING, DONE, DUE_DATE, REPEAT, REPEAT_ON, STATUS, TODO,
};
use crate::{
    agents::{Agent, ForAgent},
    hierarchy::check_write,
    host::{onboarding::BOARD_ID, save_and_push},
    identifiers::canonicalize_scheme,
    slot::{self, SlotSeed},
    standard_slots::{mine_filter, task_table_seeds, MINE},
    sync::tombstones,
    urls,
    verbs::{row_defaults, typed_values, LocalStore, ROW_DEFAULTS},
};
use serde_json::json;
use std::collections::HashMap;

const BODY: &str = "https://atomicdata.dev/task/v1/body";
const MAX_TITLE: usize = 200;
const DAY_MS: i64 = 86_400_000;

/// The drive that new tasks go to: the person's own. The one place to change
/// for the active drive (`get_active_drive`).
fn drive_for_new_tasks(store: &Db) -> AtomicResult<String> {
    store.private_drive_subject()
}

/// Two sync rounds at once must not both find the task missing.
static ADDING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Adds a task for this device's agent, said at `at` (ms) on a device without
/// a store of its own. `id` becomes its `localId`: a repeated call writes
/// nothing and returns false, as does an empty `said`. An error when the drive
/// is not on this device yet, so that the caller tries again later.
pub async fn add_task(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    said: &str,
    id: &str,
    at: i64,
    clock: Clock,
) -> AtomicResult<bool> {
    let said = said.trim();
    if said.is_empty() {
        return Ok(false);
    }
    if id.is_empty() {
        return Err("A new task needs an id.".into());
    }
    let drive = drive_for_new_tasks(node.db())?;
    let new = NewTask {
        said,
        id,
        at,
        drive: &drive,
        schedule: Vec::new(),
        new_table: NewTable::default(),
    };
    match add_to_drive(node, pusher, new, clock.now).await? {
        Added::Row(_) => Ok(true),
        Added::Before => Ok(false),
        Added::TablesArriving => {
            Err("The tables of the drive are not all on this device yet.".into())
        }
    }
}

/// A task for [`add_to_drive`]. A `None` in `schedule` leaves out what the
/// table fills in for a new row.
pub struct NewTask<'a> {
    pub said: &'a str,
    pub id: &'a str,
    pub at: i64,
    pub drive: &'a str,
    pub schedule: Vec<(String, Option<Value>)>,
    pub new_table: NewTable,
}

/// What a new task table is called and which views it gets: the page knows the
/// person's language and the template. Without it, a plain table in English.
#[derive(serde::Deserialize)]
pub struct NewTable {
    pub name: String,
    /// What one row is, which names the class.
    pub row: String,
    /// The values of each view, by property. The first is the default view.
    #[serde(default)]
    pub views: Vec<serde_json::Value>,
    /// What the parts of the standard task table are called, by slot key
    /// (`tasks`, `row`, `view/board`, ...), where that is not the English name.
    /// That table comes instead of the one above once slots are made.
    #[serde(default)]
    pub names: HashMap<String, String>,
}

impl Default for NewTable {
    fn default() -> Self {
        Self {
            name: "Tasks".into(),
            row: "Task".into(),
            views: Vec::new(),
            names: HashMap::new(),
        }
    }
}

/// The schedule the web gives a new task (`scheduleValues` in
/// `browser/lib/src/task-routines.ts`), as values.
pub fn schedule_values(schedule: &serde_json::Value) -> AtomicResult<Vec<(String, Option<Value>)>> {
    let mut out = Vec::new();
    for (property, value) in schedule.as_object().into_iter().flatten() {
        let datatype = match property.as_str() {
            DUE_DATE | REPEAT_ON => DataType::Date,
            REPEAT => DataType::ResourceArray,
            other => return Err(format!("{other} is no part of a task's schedule").into()),
        };
        let value = match value.is_null() {
            true => None,
            false => Some(crate::values::json_to_value(value.clone(), &datatype)?),
        };
        out.push((property.clone(), value));
    }
    Ok(out)
}

/// What [`add_to_drive`] did.
#[derive(Debug, PartialEq)]
pub enum Added {
    /// The new row.
    Row(String),
    /// Nothing: `id` was added before.
    Before,
    /// Nothing: the drive has no task table here, but it has a table whose
    /// class is not on this device, which may be the one. Only for a day after
    /// the task was said: the class may never come.
    TablesArriving,
}

/// Adds `task` to the task table of its drive, which is made when there is
/// none.
pub async fn add_to_drive(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    task: NewTask<'_>,
    now: i64,
) -> AtomicResult<Added> {
    let NewTask {
        said,
        id,
        at,
        drive,
        schedule,
        new_table,
    } = task;
    let _one_at_a_time = ADDING.lock().await;
    let store = node.db();
    // In any drive, and also when it is in the trash by now.
    let mut known = Query::new_prop_val(urls::LOCAL_ID, id);
    known.include_nested = false;
    if !store.query(&known).await?.subjects.is_empty() {
        return Ok(Added::Before);
    }

    let at = at.clamp(1, now);
    let agent = store.get_default_agent()?;
    if held(store, drive).await?.is_none() {
        return Err("The drive for new tasks is not on this device yet.".into());
    }
    let own = match task_table(store, drive).await? {
        Found::Table(table) if !is_standard(&table, drive) => Some(*table),
        Found::Arriving if now - at < DAY_MS => return Ok(Added::TablesArriving),
        _ => standard_task_table(node, pusher, drive, &new_table.names).await?,
    };
    let table = match own {
        Some(table) => {
            // Never a reason not to add the task.
            if let Err(e) = show_assignees(node, pusher, &agent, &table).await {
                tracing::warn!("The task table got no Assignees column: {e}");
            }
            table
        }
        None => create_task_table(node, pusher, &agent, drive, new_table).await?,
    };

    // Never fetched: what is not on this device is left out.
    let local = LocalStore(store, ForAgent::Sudo);
    let mut row = child_builder(
        table.get_subject().as_str(),
        &text(&table, urls::CLASSTYPE_PROP),
    );
    for (property, value) in row_defaults(&local, &table).await {
        if schedule.iter().all(|(own, _)| *own != property) {
            row.set(property, value);
        }
    }
    for (property, value) in schedule {
        if let Some(value) = value {
            row.set(property, value);
        }
    }
    let title = title_of(said);
    if title != said {
        row.set(BODY.into(), Value::Markdown(said.into()));
    }
    row.set(urls::NAME.into(), Value::String(title));
    row.set(urls::LOCAL_ID.into(), Value::String(id.into()));
    row.set(
        ASSIGNEES.into(),
        Value::ResourceArray(vec![agent.subject.to_string().into()]),
    );
    row.set(urls::CREATED_AT.into(), Value::Timestamp(at));
    Ok(Added::Row(
        create_and_push(node, pusher, &agent, row).await?,
    ))
}

/// What an AI made of the words of a new task. An empty field says nothing.
#[derive(Clone, Copy)]
pub struct Refinement<'a> {
    pub title: &'a str,
    /// `YYYY-MM-DD`. With `repeat`, the first day it is due.
    pub due: &'a str,
    /// `daily`, `weekly`, `monthly`, `quarterly` or `yearly`.
    pub repeat: &'a str,
}

/// Gives the task that [`add_task`] made of `said` a better title, a due date
/// or a repeat, in the shape the web writes (`TaskActions.tsx`). Only while it
/// is as it was made: whatever a person did since wins, and a repeated call
/// writes nothing. Returns whether anything was written.
pub async fn refine_task(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    said: &str,
    id: &str,
    to: Refinement<'_>,
    clock: Clock,
) -> AtomicResult<bool> {
    let _one_at_a_time = ADDING.lock().await;
    let store = node.db();
    let said = said.trim();
    let raw = title_of(said);
    let mut known = Query::new_prop_val(urls::LOCAL_ID, id);
    known.include_nested = false;
    known.exclude_trashed = true;
    let Some(subject) = store.query(&known).await?.subjects.into_iter().next() else {
        return Ok(false);
    };
    let Some(mut task) = held(store, subject.as_str()).await? else {
        return Ok(false);
    };
    let me = store.get_default_agent()?.subject.to_string();
    if text(&task, urls::NAME) != raw
        || [DUE_DATE, REPEAT, REPEAT_ON]
            .iter()
            .any(|p| task.get(p).is_ok())
        || is_done(&task, clock)
        || !is_assigned_to(&task, &me)
    {
        return Ok(false);
    }

    let title = title_of(to.title);
    let renamed = !title.is_empty() && title != raw;
    if !renamed && to.due.is_empty() && to.repeat.is_empty() {
        return Ok(false);
    }
    if renamed {
        task.set_unsafe(urls::NAME.into(), Value::String(title))?;
        let body = text(&task, BODY);
        if !body.contains(said) {
            let body = format!("{body}\n\n{said}");
            task.set_unsafe(BODY.into(), Value::Markdown(body.trim_start().into()))?;
        }
    }
    // A repeating task has no due date of its own, and a daily one no first day.
    let date = match to.repeat {
        "" => Some(DUE_DATE),
        "daily" => None,
        "weekly" | "monthly" | "quarterly" | "yearly" => Some(REPEAT_ON),
        other => return Err(format!("Unknown repeat interval {other}").into()),
    };
    if !to.repeat.is_empty() {
        let tag = format!("https://atomicdata.dev/task/v1/{}", to.repeat);
        task.set_unsafe(REPEAT.into(), Value::ResourceArray(vec![tag.into()]))?;
    }
    if let Some(property) = date.filter(|_| !to.due.is_empty()) {
        task.set_unsafe(property.into(), Value::new(to.due, &DataType::Date)?)?;
    }
    save_and_push(node, pusher, &mut task).await?;
    Ok(true)
}

/// One line of at most [`MAX_TITLE`] characters.
fn title_of(said: &str) -> String {
    let line = said.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= MAX_TITLE {
        return line;
    }
    let cut: String = line.chars().take(MAX_TITLE - 1).collect();
    format!("{}…", cut.trim_end())
}

/// What [`task_table`] found in a drive.
enum Found {
    Table(Box<Resource>),
    /// No task table, but a table whose class is not on this device.
    Arriving,
    Nothing,
}

/// The table of `drive` whose rows have the shared task status, preferably one
/// that also has Assignees; never the practice board, and the standard table
/// only when there is no other (`pickTaskTable`).
/// Tells apart a drive where a table is still arriving: a second task table
/// would be worse than a later task.
async fn task_table(store: &Db, drive: &str) -> AtomicResult<Found> {
    let mut query = Query::new_prop_val(urls::IS_A, urls::TABLE);
    query.drive = Some(Subject::from(drive));
    query.include_nested = false;
    query.exclude_trashed = true;
    let mut without_assignees = None;
    let mut standard = None;
    let mut arriving = false;
    for subject in store.query(&query).await?.subjects {
        let Some(table) = held(store, subject.as_str()).await? else {
            continue;
        };
        let local_id = text(&table, urls::LOCAL_ID);
        if local_id == BOARD_ID || local_id.starts_with(&format!("installation:{BOARD_ID}:")) {
            continue;
        }
        let row_class = text(&table, urls::CLASSTYPE_PROP);
        let is_standard = is_standard(&table, drive);
        let Some(class) = held(store, &row_class).await? else {
            // The standard class can be made here too: it is the same one.
            arriving |= !row_class.is_empty() && !(is_standard && slot::minting_enabled());
            continue;
        };
        if is_standard {
            standard = Some(table);
            continue;
        }
        let has = |property: &str| {
            [urls::RECOMMENDS, urls::REQUIRES]
                .iter()
                .any(|list| class.get_subjects(list).iter().any(|p| p == property))
        };
        if has(STATUS) && has(ASSIGNEES) {
            return Ok(Found::Table(Box::new(table)));
        }
        if has(STATUS) && without_assignees.is_none() {
            without_assignees = Some(table);
        }
    }
    Ok(match without_assignees.or(standard) {
        Some(table) => Found::Table(Box::new(table)),
        None if arriving => Found::Arriving,
        None => Found::Nothing,
    })
}

/// Is `table` the one the app makes by itself?
fn is_standard(table: &Resource, drive: &str) -> bool {
    slot::slot_id(drive, "tasks")
        .is_ok_and(|id| canonicalize_scheme(table.get_subject().as_str()) == id)
}

/// The standard task table of `drive`, with what is still missing of it made
/// (`ensureTaskTable` on the web). `None` when it is not there and may not be
/// made: while slots are not made yet, and in a drive with an address instead
/// of an Atomic ID.
async fn standard_task_table(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    drive: &str,
    names: &HashMap<String, String>,
) -> AtomicResult<Option<Resource>> {
    if !slot::is_slot_origin(drive) {
        return Ok(None);
    }
    let store = node.local_db()?;
    let store = &store;
    let make = |seed: SlotSeed, mut edits: Vec<(&'static str, Value)>| async move {
        if let Some(name) = names.get(seed.key()).filter(|name| *name != seed.name()) {
            edits.push((urls::NAME, Value::String(name.clone())));
        }
        let done = slot::find_or_make(store, &seed, None, edits, slot::minting_enabled()).await?;
        for commit in &done.commits {
            pusher.push(commit).await;
        }
        AtomicResult::Ok(done.id)
    };

    let seeds = task_table_seeds(drive)?;
    let Some(table) = make(seeds.table, vec![]).await? else {
        return Ok(None);
    };
    if make(seeds.row, vec![]).await?.is_none() {
        return Ok(None);
    }
    let table = store.get_resource(&table.into()).await?;
    // A view that a person took away stays away.
    let wanted = table.get_subjects(urls::TABLE_VIEWS);
    for seed in seeds.views {
        let id = seed.id()?;
        if !wanted.contains(&id) || tombstones::is_tombstoned(store, &id) {
            continue;
        }
        let mut edits = vec![];
        if seed.key() == MINE {
            // Without write rights it would get no filter and show everything,
            // so it is left for someone who has them.
            if !slot::may_write(store, &table).await {
                continue;
            }
            edits.push(mine_filter());
        }
        // The table works without it, so it is no reason not to add the task.
        if let Err(e) = make(seed, edits).await {
            tracing::warn!("The task table got no view {id}: {e}");
        }
    }
    Ok(Some(table))
}

/// Gives a task table without an Assignees column one, so that the assignment
/// shows, when `agent` may change its class. Otherwise only the row has it.
async fn show_assignees(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    agent: &Agent,
    table: &Resource,
) -> AtomicResult<()> {
    let store = node.db();
    let Some(mut class) = held(store, &text(table, urls::CLASSTYPE_PROP)).await? else {
        return Ok(());
    };
    let shown = [urls::RECOMMENDS, urls::REQUIRES]
        .iter()
        .any(|list| class.get_subjects(list).iter().any(|p| p == ASSIGNEES));
    // Without this node's own agent, who may edit anything on its device.
    let rights = store.with_own_agent(None);
    if shown || check_write(&rights, &class, &agent.into()).await.is_err() {
        return Ok(());
    }
    class.push(urls::RECOMMENDS, ASSIGNEES.into(), true)?;
    save_and_push(node, pusher, &mut class).await
}

/// A plain table with the shared task columns of the web's "Project tasks"
/// template, except Estimate, which is the web's own.
async fn create_task_table(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    agent: &Agent,
    drive: &str,
    new: NewTable,
) -> AtomicResult<Resource> {
    let string = |s: &str| Value::String(s.into());
    let columns = [urls::NAME, STATUS, DUE_DATE, ASSIGNEES, BODY];
    let mut class = child_builder(drive, urls::CLASS);
    class.set(
        urls::SHORTNAME.into(),
        Value::Slug(crate::schema::json_schema::slugify(&new.row).unwrap_or("task".into())),
    );
    class.set(urls::NAME.into(), string(&new.row));
    class.set(
        urls::DESCRIPTION.into(),
        Value::Markdown(format!("Represents a row in the {} table", new.name)),
    );
    class.set(
        urls::RECOMMENDS.into(),
        Value::ResourceArray(columns.map(Into::into).to_vec()),
    );
    let one_status = json!({ STATUS: { "enum": [TODO, DOING, BLOCKED, DONE], "maxItems": 1 } });
    class.set(urls::CONSTRAINTS.into(), Value::Json(one_status));
    let class = create_and_push(node, pusher, agent, class).await?;

    let mut table = child_builder(drive, urls::TABLE);
    table.set(urls::NAME.into(), string(&new.name));
    table.set(urls::CLASSTYPE_PROP.into(), Value::AtomicUrl(class.into()));
    table.set(ROW_DEFAULTS.into(), Value::Json(json!({ STATUS: [TODO] })));
    let table = create_and_push(node, pusher, agent, table).await?;

    let local = LocalStore(node.db(), ForAgent::Sudo);
    let mut views = Vec::new();
    for values in new.views {
        let mut view = child_builder(&table, urls::VIEW);
        for (property, value) in typed_values(&local, values).await {
            view.set(property, value);
        }
        views.push(create_and_push(node, pusher, agent, view).await?);
    }
    let mut table = node.db().get_resource(&table.as_str().into()).await?;
    if let Some(first) = views.first() {
        let first = Value::AtomicUrl(first.as_str().into());
        table.set_unsafe(urls::TABLE_DEFAULT_VIEW.into(), first)?;
        let views = views.into_iter().map(Into::into).collect();
        table.set_unsafe(urls::TABLE_VIEWS.into(), Value::ResourceArray(views))?;
        save_and_push(node, pusher, &mut table).await?;
    }
    Ok(table)
}

#[cfg(test)]
mod tests {
    use super::super::{add_subtask, my_tasks, set_done};
    use super::*;
    use crate::host::{
        test_support::{at, Device},
        NoPush,
    };
    use serde_json::Value as Json;

    const NOW: i64 = 1_800_000_000_000;

    async fn say(d: &Device, said: &str, id: &str) -> AtomicResult<bool> {
        add_task(&d.node, &NoPush, said, id, NOW - 5, at(NOW)).await
    }

    async fn listed(d: &Device) -> Vec<Json> {
        let me = d.store.get_default_agent().unwrap().subject.to_string();
        my_tasks(&d.store, &me, at(NOW)).await.unwrap()
    }

    async fn read(d: &Device, subject: &str) -> Resource {
        d.store.get_resource(&subject.into()).await.unwrap()
    }

    async fn found(d: &Device) -> Option<Resource> {
        match task_table(&d.store, &d.drive).await.unwrap() {
            Found::Table(table) => Some(*table),
            _ => None,
        }
    }

    async fn tables(d: &Device) -> usize {
        let query = Query::new_prop_val(urls::IS_A, urls::TABLE);
        d.store.query(&query).await.unwrap().subjects.len()
    }

    /// A table in `drive` whose rows have `columns`.
    async fn table(d: &Device, drive: &str, name: &str, columns: &[&str]) -> String {
        let columns = Value::ResourceArray(columns.iter().map(|c| (*c).into()).collect());
        let class = vec![
            (urls::SHORTNAME, Value::Slug("row".into())),
            (urls::DESCRIPTION, Value::Markdown("A row".into())),
            (urls::RECOMMENDS, columns),
        ];
        let class = d
            .store
            .create_resource(urls::CLASS, drive, "Row", Some(class))
            .await
            .unwrap();
        let props = vec![(urls::CLASSTYPE_PROP, Value::AtomicUrl(class.into()))];
        d.store
            .create_resource(urls::TABLE, drive, name, Some(props))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_task_without_a_table_gets_an_ordinary_one_in_the_own_drive() {
        let d = Device::new().await;
        // The open drive is another one.
        d.store.create_drive("Work").await.unwrap();
        assert!(say(&d, "  Call the dentist \n", "one").await.unwrap());

        let list = listed(&d).await;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["title"], "Call the dentist");
        assert_eq!(list[0]["status"], TODO);
        assert_eq!(list[0]["drive"], d.drive);
        assert_eq!(list[0]["parent_name"], "Tasks");
        assert_eq!(list[0]["created_at"], NOW - 5);
        let row = read(&d, list[0]["subject"].as_str().unwrap()).await;
        assert!(row.get(BODY).is_err());

        // The next one goes into the same table, which the web would pick too.
        assert!(say(&d, "Buy milk", "two").await.unwrap());
        assert_eq!(listed(&d).await.len(), 2);
        assert_eq!(tables(&d).await, 1);
        let table = found(&d).await.unwrap();
        assert_eq!(text(&table, urls::PARENT), d.drive);
        assert_eq!(text(&row, urls::PARENT), table.get_subject().to_string());
        // Every column is a shared property.
        let class = read(&d, &text(&table, urls::CLASSTYPE_PROP)).await;
        assert_eq!(
            class.get_subjects(urls::RECOMMENDS),
            [urls::NAME, STATUS, DUE_DATE, ASSIGNEES, BODY]
        );
    }

    #[tokio::test]
    async fn the_same_id_adds_one_task() {
        let d = Device::new().await;
        let (a, b) = tokio::join!(say(&d, "Call", "one"), say(&d, "Call", "one"));
        assert_eq!(
            [a.unwrap(), b.unwrap()].iter().filter(|new| **new).count(),
            1
        );
        assert_eq!(listed(&d).await.len(), 1);
        assert_eq!(tables(&d).await, 1);
        // Also when it is done by the time of the retry.
        let subject = listed(&d).await[0]["subject"].as_str().unwrap().to_string();
        set_done(&d.node, &NoPush, &subject, true, at(NOW))
            .await
            .unwrap();
        assert!(!say(&d, "Call", "one").await.unwrap());
        assert!(listed(&d).await.is_empty());
        // The same words said again are another task.
        assert!(say(&d, "Call", "two").await.unwrap());
    }

    /// Only the id tells whether a task was added before.
    #[tokio::test]
    async fn a_subtask_of_the_same_name_is_another_task() {
        let d = Device::new().await;
        assert!(say(&d, "Pack", "one").await.unwrap());
        let row = the_task(&d).await.get_subject().to_string();
        let sub = add_subtask(&d.node, &NoPush, &row, "Pack", at(NOW))
            .await
            .unwrap();
        assert_ne!(sub, row);
        assert!(!say(&d, "Pack", "one").await.unwrap());
        assert!(say(&d, "Pack", "two").await.unwrap());
        // The new one is a row of the table, not one more subtask.
        let list = listed(&d).await;
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|t| t["parent_name"] == "Tasks"));
        assert!(refine(&d, "Pack", ("Pack the bags", "2027-01-21", "")).await);
        let sub = read(&d, &sub).await;
        assert_eq!(text(&sub, urls::NAME), "Pack");
        assert!(sub.get(DUE_DATE).is_err());
    }

    #[tokio::test]
    async fn it_goes_into_the_table_the_web_picks() {
        let d = Device::new().await;
        let work = d.store.create_drive("Work").await.unwrap();
        table(&d, &work, "Elsewhere", &[STATUS, ASSIGNEES]).await;
        table(&d, &d.drive, "Books", &[urls::NAME]).await;
        let practice = table(&d, &d.drive, "Practice", &[STATUS, ASSIGNEES]).await;
        let mut board = read(&d, &practice).await;
        board
            .set_unsafe(urls::LOCAL_ID.into(), Value::String(BOARD_ID.into()))
            .unwrap();
        d.node.save_locally(&mut board).await.unwrap();
        let picked = || async { found(&d).await.map(|t| t.get_subject().to_string()) };
        assert_eq!(picked().await, None);
        let plain = table(&d, &d.drive, "Status only", &[STATUS]).await;
        assert_eq!(picked().await, Some(plain));
        let full = table(&d, &d.drive, "Mine", &[STATUS, ASSIGNEES]).await;
        assert_eq!(picked().await, Some(full.clone()));

        let mut r = read(&d, &full).await;
        let defaults = json!({ STATUS: [DOING], "https://unknown.test/p": "x" });
        r.set_unsafe(ROW_DEFAULTS.into(), Value::Json(defaults))
            .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        assert!(say(&d, "Call", "one").await.unwrap());
        assert_eq!(listed(&d).await[0]["parent_name"], "Mine");
        assert_eq!(listed(&d).await[0]["status"], DOING);
    }

    #[tokio::test]
    async fn a_task_table_without_assignees_gets_the_column() {
        let d = Device::new().await;
        let plain = table(&d, &d.drive, "Status only", &[STATUS]).await;
        assert!(say(&d, "Call", "one").await.unwrap());
        assert!(say(&d, "Write", "two").await.unwrap());
        assert_eq!(tables(&d).await, 1);
        let class = text(&read(&d, &plain).await, urls::CLASSTYPE_PROP);
        let class = read(&d, &class).await;
        assert_eq!(class.get_subjects(urls::RECOMMENDS), [STATUS, ASSIGNEES]);
    }

    /// Someone who may not change the columns still gets the task.
    #[tokio::test]
    async fn a_class_of_someone_else_stays_as_it_is() {
        let d = Device::new().await;
        let plain = table(&d, &d.drive, "Status only", &[STATUS]).await;
        let table = read(&d, &plain).await;
        let stranger = Agent::new(Some("Stranger")).unwrap();
        show_assignees(&d.node, &NoPush, &stranger, &table)
            .await
            .unwrap();
        let class = read(&d, &text(&table, urls::CLASSTYPE_PROP)).await;
        assert_eq!(class.get_subjects(urls::RECOMMENDS), [STATUS]);
    }

    #[tokio::test]
    async fn without_the_own_drive_the_task_waits() {
        let d = Device::new().await;
        // Signed in with the secret of a person whose drive did not arrive.
        let other = Agent::new(Some("Other")).unwrap();
        d.store.set_default_agent(other);
        assert!(say(&d, "Call", "one").await.is_err());
        assert_eq!(tables(&d).await, 0);
        d.store.ensure_private_drive().await.unwrap();
        assert!(say(&d, "Call", "one").await.unwrap());
        assert_eq!(listed(&d).await.len(), 1);
    }

    #[tokio::test]
    async fn a_table_that_is_still_arriving_is_waited_for_a_day() {
        let d = Device::new().await;
        let props = vec![(
            urls::CLASSTYPE_PROP,
            Value::AtomicUrl("did:ad:notherenotherenothere".into()),
        )];
        d.store
            .create_resource(urls::TABLE, &d.drive, "Tasks", Some(props))
            .await
            .unwrap();
        assert!(say(&d, "Call", "one").await.is_err());
        assert_eq!(tables(&d).await, 1);
        let later = at(NOW + DAY_MS);
        assert!(add_task(&d.node, &NoPush, "Call", "one", NOW - 5, later)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn everything_said_is_kept_and_nothing_said_is_no_task() {
        let d = Device::new().await;
        assert!(!say(&d, " \n ", "none").await.unwrap());
        assert_eq!(tables(&d).await, 0);
        let long = "a word ".repeat(100);
        assert!(say(&d, &long, "long").await.unwrap());
        let list = listed(&d).await;
        let title = list[0]["title"].as_str().unwrap();
        assert!(title.ends_with('…') && title.chars().count() <= MAX_TITLE);
        let row = read(&d, list[0]["subject"].as_str().unwrap()).await;
        assert_eq!(text(&row, BODY), long.trim());
    }

    /// `(title, due, repeat)` for the task said as "one".
    async fn refine(d: &Device, said: &str, to: (&str, &str, &str)) -> bool {
        let (title, due, repeat) = to;
        let to = Refinement { title, due, repeat };
        refine_task(&d.node, &NoPush, said, "one", to, at(NOW))
            .await
            .unwrap()
    }

    async fn the_task(d: &Device) -> Resource {
        let query = Query::new_prop_val(urls::LOCAL_ID, "one");
        let found = d.store.query(&query).await.unwrap().subjects;
        read(d, found[0].as_str()).await
    }

    #[tokio::test]
    async fn a_task_of_the_page_keeps_its_schedule_over_the_defaults_of_the_table() {
        let d = Device::new().await;
        let work = d.store.create_drive("Work").await.unwrap();
        let table = table(&d, &work, "Mine", &[STATUS, ASSIGNEES]).await;
        let mut r = read(&d, &table).await;
        let defaults = json!({ STATUS: [DOING], DUE_DATE: "2027-02-02" });
        r.set_unsafe(ROW_DEFAULTS.into(), Value::Json(defaults))
            .unwrap();
        d.node.save_locally(&mut r).await.unwrap();
        let weekly = "https://atomicdata.dev/task/v1/weekly";

        for (id, schedule) in [
            ("due", json!({ DUE_DATE: "2027-01-21" })),
            (
                "weekly",
                json!({ DUE_DATE: null, REPEAT: [weekly], REPEAT_ON: "2027-01-21" }),
            ),
        ] {
            let task = || NewTask {
                said: "Call",
                id,
                at: NOW,
                drive: &work,
                schedule: schedule_values(&schedule).unwrap(),
                new_table: NewTable::default(),
            };
            let added = add_to_drive(&d.node, &NoPush, task(), NOW).await.unwrap();
            let Added::Row(row) = added else {
                panic!("{added:?}");
            };
            let row = read(&d, &row).await;
            assert_eq!(text(&row, urls::PARENT), table);
            assert_eq!(row.get_subjects(STATUS), [DOING]);
            for property in [DUE_DATE, REPEAT_ON] {
                let wanted = schedule[property].as_str().unwrap_or_default();
                assert_eq!(text(&row, property), wanted, "{id}");
            }
            assert_eq!(
                row.get_subjects(REPEAT).len(),
                schedule[REPEAT].is_array() as usize
            );
            let again = add_to_drive(&d.node, &NoPush, task(), NOW).await.unwrap();
            assert_eq!(again, Added::Before);
        }
        assert!(schedule_values(&json!({ urls::NAME: "x" })).is_err());
    }

    // NOW is Friday 15 January 2027.
    #[tokio::test]
    async fn a_title_and_a_date_are_applied_once() {
        let d = Device::new().await;
        let said = "donderdag de band plakken";
        say(&d, said, "one").await.unwrap();
        let to = ("Band plakken", "2027-01-21", "");
        assert!(refine(&d, said, to).await);

        let row = &listed(&d).await[0];
        assert_eq!(row["title"], "Band plakken");
        assert_eq!(row["due"], "2027-01-21");
        assert_eq!(row["repeat"], false);
        let task = the_task(&d).await;
        assert_eq!(text(&task, BODY), said);

        // Not again, also not with another answer.
        assert!(!refine(&d, said, to).await);
        assert!(!refine(&d, said, ("Other", "2027-01-22", "")).await);
        let after = the_task(&d).await;
        let last = |r: &Resource| text(r, urls::LAST_COMMIT);
        assert!(!last(&task).is_empty());
        assert_eq!(last(&after), last(&task));
    }

    #[tokio::test]
    async fn a_repeat_has_the_shape_the_web_writes() {
        for (repeat, due, repeat_on, shown) in [
            ("weekly", "", "", "2027-01-17"),
            ("weekly", "2027-01-21", "2027-01-21", "2027-01-21"),
            ("monthly", "2027-02-01", "2027-02-01", "2027-02-01"),
            ("daily", "2027-01-21", "", "2027-01-15"),
        ] {
            let d = Device::new().await;
            say(&d, "planten water geven", "one").await.unwrap();
            let to = ("Planten water geven", due, repeat);
            assert!(refine(&d, "planten water geven", to).await);
            let task = the_task(&d).await;
            let tag = format!("https://atomicdata.dev/task/v1/{repeat}");
            assert_eq!(task.get_subjects(REPEAT), [tag]);
            assert_eq!(text(&task, REPEAT_ON), repeat_on, "{repeat} {due}");
            assert!(task.get(DUE_DATE).is_err());
            assert_eq!(task.get_subjects(STATUS), [TODO]);
            let row = &listed(&d).await[0];
            assert_eq!(row["repeat"], true);
            assert_eq!(row["due"], shown, "{repeat} {due}");
        }
    }

    #[tokio::test]
    async fn a_task_someone_touched_is_left_alone() {
        let to = ("Better", "2027-01-21", "");
        for (property, value) in [
            (urls::NAME, Value::String("Mine".into())),
            (DUE_DATE, Value::Date("2027-03-01".into())),
            (
                REPEAT,
                Value::ResourceArray(vec!["https://atomicdata.dev/task/v1/daily".into()]),
            ),
            (ASSIGNEES, Value::ResourceArray(vec![])),
        ] {
            let d = Device::new().await;
            say(&d, "Call", "one").await.unwrap();
            let mut task = the_task(&d).await;
            task.set_unsafe(property.into(), value).unwrap();
            d.node.save_locally(&mut task).await.unwrap();
            assert!(!refine(&d, "Call", to).await, "{property}");
            assert!(the_task(&d).await.get(BODY).is_err());
        }

        let d = Device::new().await;
        assert!(!refine(&d, "Call", to).await, "no such task");
        say(&d, "Call", "one").await.unwrap();
        let subject = the_task(&d).await.get_subject().to_string();
        set_done(&d.node, &NoPush, &subject, true, at(NOW))
            .await
            .unwrap();
        assert!(!refine(&d, "Call", to).await, "done");

        let d = Device::new().await;
        say(&d, "Call", "one").await.unwrap();
        let subject = the_task(&d).await.get_subject().to_string();
        crate::trash::trash(&d.store, &subject, &d.drive)
            .await
            .unwrap();
        assert!(!refine(&d, "Call", to).await, "in the trash");
    }

    #[tokio::test]
    async fn the_words_are_kept_once_beside_an_own_description() {
        let d = Device::new().await;
        say(&d, "call jan tomorrow", "one").await.unwrap();
        let mut task = the_task(&d).await;
        task.set_unsafe(BODY.into(), Value::Markdown("His new number".into()))
            .unwrap();
        d.node.save_locally(&mut task).await.unwrap();
        assert!(refine(&d, "call jan tomorrow", ("Call Jan", "2027-01-16", "")).await);
        let body = text(&the_task(&d).await, BODY);
        assert_eq!(body, "His new number\n\ncall jan tomorrow");

        // A long text is there already, and the same title needs none.
        let d = Device::new().await;
        let long = "a word ".repeat(100);
        say(&d, &long, "one").await.unwrap();
        assert!(refine(&d, &long, ("Words", "", "")).await);
        assert_eq!(text(&the_task(&d).await, BODY), long.trim());
        let d = Device::new().await;
        say(&d, "Call", "one").await.unwrap();
        assert!(!refine(&d, "Call", ("Call", "", "")).await);
        assert!(refine(&d, "Call", ("Call", "2027-01-16", "")).await);
        assert!(the_task(&d).await.get(BODY).is_err());
    }

    #[tokio::test]
    async fn an_answer_that_makes_no_sense_writes_nothing() {
        let d = Device::new().await;
        say(&d, "Call", "one").await.unwrap();
        for (due, repeat) in [("", "fortnightly"), ("soon", "")] {
            let to = Refinement {
                title: "Better",
                due,
                repeat,
            };
            let result = refine_task(&d.node, &NoPush, "Call", "one", to, at(NOW)).await;
            assert!(result.is_err());
        }
        assert_eq!(text(&the_task(&d).await, urls::NAME), "Call");
    }
}
