//! The verbs that read: `ls` (the children of a resource), `cat` (whole
//! resources), `query` (resources of a class) and `search` (full text).

use serde_json::{json, Value};

use super::{
    did_you_mean, drive_or_default, emit, halt, human_resource, keyed_by_shortname, note, Backend,
    Cx, Format,
};
use crate::{
    errors::AtomicResult, schema::Property, urls, Resource, Storelike, Value as AtomicValue,
};

/// The members of a `/query` collection, as JSON-AD objects.
pub async fn collection_members<B: Backend>(
    cx: Cx<'_, B>,
    params: &[(&str, String)],
    what: &str,
) -> AtomicResult<Vec<Value>> {
    collect(cx.b, params, what, || halt(cx)).await
}

/// [`collection_members`] for a short list, without a caller's budget.
pub(super) async fn members<B: Backend + ?Sized>(
    b: &B,
    params: &[(&str, String)],
    what: &str,
) -> AtomicResult<Vec<Value>> {
    collect(b, params, what, || Ok(())).await
}

async fn collect<B: Backend + ?Sized>(
    b: &B,
    params: &[(&str, String)],
    what: &str,
    halt: impl Fn() -> AtomicResult<()>,
) -> AtomicResult<Vec<Value>> {
    let collection = b.query(params, what).await?;
    let mut members = Vec::new();
    let listed = collection
        .get(urls::COLLECTION_MEMBERS)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for member in listed {
        halt()?;
        match member {
            // A member the server did not nest: fetch it.
            Value::String(subject) => {
                if let Ok(resource) = b.get_json(&subject).await {
                    members.push(resource);
                }
            }
            object @ Value::Object(_) => members.push(object),
            _ => {}
        }
    }
    Ok(members)
}

/// The drive a resource is in (a drive is in itself). The query index is
/// per drive. Errors when the resource cannot be read.
pub async fn drive_of<B: Backend>(cx: Cx<'_, B>, subject: &str) -> AtomicResult<Option<String>> {
    let resource = cx.b.get_json(subject).await?;
    let is_drive = resource
        .get(urls::IS_A)
        .and_then(Value::as_array)
        .is_some_and(|classes| classes.iter().any(|c| c == urls::DRIVE));
    Ok(if is_drive {
        Some(subject.to_string())
    } else {
        resource
            .get(urls::DRIVE_PROP)
            .and_then(Value::as_str)
            .map(str::to_string)
    })
}

/// What a person calls a resource: its name, shortname or filename, else its
/// ontology's own `name` (or `title`) Property, which is what a class made
/// from JSON Schema has.
pub async fn display_name(resource: &Value, store: &impl Storelike) -> Value {
    if let Some(name) = [urls::NAME, urls::SHORTNAME, urls::FILENAME]
        .iter()
        .find_map(|p| resource.get(*p).filter(|v| v.is_string()).cloned())
    {
        return name;
    }
    let Some(object) = resource.as_object() else {
        return Value::Null;
    };
    for wanted in ["name", "title"] {
        for (property, value) in object {
            if !value.is_string() || !crate::property_identity::is_property_id(property) {
                continue;
            }
            if store
                .get_property(property)
                .await
                .is_ok_and(|p| p.shortname == wanted)
            {
                return value.clone();
            }
        }
    }
    Value::Null
}

/// The shortnames of a resource's classes.
pub async fn class_names(resource: &Value, store: &impl Storelike) -> Vec<String> {
    let mut names = Vec::new();
    let classes = resource
        .get(urls::IS_A)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for class in classes.iter().filter_map(Value::as_str) {
        names.push(match store.get_class(class).await {
            Ok(c) => c.shortname,
            Err(_) => class.rsplit('/').next().unwrap_or(class).to_string(),
        });
    }
    names
}

/// A class's shortname, or the class itself when it cannot be read.
pub async fn class_label(class: &str, store: &impl Storelike) -> String {
    match store.get_class(class).await {
        Ok(c) => c.shortname,
        Err(_) => class.to_string(),
    }
}

/// Adds `class` (the class shortnames, like `ls` prints them) to a `cat` or
/// `query` row, unless the resource has a property of that name.
pub async fn add_class(row: &mut Value, resource: &Value, store: &impl Storelike) {
    if let Some(object) = row.as_object_mut() {
        if !object.contains_key("class") {
            object.insert("class".into(), json!(class_names(resource, store).await));
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct LsOpts {
    pub limit: usize,
    /// Also when each changed last and how many children it has.
    pub long: bool,
    pub full_ids: bool,
}

/// When a resource changed last, from the Loro state it came with: the time
/// in the header of that state, so the history itself is not read.
fn modified(resource: &Value) -> Option<String> {
    use base64::Engine;
    let state = base64::engine::general_purpose::STANDARD
        .decode(resource[urls::LORO_UPDATE].as_str()?)
        .ok()?;
    crate::loro::last_change_ms(&state).map(super::iso_time)
}

pub async fn ls<B: Backend>(
    cx: Cx<'_, B>,
    subject: Option<String>,
    opts: LsOpts,
    format: Format,
) -> AtomicResult<()> {
    let parent = match subject {
        Some(s) => s,
        None => drive_or_default(cx, None)?,
    };
    // Fails with a clear message when the parent itself is unreadable or gone,
    // instead of listing nothing.
    let drive = drive_of(cx, &parent).await?;
    let mut params = vec![
        ("property", urls::PARENT.to_string()),
        ("value", parent.clone()),
        ("include_nested", "true".to_string()),
        ("page_size", opts.limit.to_string()),
    ];
    if let Some(drive) = drive {
        params.push(("drive", drive));
    }
    let members = collection_members(cx, &params, &parent).await?;

    let mut rows = Vec::new();
    for member in &members {
        halt(cx)?;
        let mut row = json!({
            "@id": member.get("@id").cloned().unwrap_or(Value::Null),
            "name": display_name(member, cx.b.store()).await,
            "class": class_names(member, cx.b.store()).await,
        });
        if opts.long {
            if let Some(modified) = modified(member) {
                row["modified"] = json!(modified);
            }
            if let Some(items) = cx.b.items(&id_of(member)).await {
                row["items"] = items;
            }
        }
        if !opts.full_ids {
            super::refs::shorten(cx.b, &mut row).await;
        }
        let is_view = member[urls::IS_A]
            .as_array()
            .is_some_and(|classes| classes.iter().any(|class| class == VIEW));
        let name = row["name"].as_str().unwrap_or_default().to_lowercase();
        rows.push((is_view, name, row));
    }
    // A table's views are its children too, but its rows are what it holds.
    rows.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    let rows: Vec<Value> = rows.into_iter().map(|(_, _, row)| row).collect();
    emit(cx.io, &rows, format, false, listing_line);
    Ok(())
}

const VIEW: &str = "https://atomicdata.dev/classes/View";

/// A `{@id, name, class}` row of `ls` or `search`, for a person.
pub fn listing_line(row: &Value) -> String {
    format!(
        "{: <30} {: <14} {}",
        row["name"].as_str().unwrap_or("(no name)"),
        row["class"]
            .as_array()
            .map(|c| c
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(","))
            .unwrap_or_default(),
        row["@id"].as_str().unwrap_or_default()
    )
}

pub struct CatOpts {
    /// Print the document body as Markdown instead of the properties.
    pub text: bool,
    pub full_urls: bool,
    /// Print the resource as it was at this version (from `log`).
    pub at: Option<String>,
}

pub async fn cat<B: Backend>(
    cx: Cx<'_, B>,
    subjects: &[String],
    opts: CatOpts,
    format: Format,
) -> AtomicResult<()> {
    let p = cx.b.prefix();
    let mut rows = Vec::new();
    for subject in subjects {
        halt(cx)?;
        let mut resource = cx.b.get_json(subject).await?;
        if let Some(version) = &opts.at {
            resource = super::history::json_at(&resource, subject, version, p)?;
        }
        if opts.text {
            cx.io.line(&document_text(&resource, subject, p)?);
            continue;
        }
        let mut row = keyed_by_shortname(&resource, cx.b.store(), opts.full_urls).await;
        if !opts.full_urls {
            add_class(&mut row, &resource, cx.b.store()).await;
        }
        rows.push(row);
    }
    if !opts.text {
        emit(cx.io, &rows, format, true, human_resource);
    }
    Ok(())
}

/// The body of a document as Markdown, read from the Loro state the server
/// sends along with the resource.
fn document_text(resource: &Value, subject: &str, p: &str) -> AtomicResult<String> {
    use base64::Engine;
    let no_body = || -> crate::errors::AtomicError {
        format!("{subject} has no document body. Print its properties with: {p}cat {subject}")
            .into()
    };
    let encoded = resource
        .get(urls::LORO_UPDATE)
        .and_then(Value::as_str)
        .ok_or_else(no_body)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|e| format!("The state of {subject} is not valid base64: {e}"))?;
    let doc = crate::loro::AtomicLoroDoc::from_snapshot(&bytes)?;
    let text = crate::document_text::read_document_text(doc.doc());
    let is_document = resource
        .get(urls::IS_A)
        .and_then(Value::as_array)
        .is_some_and(|classes| {
            classes
                .iter()
                .any(|c| c == urls::DOCUMENT_V2 || c == "https://atomicdata.dev/classes/Meeting")
        });
    if text.is_empty() && !is_document {
        return Err(no_body());
    }
    Ok(text)
}

pub struct QueryOpts {
    pub class: String,
    pub conditions: Vec<String>,
    pub parent: Option<String>,
    pub drive: Option<String>,
    pub sort: Option<String>,
    pub desc: bool,
    pub limit: usize,
    pub full_urls: bool,
    pub full_ids: bool,
}

pub async fn query<B: Backend>(cx: Cx<'_, B>, opts: QueryOpts, format: Format) -> AtomicResult<()> {
    // Without --drive, a --parent says which drive to search.
    let drive = match (&opts.drive, &opts.parent) {
        (None, Some(parent)) => drive_of(cx, parent).await?,
        _ => None,
    };
    let drive = drive_or_default(cx, opts.drive.clone().or(drive))?;
    let class = resolve_class(cx.b, &drive, &opts.class).await?;
    let example = example_of(&class)?;

    let mut filters = Vec::new();
    for condition in &opts.conditions {
        let (property, operator, value) = parse_condition(condition)?;
        let property = resolve_property(cx, Some(&drive), &example, &property).await?;
        // A tag by its name, as `set` takes it.
        let near = [opts.parent.clone().unwrap_or_else(|| drive.clone())];
        let value = super::write::by_name(cx.b, &json!(value), &property, &near).await?;
        let mut filter = json!({"property": property.subject, "value": value});
        if let Some(op) = operator {
            filter["operator"] = json!(op);
        }
        filters.push(filter);
    }
    if let Some(parent) = &opts.parent {
        filters.push(json!({"property": urls::PARENT, "value": parent}));
    }

    let mut params = vec![
        ("property", urls::IS_A.to_string()),
        ("value", class.clone()),
        ("include_nested", "true".to_string()),
        ("page_size", opts.limit.to_string()),
        ("drive", drive.clone()),
    ];
    if !filters.is_empty() {
        params.push(("filters", Value::Array(filters).to_string()));
    }
    if let Some(sort) = &opts.sort {
        let sort = resolve_property(cx, Some(&drive), &example, sort).await?;
        params.push(("sort_by", sort.subject));
        params.push(("sort_desc", opts.desc.to_string()));
    }
    let members = collection_members(cx, &params, &format!("the query on {class}")).await?;

    let mut rows = Vec::new();
    for member in members.iter().take(opts.limit) {
        halt(cx)?;
        let mut row = keyed_by_shortname(member, cx.b.store(), opts.full_urls).await;
        if !opts.full_urls {
            add_class(&mut row, member, cx.b.store()).await;
        }
        if !opts.full_ids {
            super::refs::shorten(cx.b, &mut row).await;
        }
        rows.push(row);
    }
    emit(cx.io, &rows, format, false, human_resource);
    Ok(())
}

/// `status=done`, `count>=3`, `name~plan` (contains). The operator is the
/// first `=`, `<`, `>` or `~` in the condition.
pub fn parse_condition(condition: &str) -> AtomicResult<(String, Option<&'static str>, String)> {
    let bad = || -> crate::errors::AtomicError {
        format!(
            "Cannot read --where '{condition}'. Write it as property=value (also >, >=, <, <=, ~ for contains), e.g. --where status=done"
        )
        .into()
    };
    let at = condition.find(['=', '<', '>', '~']).ok_or_else(bad)?;
    let (property, rest) = condition.split_at(at);
    let (operator, value) = if let Some(v) = rest.strip_prefix(">=") {
        (Some("gte"), v)
    } else if let Some(v) = rest.strip_prefix("<=") {
        (Some("lte"), v)
    } else if let Some(v) = rest.strip_prefix('>') {
        (Some("gt"), v)
    } else if let Some(v) = rest.strip_prefix('<') {
        (Some("lt"), v)
    } else if let Some(v) = rest.strip_prefix('~') {
        (Some("contains"), v)
    } else {
        (None, &rest[1..])
    };
    if property.trim().is_empty() {
        return Err(bad());
    }
    Ok((property.trim().to_string(), operator, value.to_string()))
}

/// The class a name stands for: a URL, a bookmark, one of the common built-in
/// classes, a class defined in the drive (by shortname or name), else any
/// built-in class. The one place where a class name is looked up, so that
/// `query`, `create` and the typed tools agree with what `find_schema` shows.
pub async fn resolve_class<B: Backend>(b: &B, drive: &str, name: &str) -> AtomicResult<String> {
    if name.contains(':') {
        return Ok(name.to_string());
    }
    if let Some(url) = b.bookmark(name) {
        return Ok(url);
    }
    if let Some(url) = common_class(name) {
        return Ok(url.to_string());
    }
    let p = b.prefix();
    let wanted = name.trim().to_lowercase();
    let mut known: Vec<(String, String)> = b.known_terms(urls::CLASS);
    let built_in = known
        .iter()
        .find(|(s, _)| s.to_lowercase() == wanted)
        .map(|(_, url)| url.clone());
    let defined = match (b.classes(drive).await, &built_in) {
        (Ok(classes), _) => classes,
        (Err(_), Some(url)) => return Ok(url.clone()),
        (Err(e), None) => return Err(e),
    };
    match named(&defined, &wanted).as_slice() {
        [] => {}
        [one] => return Ok(id_of(one)),
        many => {
            let mut lines = Vec::new();
            for class in many {
                lines.push(format!(
                    "\n  {} {}",
                    id_of(class),
                    where_used(b, drive, class).await
                ));
            }
            return Err(format!(
                "{} classes are called '{name}'. Pass the subject of the one you mean:{}",
                many.len(),
                lines.concat()
            )
            .into());
        }
    }
    if let Some(url) = built_in {
        return Ok(url);
    }
    for other in b.drives().into_iter().filter(|other| other != drive) {
        let Ok(classes) = b.classes(&other).await else {
            continue;
        };
        if let Some(class) = named(&classes, &wanted).first() {
            let label = match b.get_json(&other).await {
                Ok(drive) => display_name(&drive, b.store()).await,
                Err(_) => Value::Null,
            };
            return Err(format!(
                "No class '{name}' in this drive ({drive}). The drive '{}' ({other}) has one: work in that drive ({p}query --drive {other}), or pass the class by its subject, {}.",
                label.as_str().unwrap_or("?"),
                id_of(class)
            )
            .into());
        }
    }
    for class in &defined {
        known.extend(labels(class).map(|label| (label.to_string(), id_of(class))));
    }
    let hint = match did_you_mean(name, known.iter().map(|(s, _)| s.as_str())) {
        Some(close) => format!(" Did you mean '{close}'?"),
        None => String::new(),
    };
    Err(format!(
        "No class '{name}'.{hint} List the classes in the drive with: {p}query --class class"
    )
    .into())
}

/// The names models and people use for the most common built-in classes.
/// These win over a class of the same name in a drive.
pub fn common_class(name: &str) -> Option<&'static str> {
    Some(match name.trim().to_lowercase().as_str() {
        "file" => urls::FILE,
        "folder" => urls::FOLDER,
        "document" | "document-v2" => urls::DOCUMENT_V2,
        "class" => urls::CLASS,
        "property" => urls::PROPERTY,
        "table" => urls::TABLE,
        _ => return None,
    })
}

fn id_of(resource: &Value) -> String {
    resource["@id"].as_str().unwrap_or_default().to_string()
}

/// A term's shortname and its name.
fn labels(term: &Value) -> impl Iterator<Item = &str> {
    [urls::SHORTNAME, urls::NAME]
        .into_iter()
        .filter_map(|property| term.get(property).and_then(Value::as_str))
}

fn named<'a>(classes: &'a [Value], wanted: &str) -> Vec<&'a Value> {
    classes
        .iter()
        .filter(|class| labels(class).any(|label| label.to_lowercase() == wanted))
        .collect()
}

/// What tells one of several classes with the same name apart: its ontology
/// and the tables that hold its rows.
async fn where_used<B: Backend>(b: &B, drive: &str, class: &Value) -> String {
    let mut found = Vec::new();
    if let Some(parent) = class.get(urls::PARENT).and_then(Value::as_str) {
        if let Ok(ontology) = b.get_json(parent).await {
            if let Some(name) = display_name(&ontology, b.store()).await.as_str() {
                found.push(format!("in the ontology '{name}'"));
            }
        }
    }
    let params = [
        ("property", urls::CLASSTYPE_PROP.to_string()),
        ("value", id_of(class)),
        ("include_nested", "true".to_string()),
        ("page_size", "5".to_string()),
        ("drive", drive.to_string()),
    ];
    for table in members(b, &params, "the tables").await.unwrap_or_default() {
        if let Some(name) = display_name(&table, b.store()).await.as_str() {
            found.push(format!("used by the table '{name}'"));
        }
    }
    found.join(", ")
}

/// A resource of `class`, to resolve property shortnames against.
pub fn example_of(class: &str) -> AtomicResult<Resource> {
    let mut example = Resource::new("did:ad:placeholder".into());
    example.set_unsafe(
        urls::IS_A.into(),
        AtomicValue::ResourceArray(vec![class.into()]),
    )?;
    Ok(example)
}

/// A property from a URL or a shortname, for `resource`: first its own
/// properties and its classes' (like `set` resolves a shortname), then any
/// built-in property, then the properties defined in `drive`. Errors suggest
/// a close name.
pub async fn resolve_property<B: Backend>(
    cx: Cx<'_, B>,
    drive: Option<&str>,
    resource: &Resource,
    name: &str,
) -> AtomicResult<Property> {
    if name.contains(':') {
        return cx
            .b
            .store()
            .get_property(name)
            .await
            .map_err(|e| format!("Could not read property {name}: {e}").into());
    }
    if let Ok(property) = resource
        .resolve_shortname_to_property(name, cx.b.store())
        .await
    {
        return Ok(property);
    }
    let mut known: Vec<String> = Vec::new();
    for property in resource.get_propvals().keys() {
        if let Ok(p) = cx.b.store().get_property(property).await {
            known.push(p.shortname);
        }
    }
    let classes = resource.class_subjects();
    for class in &classes {
        if let Ok(class) = cx.b.store().get_class(class).await {
            for property in class.requires.iter().chain(class.recommends.iter()) {
                if let Ok(p) = cx.b.store().get_property(property).await {
                    known.push(p.shortname);
                }
            }
        }
    }
    for (shortname, subject) in cx.b.known_terms(urls::PROPERTY) {
        if shortname == name {
            return cx.b.store().get_property(&subject).await;
        }
        known.push(shortname);
    }
    if let Some(drive) = drive {
        let params = [
            ("property", urls::IS_A.to_string()),
            ("value", urls::PROPERTY.to_string()),
            ("include_nested", "true".to_string()),
            ("page_size", "500".to_string()),
            ("drive", drive.to_string()),
        ];
        if let Ok(members) = collection_members(cx, &params, "the properties in the drive").await {
            for property in members {
                let Some(shortname) = property.get(urls::SHORTNAME).and_then(Value::as_str) else {
                    continue;
                };
                if shortname == name {
                    if let Some(subject) = property["@id"].as_str() {
                        return cx.b.store().get_property(subject).await;
                    }
                }
                known.push(shortname.to_string());
            }
        }
    }
    let hint = match did_you_mean(name, known.iter().map(String::as_str)) {
        Some(close) => format!(" Did you mean '{close}'?"),
        None => String::new(),
    };
    let p = cx.b.prefix();
    let on = match classes.first() {
        Some(class) => format!(" on {}", class_label(class, cx.b.store()).await),
        None => String::new(),
    };
    let see = match classes.first() {
        Some(class) => format!(" See the class's properties with: {p}cat {class}"),
        None => String::new(),
    };
    Err(format!("No property '{name}'{on}.{hint}{see}").into())
}

pub struct SearchArgs {
    pub query: String,
    /// Only inside this resource (a folder, say). Default: the drive.
    pub parent: Option<String>,
    pub drive: Option<String>,
    pub limit: usize,
    pub full_ids: bool,
}

pub async fn search<B: Backend>(
    cx: Cx<'_, B>,
    args: SearchArgs,
    format: Format,
) -> AtomicResult<()> {
    let scope = match &args.parent {
        Some(parent) => parent.clone(),
        None => drive_or_default(cx, args.drive.clone())?,
    };
    let hits = cx.b.search(&args.query, &scope, args.limit).await?;
    let mut rows = Vec::new();
    for resource in &hits {
        halt(cx)?;
        let mut row = json!({
            "@id": resource.get("@id").cloned().unwrap_or(Value::Null),
            "name": display_name(resource, cx.b.store()).await,
            "class": class_names(resource, cx.b.store()).await,
        });
        if !args.full_ids {
            super::refs::shorten(cx.b, &mut row).await;
        }
        rows.push(row);
    }
    if rows.is_empty() && format == Format::Pretty {
        note!(cx, "Nothing found for {:?}.", args.query);
    }
    emit(cx.io, &rows, format, false, listing_line);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::parse_condition;

    #[test]
    fn reads_conditions() {
        assert_eq!(
            parse_condition("status=done").unwrap(),
            ("status".into(), None, "done".into())
        );
        assert_eq!(
            parse_condition("count>=3").unwrap(),
            ("count".into(), Some("gte"), "3".into())
        );
        assert_eq!(
            parse_condition("name~plan").unwrap(),
            ("name".into(), Some("contains"), "plan".into())
        );
        assert_eq!(
            parse_condition("note=a=b").unwrap(),
            ("note".into(), None, "a=b".into())
        );
        assert!(parse_condition("status").is_err());
        assert!(parse_condition("=done").is_err());
    }
}
