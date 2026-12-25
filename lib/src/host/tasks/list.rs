//! The tasks of a set of drives, for the `tasks` command of the agent shell
//! ([`crate::verbs`]): everybody's, where [`super::my_tasks`] has one
//! person's. What counts as a task, as done and as due is the same code.
//!
//! The reader is a connection's own agent, which sees less than this store
//! holds: a task, and the name of a table, a person or a tag, is only listed
//! when that agent may read it.

use super::*;
use crate::{
    hierarchy::check_read,
    verbs::{TaskFilter, TaskList},
};

/// The tasks one list looks at before it says it stopped.
const CANDIDATES: usize = 5_000;

/// Reads as one agent, each resource once.
struct Reader<'a> {
    store: LocalStore<'a>,
    agent: &'a ForAgent,
    seen: HashMap<String, Option<Resource>>,
}

impl Reader<'_> {
    async fn get(&mut self, subject: &str) -> Option<Resource> {
        if subject.is_empty() {
            return None;
        }
        if let Some(known) = self.seen.get(subject) {
            return known.clone();
        }
        let found = match row_resource(self.store.0, &Subject::from(subject)).await {
            Some(resource) if check_read(&self.store, &resource, self.agent).await.is_ok() => {
                Some(resource)
            }
            _ => None,
        };
        self.seen.insert(subject.to_string(), found.clone());
        found
    }

    async fn name(&mut self, subject: &str) -> Option<String> {
        self.get(subject)
            .await
            .map(|resource| name_of(&resource))
            .filter(|name| !name.trim().is_empty())
    }

    /// The readable members of a query over one drive, without the trash.
    async fn members(&self, property: &str, value: Option<&str>, drive: &str) -> Vec<String> {
        let mut query = Query::new();
        query.property = Some(property.to_string());
        query.value = value.map(|value| Value::AtomicUrl(value.into()));
        query.drive = Some(Subject::from(drive));
        query.for_agent = self.agent.clone();
        query.include_nested = false;
        query.exclude_trashed = true;
        query.limit = Some(CANDIDATES);
        query.count_limit = Some(1);
        self.store
            .0
            .query(&query)
            .await
            .map(|found| found.subjects.iter().map(ToString::to_string).collect())
            .unwrap_or_default()
    }

    /// Whether `resource` is a task in a list that is not asked for somebody's.
    async fn is_task(&mut self, resource: &Resource) -> bool {
        let class = self.get(&super::super::rows::first_class(resource)).await;
        shows_as_task(resource, class.as_ref())
    }

    /// Whether the rows of `table` are tasks: it has a task workflow, or its
    /// rows show as tasks.
    async fn holds_tasks(&mut self, table: &Resource) -> bool {
        if !text(table, STATUS_PROPERTY).is_empty() {
            return true;
        }
        match self.get(&text(table, urls::CLASSTYPE_PROP)).await {
            Some(class) => class_has_tasks(&class),
            None => false,
        }
    }
}

/// The tasks in `drives` that `reader` may read and that pass `filter`: open
/// ones first, by due date (none last), then the oldest first. `person` is who
/// a goal that everybody meets on their own is counted for. `stop` ends the
/// list early, when its caller's budget has run out.
///
/// Each is `{"@id", "name", "assignees"}` with, where there is one, `status`
/// (the tag's name), `done`, `due`, `repeat`, `progress`, `table`, `drive`
/// (names), `subtasks` (`2/4`) and `subtaskOf`. Without `assignee` or `table`,
/// a subtask is listed when it has a status or an assignee of its own.
pub async fn list_tasks(
    store: &Db,
    reader: &ForAgent,
    person: &str,
    drives: &[String],
    filter: &TaskFilter,
    clock: Clock,
    stop: &dyn Fn() -> AtomicResult<()>,
) -> AtomicResult<TaskList> {
    let mut read = Reader {
        store: LocalStore(store, reader.clone()),
        agent: reader,
        seen: HashMap::new(),
    };
    let roots = drive_roots(store, drives);
    let counted_for = filter.assignee.as_deref().unwrap_or(person);

    let mut candidates: Vec<String> = Vec::new();
    if let Some(agent) = &filter.assignee {
        candidates = assigned_subjects(store, agent).await?;
    } else if let Some(table) = &filter.table {
        let drive = read
            .get(table)
            .await
            .and_then(|table| table.get_drive())
            .map_or_else(|| table.clone(), |drive| drive.to_string());
        candidates = read.members(urls::PARENT, Some(table), &drive).await;
    } else {
        for drive in &roots {
            for table in read.members(urls::IS_A, Some(urls::TABLE), drive).await {
                stop()?;
                let Some(resource) = read.get(&table).await else {
                    continue;
                };
                if read.holds_tasks(&resource).await {
                    candidates.extend(read.members(urls::PARENT, Some(&table), drive).await);
                }
            }
            for property in [STATUS, ASSIGNEES] {
                candidates.extend(read.members(property, None, drive).await);
            }
        }
    }

    let mut drive_cache = DriveCache::default();
    let mut seen = HashSet::new();
    let mut statuses: Vec<String> = Vec::new();
    let mut found: Vec<(bool, String, i64, Json)> = Vec::new();
    let mut looked_at = 0;
    let mut cut = false;
    for subject in candidates {
        if !seen.insert(canonicalize_scheme(&subject)) {
            continue;
        }
        stop()?;
        if looked_at == CANDIDATES {
            cut = true;
            break;
        }
        let Some(resource) = read.get(&subject).await else {
            continue;
        };
        let assigned = !resource.get_subjects(ASSIGNEES).is_empty();
        if !(assigned || read.is_task(&resource).await) {
            continue;
        }
        if let Some(agent) = &filter.assignee {
            if !is_assigned_to(&resource, agent) {
                continue;
            }
        }
        let parent_subject = text(&resource, urls::PARENT);
        if let Some(table) = &filter.table {
            if !same(&parent_subject, table) {
                continue;
            }
        }
        let drive = drive_cache.of(store, &resource);
        if !roots.iter().any(|root| same(root, &drive)) {
            continue;
        }
        looked_at += 1;

        let standing = Standing::of(store, &resource, counted_for, clock).await;
        let done = standing.closed;
        match filter.open {
            Some(true) if done || standing.parent_closed => continue,
            Some(false) if !done => continue,
            _ => {}
        }
        let due = if done {
            String::new()
        } else {
            due_of(&resource, standing.progress.as_ref(), clock)
        };
        if let Some(by) = &filter.due {
            if due.is_empty() || due.as_str() > by.as_str() {
                continue;
            }
        }
        let status = status_name(&mut read, &resource, &parent_subject, done).await;
        if let Some(status) = &status {
            if !statuses.contains(status) {
                statuses.push(status.clone());
            }
        }
        if let Some(wanted) = &filter.status {
            if status.as_ref().map(|s| s.to_lowercase()) != Some(wanted.to_lowercase()) {
                continue;
            }
        }

        // What a task is about gives it its title, when the reader may see that.
        let about = text(&resource, urls::ABOUT);
        let target = about.split('#').next().unwrap_or_default().to_string();
        let mut name = name_of(&resource);
        if target.is_empty() || read.get(&target).await.is_some() {
            name = task_link(store, &resource, &subject).await.title;
        }
        let mut assignees = Vec::new();
        for agent in resource.get_subjects(ASSIGNEES) {
            assignees.push(read.name(&agent).await.unwrap_or(agent));
        }
        let mut row = json!({"@id": subject, "name": name, "assignees": assignees});
        let mut put = |key: &str, value: Option<Json>| {
            if let Some(value) = value {
                row[key] = value;
            }
        };
        put("status", status.map(Json::from));
        put("done", done.then_some(json!(true)));
        put("due", (!due.is_empty()).then(|| json!(due)));
        put("repeat", frequency(&resource).map(|_| json!(true)));
        put(
            "progress",
            standing
                .progress
                .map(|p| p.label())
                .filter(|label| !label.is_empty())
                .map(Json::from),
        );
        let subtasks = subtasks(store, &resource, counted_for, clock).await?;
        if !subtasks.is_empty() {
            let ticked = subtasks.iter().filter(|s| s["done"] == true).count();
            put(
                "subtasks",
                Some(json!(format!("{ticked}/{}", subtasks.len()))),
            );
        }
        put("drive", read.name(&drive).await.map(Json::from));
        // The table of a subtask is the one its task is in.
        let mut table = parent_subject;
        if let Some(parent) = standing.parent {
            let parent_id = parent.get_subject().to_string();
            if read.get(&parent_id).await.is_some() {
                table = text(&parent, urls::PARENT);
                put("subtaskOf", Some(json!(parent_id)));
            }
        }
        if !same(&table, &drive) {
            put("table", read.name(&table).await.map(Json::from));
        }
        let created = time(&resource, urls::CREATED_AT).unwrap_or(i64::MAX);
        found.push((done, due, created, row));
    }
    found.sort_by(|a, b| {
        (a.0, a.1.is_empty(), &a.1, a.2, a.3["@id"].as_str()).cmp(&(
            b.0,
            b.1.is_empty(),
            &b.1,
            b.2,
            b.3["@id"].as_str(),
        ))
    });
    Ok(TaskList {
        tasks: found.into_iter().map(|(_, _, _, row)| row).collect(),
        statuses,
        cut,
    })
}

/// The drives of what was shared: a drive itself, or the one a shared folder
/// is in. Its tasks outside that folder are not readable, so not listed.
fn drive_roots(store: &Db, shared: &[String]) -> Vec<String> {
    let mut roots: Vec<String> = Vec::new();
    let mut cache = DriveCache::default();
    for subject in shared {
        let root = store
            .get_resource_shallow(&Subject::from(subject.as_str()))
            .map(|resource| cache.of(store, &resource))
            .unwrap_or_default();
        let root = if root.is_empty() { subject } else { &root };
        if !roots.iter().any(|known| same(known, root)) {
            roots.push(root.clone());
        }
    }
    roots
}

/// The name of a task's status: of its table's own status property, else of
/// the shared one. A repeating task has none until it is done for now.
async fn status_name(
    read: &mut Reader<'_>,
    task: &Resource,
    parent: &str,
    done: bool,
) -> Option<String> {
    if frequency(task).is_some() {
        return done.then(|| "Done".to_string());
    }
    let own = match read.get(parent).await {
        Some(table) => text(&table, STATUS_PROPERTY),
        None => String::new(),
    };
    for property in [own.as_str(), STATUS] {
        if let Some(tag) = task.get_subjects(property).first() {
            return Some(match read.name(tag).await {
                Some(name) => name,
                None => tag.rsplit('/').next().unwrap_or(tag).to_string(),
            });
        }
    }
    None
}

/// Whether `resource` can be ticked off: it shows as a task, or somebody is
/// responsible for it.
pub async fn is_task(store: &Db, resource: &Resource) -> bool {
    let class = super::super::rows::first_class(resource);
    let class = row_resource(store, &Subject::from(class.as_str())).await;
    !resource.get_subjects(ASSIGNEES).is_empty() || shows_as_task(resource, class.as_ref())
}

/// Writes done or open into `resource`, as [`super::set_done`] does, and
/// leaves saving it to the caller. `signer` signs that; `person` is who it
/// acts for, and whose check-in it is on a goal everybody meets on their own.
/// The person's timer is left alone. Returns whether anything changed.
pub async fn mark_done(
    store: &Db,
    resource: &mut Resource,
    signer: &str,
    person: &str,
    done: bool,
    clock: Clock,
) -> AtomicResult<bool> {
    let actor = if routines::personal(resource, clock) {
        person
    } else {
        signer
    };
    let check = routines::CheckIn {
        id: &random_string(32),
        at: clock.now,
        skip: false,
    };
    mark(store, resource, actor, done, &check, clock).await
}
