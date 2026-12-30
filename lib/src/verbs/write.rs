//! The verbs that write: `set`, `remove`, `destroy`, `create` and `share`.
//! Each one reads the resource as the agent, edits it on top of its existing Loro state, signs the change as one
//! commit and posts it to the server, which checks the rights. Nothing is
//! written locally, and any failure exits non-zero.

use serde_json::{json, Value};

use super::{
    drive_or_default, halt, note,
    read::{drive_of, resolve_class, resolve_property},
    Backend, Cx,
};
use crate::{
    datatype::DataType, errors::AtomicResult, schema::Property, urls, Resource, Storelike,
    Value as AtomicValue,
};

/// A subject from a subject or a bookmark.
pub fn subject_arg<B: Backend>(cx: Cx<'_, B>, given: &str) -> AtomicResult<String> {
    if given.contains(':') {
        return Ok(given.to_string());
    }
    let p = cx.b.prefix();
    cx.b.bookmark(given).ok_or_else(|| {
        format!("'{given}' is not a subject (like atomic:<id>) or a bookmark. Find subjects with: {p}ls").into()
    })
}

/// The resource as the backend has it now, Loro state included, read as the
/// agent. Errors say who may not read what.
pub async fn fetch<B: Backend>(cx: Cx<'_, B>, subject: &str) -> AtomicResult<Resource> {
    cx.b.fetch(subject).await
}

/// The drive a resource is in, if the server says.
fn drive_of_resource(resource: &Resource) -> Option<String> {
    if resource.has_class(urls::DRIVE) {
        return Some(resource.get_subject().to_string());
    }
    resource.get(urls::DRIVE_PROP).ok().map(|v| v.to_string())
}

/// Signs what changed and posts it. `false` when nothing changed.
pub(super) async fn commit<B: Backend>(
    cx: Cx<'_, B>,
    resource: &mut Resource,
    subject: &str,
) -> AtomicResult<bool> {
    let Some(commit) = resource.sign_pending(cx.b.agent()?, cx.b.store()).await? else {
        return Ok(false);
    };
    cx.b.post_commit(&commit, subject).await?;
    Ok(true)
}

/// Writes a value into the resource's live Loro doc, so the commit carries
/// exactly one change. Checks the property's allowed values first.
fn write_value(
    resource: &mut Resource,
    property: &Property,
    value: &AtomicValue,
) -> AtomicResult<()> {
    if let Some(allowed) = property.allows_only.as_ref().filter(|a| !a.is_empty()) {
        let given = value
            .to_subjects(None)
            .unwrap_or_else(|_| vec![value.to_string()]);
        if let Some(bad) = given.iter().find(|v| !allowed.contains(v)) {
            return Err(format!(
                "{} does not allow '{bad}'. Allowed: {}. Nothing was saved.",
                property.shortname,
                allowed.join(", ")
            )
            .into());
        }
    }
    resource.live_doc()?.set_property(&property.subject, value)
}

/// A property that allows only some resources (the tags of a select column)
/// also takes them by name: `status=Lead` for the tag named Lead. A word
/// that is neither a subject nor one of the names is an error that lists the
/// names. A property that holds agents takes people by name in the same way:
/// the ones with rights on `near`.
pub async fn by_name<B: Backend>(
    b: &B,
    raw: &Value,
    property: &Property,
    near: &[String],
) -> AtomicResult<Value> {
    if super::holds_agents(property) {
        return super::agents_by_name(b, raw, near).await;
    }
    let Some(allowed) = property.allows_only.as_ref().filter(|a| !a.is_empty()) else {
        return Ok(raw.clone());
    };
    let list = match raw {
        Value::String(text) if text.trim_start().starts_with('[') => {
            serde_json::from_str::<Vec<Value>>(text).ok()
        }
        Value::Array(list) => Some(list.clone()),
        _ => None,
    };
    let given: Vec<Value> = list.clone().unwrap_or_else(|| vec![raw.clone()]);
    let mut names: Vec<(String, &String)> = Vec::new();
    let mut subjects = Vec::new();
    for item in given {
        let Some(word) = item.as_str().map(str::trim) else {
            subjects.push(item);
            continue;
        };
        if word.contains(':') || allowed.iter().any(|subject| subject == word) {
            subjects.push(json!(word));
            continue;
        }
        if names.is_empty() {
            for subject in allowed {
                if let Ok(tag) = b.fetch(subject).await {
                    if let Ok(name) = tag.get(urls::NAME).or_else(|_| tag.get(urls::SHORTNAME)) {
                        names.push((name.to_string(), subject));
                    }
                }
            }
        }
        let found = names
            .iter()
            .find(|(name, _)| name.to_lowercase() == word.to_lowercase());
        match found {
            Some((_, subject)) => subjects.push(json!(subject)),
            None => {
                let known: Vec<&str> = names.iter().map(|(name, _)| name.as_str()).collect();
                return Err(format!(
                    "{} does not allow '{word}'. Allowed: {}. Nothing was saved.",
                    property.shortname,
                    known.join(", ")
                )
                .into());
            }
        }
    }
    Ok(match (list, raw) {
        (Some(_), Value::String(_)) => json!(json!(subjects).to_string()),
        (Some(_), _) => json!(subjects),
        _ => subjects.pop().unwrap_or_else(|| raw.clone()),
    })
}

/// `prop value` or `prop=value [prop=value]...` into pairs.
pub fn pairs(args: &[String]) -> AtomicResult<Vec<(String, String)>> {
    if let [property, value] = args {
        if !property.contains('=') {
            return Ok(vec![(property.clone(), value.clone())]);
        }
    }
    args.iter()
        .map(|arg| {
            arg.split_once('=')
                .filter(|(p, _)| !p.trim().is_empty())
                .map(|(p, v)| (p.trim().to_string(), v.to_string()))
                .ok_or_else(|| {
                    format!(
                        "Cannot read '{arg}'. Give PROPERTY VALUE, or one or more property=value pairs."
                    )
                    .into()
                })
        })
        .collect()
}

/// `set SUBJECT PROPERTY VALUE` and `set SUBJECT prop=value...`.
pub async fn set<B: Backend>(cx: Cx<'_, B>, subject: &str, args: &[String]) -> AtomicResult<()> {
    let subject = subject_arg(cx, subject)?;
    let pairs = pairs(args)?;
    let mut resource = fetch(cx, &subject).await?;
    let drive = drive_of_resource(&resource);
    let near = [subject.clone()];
    let mut row = serde_json::Map::new();
    row.insert("@id".into(), json!(subject));
    for (name, raw) in &pairs {
        let property = resolve_property(cx, drive.as_deref(), &resource, name).await?;
        let value = json_value(
            &by_name(cx.b, &json!(raw), &property, &near).await?,
            &property,
        )?;
        row.insert(property.shortname.clone(), shown(&value));
        write_value(&mut resource, &property, &value)?;
    }
    if !commit(cx, &mut resource, &subject).await? {
        note!(cx, "{subject} already had these values; nothing was saved.");
    }
    cx.io.line(&Value::Object(row).to_string());
    Ok(())
}

/// `remove SUBJECT PROPERTY...`
pub async fn remove<B: Backend>(
    cx: Cx<'_, B>,
    subject: &str,
    properties: &[String],
) -> AtomicResult<()> {
    let p = cx.b.prefix();
    let subject = subject_arg(cx, subject)?;
    let mut resource = fetch(cx, &subject).await?;
    let drive = drive_of_resource(&resource);
    let mut removed = Vec::new();
    for name in properties {
        let property = resolve_property(cx, drive.as_deref(), &resource, name).await?;
        if resource.get(&property.subject).is_err() {
            return Err(format!(
                "{subject} has no {} to remove; nothing was saved. See its properties with: {p}cat {subject}",
                property.shortname
            )
            .into());
        }
        for class in resource.get_classes(cx.b.store()).await.unwrap_or_default() {
            if class.requires.contains(&property.subject) {
                return Err(format!(
                    "{} is required for class {}, so it cannot be removed; nothing was saved. Set another value with: {p}set {subject} {} <value>",
                    property.shortname, class.shortname, property.shortname
                )
                .into());
            }
        }
        resource.live_doc()?.remove_property(&property.subject)?;
        removed.push(property.shortname);
    }
    commit(cx, &mut resource, &subject).await?;
    cx.io
        .line(&json!({"@id": subject, "removed": removed}).to_string());
    Ok(())
}

/// A property of a resource by shortname: its subject and current value as
/// text. For an editor that shows the value and then calls [`set`].
pub async fn property_value<B: Backend>(
    cx: Cx<'_, B>,
    subject: &str,
    name: &str,
) -> AtomicResult<(String, String)> {
    let resource = fetch(cx, subject).await?;
    let drive = drive_of_resource(&resource);
    let property = resolve_property(cx, drive.as_deref(), &resource, name).await?;
    let current = resource
        .get(&property.subject)
        .map(|v| v.to_string())
        .unwrap_or_default();
    Ok((property.subject, current))
}

/// `destroy SUBJECT...`: one commit each, one line per destroyed subject. A
/// host that asks the person first gets the subjects instead
/// ([`Backend::deletes_later`]).
pub async fn destroy<B: Backend>(cx: Cx<'_, B>, subjects: &[String]) -> AtomicResult<()> {
    for given in subjects {
        halt(cx)?;
        let subject = subject_arg(cx, given)?;
        let mut resource = fetch(cx, &subject).await?;
        let agent = cx.b.agent()?;
        if cx.b.deletes_later(&subject) {
            cx.io
                .line(&json!({"@id": subject, "toDelete": true}).to_string());
            continue;
        }
        let commit = resource.sign_destroy_pending(agent, cx.b.store()).await?;
        cx.b.post_commit(&commit, &subject).await?;
        cx.io
            .line(&json!({"@id": subject, "destroyed": true}).to_string());
    }
    Ok(())
}

pub struct CreateOpts {
    /// `None`: the class of the rows of `parent`, which is then a table.
    pub class: Option<String>,
    pub full_ids: bool,
    pub parent: Option<String>,
    pub json: Option<String>,
    pub pairs: Vec<String>,
}

/// One resource to create: its properties as given, and where they came from
/// (for error messages).
struct Input {
    origin: String,
    values: Vec<(String, Value)>,
}

/// `create --class C [--parent P] (prop=value... | --json OBJECT | --json -)`.
/// Everything is checked before anything is written; then one genesis commit
/// per resource, printed as `{"@id", "name"}` lines in input order.
pub async fn create<B: Backend>(cx: Cx<'_, B>, opts: CreateOpts) -> AtomicResult<()> {
    let inputs = read_inputs(cx, &opts).await?;
    let parent = match &opts.parent {
        Some(p) => subject_arg(cx, p)?,
        None => drive_or_default(cx, None)?,
    };
    // Also checks the parent can be read.
    let drive = drive_of(cx, &parent)
        .await?
        .unwrap_or_else(|| parent.clone());
    let table = fetch(cx, &parent)
        .await
        .ok()
        .filter(|parent| parent.has_class(urls::TABLE));
    let row_class = table
        .as_ref()
        .and_then(|table| table.get(urls::CLASSTYPE_PROP).ok())
        .map(ToString::to_string);
    let class = match (&opts.class, &row_class) {
        (Some(class), _) => resolve_class(cx.b, &drive, class).await?,
        (None, Some(class)) => class.clone(),
        (None, None) => {
            return Err(format!(
                "create needs --class CLASS: {parent} is not a table, whose rows have a class of their own. Nothing was created."
            )
            .into())
        }
    };
    let defaults = match &table {
        Some(table) if row_class.as_ref() == Some(&class) => {
            row_defaults(cx.b.store(), table).await
        }
        _ => Vec::new(),
    };
    let near = [parent.clone()];
    let class_def =
        cx.b.store()
            .get_class(&class)
            .await
            .map_err(|e| format!("Could not read class {class}: {e}"))?;

    let mut resources = Vec::new();
    for input in &inputs {
        halt(cx)?;
        let mut resource = Resource::new_instance(&class, cx.b.store()).await?;
        resource.set_unsafe(
            urls::PARENT.into(),
            AtomicValue::AtomicUrl(parent.clone().into()),
        )?;
        // Given as null: left empty, also when the table has a default for it.
        let mut empty = Vec::new();
        for (name, raw) in &input.values {
            let (name, raw) = match name.as_str() {
                "@parent" => (urls::PARENT, raw),
                "@id" => {
                    return Err(format!(
                        "{}: leave out @id; a new resource gets its subject when it is created.",
                        input.origin
                    )
                    .into())
                }
                other => (other, raw),
            };
            let property = resolve_property(cx, Some(&drive), &resource, name)
                .await
                .map_err(|e| format!("{}: {e}", input.origin));
            if raw.is_null() {
                empty.extend(property.map(|property| property.subject));
                continue;
            }
            let property = property?;
            let raw = &by_name(cx.b, raw, &property, &near)
                .await
                .map_err(|e| format!("{}: {e}", input.origin))?;
            let value = json_value(raw, &property).map_err(|e| format!("{}: {e}", input.origin))?;
            resource
                .set(property.subject.clone(), value, cx.b.store())
                .await
                .map_err(|e| format!("{}: {e}", input.origin))?;
        }
        for (property, value) in &defaults {
            if resource.get(property).is_err() && !empty.contains(property) {
                resource.set_unsafe(property.clone(), value.clone())?;
            }
        }
        // Rows made here have no genesis certificate, so without this their date
        // is that of the first change, in whole seconds: too coarse to keep the
        // order of rows made together.
        if table.is_some() && resource.get(urls::CREATED_AT).is_err() {
            resource.set_unsafe(
                urls::CREATED_AT.into(),
                AtomicValue::Timestamp(crate::utils::now()),
            )?;
        }
        let mut missing = Vec::new();
        for required in &class_def.requires {
            if resource.get(required).is_err() {
                missing.push(match cx.b.store().get_property(required).await {
                    Ok(p) => p.shortname,
                    Err(_) => required.clone(),
                });
            }
        }
        if !missing.is_empty() {
            return Err(format!(
                "{}: missing {}, required for class {}. Nothing was created.",
                input.origin,
                missing.join(", "),
                class_def.shortname,
            )
            .into());
        }
        resources.push(resource);
    }

    for (done, mut resource) in resources.into_iter().enumerate() {
        halt(cx)?;
        let commit = resource
            .sign_genesis_pending(cx.b.agent()?, cx.b.store())
            .await?;
        let subject = commit.subject.to_string();
        cx.b.post_commit(
            &commit,
            &format!("a new {} in {parent}", class_def.shortname),
        )
        .await
        .map_err(|e| {
            if done == 0 {
                e
            } else {
                format!("{e}\nThe first {done} were created (printed above); the rest were not.")
                    .into()
            }
        })?;
        let mut row = json!({"@id": subject});
        if let Some(name) = name_of(cx, &resource).await {
            row["name"] = json!(name);
        }
        if !opts.full_ids {
            super::refs::shorten(cx.b, &mut row).await;
        }
        cx.io.line(&row.to_string());
    }
    Ok(())
}

/// On a table: what a new row starts with, per property.
pub const ROW_DEFAULTS: &str = "https://atomicdata.dev/properties/table-row-defaults";

/// What a new row of `table` starts with (`withTableRowDefaults`). A default
/// that can't be read is left out: it must not stop the row.
pub async fn row_defaults(store: &impl Storelike, table: &Resource) -> Vec<(String, AtomicValue)> {
    let defaults: Value = match table.get(ROW_DEFAULTS) {
        Ok(AtomicValue::Json(map)) => map.clone(),
        Ok(other) => serde_json::from_str(&other.to_string()).unwrap_or_default(),
        Err(_) => return Vec::new(),
    };
    typed_values(store, defaults).await
}

/// `{property: value}` as values of each property's datatype. What does not fit
/// its property, or has an unknown one, is left out.
pub async fn typed_values(store: &impl Storelike, values: Value) -> Vec<(String, AtomicValue)> {
    let mut out = Vec::new();
    for (property, value) in values.as_object().cloned().unwrap_or_default() {
        let datatype = match store.get_property(&property).await {
            Ok(property) => property.data_type,
            // A list without its property here is a list of subjects, such
            // as the status.
            Err(_) if value.is_array() => DataType::ResourceArray,
            Err(_) => continue,
        };
        if let Ok(value) = crate::values::json_to_value(value, &datatype) {
            out.push((property, value));
        }
    }
    out
}

/// The value of the resource's `name` (the built-in one or a drive's own
/// property called name).
async fn name_of<B: Backend>(cx: Cx<'_, B>, resource: &Resource) -> Option<String> {
    if let Ok(name) = resource.get(urls::NAME) {
        return Some(name.to_string());
    }
    for (property, value) in resource.get_propvals() {
        if let Ok(p) = cx.b.store().get_property(property).await {
            if p.shortname == "name" {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// The resources to create, from `prop=value` arguments, a JSON object, or
/// NDJSON (or one JSON array) on stdin.
async fn read_inputs<B: Backend>(cx: Cx<'_, B>, opts: &CreateOpts) -> AtomicResult<Vec<Input>> {
    match (&opts.json, opts.pairs.is_empty()) {
        (Some(_), false) => Err(
            "Give the properties either as prop=value arguments or with --json, not both.".into(),
        ),
        (None, _) => Ok(vec![Input {
            origin: "The arguments".into(),
            values: pairs(&opts.pairs)?
                .into_iter()
                .map(|(p, v)| (p, Value::String(v)))
                .collect(),
        }]),
        (Some(json), true) if json == "-" => parse_inputs(&cx.stdin().await?),
        (Some(json), true) => {
            let value: Value = serde_json::from_str(json)
                .map_err(|e| format!("--json is not valid JSON ({e}). Give one object, like --json '{{\"name\": \"x\"}}', or --json - to read lines from stdin."))?;
            to_inputs(value, "The --json object")
        }
    }
}

/// NDJSON lines, or one JSON array of objects.
fn parse_inputs(text: &str) -> AtomicResult<Vec<Input>> {
    let trimmed = text.trim_start();
    if trimmed.starts_with('[') {
        let value: Value =
            serde_json::from_str(trimmed).map_err(|e| format!("stdin is not valid JSON ({e})"))?;
        return to_inputs(value, "Item");
    }
    let mut inputs = Vec::new();
    for (index, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let origin = format!("Line {}", index + 1);
        let value: Value = serde_json::from_str(line).map_err(|e| {
            format!("{origin} of stdin is not a JSON object ({e}). Give one object per line.")
        })?;
        inputs.extend(to_inputs(value, &origin)?);
    }
    if inputs.is_empty() {
        return Err("stdin held no JSON objects; nothing was created.".into());
    }
    Ok(inputs)
}

fn to_inputs(value: Value, origin: &str) -> AtomicResult<Vec<Input>> {
    match value {
        Value::Object(map) => Ok(vec![Input {
            origin: origin.to_string(),
            values: map.into_iter().collect(),
        }]),
        Value::Array(items) => items
            .into_iter()
            .enumerate()
            .map(|(i, item)| match item {
                Value::Object(map) => Ok(Input {
                    origin: format!("{origin} {}", i + 1),
                    values: map.into_iter().collect(),
                }),
                _ => Err(format!("{origin} {} is not a JSON object.", i + 1).into()),
            })
            .collect(),
        _ => Err(format!("{origin} is not a JSON object.").into()),
    }
}

/// What a property of `datatype` takes, for error messages.
pub fn expects(datatype: &DataType) -> String {
    match datatype {
        DataType::Boolean => "true or false".into(),
        DataType::Integer => "a whole number, like 42".into(),
        DataType::Float => "a number, like 12.5".into(),
        DataType::Date => "a date, YYYY-MM-DD".into(),
        DataType::Timestamp => {
            "a time: YYYY-MM-DD, YYYY-MM-DDTHH:MM:SSZ or milliseconds since 1970".into()
        }
        DataType::AtomicUrl => "a subject, like atomic:<id>".into(),
        DataType::ResourceArray => {
            "a JSON array of subjects, like '[\"atomic:<a>\",\"atomic:<b>\"]', or one subject"
                .into()
        }
        DataType::Slug => "a slug: lowercase letters, digits and dashes".into(),
        DataType::Json => "JSON".into(),
        DataType::Uri => "a URI".into(),
        DataType::String | DataType::Markdown => "text".into(),
        other => format!("a {}", datatype_name(other)),
    }
}

/// `float`, `boolean`: the last part of the datatype URL.
fn datatype_name(datatype: &DataType) -> String {
    let url = datatype.to_string();
    url.rsplit('/').next().unwrap_or(&url).to_string()
}

fn bad_value(raw: &str, property: &Property) -> crate::errors::AtomicError {
    format!(
        "'{raw}' is not a valid value for {}, which is a {}: give {}. Nothing was saved.",
        property.shortname,
        datatype_name(&property.data_type),
        expects(&property.data_type)
    )
    .into()
}

/// A command-line value as the property's datatype.
pub fn parse_value(raw: &str, property: &Property) -> AtomicResult<AtomicValue> {
    let bad = || bad_value(raw, property);
    let trimmed = raw.trim();
    Ok(match &property.data_type {
        DataType::Boolean => match trimmed.to_lowercase().as_str() {
            "true" => AtomicValue::Boolean(true),
            "false" => AtomicValue::Boolean(false),
            _ => return Err(bad()),
        },
        DataType::Integer => AtomicValue::Integer(trimmed.parse().map_err(|_| bad())?),
        DataType::Float => {
            let n: f64 = trimmed.parse().map_err(|_| bad())?;
            if !n.is_finite() {
                return Err(bad());
            }
            AtomicValue::Float(n)
        }
        DataType::Timestamp => AtomicValue::Timestamp(parse_timestamp(trimmed).ok_or_else(bad)?),
        DataType::AtomicUrl => {
            if trimmed.is_empty() || !trimmed.contains(':') && !trimmed.starts_with('/') {
                return Err(bad());
            }
            AtomicValue::AtomicUrl(trimmed.into())
        }
        DataType::ResourceArray => {
            let subjects: Vec<String> = if trimmed.starts_with('[') {
                serde_json::from_str(trimmed).map_err(|_| bad())?
            } else if trimmed.contains(':') {
                vec![trimmed.to_string()]
            } else {
                return Err(bad());
            };
            subjects.into()
        }
        datatype => AtomicValue::new(raw, datatype).map_err(|_| bad())?,
    })
}

/// A JSON value (from `--json`) as the property's datatype. Strings are read
/// like command-line values, so `"true"` and `"12.50"` work too.
pub fn json_value(raw: &Value, property: &Property) -> AtomicResult<AtomicValue> {
    match (raw, &property.data_type) {
        (Value::String(s), _) => parse_value(s, property),
        (Value::Number(n), DataType::String | DataType::Markdown) => {
            Ok(AtomicValue::String(n.to_string()))
        }
        (Value::Array(_), DataType::ResourceArray) | (_, DataType::Json) => {
            crate::values::json_to_value(raw.clone(), &property.data_type)
                .map_err(|_| bad_value(&raw.to_string(), property))
        }
        (Value::Number(_) | Value::Bool(_), _) => parse_value(&raw.to_string(), property),
        _ => Err(bad_value(&raw.to_string(), property)),
    }
}

/// `2026-11-16`, `2026-11-16T09:30:00Z` (UTC) or milliseconds since 1970.
fn parse_timestamp(s: &str) -> Option<i64> {
    if let Ok(ms) = s.parse::<i64>() {
        return Some(ms);
    }
    let (date, time) = match s.split_once(['T', ' ']) {
        Some((d, t)) => (d, Some(t.trim_end_matches('Z'))),
        None => (s, None),
    };
    let mut parts = date.split('-');
    let (y, m, d): (i64, i64, i64) = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    if parts.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let mut secs = days_from_civil(y, m, d) * 86_400;
    if let Some(time) = time {
        let mut parts = time.split(':');
        let h: i64 = parts.next()?.parse().ok()?;
        let min: i64 = parts.next()?.parse().ok()?;
        let sec: f64 = parts.next().unwrap_or("0").parse().ok()?;
        secs += h * 3600 + min * 60 + sec as i64;
    }
    Some(secs * 1000)
}

/// Days since 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// A value as JSON, for printing what was set.
fn shown(value: &AtomicValue) -> Value {
    match value {
        AtomicValue::Boolean(b) => json!(b),
        AtomicValue::Integer(i) | AtomicValue::Timestamp(i) => json!(i),
        AtomicValue::Float(f) => json!(f),
        AtomicValue::ResourceArray(_) => json!(value.to_subjects(None).unwrap_or_default()),
        AtomicValue::Json(j) => j.clone(),
        other => json!(other.to_string()),
    }
}

pub struct ShareOpts {
    pub read: Vec<String>,
    pub write: Vec<String>,
    pub revoke: Vec<String>,
    pub public: bool,
}

/// An agent argument: an agent id, or `public` for everyone.
fn agent_arg(given: &str, p: &str) -> AtomicResult<String> {
    if given == "public" || given == urls::PUBLIC_AGENT {
        return Ok(urls::PUBLIC_AGENT.to_string());
    }
    if crate::identifiers::is_agent_id(given)
        || given.starts_with("http://")
        || given.starts_with("https://")
    {
        return Ok(given.to_string());
    }
    Err(format!(
        "'{given}' is not an agent. Agents look like atomic:agent:<key> (or 'public' for everyone). For a person, look up their agent id with: {p}cat <person>"
    )
    .into())
}

/// `share SUBJECT --read A --write B --revoke C --public`: one commit.
pub async fn share<B: Backend>(cx: Cx<'_, B>, subject: &str, opts: ShareOpts) -> AtomicResult<()> {
    let p = cx.b.prefix();
    let subject = subject_arg(cx, subject)?;
    let mut read: Vec<String> = opts
        .read
        .iter()
        .map(|a| agent_arg(a, p))
        .collect::<AtomicResult<_>>()?;
    if opts.public {
        read.push(urls::PUBLIC_AGENT.to_string());
    }
    let write: Vec<String> = opts
        .write
        .iter()
        .map(|a| agent_arg(a, p))
        .collect::<AtomicResult<_>>()?;
    let revoke: Vec<String> = opts
        .revoke
        .iter()
        .map(|a| agent_arg(a, p))
        .collect::<AtomicResult<_>>()?;
    if read.is_empty() && write.is_empty() && revoke.is_empty() {
        return Err(
            "Say what to change: --read AGENT, --write AGENT, --revoke AGENT or --public.".into(),
        );
    }

    let mut resource = fetch(cx, &subject).await?;
    for agent in &revoke {
        let listed = [urls::READ, urls::WRITE].iter().any(|p| {
            resource
                .get(p)
                .ok()
                .and_then(|v| v.to_subjects(None).ok())
                .is_some_and(|list| list.contains(agent))
        });
        if !listed {
            note!(
                cx,
                "{agent} is not listed on {subject} itself. Rights given on a parent still apply; see them with: {p}cat <parent>"
            );
        }
    }
    let mut lists = Vec::new();
    for (property, add) in [(urls::READ, &read), (urls::WRITE, &write)] {
        let mut list: Vec<String> = resource
            .get(property)
            .ok()
            .and_then(|v| v.to_subjects(None).ok())
            .unwrap_or_default();
        let before = list.clone();
        for agent in add {
            if !list.contains(agent) {
                list.push(agent.clone());
            }
        }
        list.retain(|a| !revoke.contains(a));
        if list != before {
            let doc = resource.live_doc()?;
            if list.is_empty() {
                doc.remove_property(property)?;
            } else {
                doc.set_property(property, &list.clone().into())?;
            }
        }
        lists.push(list);
    }
    if !commit(cx, &mut resource, &subject).await? {
        note!(
            cx,
            "The rights of {subject} were already like this; nothing was saved."
        );
    }
    cx.io
        .line(&json!({"@id": subject, "read": lists[0], "write": lists[1]}).to_string());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn property(datatype: DataType) -> Property {
        Property {
            class_type: None,
            data_type: datatype,
            shortname: "amount".into(),
            subject: "atomic:prop:x".into(),
            description: String::new(),
            allows_only: None,
        }
    }

    #[test]
    fn reads_pairs() {
        let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            pairs(&args(&["paid", "a=b"])).unwrap(),
            vec![("paid".into(), "a=b".into())]
        );
        assert_eq!(
            pairs(&args(&["paid=true", "note=x=y"])).unwrap(),
            vec![
                ("paid".into(), "true".into()),
                ("note".into(), "x=y".into())
            ]
        );
        assert!(pairs(&args(&["paid=true", "oops"])).is_err());
        assert!(pairs(&args(&["=1"])).is_err());
    }

    #[test]
    fn parses_by_datatype() {
        let p = property(DataType::Float);
        assert!(matches!(parse_value("12.50", &p).unwrap(), AtomicValue::Float(f) if f == 12.5));
        let e = parse_value("lots", &p).unwrap_err().to_string();
        assert!(e.contains("amount, which is a float"), "{e}");
        assert!(e.contains("12.5"), "{e}");
        let b = property(DataType::Boolean);
        assert!(matches!(
            parse_value("TRUE", &b).unwrap(),
            AtomicValue::Boolean(true)
        ));
        assert!(parse_value("yes", &b).is_err());
        assert!(parse_value("1.5", &property(DataType::Integer)).is_err());
        assert!(parse_value("2026-13-01", &property(DataType::Date)).is_err());
        let list = parse_value(
            "[\"atomic:a\",\"atomic:b\"]",
            &property(DataType::ResourceArray),
        )
        .unwrap();
        assert_eq!(
            list.to_subjects(None).unwrap(),
            vec!["atomic:a", "atomic:b"]
        );
        assert!(parse_value("bram", &property(DataType::AtomicUrl)).is_err());
        assert!(
            matches!(json_value(&json!(1840), &p).unwrap(), AtomicValue::Float(f) if f == 1840.0)
        );
        assert!(matches!(
            json_value(&json!(true), &b).unwrap(),
            AtomicValue::Boolean(true)
        ));
        assert!(json_value(&json!("x"), &b).is_err());
    }

    #[test]
    fn parses_timestamps() {
        assert_eq!(parse_timestamp("1970-01-02"), Some(86_400_000));
        assert_eq!(
            parse_timestamp("2026-05-28T20:26:40Z"),
            Some(1_780_000_000_000)
        );
        assert_eq!(parse_timestamp("1780000000000"), Some(1_780_000_000_000));
        assert_eq!(parse_timestamp("soon"), None);
    }
}
