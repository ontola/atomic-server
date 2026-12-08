//! `atomic-cli ls` (the children of a resource) and `atomic-cli cat` (whole
//! resources). Both read over HTTP as the configured agent.

use atomic_lib::{errors::AtomicResult, urls, Storelike};
use serde_json::{json, Value};

use crate::{
    print::{emit, human_resource, keyed_by_shortname, out, OutputFormat},
    remote::Remote,
    Context,
};

/// The members of a `/query` collection, as JSON-AD objects.
pub async fn collection_members(
    remote: &Remote,
    url: &str,
    what: &str,
) -> AtomicResult<Vec<Value>> {
    let collection = remote.get(url, what).await?;
    let mut members = Vec::new();
    let listed = collection
        .get(urls::COLLECTION_MEMBERS)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for member in listed {
        match member {
            // A member the server did not nest: fetch it.
            Value::String(subject) => {
                if let Ok(resource) = remote.get_resource_json(&subject).await {
                    members.push(resource);
                }
            }
            object @ Value::Object(_) => members.push(object),
            _ => {}
        }
    }
    Ok(members)
}

/// `{server}/query?...` with these parameters.
pub fn query_url(remote: &Remote, params: &[(&str, String)]) -> String {
    let mut url = url::Url::parse(&format!("{}/query", remote.server))
        .expect("the server URL was checked when it was configured");
    {
        let mut pairs = url.query_pairs_mut();
        for (key, value) in params {
            pairs.append_pair(key, value);
        }
    }
    url.to_string()
}

/// The drive a resource is in (a drive is in itself). The query index is
/// per drive. Errors when the resource cannot be read.
pub async fn drive_of(remote: &Remote, subject: &str) -> AtomicResult<Option<String>> {
    let resource = remote.get_resource_json(subject).await?;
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
            if !value.is_string() || !atomic_lib::property_identity::is_property_id(property) {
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

pub async fn ls(
    context: &Context,
    remote: &Remote,
    subject: Option<String>,
    limit: usize,
    format: OutputFormat,
) -> AtomicResult<()> {
    let parent = match subject {
        Some(s) => s,
        None => remote.drive(None)?,
    };
    // Fails with a clear message when the parent itself is unreadable or gone,
    // instead of listing nothing.
    let drive = drive_of(remote, &parent).await?;
    let mut params = vec![
        ("property", urls::PARENT.to_string()),
        ("value", parent.clone()),
        ("include_nested", "true".to_string()),
        ("page_size", limit.to_string()),
    ];
    if let Some(drive) = drive {
        params.push(("drive", drive));
    }
    let url = query_url(remote, &params);
    let members = collection_members(remote, &url, &parent).await?;

    let mut rows = Vec::new();
    for member in &members {
        rows.push(json!({
            "@id": member.get("@id").cloned().unwrap_or(Value::Null),
            "name": display_name(member, &context.store).await,
            "class": class_names(member, &context.store).await,
        }));
    }
    rows.sort_by_key(|row| {
        row["name"]
            .as_str()
            .map(str::to_lowercase)
            .unwrap_or_default()
    });
    emit(&rows, format, false, listing_line);
    Ok(())
}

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

pub async fn cat(
    context: &Context,
    remote: &Remote,
    subjects: &[String],
    text: bool,
    full_urls: bool,
    format: OutputFormat,
) -> AtomicResult<()> {
    let mut rows = Vec::new();
    for subject in subjects {
        let resource = remote.get_resource_json(subject).await?;
        if text {
            out(&document_text(&resource, subject)?);
            continue;
        }
        let mut row = keyed_by_shortname(&resource, &context.store, full_urls).await;
        if !full_urls {
            add_class(&mut row, &resource, &context.store).await;
        }
        rows.push(row);
    }
    if !text {
        emit(&rows, format, true, human_resource);
    }
    Ok(())
}

/// The body of a document as Markdown, read from the Loro state the server
/// sends along with the resource.
fn document_text(resource: &Value, subject: &str) -> AtomicResult<String> {
    use base64::Engine;
    let no_body = || -> atomic_lib::errors::AtomicError {
        format!(
            "{subject} has no document body. Print its properties with: atomic-cli cat {subject}"
        )
        .into()
    };
    let encoded = resource
        .get(urls::LORO_UPDATE)
        .and_then(Value::as_str)
        .ok_or_else(no_body)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|e| format!("The state of {subject} is not valid base64: {e}"))?;
    let doc = atomic_lib::loro::AtomicLoroDoc::from_snapshot(&bytes)?;
    let text = atomic_lib::document_text::read_document_text(doc.doc());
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
