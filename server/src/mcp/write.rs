//! The write tools. The node builds the commit and signs it as the *issued
//! agent* behind the token (derived again from the token's claims, never
//! stored), then sends it through the same pipeline as any client's commit:
//! signature, rights, subject ownership, broadcast. So a write can only do what
//! the person's ACLs give that agent, and history shows the app by name, not
//! the person and not the node.

use std::collections::HashMap;

use atomic_lib::{
    agents::{Agent, ForAgent},
    parse::ParseOpts,
    urls,
    verbs::{row_defaults, LocalStore},
    Resource, Storelike, Subject,
};
use serde_json::{json, Value};

use super::{
    compact::{build_context, coerce_value, has_document_body, PropInfo},
    tokens::Grant,
    tools::{backend, drive_subjects, resolve_class_name, NOT_HOSTED},
};
use crate::appstate::AppState;

/// Keys that carry a document's text instead of an ordinary property.
const BODY_KEYS: [&str; 3] = ["_documentText", "document-content", "documentContent"];

const MAX_CREATE: usize = 200;

pub struct Writer<'a> {
    pub appstate: &'a AppState,
    pub origin: &'a str,
    pub agent: Agent,
    pub for_agent: ForAgent,
    /// Who the agent acts for.
    person: &'a str,
}

impl<'a> Writer<'a> {
    pub fn new(appstate: &'a AppState, origin: &'a str, grant: &'a Grant) -> Result<Self, String> {
        if !grant.write {
            return Err(
                "This connection is read-only. Reconnect and allow editing to change data.".into(),
            );
        }

        Ok(Self {
            appstate,
            origin,
            agent: grant.agent_key(appstate)?,
            for_agent: ForAgent::AgentSubject(Subject::from_raw(&grant.agent, None)),
            person: &grant.person,
        })
    }

    /// Reads as the agent: the rights check is the store's.
    pub(super) async fn read(&self, subject: &str) -> Result<Resource, String> {
        self.appstate
            .store
            .get_resource_extended(&subject.into(), true, &self.for_agent)
            .await
            .map(|r| r.to_single())
            .map_err(|e| e.to_string())
    }

    async fn submit(&self, commit: atomic_lib::Commit) -> Result<(), String> {
        check_change(&self.appstate.store, &commit).await?;
        check_is_hosted(&self.appstate.store, &commit).await?;
        apply_commit(self.appstate, self.origin, commit).await
    }

    /// The drive a resource lives in: the top of its parent chain.
    async fn drive_of(&self, subject: &str) -> Option<String> {
        let mut current = subject.to_string();
        for _ in 0..32 {
            let resource = self.read(&current).await.ok()?;
            match resource.get(urls::PARENT) {
                Ok(parent) => current = parent.to_string(),
                Err(_) => return Some(current),
            }
        }

        None
    }

    /// [`coerce_value`], with people by name: those with access to `near`.
    async fn coerce(&self, info: &PropInfo, value: &Value, near: &str) -> Result<Value, String> {
        if !info.agents {
            return coerce_value(info, value);
        }
        let agent = self.agent.subject.to_string();
        let backend = backend(self.appstate, &agent).with_person(self.person);
        let named = atomic_lib::verbs::agents_by_name(&backend, value, &[near.to_string()])
            .await
            .map_err(|e| e.to_string())?;

        coerce_value(info, &named)
    }

    /// Sets one property, or a document's text, and saves.
    pub async fn edit(&self, args: &Value) -> Result<Value, String> {
        let subject = str_arg(args, "subject")?;
        let property = str_arg(args, "property")?;
        let value = args.get("value").ok_or("value is required")?;

        let mut resource = self.read(subject).await?;
        let classes = class_subjects(&resource);

        if BODY_KEYS.contains(&property) {
            let text = value
                .as_str()
                .ok_or_else(|| format!("{property} takes Markdown or plain text as a string."))?;
            set_body(&mut resource, &classes, text)?;
        } else {
            let ctx = build_context(self.appstate, &classes).await;
            let info = ctx.resolve(self.appstate, property).await?;
            let coerced = self.coerce(&info, value, subject).await?;
            set_property(self.appstate, &mut resource, &info.subject, &coerced).await?;
        }

        let Some(commit) = resource
            .sign_pending(&self.agent, &self.appstate.store)
            .await
            .map_err(|e| e.to_string())?
        else {
            return Ok(json!({"subject": subject, "unchanged": true}));
        };
        self.submit(commit).await?;

        Ok(
            json!({"subject": subject, "property": if BODY_KEYS.contains(&property) { "_documentText" } else { property }}),
        )
    }

    /// Creates one or more resources from compact JSON-AD.
    pub async fn create(&self, args: &Value) -> Result<Value, String> {
        let items = args
            .get("resources")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty() && a.len() <= MAX_CREATE)
            .ok_or_else(|| format!("resources must hold between 1 and {MAX_CREATE} objects"))?;

        let mut created = Vec::new();
        let mut errors = Vec::new();
        let mut classes = HashMap::new();
        for (index, item) in items.iter().enumerate() {
            match self.create_one(item, &mut classes).await {
                Ok(subject) => created.push(subject),
                Err(e) => errors.push(format!("Item {index}: {e}")),
            }
        }
        if created.is_empty() {
            return Err(errors.join("\n"));
        }

        Ok(if errors.is_empty() {
            json!({"created": created})
        } else {
            json!({"created": created, "errors": errors})
        })
    }

    /// `classes`: the class names this call has looked up, per drive.
    async fn create_one(
        &self,
        item: &Value,
        classes: &mut HashMap<(String, String), String>,
    ) -> Result<String, String> {
        let mut data = item
            .as_object()
            .ok_or("Each resource must be an object")?
            .clone();

        if data.contains_key("@id") {
            return Err("Do not include an @id, the subject is auto generated".into());
        }
        let class_ref = data.remove("@class").or_else(|| data.remove(urls::IS_A));
        let parent = data
            .remove("@parent")
            .or_else(|| data.remove(urls::PARENT))
            .and_then(|v| v.as_str().map(str::to_string))
            .ok_or("Missing @parent (or a full parent property)")?;

        let mut body = None;
        for key in BODY_KEYS {
            if let Some(value) = data.remove(key) {
                body = Some(
                    value
                        .as_str()
                        .ok_or_else(|| format!("{key} takes Markdown or plain text as a string."))?
                        .to_string(),
                );
            }
        }

        let parent_resource = self.read(&parent).await?;
        let drive = self
            .drive_of(&parent)
            .await
            .unwrap_or_else(|| parent.clone());
        let is_table = class_subjects(&parent_resource)
            .iter()
            .any(|c| c == urls::TABLE);
        let row_class = parent_resource
            .get(urls::CLASSTYPE_PROP)
            .ok()
            .filter(|_| is_table)
            .map(|v| v.to_string());
        let class_ref = match (&class_ref, &row_class) {
            (Some(Value::Array(list)), _) => list.first().and_then(Value::as_str),
            (Some(other), _) => other.as_str(),
            // A row of a table has that table's class.
            (None, Some(class)) => Some(class.as_str()),
            (None, None) => {
                return Err("Missing @class. Only a row of a table (@parent is the table) can do without: it gets the class of that table's rows.".into())
            }
        }
        .ok_or("@class must be a string")?
        .to_string();

        let key = (drive, class_ref);
        let class = match classes.get(&key) {
            Some(known) => known.clone(),
            None => {
                let agent = self.agent.subject.to_string();
                let drives = drive_subjects(self.appstate, &self.for_agent, &agent).await?;
                let class =
                    resolve_class_name(self.appstate, &agent, drives, &key.0, &key.1).await?;
                classes.insert(key, class.clone());
                class
            }
        };

        let mut resource = Resource::new_instance(&class, &self.appstate.store)
            .await
            .map_err(|e| e.to_string())?;
        resource
            .set_unsafe(
                urls::PARENT.into(),
                atomic_lib::Value::AtomicUrl(parent.clone().into()),
            )
            .map_err(|e| e.to_string())?;

        let ctx = build_context(self.appstate, std::slice::from_ref(&class)).await;
        let mut empty = Vec::new();
        for (key, value) in &data {
            let info = ctx.resolve(self.appstate, key).await?;
            // Left empty, also when the table has a default for it.
            if value.is_null() {
                empty.push(info.subject);
                continue;
            }
            let coerced = self.coerce(&info, value, &parent).await?;
            set_property(self.appstate, &mut resource, &info.subject, &coerced).await?;
        }
        // What the table gives a new row, where the caller did not say.
        if row_class.as_ref() == Some(&class) {
            let local = LocalStore(&self.appstate.store, self.for_agent.clone());
            for (property, value) in row_defaults(&local, &parent_resource).await {
                if resource.get(&property).is_err() && !empty.contains(&property) {
                    resource
                        .set_unsafe(property, value)
                        .map_err(|e| e.to_string())?;
                }
            }
        }

        // Rows made here have no genesis certificate, so without this their date
        // is that of the first change, in whole seconds: too coarse to keep the
        // order of rows made together.
        if is_table && resource.get(urls::CREATED_AT).is_err() {
            resource
                .set_unsafe(
                    urls::CREATED_AT.into(),
                    atomic_lib::Value::Timestamp(atomic_lib::utils::now()),
                )
                .map_err(|e| e.to_string())?;
        }

        if let Some(text) = body {
            if !has_document_body(std::slice::from_ref(&class)) {
                return Err("_documentText only applies to documents and meetings.".into());
            }
            set_body(&mut resource, std::slice::from_ref(&class), &text)?;
        }

        let commit = resource
            .sign_genesis_pending(&self.agent, &self.appstate.store)
            .await
            .map_err(|e| e.to_string())?;
        let subject = commit.subject.to_string();
        self.submit(commit).await?;

        Ok(subject)
    }

    pub async fn delete(&self, args: &Value) -> Result<Value, String> {
        let subject = str_arg(args, "subject")?;
        let mut resource = self.read(subject).await?;

        if class_subjects(&resource).iter().any(|c| c == urls::DRIVE) {
            return Err("Deleting a whole drive is not allowed from MCP.".into());
        }
        let title = resource
            .get(urls::NAME)
            .map(|v| v.to_string())
            .unwrap_or_else(|_| subject.to_string());
        let commit = resource
            .sign_destroy_pending(&self.agent, &self.appstate.store)
            .await
            .map_err(|e| e.to_string())?;
        self.submit(commit).await?;

        Ok(json!(format!("Deleted {title} ({subject}).")))
    }
}

/// What a connection is told when a change would alter who has access.
pub const SHARING_REFUSED: &str = "A connection cannot change who has access to data. \
     Ask the person to share it from the app (Share in the resource's menu).";

/// A connection works inside what was shared with it; who else gets in stays
/// the person's decision, made in the app. So a commit signed for a
/// connection may not change `read`, `write` or `append` of any resource, nor
/// move a drive (`parent`, `drive`): the grant model has no scope for it.
/// Every commit a connection makes passes here, whichever tool built it.
pub async fn check_keeps_sharing(
    store: &atomic_lib::Db,
    commit: &atomic_lib::Commit,
) -> Result<(), String> {
    match atomic_lib::verbs::changes_sharing(store, commit).await {
        Ok(false) => Ok(()),
        Ok(true) => Err(SHARING_REFUSED.into()),
        Err(e) => Err(e.to_string()),
    }
}

/// [`check_keeps_sharing`], and the files of a website only change with the
/// `website` command, which checks them first.
pub async fn check_change(
    store: &atomic_lib::Db,
    commit: &atomic_lib::Commit,
) -> Result<(), String> {
    let change = atomic_lib::verbs::change_of(store, commit)
        .await
        .map_err(|e| e.to_string())?;
    if change.shares {
        return Err(SHARING_REFUSED.into());
    }
    if change.touches(atomic_lib::website::DESIGN) {
        return Err(WEBSITE_REFUSED.into());
    }
    Ok(())
}

/// What a connection is told when it writes the files of a website itself.
const WEBSITE_REFUSED: &str = "The pages of a website cannot be written like this. \
     Use website create or website update in sh, which also check them: website --help.";

/// A write to a drive this server does not host is refused before it reaches
/// the store, in words a model can act on. The store refuses it too, but with
/// a message that app clients match on, and only after it gave a drive it had
/// not seen a while to be enrolled in: a leftover copy should not get that.
///
/// A commit that makes a new drive is left to the store, which decides who
/// may do that here.
pub async fn check_is_hosted(
    store: &atomic_lib::Db,
    commit: &atomic_lib::Commit,
) -> Result<(), String> {
    let mut drives = atomic_lib::host::rows::DriveCache::default();
    let drive = match store.get_resource_shallow(&commit.subject) {
        Ok(resource) => drives.of(store, &resource),
        Err(_) => {
            let new = Resource::new(store.normalize_subject(&commit.subject).to_string());
            let new = commit
                .apply_changes(new)
                .await
                .map_err(|e| e.to_string())?
                .resource_new;
            if class_subjects(&new).iter().any(|c| c == urls::DRIVE) {
                return Ok(());
            }
            drives.of(store, &new)
        }
    };
    if drive.is_empty() || store.sync_policy().drive_is_allowed(&drive) {
        return Ok(());
    }

    Err(not_hosted(&drive))
}

/// Why a write to `drive` failed.
pub fn not_hosted(drive: &str) -> String {
    format!("Nothing was saved in {drive}. {NOT_HOSTED}")
}

/// Sends a signed commit through the same pipeline as any client's: signature,
/// rights, subject ownership, broadcast. A commit that would change who has
/// access is refused first ([`check_keeps_sharing`]).
pub async fn submit_commit(
    appstate: &AppState,
    origin: &str,
    commit: atomic_lib::Commit,
) -> Result<(), String> {
    check_keeps_sharing(&appstate.store, &commit).await?;
    check_is_hosted(&appstate.store, &commit).await?;
    apply_commit(appstate, origin, commit).await
}

/// [`submit_commit`] without the look at who gets access. Only for the two
/// commits that make an app's own agent (`mcp/app.rs`), which say so there.
pub(super) async fn apply_commit(
    appstate: &AppState,
    origin: &str,
    commit: atomic_lib::Commit,
) -> Result<(), String> {
    let json = commit
        .into_resource(&appstate.store)
        .await
        .and_then(|r| r.to_json_ad(Some(origin)))
        .map_err(|e| e.to_string())?;

    crate::handlers::commit::apply_commit_json(&appstate.store, origin, &json, None)
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn str_arg<'v>(args: &'v Value, key: &str) -> Result<&'v str, String> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{key} must be a string"))
}

fn class_subjects(resource: &Resource) -> Vec<String> {
    resource
        .get(urls::IS_A)
        .ok()
        .and_then(|v| v.to_subjects(None).ok())
        .unwrap_or_default()
}

async fn set_property(
    appstate: &AppState,
    resource: &mut Resource,
    property: &str,
    value: &Value,
) -> Result<(), String> {
    let (key, parsed) = atomic_lib::parse::parse_propval(
        property,
        value,
        None,
        &appstate.store,
        &ParseOpts::default(),
    )
    .await
    .map_err(|e| format!("Could not use that value for {property}: {e}"))?;
    resource
        .set(key, parsed, &appstate.store)
        .await
        .map_err(|e| e.to_string())?;

    Ok(())
}

fn set_body(resource: &mut Resource, classes: &[String], text: &str) -> Result<(), String> {
    if !has_document_body(classes) {
        return Err(format!(
            "{} is not a document or meeting, so it has no text body.",
            resource.get_subject()
        ));
    }
    let doc = resource.live_doc().map_err(|e| e.to_string())?;
    atomic_lib::document_markdown::write_document_text(doc.doc(), text).map_err(|e| e.to_string())
}
