//! `website`: building a website through the `sh` tool
//! (`planning/website-pages.md`).
//!
//! A website is one resource with its HTML and CSS files in it, as JSON. A
//! connection makes and changes those, and finds out what is wrong with them
//! ([`super::website_check`]). It never puts one online: that is a request
//! signed by a person who may write the website (`handlers/website.rs`), and
//! there is no command for it here.
//!
//! Every commit is the connection's own and goes through the checks of any
//! other write ([`super::write::submit_commit`]).

use std::collections::{BTreeMap, HashSet};

use atomic_lib::{
    shell::{Clock, Files as Scratch, Output, Stdin},
    urls,
    verbs::Backend,
    website::{DESIGN, PROJECT_CLASS},
    Resource, Subject, Value,
};
use serde_json::{json, Map, Value as Json};

use super::{
    app::{AppHost, Args},
    website_check::{self, Files},
};

/// In the list of commands of the tool and of `help`.
pub const OVERVIEW: &str =
    "  website create|update|source|check|open    build a website in HTML and CSS; read website --help first";

/// How a website is written, shared with the assistant in the app.
const GUIDE: &str = include_str!(concat!(env!("ATOMIC_ASSETS_DIR"), "/website-guide.md"));

const USAGE: &str = "website create --name NAME [--drive DRIVE | --parent PARENT] [FILES]
  Makes a website, and checks it. Without FILES it is made too, and shows people that it is being built until website update gives it pages that work.
website update SITE [--name NAME] [--remove PATH]... [FILES]
  Adds or replaces these files, and checks the whole website. Files you do not name stay as they are.
website source SITE [--file PATH]
  Lists the files, or prints one.
website check SITE
  Checks the website as it is. Exits with 1 when it is broken.
website open SITE
  Prints the address a person can open it at, to look, change text and publish.
FILES are scratch files, named as they are called on the website: index.html style.css about/index.html. A directory stands for every .html and .css file in it: with site/index.html and site/about/index.html, name site, not site/index.html. One file can come from stdin instead: website update SITE --file about/index.html <<'EOF'";

const HOW: &str = "WORK LIKE THIS. Run website create first, without files: the person sees the website at once. Look up what they have (query --class table, cat TABLE, query --class document), so that the pages show it. Then write the files with <<'EOF' (quoted, so the shell leaves $ and ` alone), a few per call, as they are kept between calls, and send them together:
  mkdir -p site/about; cat > site/style.css <<'EOF' ... EOF
  website update SITE site
A page that names something you cannot read is refused, and then nothing is saved. The answer has `check`. `errors` are what you have to fix before you tell anyone the website is ready; `warnings` name what is left out of the pages, or is missing. Until a check has no errors, whoever opens the website sees that it is being built. The check reads the files and does not draw them: it cannot see whether a page looks right or fits a phone. Say so, and ask the person to look.
To change a page: website source SITE --file index.html > index.html, edit it with sed or write it again, website update SITE index.html. A person may have changed text in the pages, so read a file again before you change it. Files you do not name keep what a person changes while you save.
A subject can be written short, as listings print it: it is written out when the file is saved.";

fn help() -> String {
    format!("{USAGE}\n\n{HOW}\n\n{}", GUIDE.trim())
}

const AUDIT: &str = "audit";
const OLD: &str = "this website was made with an older version of Atomic, so its pages cannot be read or changed here yet. Ask the person to open it in Atomic once and change something in it, which converts it. Then try again.";

/// A website as the connection may read it.
struct Website {
    resource: Resource,
    /// The stored JSON. What this version does not know in it is kept.
    design: Map<String, Json>,
    files: Files,
}

impl Website {
    fn is_being_built(&self) -> bool {
        self.design.contains_key("buildingSince")
    }
}

/// The value of `--option VALUE` wherever it is given, and the other
/// arguments: `Args` keeps the last one.
fn take_all(args: &[String], option: &str) -> Result<(Vec<String>, Vec<String>), String> {
    let mut values = Vec::new();
    let mut rest = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.strip_prefix(option) {
            Some("") => values.push(
                args.next()
                    .cloned()
                    .ok_or_else(|| format!("{option} needs a value."))?,
            ),
            Some(value) if value.starts_with('=') => values.push(value[1..].to_string()),
            _ => rest.push(arg.clone()),
        }
    }
    Ok((values, rest))
}

fn site_path(path: &str) -> String {
    let path = path.trim();
    path.strip_prefix("./")
        .unwrap_or(path)
        .trim_start_matches('/')
        .to_string()
}

/// The files a command names: scratch files, directories of them, or stdin
/// with `--file`. Also what was left out of a directory.
fn given_files(
    names: &[String],
    from_stdin: Option<String>,
    stdin: &mut Stdin,
    scratch: &Scratch,
) -> Result<(Files, Vec<String>), String> {
    let mut files = Files::new();
    let mut left_out = Vec::new();
    for name in names {
        if let Ok(text) = scratch.read(name) {
            if name.starts_with('/') || name.split('/').any(|part| part == "..") {
                return Err(format!(
                    "'{name}' does not say what the file is called on the website. cd to its directory first, or name that directory."
                ));
            }
            files.insert(site_path(name), text);
            continue;
        }
        let root = scratch.resolve(name);
        let root = format!("{}/", root.trim_end_matches('/'));
        let mut empty = true;
        for path in scratch.paths() {
            let Some(inside) = path.strip_prefix(&root) else {
                continue;
            };
            if inside.ends_with(".html") || inside.ends_with(".css") {
                empty = false;
                files.insert(inside.to_string(), scratch.read(path)?);
            } else {
                left_out.push(inside.to_string());
            }
        }
        if empty {
            return Err(match scratch.is_dir(name) {
                true => format!("there is no .html or .css file in {name}."),
                false => {
                    format!("there is no scratch file {name}. Write it first: cat > {name} <<'EOF'")
                }
            });
        }
    }
    if let Some(path) = from_stdin {
        let text = stdin.read_all();
        if text.trim().is_empty() {
            return Err(format!(
                "nothing on stdin for {path}: website update SITE --file {path} < {path}"
            ));
        }
        files.insert(site_path(&path), text);
    }
    Ok((files, left_out))
}

/// Stdin that nobody asked for is a page that would be lost without a word.
fn refuse_unnamed(stdin: &Stdin) -> Result<(), String> {
    match stdin.is_empty() {
        true => Ok(()),
        false => Err("say which file is on stdin: --file index.html < index.html".into()),
    }
}

impl AppHost<'_> {
    pub(super) async fn run_website(
        &self,
        args: &[String],
        stdin: &mut Stdin,
        scratch: &Scratch,
        out: &mut Output,
        clock: &Clock,
    ) -> i32 {
        if args.is_empty() || args.iter().any(|arg| arg == "--help" || arg == "-h") {
            out.line(&help());
            return 0;
        }
        let ran = async {
            // Listings print short refs, so a command takes them.
            let mut full = Vec::with_capacity(args.len());
            for arg in args {
                let arg = self.verbs.backend.expand(arg).await;
                full.push(arg.map_err(|e| e.to_string())?);
            }
            self.website(&full, stdin, scratch, out, clock).await
        };
        ran.await.unwrap_or_else(|error: String| {
            out.err_line(&format!("website: {error}"));
            1
        })
    }

    async fn website(
        &self,
        args: &[String],
        stdin: &mut Stdin,
        scratch: &Scratch,
        out: &mut Output,
        clock: &Clock,
    ) -> Result<i32, String> {
        let (verb, args) = args.split_first().ok_or("website needs a command")?;
        let parse = |args: &[String], known: &[&str]| Args::of("website", verb, args, known);
        match verb.as_str() {
            "create" => {
                let args = parse(args, &["name", "drive", "parent", "file"])?;
                let from_stdin = args.option("file");
                if args.rest.is_empty() && from_stdin.is_none() {
                    refuse_unnamed(stdin)?;
                }
                let (files, left_out) = given_files(&args.rest, from_stdin, stdin, scratch)?;
                let done = self.create_website(&args, files, clock).await?;
                self.report_website(done, &left_out, out);
                Ok(0)
            }
            "update" => {
                let (remove, args) = take_all(args, "--remove")?;
                let args = parse(&args, &["name", "file"])?;
                let (site, names) = args
                    .rest
                    .split_first()
                    .ok_or("website update needs the subject of a website.")?;
                let from_stdin = args.option("file");
                if names.is_empty() && from_stdin.is_none() {
                    if args.option("name").is_none() && remove.is_empty() {
                        refuse_unnamed(stdin)?;
                        return Err("nothing to update: name the files (website update SITE index.html style.css), or give --name or --remove.".into());
                    }
                    refuse_unnamed(stdin)?;
                }
                let site = subject_of(verb, std::slice::from_ref(site))?;
                let (files, left_out) = given_files(names, from_stdin, stdin, scratch)?;
                let done = self
                    .update_website(&site, args.option("name"), &remove, files, clock)
                    .await?;
                self.report_website(done, &left_out, out);
                Ok(0)
            }
            "source" => {
                let args = parse(args, &["file"])?;
                let site = self.open_website(&subject_of(verb, &args.rest)?).await?;
                match args.option("file").map(|path| site_path(&path)) {
                    None => {
                        for (path, text) in &site.files {
                            out.line(&json!({"file": path, "bytes": text.len()}).to_string());
                        }
                        if site.files.is_empty() {
                            out.err_line("The website has no files yet.");
                        }
                    }
                    Some(path) => {
                        let text = site.files.get(&path).ok_or_else(|| no_file(&path, &site.files))?;
                        out.out(text);
                        if !text.ends_with('\n') {
                            out.out("\n");
                        }
                    }
                }
                Ok(0)
            }
            "check" => {
                let args = parse(args, &[])?;
                let site = self.open_website(&subject_of(verb, &args.rest)?).await?;
                let mut check = self.check_website(&site.files, clock).await?;
                let broken = website_check::is_broken(&check);
                if !broken && site.is_being_built() {
                    check["next"] = json!("People still see that the website is being built. Run website update with one of its files to finish it: that checks it once more and opens it.");
                }
                out.line(&check.to_string());
                Ok(i32::from(broken))
            }
            "open" => {
                let args = parse(args, &[])?;
                let site = subject_of(verb, &args.rest)?;
                // One of an older version opens too, and is converted there.
                let resource = self.read(&site).await?;
                if !self.is_website(&resource) && !self.is_old_website(&resource).await {
                    return Err(not_a_website(&site));
                }
                out.line(&self.address(resource.get_subject().as_str()));
                Ok(0)
            }
            "publish" | "unpublish" => Err("only a person puts a website online or takes it off, with the Publish button on its page (website open SITE).".into()),
            other => Err(format!(
                "there is no 'website {other}'. There is: create, update, source, check, open. See: website --help"
            )),
        }
    }

    /// One line: what was done, with the check in it.
    fn report_website(&self, mut done: Json, left_out: &[String], out: &mut Output) {
        done["next"] = json!(match &done["check"] {
            Json::Null => "The website has no pages yet: people see that it is being built. Write the files and run website update SITE FILES.",
            check if website_check::is_broken(check) => "The files are saved, but the website is broken. Fix the errors and run website update; do not say it is ready before there are none.",
            _ => "Ask the person to look at it at url. There they can change any text and put it online with the Publish button; it is not online before they do, and you cannot do it for them.",
        });
        if !left_out.is_empty() {
            out.err_line(&format!(
                "Left out, as a website holds only .html and .css files: {}",
                left_out.join(", ")
            ));
        }
        out.line(&done.to_string());
    }

    fn is_website(&self, resource: &Resource) -> bool {
        resource.has_class(PROJECT_CLASS)
    }

    /// From before the shared vocabulary: its class is one of the drive's own
    /// (`findLegacyWebsiteTerms` in `websiteModel.ts`).
    async fn is_old_website(&self, resource: &Resource) -> bool {
        for class in resource.class_subjects() {
            let class = self.read(&class).await;
            if class.is_ok_and(|class| {
                class
                    .get(urls::SHORTNAME)
                    .is_ok_and(|name| name.to_string() == "website-project")
            }) {
                return true;
            }
        }
        false
    }

    /// The website `subject` names, or why it cannot be read as one.
    async fn open_website(&self, subject: &str) -> Result<Website, String> {
        let resource = self.read(subject).await?;
        if !self.is_website(&resource) {
            return Err(match self.is_old_website(&resource).await {
                true => OLD.into(),
                false => not_a_website(subject),
            });
        }
        let unreadable =
            || "this website cannot be read: its stored files are damaged.".to_string();
        let design = resource.get(DESIGN).map_err(|_| unreadable())?.to_string();
        let design: Map<String, Json> = serde_json::from_str(&design).map_err(|_| unreadable())?;
        match design.get("version").and_then(Json::as_u64) {
            Some(1) => return Err(OLD.into()),
            Some(2) => {}
            _ => return Err("this website was made with a newer version of Atomic than this server has, so it cannot be changed here.".into()),
        }
        let files = design.get("files").cloned().unwrap_or_else(|| json!({}));
        let files = serde_json::from_value(files).map_err(|_| unreadable())?;
        Ok(Website {
            resource,
            design,
            files,
        })
    }

    /// The pages are drafts until a person publishes them, so they are not
    /// made where everyone can read them (`assertPrivateWebsiteParent` in
    /// `websiteModel.ts`). Looks at the store itself: a parent this
    /// connection may not read can be public too.
    fn refuse_public(&self, subject: &str) -> Result<(), String> {
        let store = &self.appstate.store;
        let mut seen = HashSet::new();
        let mut next = Some(subject.to_string());
        while let Some(subject) = next {
            let subject = Subject::from(subject.as_str());
            if !seen.insert(subject.pure_id()) || seen.len() > 32 {
                return Err(
                    "cannot tell who may read this place, so no website is saved in it.".into(),
                );
            }
            let resource = store.get_resource_shallow(&subject).map_err(|_| {
                format!("cannot tell who may read this place: {subject} is not on this server.")
            })?;
            for rights in [urls::READ, urls::WRITE] {
                if resource
                    .get_subjects(rights)
                    .iter()
                    .any(|agent| agent == urls::PUBLIC_AGENT)
                {
                    return Err(format!(
                        "a website is kept in a private place, and everyone can read {subject}: they would see the pages before they are published. Choose a private drive or folder."
                    ));
                }
            }
            next = resource
                .get(urls::PARENT)
                .ok()
                .map(|parent| parent.to_string());
        }
        Ok(())
    }

    /// The attributes of [`GUIDE`] with short refs in them, as listings print
    /// them (`atomic:us_FswwqxZ`) or as the assistant in the app has them
    /// (`#us_FswwqxZ`), written out as subjects. One that names nothing stays,
    /// and the check reports it.
    async fn write_out_refs(&self, html: &str) -> String {
        use std::sync::LazyLock;
        // The part before the value, then a ref: at its start, or after the
        // `-` of `data-sort`.
        static REFS: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(
                r#"(?i)(data-(?:each|resource|document|file|field|sort|where)\s*=\s*["']?\s*-?)(#|atomic:|did:ad:)([A-Za-z0-9_-]{8,80})(["'\s>=]|$)"#,
            )
            .expect("a valid pattern")
        });
        let mut out = String::with_capacity(html.len());
        let mut from = 0;
        let mut known: BTreeMap<String, Option<String>> = BTreeMap::new();
        for found in REFS.captures_iter(html) {
            let (Some(before), Some(scheme), Some(id)) = (found.get(1), found.get(2), found.get(3))
            else {
                continue;
            };
            let short = format!("atomic:{}", id.as_str());
            if !known.contains_key(&short) {
                let full = self.verbs.backend.expand(&short).await.ok();
                known.insert(short.clone(), full.filter(|full| *full != short));
            }
            let Some(Some(full)) = known.get(&short) else {
                continue;
            };
            debug_assert_eq!(before.end(), scheme.start());
            out.push_str(&html[from..before.end()]);
            out.push_str(full);
            from = id.end();
        }
        out.push_str(&html[from..]);
        out
    }

    async fn create_website(
        &self,
        args: &Args,
        files: Files,
        clock: &Clock,
    ) -> Result<Json, String> {
        let edits = self.edits()?;
        let name = name_of(
            args.option("name")
                .ok_or("website create needs --name: what the website is called.")?,
        )?;
        let parent = match (args.option("drive"), args.option("parent")) {
            (Some(_), Some(_)) => {
                return Err(
                    "give --drive or --parent, not both: a parent is in a drive already.".into(),
                )
            }
            (Some(drive), None) => {
                if !self.read(&drive).await?.has_class(urls::DRIVE) {
                    return Err(format!(
                        "{drive} is not a drive. For another place in a drive, use --parent."
                    ));
                }
                drive
            }
            (None, Some(parent)) => parent,
            (None, None) => self
                .drive
                .clone()
                .ok_or("no drive is shared with this connection.")?,
        };
        // Also that it is there, and that this connection may know of it.
        self.read(&parent).await?;
        self.refuse_public(&parent)?;

        let has_files = !files.is_empty();
        let mut full = Files::new();
        for (path, text) in files {
            full.insert(path, self.write_out_refs(&text).await);
        }
        let files = full;
        website_check::refused(&files)?;
        let check = match has_files {
            true => self.check_to_save(&files, &Files::new(), clock).await?,
            false => Json::Null,
        };
        let mut design = Map::new();
        design.insert("version".into(), json!(2));
        let is_ready = has_files && !website_check::is_broken(&check);
        fill(&mut design, &name, &files, !is_ready);
        let site = edits
            .create(
                PROJECT_CLASS,
                &parent,
                vec![
                    (urls::NAME, Value::String(name.clone())),
                    (DESIGN, Value::String(Json::Object(design).to_string())),
                    // Every change is kept with its signer: the app asks the
                    // person about changes by others before it publishes.
                    (urls::RETENTION, Value::String(AUDIT.into())),
                ],
            )
            .await?;
        Ok(json!({
            "website": site,
            "name": name,
            "url": self.address(&site),
            "files": files.keys().collect::<Vec<_>>(),
            "check": check,
        }))
    }

    async fn update_website(
        &self,
        subject: &str,
        name: Option<String>,
        remove: &[String],
        given: Files,
        clock: &Clock,
    ) -> Result<Json, String> {
        let update = self.check_update(subject, remove, given, clock).await?;
        self.save_update(subject, name, update).await
    }

    async fn check_update(
        &self,
        subject: &str,
        remove: &[String],
        given: Files,
        clock: &Clock,
    ) -> Result<Update, String> {
        self.edits()?;
        let before = self.open_website(subject).await?.files;
        self.refuse_public(subject)?;

        let mut named: BTreeMap<String, Option<String>> = BTreeMap::new();
        for path in remove {
            let path = site_path(path);
            if !before.contains_key(&path) {
                return Err(no_file(&path, &before));
            }
            named.insert(path, None);
        }
        for (path, text) in given {
            named.insert(path, Some(self.write_out_refs(&text).await));
        }
        let files = with_named(&before, &named);
        website_check::refused(&files)?;
        let check = match files.is_empty() {
            true => Json::Null,
            false => self.check_to_save(&files, &before, clock).await?,
        };
        Ok(Update {
            before,
            named,
            check,
        })
    }

    /// Reads the website once more, and changes only the named files in it: a
    /// person may have edited it during the check.
    async fn save_update(
        &self,
        subject: &str,
        name: Option<String>,
        update: Update,
    ) -> Result<Json, String> {
        let Update {
            before,
            named,
            check,
        } = update;
        let mut site = self.open_website(subject).await?;
        for path in named.keys() {
            if site.files.get(path) != before.get(path) {
                return Err(format!(
                    "{path} was changed by someone else in the meantime, so nothing was saved. Read it again (website source SITE --file {path}) and make your change in that."
                ));
            }
        }
        let files = with_named(&site.files, &named);
        website_check::refused(&files)?;
        let name = match name {
            Some(name) => name_of(name)?,
            None => match site.design.get("title").and_then(Json::as_str) {
                Some(title) => title.to_string(),
                None => return Err("this website has no name. Give it one with --name.".into()),
            },
        };
        // Finished once, it is never closed again by a later mistake.
        let is_ready = !check.is_null() && !website_check::is_broken(&check);
        let building = site.is_being_built() && !is_ready;
        let updated: Vec<&String> = named
            .iter()
            .filter(|(path, text)| site.files.get(*path) != text.as_ref())
            .map(|(path, _)| path)
            .collect();
        fill(&mut site.design, &name, &files, building);
        let mut set = vec![(DESIGN, json!(Json::Object(site.design).to_string()))];
        let stored_name = site.resource.get(urls::NAME).map(|name| name.to_string());
        if stored_name.ok().as_ref() != Some(&name) {
            set.push((urls::NAME, json!(name)));
        }
        let retention = site.resource.get(urls::RETENTION).map(|r| r.to_string());
        if retention.ok().as_deref() != Some(AUDIT) {
            set.push((urls::RETENTION, json!(AUDIT)));
        }
        self.edits()?.set(&mut site.resource, set).await?;
        Ok(json!({
            "website": site.resource.get_subject().to_string(),
            "name": name,
            "url": self.address(site.resource.get_subject().as_str()),
            "updated": updated,
            "check": check,
        }))
    }
}

/// An update that was checked and is not saved yet.
struct Update {
    /// The files as they were when it was checked.
    before: Files,
    /// The files it writes, and as `None` those it removes.
    named: BTreeMap<String, Option<String>>,
    check: Json,
}

fn with_named(files: &Files, named: &BTreeMap<String, Option<String>>) -> Files {
    let mut files = files.clone();
    for (path, text) in named {
        match text {
            Some(text) => files.insert(path.clone(), text.clone()),
            None => files.remove(path),
        };
    }
    files
}

/// The stored form of `planning/website-pages.md`.
fn fill(design: &mut Map<String, Json>, title: &str, files: &Files, building: bool) {
    design.insert("title".into(), json!(title));
    design.insert("files".into(), json!(files));
    match building {
        true => design.insert("buildingSince".into(), json!(atomic_lib::utils::now())),
        false => design.remove("buildingSince"),
    };
}

fn name_of(name: String) -> Result<String, String> {
    // As the app counts them.
    match name.encode_utf16().count() > 120 {
        true => Err("the name of a website has at most 120 characters.".into()),
        false => Ok(name),
    }
}

fn no_file(path: &str, files: &Files) -> String {
    let files: Vec<&str> = files.keys().map(String::as_str).collect();
    match files.is_empty() {
        true => format!("there is no file {path}: the website has no files yet."),
        false => format!(
            "there is no file {path}. The files are: {}",
            files.join(" ")
        ),
    }
}

fn not_a_website(subject: &str) -> String {
    format!("{subject} is not a website. List the websites with: query --class website-project")
}

fn subject_of(verb: &str, rest: &[String]) -> Result<String, String> {
    match rest {
        [site] if site.contains(':') => Ok(site.clone()),
        [site] => Err(format!(
            "'{site}' is not a subject. List the websites with: query --class website-project"
        )),
        [] => Err(format!("website {verb} needs the subject of a website.")),
        _ => Err(format!("website {verb} takes one website.")),
    }
}

#[cfg(all(test, feature = "wasm-plugins"))]
#[path = "website_tests.rs"]
mod tests;
