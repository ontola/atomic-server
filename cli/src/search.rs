//! `atomic-cli search`: full-text search in the configured drive, one line
//! per hit, like `ls`.

use atomic_lib::{errors::AtomicResult, urls};
use serde_json::{json, Value};

use crate::{
    ls::{class_names, display_name, listing_line},
    print::{emit, OutputFormat},
    remote::Remote,
    Context,
};

pub struct SearchArgs {
    pub query: String,
    /// Only inside this resource (a folder, say). Default: the drive.
    pub parent: Option<String>,
    pub drive: Option<String>,
    pub limit: usize,
}

/// `{server}/search?...` for these arguments.
pub fn search_url(remote: &Remote, args: &SearchArgs) -> AtomicResult<String> {
    let scope = match &args.parent {
        Some(parent) => parent.clone(),
        None => remote.drive(args.drive.clone())?,
    };
    let mut url = url::Url::parse(&format!("{}/search", remote.server))
        .map_err(|e| format!("The server URL {} is not valid: {e}", remote.server))?;
    url.query_pairs_mut()
        .append_pair("q", &args.query)
        .append_pair("include", "true")
        .append_pair("limit", &args.limit.to_string())
        .append_pair("parents", &scope);
    Ok(url.to_string())
}

pub async fn search(
    context: &Context,
    remote: &Remote,
    args: SearchArgs,
    format: OutputFormat,
) -> AtomicResult<()> {
    let url = search_url(remote, &args)?;
    let body = remote.get(&url, "the search").await?;
    // With `include=true` the answer is an array: the hits, then the endpoint
    // resource listing them in ranked order. A lone object is the endpoint.
    let resources = match body {
        Value::Array(list) => list,
        object @ Value::Object(_) => vec![object],
        _ => Vec::new(),
    };
    let ranked: Vec<String> = resources
        .iter()
        .find_map(|r| r.get(urls::ENDPOINT_RESULTS).and_then(Value::as_array))
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let mut rows = Vec::new();
    for subject in &ranked {
        let included = resources
            .iter()
            .find(|r| r.get("@id").and_then(Value::as_str) == Some(subject.as_str()));
        let resource = match included {
            Some(r) => r.clone(),
            None => match remote.get_resource_json(subject).await {
                Ok(r) => r,
                Err(_) => continue,
            },
        };
        rows.push(json!({
            "@id": subject,
            "name": display_name(&resource, &context.store).await,
            "class": class_names(&resource, &context.store).await,
        }));
    }
    if rows.is_empty() && format == OutputFormat::Pretty {
        eprintln!("Nothing found for {:?}.", args.query);
    }
    emit(&rows, format, false, listing_line);
    Ok(())
}
