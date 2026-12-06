use atomic_lib::{
    errors::AtomicResult,
    serialize::{self, Format},
    Resource, Storelike,
};
use colored::*;

use crate::{Context, SerializeOptions};

/// Prints a resource for the terminal with readble formatting and colors
pub async fn pretty_print_resource(
    resource: &Resource,
    store: &impl Storelike,
) -> AtomicResult<String> {
    let mut output = String::new();
    output.push_str(&format!(
        "{0: <15}{1: <10} \n",
        "subject".blue().bold(),
        resource.get_subject()
    ));
    for (prop_url, val) in resource.get_propvals() {
        let prop_shortname = store.get_property(prop_url).await?.shortname;
        output.push_str(&format!(
            "{0: <15}{1: <10} \n",
            prop_shortname.blue().bold(),
            val
        ));
    }
    Ok(output)
}

/// Prints a resource to the command line
pub async fn print_resource(
    context: &Context,
    resource: &Resource,
    serialize: &SerializeOptions,
) -> AtomicResult<()> {
    let format: Format = (*serialize).into();
    let out = match format {
        Format::Json => resource.to_json(&context.store, None).await?,
        Format::JsonLd => resource.to_json_ld(&context.store, None).await?,
        Format::JsonAd => resource.to_json_ad(None)?,
        Format::NTriples => {
            serialize::atoms_to_ntriples(resource.to_atoms(), &context.store).await?
        }
        Format::Pretty => pretty_print_resource(resource, &context.store).await?,
    };
    println!("{}", out);
    Ok(())
}

/// How the shell-oriented commands print. Defaults to `pretty` on a terminal
/// and `ndjson` in a pipe.
#[derive(Copy, Clone, PartialEq, Eq, clap::ValueEnum)]
pub enum OutputFormat {
    /// One compact JSON object per line
    Ndjson,
    /// One JSON value (an array for lists)
    Json,
    /// For people
    Pretty,
}

pub fn output_format(given: Option<OutputFormat>) -> OutputFormat {
    use std::io::IsTerminal;
    given.unwrap_or(if std::io::stdout().is_terminal() {
        OutputFormat::Pretty
    } else {
        OutputFormat::Ndjson
    })
}

/// Writes a line to stdout. A closed pipe (`| head`) ends the program quietly
/// instead of panicking.
pub fn out(line: &str) {
    use std::io::Write;
    let mut stdout = std::io::stdout().lock();
    if writeln!(stdout, "{line}").is_err() {
        std::process::exit(0);
    }
}

/// Prints rows in `format`. `single`: `json` prints the one row itself, not
/// an array of one. `pretty` renders each row with `human`.
pub fn emit(
    rows: &[serde_json::Value],
    format: OutputFormat,
    single: bool,
    human: impl Fn(&serde_json::Value) -> String,
) {
    match format {
        OutputFormat::Ndjson => {
            for row in rows {
                out(&row.to_string());
            }
        }
        OutputFormat::Json => {
            let value = match rows {
                [one] if single => one.clone(),
                _ => serde_json::Value::Array(rows.to_vec()),
            };
            out(&serde_json::to_string_pretty(&value).unwrap_or_default());
        }
        OutputFormat::Pretty => {
            for row in rows {
                out(&human(row));
            }
        }
    }
}

/// A JSON-AD object with its keys as property shortnames (where the property
/// can be fetched and the shortname is not taken twice), `@id` kept. The Loro
/// state and the genesis certificate are left out: base64 nobody greps.
pub async fn keyed_by_shortname(
    json_ad: &serde_json::Value,
    store: &impl Storelike,
    full_urls: bool,
) -> serde_json::Value {
    let Some(object) = json_ad.as_object() else {
        return json_ad.clone();
    };
    let mut keyed = serde_json::Map::new();
    for (key, value) in object {
        if key == atomic_lib::urls::LORO_UPDATE || key == atomic_lib::urls::GENESIS {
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
    serde_json::Value::Object(keyed)
}

/// `key  value` lines, `@id` first, for a person reading a resource.
pub fn human_resource(row: &serde_json::Value) -> String {
    let mut lines = Vec::new();
    if let Some(id) = row.get("@id").and_then(serde_json::Value::as_str) {
        lines.push(format!("{0: <15}{1}", "@id", id));
    }
    if let Some(object) = row.as_object() {
        for (key, value) in object.iter().filter(|(k, _)| *k != "@id") {
            let shown = match value {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            lines.push(format!("{0: <15}{1}", key, shown));
        }
    }
    lines.push(String::new());
    lines.join("\n")
}
