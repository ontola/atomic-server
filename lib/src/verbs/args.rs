//! The verbs as commands: arguments as a shell passes them (`query --class
//! task --where status=open`), with the same flags as `atomic-cli`.

use std::collections::HashMap;

use super::{
    build_args, call, cat, create, destroy, drive_or_default, list_exports, log, ls, note, query,
    remove, revert, search, set, share, Backend, CatOpts, CreateOpts, Cx, Format, QueryOpts,
    SearchArgs, ShareOpts,
};
use crate::errors::AtomicResult;

/// The verbs [`run`] knows.
pub const VERBS: [&str; 12] = [
    "ls", "cat", "query", "search", "create", "set", "remove", "destroy", "share", "call", "log",
    "revert",
];

/// The verbs in a few lines, for a model's tool description and for `help`.
pub const HELP: &str = "  ls [SUBJECT]                            what is in the drive or a folder
  search WORDS [--parent SUBJECT]         full-text search in names, descriptions and document text
  query --class CLASS [--where prop=value] [--sort prop] [--limit N]   resources of a class
  cat SUBJECT...                          whole resources; cat --text SUBJECT prints a document's body
  set SUBJECT prop=value...               change properties (remove SUBJECT prop... drops them)
  create --class CLASS [--parent SUBJECT] prop=value...   new resources (--json - reads NDJSON)
  destroy SUBJECT...                      delete resources
  share SUBJECT --read AGENT | --write AGENT | --revoke AGENT | --public   rights
  log SUBJECT                             versions, newest first, each with what it changed ({from, to} per property)
  cat --at VERSION SUBJECT                the resource at a version; revert SUBJECT VERSION makes it current again
  call INTERFACE FUNCTION, call --list    an app's exports";

/// One verb's options, for `VERB --help`.
pub fn help(verb: &str) -> Option<&'static str> {
    Some(match verb {
        "ls" => "ls [SUBJECT] [--limit N] [--as ndjson|json|pretty]\n  The children of a resource (default: the drive), as {@id, name, class} lines.",
        "cat" => "cat SUBJECT... [--text] [--at VERSION] [--full-urls] [--as ndjson|json|pretty]\n  Whole resources, keyed by property shortname. --text prints a document's body as Markdown.\n  --at VERSION prints the resource as it was at a version from log, without changing anything.",
        "query" => "query --class CLASS [--where COND]... [--parent SUBJECT] [--drive DRIVE] [--sort PROP] [--desc] [--limit N] [--full-urls] [--as FORMAT]\n  Resources of a class. COND is prop=value, also > >= < <= and ~ (contains). Repeat --where; all must hold.\n  List the classes with: query --class class",
        "search" => "search WORDS [--parent SUBJECT] [--drive DRIVE] [--limit N] [--as FORMAT]\n  Full-text search in names, descriptions and document text, best hit first.",
        "create" => "create --class CLASS [--parent SUBJECT] (prop=value... | --json OBJECT | --json -)\n  New resources. --json - reads one JSON object per line (or one array) from stdin and creates each.\n  Prints {@id, name} per resource.",
        "set" => "set SUBJECT PROPERTY VALUE | set SUBJECT prop=value...\n  Changes properties in one commit. A select column takes a tag by its name: status=Lead.",
        "remove" => "remove SUBJECT PROPERTY...\n  Removes properties in one commit.",
        "destroy" => "destroy SUBJECT...\n  Deletes resources.",
        "share" => "share SUBJECT [--read AGENT]... [--write AGENT]... [--revoke AGENT]... [--public]\n  Changes who may read and write. AGENT is an agent id, or public.",
        "call" => "call INTERFACE FUNCTION [--arg key=value]... [--json OBJECT|-] [--drive DRIVE]\ncall --list [--drive DRIVE]\n  Runs an app's export, or lists what the drive's apps offer.",
        "log" => "log SUBJECT [--limit N] [--as FORMAT]\n  The versions of a resource, newest first: {version, signer, time, changed}.\n  changed has {from, to} per property that the version changed; the document body is `text`.\n  Long values are cut; cat --at VERSION has the whole resource at a version.",
        "revert" => "revert SUBJECT VERSION\n  Makes the resource equal to an earlier version (from log), as a new commit. Rights, and the check-ins and status of a repeating task, are left as they are.",
        _ => return None,
    })
}

/// Flags and positional arguments of one command.
struct Parsed {
    flags: HashMap<String, Vec<String>>,
    rest: Vec<String>,
}

impl Parsed {
    /// `valued` flags take a value (`--limit 5`, `--limit=5`), `switches` do not.
    fn new(verb: &str, args: &[String], valued: &[&str], switches: &[&str]) -> AtomicResult<Self> {
        let mut flags: HashMap<String, Vec<String>> = HashMap::new();
        let mut rest = Vec::new();
        let mut iter = args.iter();
        let mut only_rest = false;
        while let Some(arg) = iter.next() {
            if only_rest || !arg.starts_with("--") || arg == "-" {
                rest.push(arg.clone());
                continue;
            }
            if arg == "--" {
                only_rest = true;
                continue;
            }
            let (name, inline) = match arg[2..].split_once('=') {
                Some((name, value)) => (name, Some(value.to_string())),
                None => (&arg[2..], None),
            };
            if valued.contains(&name) {
                let value = match inline {
                    Some(value) => value,
                    None => iter
                        .next()
                        .cloned()
                        .ok_or_else(|| format!("--{name} needs a value. Usage: {}", usage(verb)))?,
                };
                flags.entry(name.to_string()).or_default().push(value);
            } else if switches.contains(&name) && inline.is_none() {
                flags.entry(name.to_string()).or_default();
            } else {
                return Err(
                    format!("{verb} has no option --{name}. Usage: {}", usage(verb)).into(),
                );
            }
        }
        Ok(Self { flags, rest })
    }

    fn has(&self, name: &str) -> bool {
        self.flags.contains_key(name)
    }

    fn one(&self, name: &str) -> Option<String> {
        self.flags
            .get(name)
            .and_then(|values| values.last().cloned())
    }

    fn all(&self, name: &str) -> Vec<String> {
        self.flags.get(name).cloned().unwrap_or_default()
    }

    fn number(&self, name: &str, default: usize) -> AtomicResult<usize> {
        match self.one(name) {
            None => Ok(default),
            Some(text) => text
                .parse()
                .map_err(|_| format!("--{name} takes a number, not '{text}'").into()),
        }
    }

    fn format(&self) -> AtomicResult<Format> {
        match self.one("as") {
            None => Ok(Format::Ndjson),
            Some(name) => Format::parse(&name),
        }
    }
}

fn usage(verb: &str) -> &'static str {
    help(verb)
        .and_then(|text| text.lines().next())
        .unwrap_or("")
}

fn need(verb: &str, what: &str) -> crate::errors::AtomicError {
    format!("{verb} needs {what}. Usage: {}", usage(verb)).into()
}

/// `--limit`, no higher than the caller allows; says so when it gives less.
fn rows<B: Backend>(cx: Cx<'_, B>, parsed: &Parsed, default: usize) -> AtomicResult<usize> {
    let asked = parsed.number("limit", default)?;
    let most = cx.io.most_rows();
    if asked > most {
        note!(
            cx,
            "--limit {asked} is more than one call gives here: at most {most} rows. Narrow with --where or --parent to reach the rest."
        );
    }
    Ok(asked.min(most))
}

/// Runs a verb with its command-line arguments.
pub async fn run<B: Backend>(cx: Cx<'_, B>, verb: &str, args: &[String]) -> AtomicResult<()> {
    match verb {
        "ls" => {
            let parsed = Parsed::new(verb, args, &["limit", "as"], &[])?;
            let subject = parsed.rest.first().cloned();
            ls(cx, subject, rows(cx, &parsed, 500)?, parsed.format()?).await
        }
        "cat" => {
            let parsed = Parsed::new(verb, args, &["as", "at"], &["text", "full-urls"])?;
            if parsed.rest.is_empty() {
                return Err(need(verb, "a subject"));
            }
            let opts = CatOpts {
                text: parsed.has("text"),
                full_urls: parsed.has("full-urls"),
                at: parsed.one("at"),
            };
            cat(cx, &parsed.rest, opts, parsed.format()?).await
        }
        "query" => {
            let parsed = Parsed::new(
                verb,
                args,
                &["class", "where", "parent", "drive", "sort", "limit", "as"],
                &["desc", "full-urls"],
            )?;
            let opts = QueryOpts {
                class: parsed.one("class").ok_or_else(|| need(verb, "--class"))?,
                conditions: parsed.all("where"),
                parent: parsed.one("parent"),
                drive: parsed.one("drive"),
                sort: parsed.one("sort"),
                desc: parsed.has("desc"),
                limit: rows(cx, &parsed, 100)?,
                full_urls: parsed.has("full-urls"),
            };
            query(cx, opts, parsed.format()?).await
        }
        "search" => {
            let parsed = Parsed::new(verb, args, &["parent", "drive", "limit", "as"], &[])?;
            if parsed.rest.is_empty() {
                return Err(need(verb, "the words to search for"));
            }
            let args = SearchArgs {
                query: parsed.rest.join(" "),
                parent: parsed.one("parent"),
                drive: parsed.one("drive"),
                limit: rows(cx, &parsed, 20)?,
            };
            search(cx, args, parsed.format()?).await
        }
        "create" => {
            let parsed = Parsed::new(verb, args, &["class", "parent", "json"], &[])?;
            let opts = CreateOpts {
                class: parsed.one("class").ok_or_else(|| need(verb, "--class"))?,
                parent: parsed.one("parent"),
                json: parsed.one("json"),
                pairs: parsed.rest.clone(),
            };
            create(cx, opts).await
        }
        "set" => {
            let parsed = Parsed::new(verb, args, &[], &[])?;
            match parsed.rest.split_first() {
                Some((subject, values)) if !values.is_empty() => set(cx, subject, values).await,
                _ => Err(need(verb, "a subject and prop=value")),
            }
        }
        "remove" => {
            let parsed = Parsed::new(verb, args, &[], &[])?;
            match parsed.rest.split_first() {
                Some((subject, properties)) if !properties.is_empty() => {
                    remove(cx, subject, properties).await
                }
                _ => Err(need(verb, "a subject and a property")),
            }
        }
        "destroy" => {
            let parsed = Parsed::new(verb, args, &[], &[])?;
            if parsed.rest.is_empty() {
                return Err(need(verb, "a subject"));
            }
            destroy(cx, &parsed.rest).await
        }
        "share" => {
            let parsed = Parsed::new(verb, args, &["read", "write", "revoke"], &["public"])?;
            let subject = parsed.rest.first().ok_or_else(|| need(verb, "a subject"))?;
            let opts = ShareOpts {
                read: parsed.all("read"),
                write: parsed.all("write"),
                revoke: parsed.all("revoke"),
                public: parsed.has("public"),
            };
            share(cx, subject, opts).await
        }
        "call" => {
            let parsed = Parsed::new(verb, args, &["arg", "json", "drive", "as"], &["list"])?;
            let drive = drive_or_default(cx, parsed.one("drive"))?;
            if parsed.has("list") {
                return list_exports(cx, &drive, parsed.format()?).await;
            }
            let [interface, function] = parsed.rest.as_slice() else {
                return Err(need(verb, "an interface and a function"));
            };
            let args = build_args(parsed.one("json").as_deref(), &parsed.all("arg"), || {
                cx.io.stdin()
            })?;
            call(cx, &drive, interface, function, args).await
        }
        "log" => {
            let parsed = Parsed::new(verb, args, &["limit", "as"], &[])?;
            let subject = parsed.rest.first().ok_or_else(|| need(verb, "a subject"))?;
            log(cx, subject, rows(cx, &parsed, 50)?, parsed.format()?).await
        }
        "revert" => {
            let parsed = Parsed::new(verb, args, &[], &[])?;
            let [subject, version] = parsed.rest.as_slice() else {
                return Err(need(verb, "a subject and a version"));
            };
            revert(cx, subject, version).await
        }
        other => Err(format!("'{other}' is not a data command. The data commands:\n{HELP}").into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn reads_flags_and_positionals() {
        let parsed = Parsed::new(
            "query",
            &args(&[
                "--class",
                "task",
                "--where",
                "a=1",
                "--where=b>2",
                "--desc",
                "x",
                "--",
                "--y",
            ]),
            &["class", "where"],
            &["desc"],
        )
        .unwrap();
        assert_eq!(parsed.one("class").as_deref(), Some("task"));
        assert_eq!(parsed.all("where"), vec!["a=1", "b>2"]);
        assert!(parsed.has("desc"));
        assert_eq!(parsed.rest, vec!["x", "--y"]);
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        let unknown = Parsed::new("ls", &args(&["--frob"]), &["limit"], &[])
            .err()
            .unwrap();
        assert!(
            unknown.to_string().contains("ls has no option --frob"),
            "{unknown}"
        );
        assert!(
            unknown.to_string().contains("Usage: ls [SUBJECT]"),
            "{unknown}"
        );
        let missing = Parsed::new("ls", &args(&["--limit"]), &["limit"], &[])
            .err()
            .unwrap();
        assert!(
            missing.to_string().contains("--limit needs a value"),
            "{missing}"
        );
        let parsed = Parsed::new("ls", &args(&["--limit", "x"]), &["limit"], &[]).unwrap();
        assert!(parsed.number("limit", 1).is_err());
    }

    #[test]
    fn every_verb_has_help() {
        for verb in VERBS {
            assert!(help(verb).is_some(), "{verb}");
            assert!(HELP.contains(verb), "{verb} is not in the overview");
        }
    }
}
