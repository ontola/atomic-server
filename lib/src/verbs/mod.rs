//! The data verbs: `ls`, `cat`, `query`, `search`, `tasks`, `create`, `set`,
//! `finish`, `reopen`, `remove`, `destroy`, `share`, `call`, `log` and `revert`. They are written once,
//! here, against a [`Backend`]: where resources are read from and where
//! commits go. `atomic-cli` runs them against a server over HTTP; the agent
//! shell ([`crate::shell`]) runs them in-process against a
//! [`Db`](crate::Db) with the calling agent's rights ([`DbBackend`]).
//!
//! A verb prints NDJSON keyed by property shortname and reports failure as
//! an error whose message says what to do next.

use std::collections::HashMap;

use serde_json::{Map, Value};

use crate::{agents::Agent, errors::AtomicResult, urls, Commit, Resource, Storelike};

mod args;
mod call;
#[cfg(feature = "db")]
mod db;
mod history;
#[cfg(feature = "shell")]
mod host;
mod people;
mod read;
mod refs;
mod tasks;
mod write;

pub use args::{help, run, HELP, VERBS};
/// For a host that implements [`CommitGate`] or [`Exports`].
pub use async_trait::async_trait;
pub use call::{build_args, call, call_body, list_exports};
#[cfg(feature = "db")]
pub use db::{
    change_of, changes_sharing, classes_in, expand_refs, CommitGate, DbBackend, Exports,
    LocalStore, WEBSITE_REFUSED, WEB_SHARING_REFUSED,
};
pub use history::{iso_time, log, parse_version, revert, versions, Version};
#[cfg(feature = "shell")]
pub use host::{tool_description, ShellHost};
pub use people::{agents_by_name, holds_agents};
pub use read::{
    cat, class_label, class_names, collection_members, common_class, display_name, ls,
    parse_condition, query, resolve_class, resolve_property, search, CatOpts, LsOpts, QueryOpts,
    SearchArgs,
};
pub use tasks::{tasks, TaskFilter, TaskList, TasksOpts};
pub use write::{
    create, destroy, expects, fetch, json_value, pairs, parse_value, property_value, remove,
    row_defaults, set, share, subject_arg, typed_values, CreateOpts, ShareOpts, ROW_DEFAULTS,
};

/// Where the verbs read and write.
#[async_trait::async_trait(?Send)]
pub trait Backend {
    /// Resolves classes and properties, and signs commits against.
    type Store: Storelike;

    fn store(&self) -> &Self::Store;

    /// The agent that signs writes. An error when this connection may only read.
    fn agent(&self) -> AtomicResult<&Agent>;

    /// The drive used when a verb gets none.
    fn default_drive(&self) -> Option<String>;

    /// Every drive this connection works with, the default one first.
    fn drives(&self) -> Vec<String> {
        self.default_drive().into_iter().collect()
    }

    /// The classes defined in a drive, as JSON-AD, read as the agent.
    async fn classes(&self, drive: &str) -> AtomicResult<Vec<Value>> {
        let params = [
            ("property", urls::IS_A.to_string()),
            ("value", urls::CLASS.to_string()),
            ("include_nested", "true".to_string()),
            ("page_size", "500".to_string()),
            ("drive", drive.to_string()),
        ];
        read::members(self, &params, "the classes in the drive").await
    }

    /// The person behind this connection: who `tasks --mine` is about. The
    /// agent itself, unless it acts for somebody.
    fn person(&self) -> AtomicResult<String> {
        Ok(self.agent()?.subject.to_string())
    }

    /// The verbs that do not work here, left out of what a model is told.
    fn without(&self) -> &[&str] {
        &["tasks", "finish", "reopen"]
    }

    /// The tasks in these drives that the agent may read. `stop` ends it when
    /// the caller's budget has run out.
    async fn tasks(
        &self,
        _drives: &[String],
        _filter: &TaskFilter,
        _stop: &dyn Fn() -> AtomicResult<()>,
    ) -> AtomicResult<TaskList> {
        Err("Tasks cannot be listed here. Use: query --class CLASS".into())
    }

    /// Writes done or open into a task that was fetched, without saving it.
    /// `false` when it was so already.
    async fn mark_done(&self, _task: &mut Resource, _done: bool) -> AtomicResult<bool> {
        Err("Tasks cannot be marked done here. Set their status instead.".into())
    }

    /// Whether this host deletes `subject` itself, after the script: it asks
    /// the person first. `false`: the verb deletes it now.
    fn deletes_later(&self, _subject: &str) -> bool {
        false
    }

    /// How many children of a resource the agent may read (`"500+"` when
    /// there are more than it counts). `None` where counting is not cheap.
    async fn items(&self, _subject: &str) -> Option<Value> {
        None
    }

    /// A subject as a listing prints it.
    async fn short(&self, subject: &str) -> String {
        subject.to_string()
    }

    /// Text a verb was given, with the short refs in it written out.
    async fn expand(&self, text: &str) -> AtomicResult<String> {
        Ok(text.to_string())
    }

    /// What goes before a verb in a hint: `atomic-cli ` on the command line,
    /// nothing in the shell.
    fn prefix(&self) -> &str {
        ""
    }

    /// A name the person gave a subject (`atomic-cli list`).
    fn bookmark(&self, _name: &str) -> Option<String> {
        None
    }

    /// `(shortname, subject)` of the classes (`urls::CLASS`) or properties
    /// (`urls::PROPERTY`) known without asking the drive.
    fn known_terms(&self, kind: &str) -> Vec<(String, String)> {
        builtin_terms(kind)
    }

    /// A resource as JSON-AD, Loro state included, read as the agent.
    async fn get_json(&self, subject: &str) -> AtomicResult<Value>;

    /// A `/query` collection for these parameters, as JSON-AD.
    async fn query(&self, params: &[(&str, String)], what: &str) -> AtomicResult<Value>;

    /// Full-text hits inside `scope`, best first, as JSON-AD.
    async fn search(&self, text: &str, scope: &str, limit: usize) -> AtomicResult<Vec<Value>>;

    /// The resource with its Loro state, to edit on top of.
    async fn fetch(&self, subject: &str) -> AtomicResult<Resource>;

    /// Sends a signed commit through the rights check. `what` names it in errors.
    async fn post_commit(&self, commit: &Commit, what: &str) -> AtomicResult<()>;

    /// The verified signer per change token of a resource's history. Empty
    /// when none were kept or the agent may not read them.
    async fn signers(&self, subject: &str) -> HashMap<String, String>;

    /// Runs an app's export; returns its result.
    async fn call_export(
        &self,
        drive: &str,
        interface: &str,
        function: &str,
        args: Map<String, Value>,
    ) -> AtomicResult<Value>;

    /// The exports the apps in a drive declare.
    async fn exports(&self, drive: &str) -> AtomicResult<Vec<Value>>;
}

/// Where a verb prints and what it reads from stdin.
pub trait Io {
    /// A line on stdout.
    fn line(&self, text: &str);
    /// A line on stderr: a remark, not a failure.
    fn note(&self, text: &str);
    /// All of stdin.
    fn stdin(&self) -> AtomicResult<String>;
    /// Why a verb should stop now, when its caller has a budget that ran
    /// out (time, output). A verb asks before every row it reads or writes.
    fn stop(&self) -> Option<String> {
        None
    }
    /// The most rows one call may ask for.
    fn most_rows(&self) -> usize {
        usize::MAX
    }
}

/// Ends the verb when its caller's budget has run out.
pub(crate) fn halt<B: Backend>(cx: Cx<'_, B>) -> AtomicResult<()> {
    match cx.io.stop() {
        Some(why) => Err(why.into()),
        None => Ok(()),
    }
}

/// What every verb gets: its backend and its streams.
pub struct Cx<'a, B: Backend> {
    pub b: &'a B,
    pub io: &'a dyn Io,
}

impl<B: Backend> Clone for Cx<'_, B> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<B: Backend> Copy for Cx<'_, B> {}

impl<B: Backend> Cx<'_, B> {
    /// All of stdin, with the short refs in it written out.
    async fn stdin(&self) -> AtomicResult<String> {
        self.b.expand(&self.io.stdin()?).await
    }
}

macro_rules! note {
    ($cx:expr, $($arg:tt)*) => {
        $cx.io.note(&format!($($arg)*))
    };
}
pub(crate) use note;

/// How rows are printed.
#[derive(Copy, Clone, PartialEq, Eq, Debug)]
pub enum Format {
    /// One compact JSON object per line.
    Ndjson,
    /// One JSON value (an array for lists).
    Json,
    /// For people.
    Pretty,
}

impl Format {
    pub fn parse(name: &str) -> AtomicResult<Self> {
        match name {
            "ndjson" => Ok(Self::Ndjson),
            "json" => Ok(Self::Json),
            "pretty" => Ok(Self::Pretty),
            other => Err(format!("--as takes ndjson, json or pretty, not '{other}'").into()),
        }
    }
}

/// Prints rows in `format`. `single`: `json` prints the one row itself, not
/// an array of one. `pretty` renders each row with `human`.
pub fn emit(
    io: &dyn Io,
    rows: &[Value],
    format: Format,
    single: bool,
    human: impl Fn(&Value) -> String,
) {
    match format {
        Format::Ndjson => {
            for row in rows {
                io.line(&row.to_string());
            }
        }
        Format::Json => {
            let value = match rows {
                [one] if single => one.clone(),
                _ => Value::Array(rows.to_vec()),
            };
            io.line(&serde_json::to_string_pretty(&value).unwrap_or_default());
        }
        Format::Pretty => {
            for row in rows {
                io.line(&human(row));
            }
        }
    }
}

/// The drive to work in: the one given, else the backend's default.
pub fn drive_or_default<B: Backend>(cx: Cx<'_, B>, given: Option<String>) -> AtomicResult<String> {
    let p = cx.b.prefix();
    given.or_else(|| cx.b.default_drive()).ok_or_else(|| {
        format!("No drive given and none configured. Pass --drive <subject>; the drives you can read are listed by: {p}query --class drive --drive <any drive>")
            .into()
    })
}

/// A JSON-AD object with its keys as property shortnames (where the property
/// can be read and the shortname is not taken twice), `@id` kept. The Loro
/// state and the genesis certificate are left out: base64 nobody greps.
pub async fn keyed_by_shortname(json_ad: &Value, store: &impl Storelike, full_urls: bool) -> Value {
    let Some(object) = json_ad.as_object() else {
        return json_ad.clone();
    };
    let mut keyed = Map::new();
    for (key, value) in object {
        if key == urls::LORO_UPDATE || key == urls::GENESIS {
            continue;
        }
        let mut name = key.clone();
        if !full_urls && key != "@id" {
            if let Ok(property) = store.get_property(key).await {
                if !object.contains_key(&property.shortname)
                    && !keyed.contains_key(&property.shortname)
                {
                    name = property.shortname;
                }
            }
        }
        keyed.insert(name, value.clone());
    }
    Value::Object(keyed)
}

/// `key  value` lines, `@id` first, for a person reading a resource.
pub fn human_resource(row: &Value) -> String {
    let mut lines = Vec::new();
    if let Some(id) = row.get("@id").and_then(Value::as_str) {
        lines.push(format!("{0: <15}{1}", "@id", id));
    }
    if let Some(object) = row.as_object() {
        for (key, value) in object.iter().filter(|(k, _)| *k != "@id") {
            let shown = match value {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            lines.push(format!("{0: <15}{1}", key, shown));
        }
    }
    lines.push(String::new());
    lines.join("\n")
}

/// `(shortname, subject)` of the built-in classes or properties, read once
/// from the embedded default ontology.
pub fn builtin_terms(kind: &str) -> Vec<(String, String)> {
    static TERMS: std::sync::OnceLock<Vec<(bool, String, String)>> = std::sync::OnceLock::new();
    let terms = TERMS.get_or_init(|| {
        let mut terms = Vec::new();
        // The base models (class, property, name, ...) are built in code.
        let base = futures::executor::block_on(async {
            let store = crate::Store::init().await?;
            crate::populate::populate_base_models(&store).await?;
            AtomicResult::Ok(store)
        });
        if let Ok(store) = base {
            for resource in store.all_resources(true) {
                let Ok(crate::Value::Slug(shortname) | crate::Value::String(shortname)) =
                    resource.get(urls::SHORTNAME)
                else {
                    continue;
                };
                let subject = resource.get_subject().to_string();
                if resource.has_class(urls::CLASS) {
                    terms.push((true, shortname.clone(), subject));
                } else if resource.has_class(urls::PROPERTY) {
                    terms.push((false, shortname.clone(), subject));
                }
            }
        }
        for json in crate::populate::default_files() {
            let Ok(Value::Array(items)) = serde_json::from_str::<Value>(json) else {
                continue;
            };
            for item in items {
                let is = |class: &str| {
                    item.get(urls::IS_A)
                        .and_then(Value::as_array)
                        .is_some_and(|list| list.iter().any(|c| c == class))
                };
                let (Some(subject), Some(shortname)) = (
                    item.get("@id").and_then(Value::as_str),
                    item.get(urls::SHORTNAME).and_then(Value::as_str),
                ) else {
                    continue;
                };
                if is(urls::CLASS) {
                    terms.push((true, shortname.to_string(), subject.to_string()));
                } else if is(urls::PROPERTY) {
                    terms.push((false, shortname.to_string(), subject.to_string()));
                }
            }
        }
        terms
    });
    let classes = kind == urls::CLASS;
    terms
        .iter()
        .filter(|(is_class, _, _)| *is_class == classes)
        .map(|(_, shortname, subject)| (shortname.clone(), subject.clone()))
        .collect()
}

/// The closest of `candidates` to `wanted`, if it is close enough to be a typo.
pub fn did_you_mean<'a>(
    wanted: &str,
    candidates: impl Iterator<Item = &'a str>,
) -> Option<&'a str> {
    let wanted = wanted.to_lowercase();
    candidates
        .map(|c| (edit_distance(&wanted, &c.to_lowercase()), c))
        .filter(|(d, c)| *d <= 2.max(c.len() / 4))
        .min_by_key(|(d, _)| *d)
        .map(|(_, c)| c)
}

/// Edits to turn `a` into `b`, a swap of two neighbours counting as one
/// (optimal string alignment), so `taks` is one edit from `task`.
fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut d = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            d[i][j] = (d[i - 1][j] + 1)
                .min(d[i][j - 1] + 1)
                .min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d[i][j] = d[i][j].min(d[i - 2][j - 2] + 1);
            }
        }
    }
    d[a.len()][b.len()]
}

#[cfg(all(test, feature = "db", feature = "shell"))]
mod tests;

#[cfg(test)]
mod unit {
    use super::*;

    #[test]
    fn suggests_a_close_name() {
        let names = ["task", "folder", "document"];
        assert_eq!(did_you_mean("taks", names.iter().copied()), Some("task"));
        assert_eq!(
            did_you_mean("taks", ["tag", "task"].into_iter()),
            Some("task")
        );
        assert_eq!(did_you_mean("Foldr", names.iter().copied()), Some("folder"));
        assert_eq!(did_you_mean("zebra", names.iter().copied()), None);
    }

    #[test]
    fn knows_the_built_in_terms() {
        let classes = builtin_terms(urls::CLASS);
        assert!(classes
            .iter()
            .any(|(name, url)| name == "class" && url == urls::CLASS));
        let properties = builtin_terms(urls::PROPERTY);
        assert!(properties
            .iter()
            .any(|(name, url)| name == "name" && url == urls::NAME));
    }
}
