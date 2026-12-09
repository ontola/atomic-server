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

pub fn output_format(given: Option<OutputFormat>) -> atomic_lib::verbs::Format {
    use atomic_lib::verbs::Format;
    use std::io::IsTerminal;
    match given {
        Some(OutputFormat::Ndjson) => Format::Ndjson,
        Some(OutputFormat::Json) => Format::Json,
        Some(OutputFormat::Pretty) => Format::Pretty,
        None if std::io::stdout().is_terminal() => Format::Pretty,
        None => Format::Ndjson,
    }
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
