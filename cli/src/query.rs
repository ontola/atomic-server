//! `atomic-cli query --class task --where status=done`: resources of a class,
//! through the server's `/query` collection endpoint. Class and property
//! shortnames resolve like `get` and `set` resolve them: from the class's own
//! properties, then from the built-in ontology.

use atomic_lib::{
    errors::AtomicResult, schema::Property, urls, Resource, Storelike, Value as AtomicValue,
};
use serde_json::{json, Value};

use crate::{
    ls::{add_class, collection_members, drive_of, query_url},
    print::{emit, human_resource, keyed_by_shortname, OutputFormat},
    remote::{did_you_mean, Remote},
    Context,
};

pub struct QueryOpts {
    pub class: String,
    pub conditions: Vec<String>,
    pub parent: Option<String>,
    pub drive: Option<String>,
    pub sort: Option<String>,
    pub desc: bool,
    pub limit: usize,
    pub full_urls: bool,
}

pub async fn query(
    context: &Context,
    remote: &Remote,
    opts: QueryOpts,
    format: OutputFormat,
) -> AtomicResult<()> {
    // Without --drive, a --parent says which drive to search.
    let drive = match (&opts.drive, &opts.parent) {
        (None, Some(parent)) => drive_of(remote, parent).await?,
        _ => None,
    };
    let drive = remote.drive(opts.drive.clone().or(drive))?;
    let class = resolve_class(context, remote, &drive, &opts.class).await?;
    let example = example_of(&class)?;

    let mut filters = Vec::new();
    for condition in &opts.conditions {
        let (property, operator, value) = parse_condition(condition)?;
        let property = resolve_property(context, remote, Some(&drive), &example, &property)
            .await?
            .subject;
        let mut filter = json!({"property": property, "value": value});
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
        let sort = resolve_property(context, remote, Some(&drive), &example, sort).await?;
        params.push(("sort_by", sort.subject));
        params.push(("sort_desc", opts.desc.to_string()));
    }
    let url = query_url(remote, &params);
    let members = collection_members(remote, &url, &format!("the query on {class}")).await?;

    let mut rows = Vec::new();
    for member in members.iter().take(opts.limit) {
        let mut row = keyed_by_shortname(member, &context.store, opts.full_urls).await;
        if !opts.full_urls {
            add_class(&mut row, member, &context.store).await;
        }
        rows.push(row);
    }
    emit(&rows, format, false, human_resource);
    Ok(())
}

/// `status=done`, `count>=3`, `name~plan` (contains). The operator is the
/// first `=`, `<`, `>` or `~` in the condition.
pub fn parse_condition(condition: &str) -> AtomicResult<(String, Option<&'static str>, String)> {
    let bad = || -> atomic_lib::errors::AtomicError {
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

/// A class URL from a URL, a bookmark, a built-in class or a class in the drive.
pub async fn resolve_class(
    context: &Context,
    remote: &Remote,
    drive: &str,
    name: &str,
) -> AtomicResult<String> {
    if name.contains(':') {
        return Ok(name.to_string());
    }
    if let Some(url) = context.mapping.lock().unwrap().get(name) {
        return Ok(url.clone());
    }
    let wanted = name.to_lowercase();
    let mut known: Vec<(String, String)> = Vec::new();
    for resource in context.store.all_resources(false) {
        if resource.has_class(urls::CLASS) {
            if let Ok(AtomicValue::Slug(s) | AtomicValue::String(s)) = resource.get(urls::SHORTNAME)
            {
                known.push((s.clone(), resource.get_subject().to_string()));
            }
        }
    }
    // A built-in alias the MCP tools also understand.
    if wanted == "document" {
        return Ok(urls::DOCUMENT_V2.to_string());
    }
    if let Some((_, url)) = known.iter().find(|(s, _)| s.to_lowercase() == wanted) {
        return Ok(url.clone());
    }
    // Classes defined in the drive, by shortname or name.
    let url = query_url(
        remote,
        &[
            ("property", urls::IS_A.to_string()),
            ("value", urls::CLASS.to_string()),
            ("include_nested", "true".to_string()),
            ("page_size", "500".to_string()),
            ("drive", drive.to_string()),
        ],
    );
    for class in collection_members(remote, &url, "the classes in the drive").await? {
        let subject = class["@id"].as_str().unwrap_or_default().to_string();
        for property in [urls::SHORTNAME, urls::NAME] {
            if let Some(found) = class.get(property).and_then(Value::as_str) {
                if found.to_lowercase() == wanted {
                    return Ok(subject);
                }
                known.push((found.to_string(), subject.clone()));
            }
        }
    }
    let hint = match did_you_mean(name, known.iter().map(|(s, _)| s.as_str())) {
        Some(close) => format!(" Did you mean '{close}'?"),
        None => String::new(),
    };
    Err(format!(
        "No class '{name}'.{hint} List the classes in the drive with: atomic-cli query --class class"
    )
    .into())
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
pub async fn resolve_property(
    context: &Context,
    remote: &Remote,
    drive: Option<&str>,
    resource: &Resource,
    name: &str,
) -> AtomicResult<Property> {
    if name.contains(':') {
        return context
            .store
            .get_property(name)
            .await
            .map_err(|e| format!("Could not read property {name}: {e}").into());
    }
    if let Ok(property) = resource
        .resolve_shortname_to_property(name, &context.store)
        .await
    {
        return Ok(property);
    }
    let mut known: Vec<String> = Vec::new();
    for property in resource.get_propvals().keys() {
        if let Ok(p) = context.store.get_property(property).await {
            known.push(p.shortname);
        }
    }
    let classes = resource.class_subjects();
    for class in &classes {
        if let Ok(class) = context.store.get_class(class).await {
            for property in class.requires.iter().chain(class.recommends.iter()) {
                if let Ok(p) = context.store.get_property(property).await {
                    known.push(p.shortname);
                }
            }
        }
    }
    for builtin in context.store.all_resources(false) {
        if builtin.has_class(urls::PROPERTY) {
            if let Ok(AtomicValue::Slug(s) | AtomicValue::String(s)) = builtin.get(urls::SHORTNAME)
            {
                if s == name {
                    return context
                        .store
                        .get_property(builtin.get_subject().as_str())
                        .await;
                }
                known.push(s.clone());
            }
        }
    }
    if let Some(drive) = drive {
        let url = query_url(
            remote,
            &[
                ("property", urls::IS_A.to_string()),
                ("value", urls::PROPERTY.to_string()),
                ("include_nested", "true".to_string()),
                ("page_size", "500".to_string()),
                ("drive", drive.to_string()),
            ],
        );
        if let Ok(members) = collection_members(remote, &url, "the properties in the drive").await {
            for property in members {
                let Some(shortname) = property.get(urls::SHORTNAME).and_then(Value::as_str) else {
                    continue;
                };
                if shortname == name {
                    if let Some(subject) = property["@id"].as_str() {
                        return context.store.get_property(subject).await;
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
    let on = match classes.first() {
        Some(class) => format!(
            " on {}",
            crate::ls::class_label(class, &context.store).await
        ),
        None => String::new(),
    };
    let see = match classes.first() {
        Some(class) => format!(" See the class's properties with: atomic-cli cat {class}"),
        None => String::new(),
    };
    Err(format!("No property '{name}'{on}.{hint}{see}").into())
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
