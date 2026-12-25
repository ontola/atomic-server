//! The tools of the hosted MCP endpoint. They run as the issued agent behind
//! the bearer token, through the same rights checks as any request. Reading
//! needs nothing more; the write tools exist only when the person allowed
//! editing, and sign their commits as that issued agent (see [`super::write`]).

use std::sync::LazyLock;

use atomic_lib::{
    agents::ForAgent, client::search::SearchOpts, host::rows::DriveCache, storelike::Query, urls,
    Resource, Storelike, Subject,
};
use serde::Deserialize;
use serde_json::{json, Value};

use atomic_lib::{
    document_text::document_text,
    verbs::{common_class, Backend, DbBackend},
};

use super::{
    compact::{build_context, coerce_value, describe_class, is_subject, PropInfo},
    schema,
    tokens::Grant,
    write::{str_arg, Writer},
};
use crate::appstate::AppState;

const MAX_SUBJECTS: usize = 20;

/// What a model is told about a drive that this server only has a copy of.
pub(super) const NOT_HOSTED: &str = "This server does not host this drive. What it has is a copy that may be out of date and cannot be changed here. Turning on hosting for this drive in the app fixes both; that is up to the person.";

pub const READ_INSTRUCTIONS: &str = "Tools for reading Atomic Data (a graph of resources, each with a subject such as did:ad:… and properties). This connection is read-only: it can find and read what the person approved, and cannot change it. Start with list_drives or search, then read resources with get_resource. Use find_schema to look up the classes (types) that exist, with their JSON Schema.";

pub const WRITE_INSTRUCTIONS: &str = "Tools for reading and editing Atomic Data (a graph of resources, each with a subject such as did:ad:… and properties). Edits are made as this connection's own identity, within what the person approved. Start with list_drives or search, read resources with get_resource, and call find_schema before creating resources of a custom class. To add a new type, search with find_schema first and reuse an existing class if one fits; only then describe the missing ones as a JSON Schema for ensure_ontology. Property names are shortnames from a class's schema (full property URLs also work); select values take tag names, people take names and dates take ISO strings.";

pub fn instructions(write: bool) -> String {
    let mut text = match write {
        true => WRITE_INSTRUCTIONS,
        false => READ_INSTRUCTIONS,
    }
    .to_string();
    if super::sh::available() {
        text.push_str(" For what someone has to do, run `tasks --mine` in sh.");
    }

    text
}

/// One built-in tool as data. `tools.json` holds them all, in the order
/// they are listed; `effect` decides read/write gating and the default
/// annotations, and `annotations` only adds hints on top of those.
#[derive(Deserialize)]
struct ActionSpec {
    name: String,
    title: String,
    description: String,
    #[serde(rename = "inputSchema")]
    input_schema: Value,
    effect: Effect,
    #[serde(default)]
    annotations: serde_json::Map<String, Value>,
}

#[derive(Deserialize, PartialEq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Effect {
    Read,
    Write,
}

static SPECS: LazyLock<Vec<ActionSpec>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("tools.json")).expect("tools.json is valid")
});

impl ActionSpec {
    fn render(&self) -> Value {
        let mut annotations = match self.effect {
            Effect::Read => json!({"readOnlyHint": true}),
            Effect::Write => json!({"readOnlyHint": false, "destructiveHint": false}),
        };
        annotations
            .as_object_mut()
            .expect("object")
            .extend(self.annotations.clone());

        json!({
            "name": self.name,
            "title": self.title,
            "description": self.description,
            "inputSchema": self.input_schema,
            "annotations": annotations,
        })
    }
}

/// The tools a connection may call: the read tools, the write tools only
/// when the person allowed editing, and the shell, which checks that itself.
/// The shell is left out on a host that cannot hold a script to its memory
/// limit (`sh::available`).
pub fn list(write: bool) -> Value {
    SPECS
        .iter()
        .filter(|spec| write || spec.effect == Effect::Read)
        .map(ActionSpec::render)
        .chain(super::sh::available().then(|| super::sh::spec(write)))
        .collect()
}

/// Runs a tool. `Err` becomes a tool error the model reads.
pub async fn call(
    appstate: &AppState,
    origin: &str,
    req: &actix_web::HttpRequest,
    grant: &Grant,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let agent = grant.agent.as_str();
    let for_agent = ForAgent::AgentSubject(Subject::from_raw(agent, None));

    // The short refs that `sh` prints work here too. A script writes out its
    // own, as they may only exist while it runs.
    let whole;
    let args = if name == super::sh::NAME {
        args
    } else {
        let text = backend(appstate, agent)
            .expand(&args.to_string())
            .await
            .map_err(|e| e.to_string())?;
        whole = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        &whole
    };

    match name {
        "list_drives" => list_drives(appstate, &for_agent, agent).await,
        "get_resource" => get_resource(appstate, origin, &for_agent, args).await,
        "search" => search(appstate, &for_agent, agent, args).await,
        "query" => query(appstate, &for_agent, agent, args).await,
        "find_schema" => schema::find_schema(appstate, &for_agent, agent, args, None).await,
        "get_user_classes" => schema::get_user_classes(appstate, &for_agent, agent, args).await,
        "get_schema" => get_schema(appstate, &for_agent, agent, args).await,
        "edit_resource" | "create_resource" | "delete_resource" | "ensure_ontology" => {
            // Writes are rate limited per agent, like any signed write.
            crate::helpers::enforce_write_rate_limit(appstate, req, &for_agent)
                .map_err(|e| e.to_string())?;
            let writer = Writer::new(appstate, origin, grant)?;

            match name {
                "edit_resource" => writer.edit(args).await,
                "create_resource" => writer.create(args).await,
                "ensure_ontology" => writer.ensure_ontology(args).await,
                _ => writer.delete(args).await,
            }
        }
        // The script's text, as a terminal shows it.
        super::sh::NAME => super::sh::call(appstate, origin, grant, args)
            .await
            .map(|ran| json!(ran.text())),
        // Exports of the drives' apps, named from interface and function.
        #[cfg(feature = "wasm-plugins")]
        other => match super::exports::call(appstate, req, grant, other, args).await {
            Some(outcome) => outcome,
            None => Err(format!("Unknown tool {other}")),
        },
        #[cfg(not(feature = "wasm-plugins"))]
        other => Err(format!("Unknown tool {other}")),
    }
}

/// The verbs of `sh` for a typed tool, reading as `agent`.
pub(super) fn backend<'a>(appstate: &'a AppState, agent: &str) -> DbBackend<'a> {
    DbBackend::new(&appstate.store, agent, &appstate.store.get_server_url()).with_short_ids()
}

/// The drive a tool works in when the call names none: the first shared one,
/// which is one that can be edited if there is any.
pub(super) async fn default_drive(
    appstate: &AppState,
    for_agent: &ForAgent,
    agent: &str,
    args: &Value,
) -> Result<String, String> {
    if let Some(drive) = args.get("drive").and_then(Value::as_str) {
        return Ok(drive.to_string());
    }

    shared_drives(appstate, for_agent, agent)
        .await?
        .first()
        .and_then(|d| d["subject"].as_str().map(str::to_string))
        .ok_or_else(|| "No drive has been shared with this connection.".to_string())
}

fn string_list(args: &Value, key: &str) -> Option<Vec<String>> {
    args.get(key).and_then(Value::as_array).map(|list| {
        list.iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    })
}

/// A class name as a subject, looked up as the commands of `sh` do it.
/// `drives` are the other drives to mention when it is in one of those.
pub(super) async fn resolve_class_name(
    appstate: &AppState,
    agent: &str,
    drives: Vec<String>,
    drive: &str,
    name: &str,
) -> Result<String, String> {
    atomic_lib::verbs::resolve_class(&backend(appstate, agent).with_drives(drives), drive, name)
        .await
        .map_err(|e| format!("{e}\nfind_schema looks for classes in every shared drive."))
}

/// The subjects of [`shared_drives`].
pub(super) async fn drive_subjects(
    appstate: &AppState,
    for_agent: &ForAgent,
    agent: &str,
) -> Result<Vec<String>, String> {
    Ok(shared_drives(appstate, for_agent, agent)
        .await?
        .iter()
        .filter_map(|d| d["subject"].as_str().map(str::to_string))
        .collect())
}

async fn get_schema(
    appstate: &AppState,
    for_agent: &ForAgent,
    agent: &str,
    args: &Value,
) -> Result<Value, String> {
    let name = str_arg(args, "subject")?;
    let mut found = Err("No drive has been shared with this connection.".to_string());
    if is_subject(name) || common_class(name).is_some() {
        found = resolve_class_name(appstate, agent, Vec::new(), "", name).await;
    } else {
        // Without a drive: the first shared drive that has the class.
        let drives = match args.get("drive").and_then(Value::as_str) {
            Some(drive) => vec![drive.to_string()],
            None => drive_subjects(appstate, for_agent, agent).await?,
        };
        for drive in drives {
            let here = resolve_class_name(appstate, agent, Vec::new(), &drive, name).await;
            if here.is_ok() || found.is_err() {
                found = here;
            }
            if found.is_ok() {
                break;
            }
        }
    }

    describe_class(appstate, for_agent, &found?).await
}

async fn query(
    appstate: &AppState,
    for_agent: &ForAgent,
    agent: &str,
    args: &Value,
) -> Result<Value, String> {
    let conditions = args
        .get("where")
        .and_then(Value::as_array)
        .ok_or("where must be an array")?;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(30)
        .clamp(1, 200) as usize;
    let parents = match string_list(args, "parents") {
        Some(p) if !p.is_empty() => p,
        _ => vec![default_drive(appstate, for_agent, agent, args).await?],
    };

    let class = match args.get("class").and_then(Value::as_str) {
        Some(name) => {
            let drives = drive_subjects(appstate, for_agent, agent).await?;
            Some(resolve_class_name(appstate, agent, drives, &parents[0], name).await?)
        }
        None => None,
    };
    let ctx = build_context(appstate, class.as_slice()).await;

    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut filter_props = Vec::new();
    for condition in conditions {
        let property = str_arg(condition, "property")?;
        let value = condition
            .get("value")
            .ok_or("Each condition needs a value")?;
        if class.is_none() && !is_subject(property) {
            return Err(format!(
                "Invalid property subject in where clause: '{property}'. Pass `class` to use shortnames."
            ));
        }
        let info = ctx.resolve(appstate, property).await?;
        let values = match coerce_value(
            &info,
            &by_name(appstate, agent, &info, value, &parents).await?,
        )? {
            Value::Array(items) => items,
            other => vec![other],
        };
        for v in values {
            pairs.push((
                info.subject.clone(),
                match v {
                    Value::String(s) => s,
                    other => other.to_string(),
                },
            ));
        }
        filter_props.push(info);
    }
    if let Some(class) = &class {
        pairs.push((urls::IS_A.to_string(), class.clone()));
    }

    let opts = SearchOpts {
        // More than asked for: the agent may not read some of what matches.
        limit: Some((limit * 3) as u32),
        parents: Some(parents.clone()),
        filter_pairs: Some(pairs),
        ..Default::default()
    };
    let hits = atomic_lib::search::query(&appstate.store, "", &opts).map_err(|e| e.to_string())?;

    let mut select = Vec::new();
    match string_list(args, "select") {
        Some(keys) => {
            for key in keys {
                select.push(ctx.resolve(appstate, &key).await?);
            }
        }
        None => select.push(ctx.resolve(appstate, urls::NAME).await?),
    }
    select.extend(filter_props);

    let mut out = Vec::new();
    for hit in hits {
        if out.len() >= limit {
            break;
        }
        let subject = hit.subject.to_string();
        let Ok(response) = appstate
            .store
            .get_resource_extended(&subject.as_str().into(), true, for_agent)
            .await
        else {
            continue;
        };
        let resource = response.to_single();
        let mut entry = serde_json::Map::new();
        entry.insert("@id".into(), json!(subject));
        for info in &select {
            if let Ok(value) = resource.get(&info.subject) {
                entry.insert(info.shortname.clone(), json!(value.to_string()));
            }
        }
        out.push(Value::Object(entry));
    }

    Ok(json!(out))
}

/// The value of a property that holds people, with names made subjects.
pub(super) async fn by_name(
    appstate: &AppState,
    agent: &str,
    info: &PropInfo,
    value: &Value,
    near: &[String],
) -> Result<Value, String> {
    if !info.agents {
        return Ok(value.clone());
    }

    atomic_lib::verbs::agents_by_name(&backend(appstate, agent), value, near)
        .await
        .map_err(|e| e.to_string())
}

async fn title(appstate: &AppState, subject: &str, for_agent: &ForAgent) -> Option<String> {
    let resource = appstate
        .store
        .get_resource_extended(&subject.into(), true, for_agent)
        .await
        .ok()?
        .to_single();

    resource.get(urls::NAME).ok().map(|v| v.to_string())
}

/// The drive a resource is in ("" when that is not known here), for a share
/// that is a folder and not a drive.
fn drive_of(appstate: &AppState, subject: &str) -> String {
    appstate
        .store
        .get_resource_shallow(&subject.into())
        .map(|resource| DriveCache::default().of(&appstate.store, &resource))
        .unwrap_or_default()
}

/// Whether this server hosts `drive`. It may hold a copy of one it does not:
/// left over from when it did, or from a first upload. Asked of the list
/// itself: `admit_decision` would start the grace period of a new drive.
pub(super) fn is_hosted(appstate: &AppState, drive: &str) -> bool {
    drive.is_empty() || appstate.store.sync_policy().drive_is_allowed(drive)
}

/// [`shared_drives`], and for a copy of a drive that is hosted elsewhere when
/// it was last changed.
async fn list_drives(
    appstate: &AppState,
    for_agent: &ForAgent,
    agent: &str,
) -> Result<Value, String> {
    let mut drives = shared_drives(appstate, for_agent, agent).await?;
    for entry in &mut drives {
        if entry["note"].is_null() {
            continue;
        }
        let subject = entry["subject"].as_str().unwrap_or_default().to_string();
        if let Some(at) = last_change(appstate, for_agent, &subject).await {
            entry["lastChange"] = json!(atomic_lib::verbs::iso_time(at));
        }
    }

    Ok(json!(drives))
}

/// When anything in the drive of `subject` that the agent may read changed
/// last. `None` for a drive too large to look through on every call.
async fn last_change(appstate: &AppState, for_agent: &ForAgent, subject: &str) -> Option<i64> {
    const MOST: usize = 2_000;
    let drive = drive_of(appstate, subject);
    let mut query = Query::new_prop_val(urls::DRIVE_PROP, &drive);
    query.drive = Some(drive.as_str().into());
    query.for_agent = for_agent.clone();
    query.include_nested = false;
    query.limit = Some(MOST);
    query.count_limit = Some(MOST);
    let found = appstate.store.query(&query).await.ok()?;
    if found.subjects.len() >= MOST {
        return None;
    }

    found
        .subjects
        .iter()
        .map(|s| s.to_string())
        .chain([subject.to_string()])
        .filter_map(|s| atomic_lib::envelopes::latest_change_ms(&appstate.store, &s))
        .max()
}

/// What the person shared: resources whose `read` (or `write`) lists this
/// agent, the ones that can be edited first. A drive this server does not
/// host cannot be, whatever its rights say, and gets a `note` that says why.
pub(super) async fn shared_drives(
    appstate: &AppState,
    for_agent: &ForAgent,
    agent: &str,
) -> Result<Vec<Value>, String> {
    let mut found = Vec::new();

    for (property, editable) in [(urls::READ, false), (urls::WRITE, true)] {
        let opts = SearchOpts {
            limit: Some(100),
            filter_pairs: Some(vec![(property.to_string(), agent.to_string())]),
            ..Default::default()
        };
        for hit in
            atomic_lib::search::query(&appstate.store, "", &opts).map_err(|e| e.to_string())?
        {
            found.push((hit.subject.to_string(), editable));
        }
    }

    let mut out: Vec<Value> = Vec::new();
    for (subject, editable) in found {
        if let Some(existing) = out.iter_mut().find(|v| v["subject"] == subject) {
            if editable {
                existing["canEdit"] = json!(true);
            }
            continue;
        }
        let Some(name) = title(appstate, &subject, for_agent).await else {
            continue;
        };
        out.push(json!({"subject": subject, "name": name, "canEdit": editable}));
    }
    for entry in &mut out {
        let subject = entry["subject"].as_str().unwrap_or_default();
        if !is_hosted(appstate, &drive_of(appstate, subject)) {
            entry["canEdit"] = json!(false);
            entry["note"] = json!(NOT_HOSTED);
        }
    }
    out.sort_by_key(|entry| entry["canEdit"] != json!(true));

    Ok(out)
}

async fn get_resource(
    appstate: &AppState,
    origin: &str,
    for_agent: &ForAgent,
    args: &Value,
) -> Result<Value, String> {
    let subjects: Vec<&str> = args
        .get("subjects")
        .and_then(Value::as_array)
        .ok_or("subjects must be an array")?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    if subjects.is_empty() || subjects.len() > MAX_SUBJECTS {
        return Err(format!("Give between 1 and {MAX_SUBJECTS} subjects"));
    }

    let store = appstate.store.clone_with_url(origin.to_string());
    let mut result = serde_json::Map::new();

    for subject in subjects {
        let entry = match store
            .get_resource_extended(&subject.into(), true, for_agent)
            .await
        {
            Ok(response) => {
                let resource = response.to_single();
                let mut json: Value = resource
                    .to_json(&store, Some(origin))
                    .await
                    .ok()
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or(Value::Null);

                let is_document = resource.get_classes(&store).await.is_ok_and(|classes| {
                    classes.iter().any(|c| {
                        c.subject.as_str() == "https://atomicdata.dev/classes/DocumentV2"
                            || c.subject.as_str() == "https://atomicdata.dev/classes/Meeting"
                    })
                });
                if is_document {
                    if let (Some(object), Ok(state)) =
                        (json.as_object_mut(), resource.build_state_doc())
                    {
                        let body =
                            serde_json::to_value(state.doc().get_map("doc").get_deep_value())
                                .unwrap_or(Value::Null);
                        object.insert("_documentText".into(), json!(document_text(&body)));
                    }
                }
                json
            }
            // The message is the rights check's or the store's; it says
            // "unauthorized" or "not found" without leaking either way.
            Err(e) => json!(format!("Error: {e}")),
        };
        result.insert(subject.to_string(), entry);
    }

    Ok(Value::Object(result))
}

async fn search(
    appstate: &AppState,
    for_agent: &ForAgent,
    agent: &str,
    args: &Value,
) -> Result<Value, String> {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .ok_or("query must be a string")?;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(10)
        .clamp(1, 50) as usize;
    // Without `parents`, search what was shared with this connection. An
    // unscoped search ranks the whole server: on a server with many drives
    // the best matches for a common word are in drives this agent cannot
    // read, and dropping those after ranking left nothing.
    let parents = match string_list(args, "parents") {
        Some(p) if !p.is_empty() => p,
        _ => shared_drives(appstate, for_agent, agent)
            .await?
            .iter()
            .filter_map(|d| d["subject"].as_str().map(str::to_string))
            .collect(),
    };
    if parents.is_empty() {
        return Ok(json!([]));
    }

    // More than asked for: the agent may not read some of what matches.
    let opts = SearchOpts {
        limit: Some((limit * 3) as u32),
        parents: Some(parents),
        ..Default::default()
    };
    let hits =
        atomic_lib::search::query(&appstate.store, query, &opts).map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    for hit in hits {
        if out.len() >= limit {
            break;
        }
        let subject = hit.subject.to_string();
        let Ok(response) = appstate
            .store
            .get_resource_extended(&subject.as_str().into(), true, for_agent)
            .await
        else {
            continue;
        };
        let resource = response.to_single();
        out.push(json!({
            "subject": subject,
            "name": display_name(appstate, &resource).await,
        }));
    }

    Ok(json!(out))
}

/// A resource's name: the core `name`, else its ontology's own `name` (or
/// `title`) Property, which is what a JSON Schema ontology gives its classes.
async fn display_name(appstate: &AppState, resource: &Resource) -> Option<String> {
    if let Ok(name) = resource.get(urls::NAME) {
        return Some(name.to_string());
    }
    for wanted in ["name", "title"] {
        for (property, value) in resource.get_propvals() {
            if !atomic_lib::property_identity::is_property_id(property) {
                continue;
            }
            let Ok(p) = appstate.store.get_property(property).await else {
                continue;
            };
            if p.shortname == wanted {
                return Some(value.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const READ: [&str; 7] = [
        "list_drives",
        "get_resource",
        "search",
        "query",
        "find_schema",
        "get_user_classes",
        "get_schema",
    ];
    const WRITE: [&str; 4] = [
        "edit_resource",
        "create_resource",
        "ensure_ontology",
        "delete_resource",
    ];

    fn names(write: bool) -> Vec<String> {
        list(write)
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn tools_json_parses_and_lists_in_order() {
        assert_eq!(SPECS.len(), 11);
        assert_eq!(names(false), [READ.as_slice(), &["sh"]].concat());
        assert_eq!(
            names(true),
            [READ.as_slice(), WRITE.as_slice(), &["sh"]].concat()
        );
    }

    #[test]
    fn annotations_follow_effect() {
        let tools = list(true);
        let tool = |name: &str| {
            tools
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["name"] == name)
                .unwrap()
                .clone()
        };

        assert_eq!(tool("search")["annotations"], json!({"readOnlyHint": true}));
        assert_eq!(
            tool("edit_resource")["annotations"],
            json!({"readOnlyHint": false, "destructiveHint": false})
        );
        assert_eq!(
            tool("delete_resource")["annotations"],
            json!({"readOnlyHint": false, "destructiveHint": true})
        );
        assert_eq!(
            tool("ensure_ontology")["annotations"],
            json!({"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true})
        );
    }

    #[test]
    fn schema_limit_matches_constant() {
        let tools = list(false);
        let get = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "get_resource")
            .unwrap();

        assert_eq!(
            get["inputSchema"]["properties"]["subjects"]["maxItems"],
            json!(MAX_SUBJECTS)
        );
    }
}
