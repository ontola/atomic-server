//! The verbs in-process: a [`Db`] read and written with one agent's rights.
//!
//! Three things keep a caller inside the store:
//!
//! - Every read goes through [`Storelike::get_resource_extended`] with the
//!   agent, so the store's own rights check decides.
//! - Every write is a commit signed by the agent's key and sent through the
//!   same ingest as a commit from the network, so the store's own rights
//!   check decides there too.
//! - Nothing is fetched. A [`Db`] asks the network for a subject it does not
//!   have; [`LocalStore`] answers "not found" instead, so a subject or a
//!   property URL in the data cannot make this process call another host.

use std::collections::{HashMap, HashSet};

use async_trait::async_trait;
use serde_json::{Map, Value};

use super::{refs, Backend};
#[cfg(not(target_arch = "wasm32"))]
use super::{TaskFilter, TaskList};
use crate::{
    agents::{Agent, ForAgent},
    atoms::Atom,
    commit::CommitResponse,
    errors::{AtomicError, AtomicErrorType, AtomicResult},
    storelike::{Query, QueryResult, ResourceResponse},
    sync::engine::{ingest_commit, CommitIngestOpts},
    urls, Commit, Db, Resource, Storelike, Subject,
};

/// A [`Db`] that never leaves the machine: a subject it does not hold is not
/// found, where the `Db` itself would fetch it. Reads only; writes go through
/// [`Backend::post_commit`].
///
/// It reads for one agent (the second field). Classes and properties, which
/// the verbs look up by subject to name things, are only given when that
/// agent may read them: a term in a drive the agent cannot see is not found.
pub struct LocalStore<'a>(pub &'a Db, pub ForAgent);

impl LocalStore<'_> {
    fn held(&self, subject: &Subject) -> AtomicResult<()> {
        if self.0.has_stored_resource(subject) {
            return Ok(());
        }
        Err(AtomicError::not_found(format!("{subject} was not found")))
    }

    /// A class or property, read as the agent.
    async fn term(&self, subject: &str) -> AtomicResult<Resource> {
        let resource = self.get_resource(&subject.into()).await?;
        crate::hierarchy::check_read(self.0, &resource, &self.1).await?;
        Ok(resource)
    }
}

fn read_only<T>() -> AtomicResult<T> {
    Err("This store is read through; write with a commit.".into())
}

#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
impl Storelike for LocalStore<'_> {
    async fn add_atoms(&self, _atoms: Vec<Atom>) -> AtomicResult<()> {
        read_only()
    }

    fn add_drive_mapping(&self, _host: &str, _drive_did: &crate::Value) -> AtomicResult<()> {
        read_only()
    }

    fn remove_drive_mapping(&self, _host: &str) -> AtomicResult<()> {
        read_only()
    }

    async fn add_resource_opts(
        &self,
        _resource: &Resource,
        _check_required_props: bool,
        _update_index: bool,
        _overwrite_existing: bool,
    ) -> AtomicResult<()> {
        read_only()
    }

    fn get_base_domain(&self) -> Option<String> {
        self.0.get_base_domain()
    }

    fn get_server_url(&self) -> String {
        self.0.get_server_url()
    }

    fn agent_log(&self, agent: &crate::agent_log::Key) -> AtomicResult<Option<Vec<u8>>> {
        self.0.agent_log(agent)
    }

    fn normalize_subject(&self, subject: &Subject) -> Subject {
        self.0.normalize_subject(subject)
    }

    fn all_resources(&self, _include_external: bool) -> Box<dyn Iterator<Item = Resource> + Send> {
        Box::new(std::iter::empty())
    }

    /// No default agent: nothing here signs or fetches as the node.
    fn get_default_agent(&self) -> AtomicResult<Agent> {
        Err("No default agent here.".into())
    }

    async fn get_resource(&self, subject: &Subject) -> AtomicResult<Resource> {
        self.held(subject)?;
        self.0.get_resource(subject).await
    }

    async fn get_class(&self, subject: &str) -> AtomicResult<crate::schema::Class> {
        let resource = self.term(subject).await.map_err(|e| {
            AtomicError::from(format!("Failed getting class {subject}. {e}"))
                .with_code(crate::sync::protocol::error_code::MISSING_CLASS)
        })?;
        crate::schema::Class::from_resource(resource)
    }

    async fn get_property(&self, subject: &str) -> AtomicResult<crate::schema::Property> {
        let resource = self
            .term(subject)
            .await
            .map_err(|e| format!("Failed getting property {subject}. {e}"))?;
        crate::schema::Property::from_resource(resource)
    }

    async fn get_resource_shallow(&self, subject: &Subject) -> AtomicResult<Resource> {
        self.0.get_resource_shallow(subject)
    }

    fn has_stored_resource(&self, subject: &Subject) -> bool {
        self.0.has_stored_resource(subject)
    }

    async fn get_resource_extended(
        &self,
        subject: &Subject,
        skip_dynamic: bool,
        for_agent: &ForAgent,
    ) -> AtomicResult<ResourceResponse> {
        self.held(subject)?;
        self.0
            .get_resource_extended(subject, skip_dynamic, for_agent)
            .await
    }

    async fn remove_resource(&self, _subject: &Subject) -> AtomicResult<()> {
        read_only()
    }

    async fn query(&self, q: &Query) -> AtomicResult<QueryResult> {
        self.0.query(q).await
    }

    fn set_default_agent(&self, _agent: Agent) {}
}

/// What a host adds to a [`DbBackend`]: the exports of installed apps. A
/// build without apps has none.
#[async_trait(?Send)]
pub trait Exports {
    async fn call(
        &self,
        drive: &str,
        interface: &str,
        function: &str,
        args: Map<String, Value>,
    ) -> AtomicResult<Value>;

    async fn list(&self, drive: &str) -> AtomicResult<Vec<Value>>;
}

/// What a host does around every commit a [`DbBackend`] saves, such as a
/// rate limit.
#[async_trait(?Send)]
pub trait CommitGate {
    /// Before the commit is applied; an error stops it.
    async fn before(&self, commit: &Commit) -> AtomicResult<()>;

    /// After it was applied, with what applying it returned.
    fn applied(&self, _response: &CommitResponse) {}

    /// See [`Backend::deletes_later`].
    fn deletes_later(&self, _subject: &str) -> bool {
        false
    }
}

/// What a script of the web app's assistant is told when it tries to share.
pub const WEB_SHARING_REFUSED: &str = "A script cannot change the grants of a resource \
     (read, write, append) or move a drive. \
     Open the share settings for the person instead (open_share_settings).";

/// What a script of an app's assistant is told when it writes the files of a
/// website, which only the tools for websites do: those check them.
pub const WEBSITE_REFUSED: &str = "A script cannot change the pages of a website. \
     Use update_website, or create_website for a new one. \
     Without those tools, tell the person, who can change them in the app.";

/// Whether a commit changes a grant: `read`, `write` or `append` of any
/// resource, or where a drive hangs (`parent`, `drive`). A host whose scripts
/// are written by a model refuses those in its [`CommitGate`], so granting
/// access stays a decision a person makes in the app.
///
/// Moving another resource (its `parent`) is not counted, although the
/// folder it lands in then decides who can read it: the agent may move
/// things in the app too, and a script that could not would be no use for
/// tidying up. The rights check still decides whether the agent may write
/// in both places.
pub async fn changes_sharing(db: &Db, commit: &Commit) -> AtomicResult<bool> {
    Ok(change_of(db, commit).await?.shares)
}

/// What a commit would change.
#[derive(Default)]
pub struct Change {
    properties: HashSet<String>,
    /// See [`changes_sharing`].
    pub shares: bool,
}

impl Change {
    /// Whether the value of this property changes.
    pub fn touches(&self, property: &str) -> bool {
        self.properties.contains(property)
    }
}

pub async fn change_of(db: &Db, commit: &Commit) -> AtomicResult<Change> {
    // A destroy changes no grant; the store's rights check decides it.
    if commit.destroy == Some(true) && commit.loro_update.is_none() {
        return Ok(Change::default());
    }
    let classes = |resource: &Resource| {
        resource
            .get(urls::IS_A)
            .ok()
            .and_then(|v| v.to_subjects(None).ok())
            .unwrap_or_default()
    };
    let before = match db.get_resource(&commit.subject).await {
        Ok(resource) => resource,
        Err(_) => Resource::new(db.normalize_subject(&commit.subject).to_string()),
    };
    let was_drive = classes(&before).iter().any(|c| c == urls::DRIVE);
    let applied = commit.apply_changes(before).await?;
    let properties: HashSet<String> = applied
        .changed_props
        .iter()
        .chain(&applied.changed_property_keys)
        .cloned()
        .collect();
    let changes = |property: &str| properties.contains(property);
    let is_drive = was_drive
        || classes(&applied.resource_new)
            .iter()
            .any(|c| c == urls::DRIVE);
    let shares = [urls::READ, urls::WRITE, urls::APPEND]
        .into_iter()
        .any(changes)
        || (is_drive && [urls::PARENT, urls::DRIVE_PROP].into_iter().any(changes));
    Ok(Change { properties, shares })
}

/// A script with the short refs an assistant is given (`#<start of a
/// subject>`, see `browser/lib/src/subject-refs.ts`) written out as the
/// subjects this store holds. In bash a word that starts with `#` is a
/// comment, so a ref has to be gone before the shell reads the script. Only
/// a `#` at the start of a word, followed by eight or more characters of a
/// subject that is stored here, is replaced; a comment stays a comment.
pub fn expand_refs(db: &Db, script: &str) -> String {
    let is_ref = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    let mut out = String::with_capacity(script.len());
    let mut rest = script;
    let mut before = ' ';
    while let Some(at) = rest.find('#') {
        let (head, tail) = rest.split_at(at);
        out.push_str(head);
        before = head.chars().next_back().unwrap_or(before);
        let body: String = tail[1..].chars().take_while(|c| is_ref(*c)).collect();
        let subject = (body.len() >= 8 && (before.is_whitespace() || "=('\"".contains(before)))
            .then(|| {
                ["atomic:", "did:ad:"]
                    .iter()
                    .find_map(|scheme| db.subject_with_prefix(&format!("{scheme}{body}")))
            })
            .flatten();
        match subject {
            Some(subject) => {
                out.push_str(&subject);
                rest = &tail[1 + body.len()..];
            }
            None => {
                out.push('#');
                rest = &tail[1..];
            }
        }
        before = '#';
    }
    out.push_str(rest);
    out
}

/// The classes defined somewhere inside `scope`, a drive or a folder: those
/// stamped with that drive and those whose parents lead to it. The query
/// index only knows the stamp, which is wrong on a class that was moved or
/// imported from another drive.
pub fn classes_in(db: &Db, scope: &str) -> AtomicResult<Vec<String>> {
    let opts = crate::client::search::SearchOpts {
        limit: Some(1000),
        parents: Some(vec![scope.to_string()]),
        filter_pairs: Some(vec![(urls::IS_A.to_string(), urls::CLASS.to_string())]),
        ..Default::default()
    };
    Ok(crate::search::query(db, "", &opts)?
        .into_iter()
        .map(|hit| hit.subject.to_string())
        .collect())
}

/// A connection has no time zone: its days are UTC.
#[cfg(not(target_arch = "wasm32"))]
fn utc_clock() -> crate::host::tasks::Clock {
    crate::host::tasks::Clock {
        now: crate::utils::now(),
        local_day: |ms| ms.div_euclid(86_400_000),
    }
}

/// The verbs against a [`Db`], as one agent.
pub struct DbBackend<'a> {
    store: LocalStore<'a>,
    /// Who reads.
    for_agent: ForAgent,
    agent_subject: String,
    /// Who signs. `None`: this connection may only read.
    signer: Option<Agent>,
    drive: Option<String>,
    /// Every drive this connection works with.
    drives: Vec<String>,
    /// Who the agent acts for, when that is somebody else.
    person: Option<String>,
    /// Print the start of a subject in listings, and take it back.
    short_ids: bool,
    /// The URL this node is known by, for subjects in what it prints.
    origin: String,
    exports: Option<&'a dyn Exports>,
    gate: Option<&'a dyn CommitGate>,
    /// A copy of drives another node hosts (the browser's database): a commit
    /// is checked as on the hub, except for who owns the subject and for
    /// writes made at the same time, which a copy expects.
    replica: bool,
    /// The only drives it reads and writes in, see
    /// [`DbBackend::with_only_drives`].
    only: Option<HashSet<String>>,
}

impl<'a> DbBackend<'a> {
    /// A read-only backend for `agent_subject`.
    pub fn new(db: &'a Db, agent_subject: &str, origin: &str) -> Self {
        let for_agent = ForAgent::AgentSubject(Subject::from_raw(agent_subject, None));
        Self {
            store: LocalStore(db, for_agent.clone()),
            for_agent,
            agent_subject: agent_subject.to_string(),
            signer: None,
            drive: None,
            drives: Vec::new(),
            person: None,
            short_ids: false,
            origin: origin.trim_end_matches('/').to_string(),
            exports: None,
            gate: None,
            replica: false,
            only: None,
        }
    }

    /// For a store that is a copy of drives hosted elsewhere, see `replica`.
    ///
    /// Classes and properties are then read without the rights check: a
    /// browser's database is one agent's own and holds only what that agent
    /// was given, and the tab stores vocabulary without the parents that
    /// would make it readable here. Resources are still read as the agent.
    pub fn as_replica(mut self) -> Self {
        self.replica = true;
        self.store.1 = ForAgent::Sudo;
        self
    }

    /// Lets the backend write, signing as `agent`. Reads stay with the agent
    /// given to [`DbBackend::new`]; pass the same one.
    pub fn with_signer(mut self, agent: Agent) -> Self {
        self.signer = Some(agent);
        self
    }

    pub fn with_drive(mut self, drive: Option<String>) -> Self {
        self.drive = drive;
        self
    }

    /// Every drive the connection works with, for what looks in all of them.
    pub fn with_drives(mut self, drives: Vec<String>) -> Self {
        self.drives = drives;
        self
    }

    /// The person the agent acts for.
    pub fn with_person(mut self, person: &str) -> Self {
        self.person = Some(person.to_string());
        self
    }

    /// Prints short refs in listings, and takes them wherever a subject may
    /// be given ([`super::refs`]).
    pub fn with_short_ids(mut self) -> Self {
        self.short_ids = true;
        self
    }

    pub fn with_exports(mut self, exports: &'a dyn Exports) -> Self {
        self.exports = Some(exports);
        self
    }

    pub fn with_commit_gate(mut self, gate: &'a dyn CommitGate) -> Self {
        self.gate = Some(gate);
        self
    }

    /// Refuses everything outside these drives, whatever the agent may do
    /// there. For a store that also holds drives whose current version is on
    /// another server: its copy of those can be an old one.
    ///
    /// Two things without such a drive stay readable: agents, and the
    /// vocabulary of atomicdata.dev. Naming a class or a property in the
    /// output is not limited either.
    pub fn with_only_drives(mut self, drives: &[String]) -> Self {
        self.only = Some(drives.iter().map(|d| self.drive_key(d)).collect());
        self
    }

    fn drive_key(&self, drive: &str) -> String {
        self.db().normalize_subject(&drive.into()).pure_id()
    }

    /// Refuses a resource outside [`Self::with_only_drives`]. Both the drive
    /// its parents lead to and the one it is stamped with count: the app
    /// routes by the stamp, the store by the parents.
    async fn within(&self, resource: &Resource, write: bool) -> AtomicResult<()> {
        let Some(only) = &self.only else {
            return Ok(());
        };
        let drives: Vec<String> = crate::hierarchy::current_drive(&self.store, resource)
            .await
            .into_iter()
            .chain(resource.get_drive())
            .map(|drive| self.drive_key(drive.as_str()))
            .collect();
        let subject = resource.get_subject();
        let shared = || {
            let term = subject.as_str().starts_with("https://atomicdata.dev/")
                && resource
                    .get(urls::IS_A)
                    .and_then(|is_a| is_a.to_subjects(None))
                    .is_ok_and(|classes| {
                        classes.iter().any(|c| {
                            [urls::CLASS, urls::PROPERTY, urls::DATATYPE_CLASS]
                                .contains(&c.as_str())
                        })
                    });
            term || (drives.is_empty() && crate::hierarchy::is_readable_by_id(subject))
        };
        if (!drives.is_empty() && drives.iter().all(|drive| only.contains(drive)))
            || (!write && shared())
        {
            return Ok(());
        }
        Err(format!(
            "{subject} is not in a drive that scripts can use here. Its drive is on another server, \
             or this app could not check where it is, so the copy on this computer may be old. \
             Nothing of it was read or changed."
        )
        .into())
    }

    /// [`Self::within`] for the drive or folder a command works in.
    async fn within_scope(&self, scope: &str) -> AtomicResult<()> {
        match &self.only {
            Some(only) if !only.contains(&self.drive_key(scope)) => {
                self.read(scope).await.map(|_| ())
            }
            _ => Ok(()),
        }
    }

    fn db(&self) -> &'a Db {
        self.store.0
    }

    /// The one resource the agent may read whose subject starts with
    /// `prefix`. A resource it may not read is as absent as one that does
    /// not exist.
    async fn starting_with(&self, prefix: String) -> AtomicResult<Option<String>> {
        let mut found = Vec::new();
        for subject in self.db().subjects_with_prefix(&prefix, 50) {
            let Ok(resource) = self.db().get_resource_shallow(&subject.as_str().into()) else {
                continue;
            };
            if crate::hierarchy::check_read(&self.store, &resource, &self.for_agent)
                .await
                .is_err()
            {
                continue;
            }
            if subject == prefix {
                return Ok(Some(subject));
            }
            found.push(subject);
        }
        if found.len() > 1 {
            return Err(format!(
                "{prefix} is the start of {} subjects: {}. Give more of the one you mean.",
                found.len(),
                found.join(", ")
            )
            .into());
        }
        Ok(found.pop())
    }

    /// A store error as a sentence that names the agent and the subject.
    fn readable(&self, error: AtomicError, subject: &str, verb: &str) -> AtomicError {
        match error.error_type {
            AtomicErrorType::UnauthorizedError => AtomicError::unauthorized(format!(
                "Agent {} may not {verb} {subject}. Ask the owner to share it with this agent.",
                self.agent_subject
            )),
            AtomicErrorType::NotFoundError => AtomicError::not_found(format!(
                "{subject} was not found.{}",
                if verb == "read" {
                    " See what is there with: ls"
                } else {
                    ""
                }
            )),
            _ => error,
        }
    }

    async fn read(&self, subject: &str) -> AtomicResult<Resource> {
        match self
            .store
            .get_resource_extended(&subject.into(), true, &self.for_agent)
            .await
        {
            Ok(ResourceResponse::Redirect(_)) => Err(AtomicError::not_found(format!(
                "{subject} is a file or a redirect, not a resource to read here."
            ))),
            Ok(response) => {
                let resource = response.to_single();
                self.within(&resource, false).await?;
                Ok(resource)
            }
            Err(e) => Err(self.readable(e, subject, "read")),
        }
    }
}

#[async_trait(?Send)]
impl<'a> Backend for DbBackend<'a> {
    type Store = LocalStore<'a>;

    fn store(&self) -> &Self::Store {
        &self.store
    }

    fn agent(&self) -> AtomicResult<&Agent> {
        self.signer.as_ref().ok_or_else(|| {
            "This connection is read-only: it may not change data. Nothing was saved.".into()
        })
    }

    fn default_drive(&self) -> Option<String> {
        self.drive.clone()
    }

    fn deletes_later(&self, subject: &str) -> bool {
        self.gate.is_some_and(|gate| gate.deletes_later(subject))
    }

    fn drives(&self) -> Vec<String> {
        let mut drives: Vec<String> = self.drive.iter().cloned().collect();
        for drive in &self.drives {
            if !drives.contains(drive) {
                drives.push(drive.clone());
            }
        }
        drives
    }

    fn person(&self) -> AtomicResult<String> {
        Ok(self
            .person
            .clone()
            .unwrap_or_else(|| self.agent_subject.clone()))
    }

    async fn short(&self, subject: &str) -> String {
        match refs::short_ref(subject).filter(|_| self.short_ids) {
            Some(short) if self.db().subjects_with_prefix(&short, 2).len() == 1 => short,
            _ => subject.to_string(),
        }
    }

    async fn expand(&self, text: &str) -> AtomicResult<String> {
        if !self.short_ids {
            return Ok(text.to_string());
        }
        refs::expand(text, |prefix| self.starting_with(prefix)).await
    }

    async fn items(&self, subject: &str) -> Option<Value> {
        const MOST: usize = 500;
        let mut query = Query::new_prop_val(urls::PARENT, subject);
        query.for_agent = self.for_agent.clone();
        query.include_nested = false;
        query.exclude_trashed = true;
        query.limit = Some(1);
        query.count_limit = Some(MOST);
        let found = self.db().query(&query).await.ok()?;
        Some(match found.count_is_lower_bound {
            true => Value::from(format!("{MOST}+")),
            false => Value::from(found.count),
        })
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn without(&self) -> &[&str] {
        &[]
    }

    #[cfg(not(target_arch = "wasm32"))]
    async fn tasks(
        &self,
        drives: &[String],
        filter: &TaskFilter,
        stop: &dyn Fn() -> AtomicResult<()>,
    ) -> AtomicResult<TaskList> {
        for drive in drives {
            self.within_scope(drive).await?;
        }
        crate::host::tasks::list_tasks(
            self.db(),
            &self.for_agent,
            &self.person()?,
            drives,
            filter,
            utc_clock(),
            stop,
        )
        .await
    }

    #[cfg(not(target_arch = "wasm32"))]
    async fn mark_done(&self, task: &mut Resource, done: bool) -> AtomicResult<bool> {
        use crate::host::tasks;
        if !tasks::is_task(self.db(), task).await {
            return Err(format!(
                "{} is not a task: it has no status and nobody is responsible for it. Nothing was saved.",
                task.get_subject()
            )
            .into());
        }
        let person = self.person()?;
        tasks::mark_done(
            self.db(),
            task,
            &self.agent_subject,
            &person,
            done,
            utc_clock(),
        )
        .await
    }

    async fn classes(&self, drive: &str) -> AtomicResult<Vec<Value>> {
        self.within_scope(drive).await?;
        // A folder that was shared by itself: its rows use the classes of
        // the drive it is in.
        let scope = self
            .db()
            .get_resource_shallow(&drive.into())
            .ok()
            .and_then(|resource| resource.get_drive())
            .map_or_else(|| drive.to_string(), |root| root.to_string());
        let mut subjects = classes_in(self.db(), &scope)?;
        if self.replica {
            // A tab stores vocabulary without the parents that place it.
            let params = [
                ("property", urls::IS_A.to_string()),
                ("value", urls::CLASS.to_string()),
                ("page_size", "500".to_string()),
                ("drive", scope),
            ];
            let stamped = self.query(&params, "the classes in the drive").await?;
            for subject in stamped[urls::COLLECTION_MEMBERS]
                .as_array()
                .into_iter()
                .flatten()
            {
                if let Some(subject) = subject.as_str().map(str::to_string) {
                    if !subjects.contains(&subject) {
                        subjects.push(subject);
                    }
                }
            }
        }
        let mut classes = Vec::new();
        for subject in subjects {
            if let Ok(class) = self.get_json(&subject).await {
                classes.push(class);
            }
        }
        Ok(classes)
    }

    async fn get_json(&self, subject: &str) -> AtomicResult<Value> {
        let resource = self.read(subject).await?;
        Ok(serde_json::from_str(
            &resource.to_json_ad(Some(&self.origin))?,
        )?)
    }

    async fn query(&self, params: &[(&str, String)], what: &str) -> AtomicResult<Value> {
        // Said here: the caller leaves out the members it cannot read.
        for (_, drive) in params.iter().filter(|(key, _)| *key == "drive") {
            self.within_scope(drive).await?;
        }
        let encoded = url::form_urlencoded::Serializer::new(String::new())
            // The members are read one by one below, as the agent; nesting
            // them here would read every one twice.
            .extend_pairs(params.iter().map(|(key, value)| match *key {
                "include_nested" => (*key, "false"),
                _ => (*key, value.as_str()),
            }))
            .finish();
        let mut collection = Resource::new(format!("{}/query?{encoded}", self.origin));
        let response = crate::collections::construct_collection_from_params(
            &self.store,
            url::form_urlencoded::parse(encoded.as_bytes()),
            &mut collection,
            &self.for_agent,
        )
        .await
        .map_err(|e| self.readable(e, what, "read"))?;
        // Members come as subjects here; the caller reads each as the agent.
        let collection = response.to_single();
        let members = collection
            .get(urls::COLLECTION_MEMBERS)
            .ok()
            .and_then(|value| value.to_subjects(None).ok())
            .unwrap_or_default();
        Ok(serde_json::json!({ urls::COLLECTION_MEMBERS: members }))
    }

    async fn search(&self, text: &str, scope: &str, limit: usize) -> AtomicResult<Vec<Value>> {
        self.within_scope(scope).await?;
        // More than asked for: some hits may not be readable by this agent.
        let opts = crate::client::search::SearchOpts {
            limit: Some((limit.min(500) * 3) as u32),
            parents: Some(vec![scope.to_string()]),
            ..Default::default()
        };
        let mut found = Vec::new();
        for hit in crate::search::query(self.db(), text, &opts)? {
            if found.len() >= limit {
                break;
            }
            if let Ok(resource) = self.get_json(&hit.subject.to_string()).await {
                found.push(resource);
            }
        }
        Ok(found)
    }

    async fn fetch(&self, subject: &str) -> AtomicResult<Resource> {
        self.read(subject).await
    }

    async fn post_commit(&self, commit: &Commit, what: &str) -> AtomicResult<()> {
        if let Some(gate) = self.gate {
            gate.before(commit).await?;
        }
        if self.only.is_some() {
            // Where it is, and where the commit puts it.
            let before = match self.store.get_resource(&commit.subject).await {
                Ok(stored) => {
                    self.within(&stored, true).await?;
                    stored
                }
                Err(_) => Resource::new(self.db().normalize_subject(&commit.subject).to_string()),
            };
            let after = commit.apply_changes(before).await?.resource_new;
            self.within(&after, true).await?;
        }
        let json = commit
            .clone()
            .into_resource(&self.store)
            .await?
            .to_json_ad(Some(&self.origin))?;
        let mut opts = CommitIngestOpts::hub(None, Some(self.origin.clone()));
        if self.replica {
            opts.enforce_subject_ownership = false;
            opts.validate_loro_causality = false;
        }
        let response = ingest_commit(self.db(), &json, &opts)
            .await
            .map_err(|e| self.readable(e, what, "write"))?;
        if let Some(gate) = self.gate {
            gate.applied(&response);
        }
        Ok(())
    }

    async fn signers(&self, subject: &str) -> HashMap<String, String> {
        let mut by_token = HashMap::new();
        // Only for a resource the agent may read.
        if self.read(subject).await.is_err() {
            return by_token;
        }
        let Ok(report) = crate::envelopes::attribute_history(self.db(), subject).await else {
            return by_token;
        };
        for attribution in report.attributions.into_iter().filter(|a| a.verified) {
            for token in attribution.tokens {
                by_token.insert(token, attribution.signer.clone());
            }
        }
        by_token
    }

    async fn call_export(
        &self,
        drive: &str,
        interface: &str,
        function: &str,
        args: Map<String, Value>,
    ) -> AtomicResult<Value> {
        match self.exports {
            Some(exports) => exports.call(drive, interface, function, args).await,
            None => Err("Apps cannot be called here.".into()),
        }
    }

    async fn exports(&self, drive: &str) -> AtomicResult<Vec<Value>> {
        match self.exports {
            Some(exports) => exports.list(drive).await,
            None => Ok(Vec::new()),
        }
    }
}
