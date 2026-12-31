//! `tasks`, `finish` and `reopen`: the work in every shared drive, and ticking
//! it off. What a task is and what done means is decided by the apps' own
//! code (`crate::host::tasks`), which only a backend that holds the store can
//! run: see [`Backend::tasks`].

use serde_json::{json, Value};

use super::{
    drive_or_default, emit, halt, note, read::display_name, subject_arg, write::commit, Backend,
    Cx, Format,
};
use crate::{errors::AtomicResult, Storelike};

/// Which tasks to list. Empty lists all of them.
#[derive(Clone, Debug, Default)]
pub struct TaskFilter {
    /// Assigned to this agent.
    pub assignee: Option<String>,
    /// The name of its status, in any case.
    pub status: Option<String>,
    /// Only what is left to do now, or only what is done.
    pub open: Option<bool>,
    /// Due on or before this day, `YYYY-MM-DD`.
    pub due: Option<String>,
    /// Rows of this table, or subtasks of this task.
    pub table: Option<String>,
}

/// What [`Backend::tasks`] found.
#[derive(Debug, Default)]
pub struct TaskList {
    pub tasks: Vec<Value>,
    /// The statuses of the tasks it looked at, for a status that matched none.
    pub statuses: Vec<String>,
    /// There were more tasks than it looks at.
    pub cut: bool,
}

/// `tasks` as the command line gives it: names or subjects.
#[derive(Default)]
pub struct TasksOpts {
    pub mine: bool,
    pub assignee: Option<String>,
    pub status: Option<String>,
    pub open: Option<bool>,
    pub due: Option<String>,
    pub table: Option<String>,
    pub drive: Option<String>,
    pub limit: usize,
    pub full_ids: bool,
}

/// Today, tomorrow or yesterday (UTC), or a date, as `YYYY-MM-DD`.
fn day(given: &str, now: i64) -> AtomicResult<String> {
    let today = now.div_euclid(86_400_000);
    let day = match given.trim().to_lowercase().as_str() {
        "yesterday" => today - 1,
        "today" | "now" => today,
        "tomorrow" => today + 1,
        date => crate::aggregate::days_from_iso_date(date)
            .filter(|_| date.len() == 10)
            .ok_or_else(|| {
                format!("--due takes a date (YYYY-MM-DD), today or tomorrow, not '{given}'")
            })?,
    };
    let (year, month, day) = crate::aggregate::civil_from_days(day);
    Ok(format!("{year:04}-{month:02}-{day:02}"))
}

/// The one of `candidates` with this name, or the subject given.
async fn named<B: Backend>(
    b: &B,
    what: &str,
    given: &str,
    candidates: &[String],
) -> AtomicResult<String> {
    if given.contains(':') {
        return Ok(given.to_string());
    }
    let mut names = Vec::new();
    for subject in candidates {
        let Ok(resource) = b.get_json(subject).await else {
            continue;
        };
        if let Some(name) = display_name(&resource, b.store()).await.as_str() {
            names.push((name.to_string(), subject.clone()));
        }
    }
    let wanted = given.trim().to_lowercase();
    let found: Vec<&(String, String)> = names
        .iter()
        .filter(|(name, _)| name.to_lowercase() == wanted)
        .collect();
    match found.as_slice() {
        [(_, subject)] => Ok(subject.clone()),
        [] => Err(format!(
            "No {what} '{given}'. There {}",
            match names.len() {
                0 => "are none.".to_string(),
                _ => format!("is: {}.", listed(&names)),
            }
        )
        .into()),
        many => Err(format!(
            "{} {what}s are called '{given}'. Pass the subject of the one you mean: {}.",
            many.len(),
            listed(many.iter().copied())
        )
        .into()),
    }
}

/// `Anna (atomic:agent:...), Bram (...)`, at most twenty.
pub(super) fn listed<'a>(names: impl IntoIterator<Item = &'a (String, String)>) -> String {
    let all: Vec<String> = names
        .into_iter()
        .map(|(name, subject)| format!("{name} ({subject})"))
        .collect();
    let more = all.len().saturating_sub(20);
    let mut text = all[..all.len() - more].join(", ");
    if more > 0 {
        text.push_str(&format!(" and {more} more"));
    }
    text
}

/// `tasks`: one line per task, open ones first, by due date.
pub async fn tasks<B: Backend>(cx: Cx<'_, B>, opts: TasksOpts, format: Format) -> AtomicResult<()> {
    let shared = cx.b.drives();
    let drives = match &opts.drive {
        Some(drive) => vec![named(cx.b, "drive", drive, &shared).await?],
        None if shared.is_empty() => vec![drive_or_default(cx, None)?],
        None => shared,
    };
    let assignee = match &opts.assignee {
        Some(_) if opts.mine => return Err("Give --mine or --assignee, not both.".into()),
        Some(name) => Some(super::people::person_named(cx.b, name, &drives).await?),
        None if opts.mine => Some(cx.b.person()?),
        None => None,
    };
    let table = match &opts.table {
        Some(name) if !name.contains(':') => {
            let mut tables = Vec::new();
            for drive in &drives {
                let params = [
                    ("property", crate::urls::IS_A.to_string()),
                    ("value", crate::urls::TABLE.to_string()),
                    ("page_size", "1000".to_string()),
                    ("drive", drive.clone()),
                ];
                for table in super::read::members(cx.b, &params, "the tables").await? {
                    if let Some(subject) = table["@id"].as_str() {
                        tables.push(subject.to_string());
                    }
                }
            }
            Some(named(cx.b, "table", name, &tables).await?)
        }
        given => given.clone(),
    };
    let filter = TaskFilter {
        assignee,
        status: opts.status.clone(),
        open: opts.open,
        due: match &opts.due {
            Some(date) => Some(day(date, crate::utils::now())?),
            None => None,
        },
        table,
    };
    let found = cx.b.tasks(&drives, &filter, &|| halt(cx)).await?;
    if let (true, Some(status)) = (found.tasks.is_empty(), &opts.status) {
        let known = |s: &String| s.to_lowercase() == status.to_lowercase();
        if !found.statuses.is_empty() && !found.statuses.iter().any(known) {
            return Err(format!(
                "No task has the status '{status}'. The statuses here: {}.",
                found.statuses.join(", ")
            )
            .into());
        }
    }
    if found.cut {
        note!(
            cx,
            "There are more tasks than one call looks at. Narrow with --assignee, --table or --drive to reach the rest."
        );
    }
    let total = found.tasks.len();
    if total > opts.limit {
        note!(
            cx,
            "{} of {total} tasks. More with --limit {total}.",
            opts.limit
        );
    }
    let mut rows: Vec<Value> = found.tasks.into_iter().take(opts.limit).collect();
    if !opts.full_ids {
        for row in &mut rows {
            super::refs::shorten(cx.b, row).await;
        }
    }
    emit(cx.io, &rows, format, false, task_line);
    Ok(())
}

fn task_line(row: &Value) -> String {
    let text = |key: &str| row[key].as_str().unwrap_or_default().to_string();
    format!(
        "{: <40} {: <10} {: <10} {}",
        text("name"),
        if row["done"] == true {
            "Done".to_string()
        } else {
            text("status")
        },
        text("due"),
        text("@id")
    )
}

/// `finish SUBJECT...` and `reopen SUBJECT...`: one commit each. A repeating
/// task is done for its current period only.
pub async fn mark<B: Backend>(cx: Cx<'_, B>, subjects: &[String], done: bool) -> AtomicResult<()> {
    for given in subjects {
        halt(cx)?;
        let subject = subject_arg(cx, given)?;
        let mut task = cx.b.fetch(&subject).await?;
        // Before anything else, so a connection that may only read hears why.
        cx.b.agent()?;
        if !cx.b.mark_done(&mut task, done).await? {
            note!(
                cx,
                "{subject} was already {}; nothing was saved.",
                if done { "done" } else { "open" }
            );
        }
        commit(cx, &mut task, &subject).await?;
        let mut row = json!({"@id": subject, "done": done});
        let store = cx.b.store();
        if let Ok(name) = task.get(crate::urls::NAME) {
            row["name"] = json!(name.to_string());
        } else if let Ok(json) = task.to_json_ad(Some(&store.get_server_url())) {
            let json: Value = serde_json::from_str(&json)?;
            if let Some(name) = display_name(&json, store).await.as_str() {
                row["name"] = json!(name);
            }
        }
        cx.io.line(&row.to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_day() {
        let now = 1_800_000_000_000; // 2027-01-15
        assert_eq!(day("today", now).unwrap(), "2027-01-15");
        assert_eq!(day("Tomorrow", now).unwrap(), "2027-01-16");
        assert_eq!(day("2026-02-28", now).unwrap(), "2026-02-28");
        for bad in ["soon", "2026", "2026-2-1", ""] {
            assert!(day(bad, now).is_err(), "{bad}");
        }
    }
}
