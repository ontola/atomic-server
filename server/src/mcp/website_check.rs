//! What is wrong with a website, read from its HTML and CSS
//! (`planning/website-pages.md`, "Checks"). Nothing is drawn or run here, so
//! this says nothing about how a page looks.
//!
//! The app builds the pages for real (`buildWebsite.ts` and `cleanWebsite.ts`
//! in `browser/data-browser/src/chunks/Website`). What is an error there is
//! one here, by the same rules; a change there has to come here too.
//!
//! Reading a page and looking up what it shows are two steps: a parsed page
//! takes far more memory than its source, and is gone before the store is
//! asked anything.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
    sync::LazyLock,
};

use atomic_lib::{
    canonicalize_scheme, class_constraints::effective_constraint, shell::Clock, trash::is_in_trash,
    urls, Resource,
};
use dom_query::{Document, NodeData};
use html5ever::{tendril::TendrilSink, tree_builder::TreeBuilderOpts, ParseOpts};
use serde_json::{json, Map, Value as Json};

use super::{
    app::AppHost,
    compact::{has_document_body, is_subject},
};

pub type Files = BTreeMap<String, String>;

/// `websiteModel.ts` has the same limits.
const MAX_FILES: usize = 60;
const MAX_BYTES: usize = 1_000_000;
/// Messages of one kind that are printed. More are counted.
const MOST_MESSAGES: usize = 40;
/// How many of those are told apart. Beyond it there are just "more".
const MOST_COUNTED: usize = 1000;
/// Columns or options that a message names.
const MOST_NAMES: usize = 30;
/// How much of a page is parsed before the clock is read. Elements that lie
/// deep in each other make the parser slow, and nothing else can stop it.
const PART: usize = 2048;

/// An address that no link in a website can name, to resolve links against.
const HERE: &str = "website.invalid";

const NOTE: &str = "The check reads the files on the server. It does not draw them, so it cannot see whether a page looks right or fits a phone: ask the person to look.";
const NO_SCRIPTS: &str =
    "A website has no scripts: use HTML and CSS, such as <details>, :target and :has(:checked).";

/// Why these files cannot be a website, whatever is in them. They are not
/// saved then: the app could not read them either.
pub fn refused(files: &Files) -> Result<(), String> {
    for path in files.keys() {
        valid_file(path)?;
    }
    if files.len() > MAX_FILES {
        return Err(format!(
            "a website has at most {MAX_FILES} files, and this would be {}. Nothing was saved.",
            files.len()
        ));
    }
    let bytes: usize = files.iter().map(|(p, text)| p.len() + text.len()).sum();
    if bytes > MAX_BYTES {
        return Err(format!(
            "the files of a website hold at most {MAX_BYTES} bytes together, and these hold {bytes}. Nothing was saved. Move what the pages repeat to style.css."
        ));
    }
    Ok(())
}

/// Paths as `websiteModel.ts` has them, within what hosting takes
/// (`valid_path`): every page is the `index.html` of its own address.
fn valid_file(path: &str) -> Result<(), String> {
    static PATH: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"^(?:(?:[a-z0-9]+(?:-[a-z0-9]+)*/)*index\.html|(?:[a-z0-9][a-z0-9_-]*/)*[a-z0-9][a-z0-9_.-]*\.css)$",
        )
        .expect("a valid pattern")
    });
    if path.len() <= 240 && PATH.is_match(path) {
        return Ok(());
    }
    let is_page = path == "index.html" || path.ends_with("/index.html");
    Err(match path.strip_suffix(".html") {
        Some(name) if !is_page => format!(
            "'{path}' cannot be a page: every page is an index.html in a directory of its own. Name it {name}/index.html, which opens with the link /{name}/."
        ),
        None if !path.ends_with(".css") => format!(
            "'{path}' cannot be a file of a website: it holds only .html and .css files."
        ),
        _ => format!(
            "'{path}' is not a path a website can have: use lowercase letters, digits and hyphens, like about/index.html."
        ),
    })
}

/// Messages in the order they were found, each once. Only what is printed is
/// kept: a website can give very many.
#[derive(Default)]
struct Messages {
    shown: Vec<String>,
    /// The hashes of the others.
    more: HashSet<u64>,
    /// There were others than those too.
    uncounted: bool,
}

impl Messages {
    fn add(&mut self, file: &str, message: &str) {
        let message = format!("{file}: {message}");
        if self.shown.contains(&message) {
            return;
        }
        if self.shown.len() < MOST_MESSAGES {
            self.shown.push(message);
            return;
        }
        let mut hash = DefaultHasher::new();
        message.hash(&mut hash);
        let hash = hash.finish();
        if self.more.len() < MOST_COUNTED {
            self.more.insert(hash);
        } else if !self.more.contains(&hash) {
            self.uncounted = true;
        }
    }

    fn list(mut self) -> Vec<String> {
        match self.more.len() {
            0 => {}
            more if self.uncounted => self.shown.push(format!("and more than {more} more")),
            more => self.shown.push(format!("and {more} more")),
        }
        self.shown
    }
}

/// The first of these names, and how many there are besides.
fn some_of<'a>(names: impl ExactSizeIterator<Item = &'a str>) -> String {
    let more = names.len().saturating_sub(MOST_NAMES);
    let names: Vec<String> = names.take(MOST_NAMES).map(short).collect();
    match more {
        0 => names.join(", "),
        more => format!("{} and {more} more", names.join(", ")),
    }
}

#[derive(Default)]
struct Found {
    errors: Messages,
    warnings: Messages,
}

impl Found {
    fn report(self) -> Json {
        json!({
            "verdict": if self.errors.shown.is_empty() { "ok" } else { "broken" },
            "errors": self.errors.list(),
            "warnings": self.warnings.list(),
            "note": NOTE,
        })
    }
}

pub fn is_broken(check: &Json) -> bool {
    check["verdict"] == "broken"
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Each,
    Resource,
    Document,
    File,
}

const KINDS: [(&str, Kind); 4] = [
    ("data-each", Kind::Each),
    ("data-resource", Kind::Resource),
    ("data-document", Kind::Document),
    ("data-file", Kind::File),
];

/// An element that shows something of the drive.
struct Shown {
    file: String,
    /// The element, as a message names it.
    element: String,
    kind: Kind,
    subject: String,
    columns: BTreeSet<Use>,
    /// `data-where`, as a column and a value.
    only: Option<(String, String)>,
    /// `data-sort`, `data-where` and `data-limit` as they are written.
    options: [Option<String>; 3],
    /// It is in a part where nothing is filled in, so nothing is said about
    /// it. What it names has to be readable all the same: a later change can
    /// bring that part back.
    left_out: bool,
}

impl Shown {
    /// Whether this shows no more than `stored` did.
    fn is_within(&self, stored: &Shown) -> bool {
        let names = |shown: &Shown| -> BTreeSet<String> {
            shown.columns.iter().map(|c| c.column.clone()).collect()
        };
        self.kind == stored.kind
            && self.subject == stored.subject
            && self.options == stored.options
            && (self.left_out || !stored.left_out)
            && names(self).is_subset(&names(stored))
    }
}

/// A column that is named, and the element that does.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Use {
    column: String,
    element: String,
    /// It has to be a picture.
    picture: bool,
}

/// A link to a part of a page: the file and the element it is in, and the
/// file and the id it leads to.
struct Part {
    file: String,
    element: String,
    to: String,
    id: String,
}

fn short(text: &str) -> String {
    let text = text.trim();
    match text.char_indices().nth(60) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text.to_string(),
    }
}

/// The text without what a browser skips in an address, in lower case.
fn compact(text: &str) -> String {
    let text: String = text.chars().filter(|c| *c > ' ').take(40).collect();
    text.to_ascii_lowercase()
}

/// An address, or one in a list, that is a script.
fn is_script(value: &str) -> bool {
    value
        .split(';')
        .map(compact)
        .any(|address| address.starts_with("javascript:") || address.starts_with("vbscript:"))
}

/// Whether an animation of this attribute changes a link or adds a script.
fn animates_address(attribute: &str) -> bool {
    let attribute = compact(attribute);
    attribute.starts_with("on") || matches!(attribute.as_str(), "href" | "xlink:href")
}

/// Media in the page itself, which is all it may load besides its own styles.
fn is_inline(address: &str) -> bool {
    const KINDS: [&str; 6] = [
        "image/",
        "audio/",
        "video/",
        "font/",
        "application/font",
        "application/x-font",
    ];
    compact(address)
        .strip_prefix("data:")
        .is_some_and(|data| KINDS.iter().any(|kind| data.starts_with(kind)))
}

/// Where a link leads.
enum Target {
    File(String, Option<String>),
    Nowhere,
    Elsewhere,
    /// A resource in the drive: visitors cannot open it.
    Private,
    /// A kind of address a page may not link to.
    Unknown,
}

/// As `resolveFile` in `websiteSource.ts`: `/about` is `/about/` too.
fn target(files: &Files, from: &str, link: &str) -> Target {
    const SCHEMES: [&str; 7] = ["http", "https", "mailto", "tel", "sms", "geo", "whatsapp"];
    let base = url::Url::parse(&format!("https://{HERE}/{from}"));
    let Ok(url) = base.and_then(|base| base.join(link.trim())) else {
        return Target::Nowhere;
    };
    match url.scheme() {
        "atomic" | "did" => return Target::Private,
        scheme if !SCHEMES.contains(&scheme) => return Target::Unknown,
        _ if url.host_str() != Some(HERE) => return Target::Elsewhere,
        _ => {}
    }
    let path = url.path().trim_start_matches('/');
    let page = match path.is_empty() || path.ends_with('/') {
        true => format!("{path}index.html"),
        false => format!("{path}/index.html"),
    };
    let id = url.fragment().filter(|id| !id.is_empty() && *id != "top");
    [path.to_string(), page]
        .into_iter()
        .find(|file| files.contains_key(file))
        .map_or(Target::Nowhere, |file| {
            Target::File(file, id.map(String::from))
        })
}

fn pages(files: &Files) -> String {
    let pages: Vec<String> = files
        .keys()
        .filter_map(|path| path.strip_suffix("index.html"))
        .map(|page| format!("/{page}"))
        .collect();
    pages.join(" ")
}

/// What a stylesheet loads.
#[derive(Debug, PartialEq)]
enum Load {
    /// An `@import`.
    Import,
    /// An `image-set()` with anything but media in the text itself.
    ImageSet,
    /// The address in a `url()`, except of media in the text itself and of a
    /// part of the same page.
    Address(String),
}

/// As `cleanCss` in `cleanWebsite.ts`.
fn css_loads(css: &str) -> Vec<Load> {
    // Every way to end a line is the same one to a browser.
    let css = css.replace("\r\n", "\n").replace(['\r', '\u{c}'], "\n");
    let mut loads = Vec::new();
    let mut rest = css.as_str();
    while let Some(c) = rest.chars().next() {
        let (name, after) = css_name(rest);
        if let Some(after) = skip_token(rest) {
            rest = after;
        } else if name.is_empty() {
            rest = &rest[c.len_utf8()..];
        } else if name.eq_ignore_ascii_case("@import") {
            loads.push(Load::Import);
            rest = after_end(after, ';');
        } else if let (true, Some(inside)) = (
            name.eq_ignore_ascii_case("url") || name.eq_ignore_ascii_case("src"),
            after.strip_prefix('('),
        ) {
            let start = inside.trim_start();
            let (address, after) = match start.chars().next() {
                Some(quote @ ('"' | '\'')) => {
                    let (address, after) = after_string(&start[1..], quote);
                    (address, after_end(after, ')'))
                }
                _ => until_bracket(inside),
            };
            let address = unescaped(address);
            let address = address.trim();
            if !(is_inline(address) || address.starts_with('#')) {
                loads.push(Load::Address(address.to_string()));
            }
            rest = after;
        } else if let (true, Some(inside)) = (
            name.to_ascii_lowercase().ends_with("image-set"),
            after.strip_prefix('('),
        ) {
            rest = after_end(inside, ')');
            if !is_inline_set(&inside[..inside.len() - rest.len()]) {
                loads.push(Load::ImageSet);
            }
        } else {
            rest = after;
        }
    }
    loads
}

/// Whether what is between the brackets of an `image-set()` loads nothing.
fn is_inline_set(set: &str) -> bool {
    static TYPE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"(?i)type\([^)]*\)").expect("a valid pattern"));
    static BARE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\b(?:url|src)\(\s*[^"'\s]"#).expect("a valid pattern")
    });
    if set.contains('\\') || set.contains("/*") || BARE.is_match(set) {
        return false;
    }
    let set = TYPE.replace_all(set, "");
    let mut rest = &*set;
    let mut any = false;
    while let Some(at) = rest.find(['"', '\'']) {
        let quote = if rest[at..].starts_with('"') {
            '"'
        } else {
            '\''
        };
        let (address, after) = after_string(&rest[at + 1..], quote);
        if !is_inline(address) {
            return false;
        }
        any = true;
        rest = after;
    }
    any
}

/// The name at the start of `css` as a browser reads it, with its escapes
/// written out, and what follows it. Empty when there is none.
fn css_name(css: &str) -> (String, &str) {
    let mut name = String::new();
    let mut rest = css;
    while let Some(c) = rest.chars().next() {
        rest = match c {
            '\\' => match css_escape(&rest[1..]) {
                Some((c, after)) => {
                    name.push(c);
                    after
                }
                None => break,
            },
            c if c.is_ascii_alphanumeric()
                || matches!(c, '_' | '-')
                || !c.is_ascii()
                || (c == '@' && name.is_empty()) =>
            {
                name.push(c);
                &rest[c.len_utf8()..]
            }
            _ => break,
        };
    }
    (name, rest)
}

/// The character that an escape stands for, from what follows its backslash:
/// one to six hex digits and at most one space, or any other character.
fn css_escape(text: &str) -> Option<(char, &str)> {
    let digits = text.bytes().take(6).take_while(u8::is_ascii_hexdigit);
    let (digits, after) = text.split_at(digits.count());
    if digits.is_empty() {
        let c = text.chars().next().filter(|c| *c != '\n')?;
        return Some((c, &text[c.len_utf8()..]));
    }
    let code = u32::from_str_radix(digits, 16)
        .ok()
        .filter(|code| *code > 0);
    let c = code.and_then(char::from_u32).unwrap_or('\u{fffd}');
    let space = after.strip_prefix([' ', '\t', '\n']);
    Some((c, space.unwrap_or(after)))
}

fn unescaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((before, after)) = rest.split_once('\\') {
        out.push_str(before);
        rest = match css_escape(after) {
            Some((c, after)) => {
                out.push(c);
                after
            }
            None => after,
        };
    }
    out + rest
}

/// What follows a comment or a string at the start of `css`.
fn skip_token(css: &str) -> Option<&str> {
    if let Some(comment) = css.strip_prefix("/*") {
        return Some(comment.split_once("*/").map_or("", |(_, after)| after));
    }
    let quote = css.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    Some(after_string(&css[1..], quote).1)
}

/// What follows `end`, outside strings and brackets.
fn after_end(css: &str, end: char) -> &str {
    let mut depth = 0;
    let mut rest = css;
    while let Some(c) = rest.chars().next() {
        if let Some(after) = skip_token(rest) {
            rest = after;
            continue;
        }
        rest = &rest[c.len_utf8()..];
        match c {
            c if c == end && depth == 0 => return rest,
            '\\' => rest = rest.chars().next().map_or("", |c| &rest[c.len_utf8()..]),
            '(' => depth += 1,
            ')' => depth -= 1,
            _ => {}
        }
    }
    rest
}

/// An address without quotes, up to the first bracket, and what follows it.
fn until_bracket(text: &str) -> (&str, &str) {
    let mut escaped = false;
    for (at, c) in text.char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            ')' => return (&text[..at], &text[at + 1..]),
            _ => {}
        }
    }
    (text, "")
}

/// The text up to the closing `quote` or the end of the line, and what
/// follows it.
fn after_string(text: &str, quote: char) -> (&str, &str) {
    let mut escaped = false;
    for (at, c) in text.char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            '\n' => return (&text[..at], &text[at..]),
            c if c == quote => return (&text[..at], &text[at + 1..]),
            _ => {}
        }
    }
    (text, "")
}

/// What the build leaves out of a page, with all that is in it, and what to
/// write instead (`REMOVED` in `cleanWebsite.ts`).
fn removed_element(name: &str) -> Option<&'static str> {
    Some(match name {
        "script" => NO_SCRIPTS,
        "form" => "Nothing receives what someone fills in: link to mailto: or tel: instead.",
        "iframe" | "frame" | "frameset" | "object" | "embed" | "applet" | "portal" => {
            "A website shows no other pages in itself: link to them with <a href>."
        }
        "base" => "Write links from the root, such as /about/.",
        "noscript" | "noembed" | "noframes" => "Write what is in it straight into the page.",
        "xmp" | "plaintext" => "Use <pre>.",
        _ => return None,
    })
}

/// Attributes that load or send something, and are removed whatever is in
/// them (`NEVER` in `cleanWebsite.ts`).
const NEVER: [&str; 9] = [
    "srcset",
    "imagesrcset",
    "srcdoc",
    "action",
    "formaction",
    "ping",
    "manifest",
    "codebase",
    "archive",
];
/// Attributes that load a file (`LOADING` in `cleanWebsite.ts`).
const LOADING: [&str; 6] = ["src", "poster", "data", "background", "lowsrc", "dynsrc"];

fn on_time(clock: &Clock) -> Result<(), String> {
    match clock.late_now() {
        true => Err("the check did not finish: the script's time or memory is up. If you were saving files, nothing was saved. Try again in a script that does nothing else, and close every element in the HTML.".into()),
        false => Ok(()),
    }
}

/// The page as a tree. The parser is fed in parts, so that the script's time
/// and memory hold for it too.
fn parse(html: &str, clock: &Clock) -> Result<Document, String> {
    let options = ParseOpts {
        tree_builder: TreeBuilderOpts {
            scripting_enabled: false,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut parser = html5ever::parse_document(Document::default(), options);
    let mut rest = html;
    while !rest.is_empty() {
        on_time(clock)?;
        let mut end = rest.len().min(PART);
        while !rest.is_char_boundary(end) {
            end += 1;
        }
        let (part, after) = rest.split_at(end);
        parser.process(part.into());
        rest = after;
    }
    Ok(parser.finish())
}

/// Where an element is, for what becomes of it (`replacedElements` in
/// `cleanWebsite.ts`).
#[derive(Clone, Copy, PartialEq)]
enum Place {
    Page,
    /// In a link that is filled in: it is on the page, with nothing filled in.
    Link,
    /// In something that is removed, or that gives way to a value or a text.
    /// Nothing is said about it.
    Gone,
}

/// What is read from the files, without the store.
struct Reader<'a> {
    files: &'a Files,
    clock: &'a Clock,
    /// The file that is being read.
    file: &'a str,
    found: Found,
    shown: Vec<Shown>,
    parts: Vec<Part>,
}

impl Reader<'_> {
    fn error(&mut self, message: &str) {
        self.found.errors.add(self.file, message);
    }

    fn warn(&mut self, message: &str) {
        self.found.warnings.add(self.file, message);
    }

    /// Reads one page, and returns the ids in it.
    fn page(&mut self, html: &str) -> Result<BTreeSet<String>, String> {
        let page = parse(html, self.clock)?;
        let mut ids = BTreeSet::new();
        let mut has_title = false;
        // Every node, with the element of `shown` whose fields it can show,
        // and where it is.
        let mut todo = vec![(page.root(), None::<usize>, Place::Page)];
        while let Some((node, scope, mut place)) = todo.pop() {
            if self.clock.late() {
                on_time(self.clock)?;
            }
            let element = node.query(|node| match &node.data {
                NodeData::Element(element) => Some((
                    element.name.local.to_string().to_ascii_lowercase(),
                    &*element.name.ns == "http://www.w3.org/1999/xhtml",
                    element.template_contents,
                )),
                _ => None,
            });
            let Some((name, is_html, template)) = element.flatten() else {
                todo.extend(node.children_it(true).map(|child| (child, scope, place)));
                continue;
            };
            let attributes: Vec<(String, String)> = node
                .attrs()
                .iter()
                .map(|a| {
                    let name = a.name.local.to_string();
                    (name.to_ascii_lowercase(), a.value.trim().to_string())
                })
                .collect();
            let get = |wanted: &str| {
                let found = attributes.iter().find(|(name, _)| name == wanted);
                found.map(|(_, value)| value.as_str())
            };
            let with = |attribute: &str| {
                let value = short(get(attribute).unwrap_or_default());
                format!("<{name} {attribute}=\"{value}\">")
            };

            if place == Place::Gone {
                // Said about what it is in.
            } else if let Some(instead) = removed_element(&name) {
                self.warn(&format!("<{name}> is removed. {instead}"));
                place = Place::Gone;
            } else if name == "meta" && get("http-equiv").is_some() {
                self.warn(&format!("{} is removed.", with("http-equiv")));
                place = Place::Gone;
            } else if get("attributename").is_some_and(animates_address) {
                self.warn(&format!(
                    "<{name}> is removed: it changes an address or adds a script."
                ));
                place = Place::Gone;
            } else if place == Place::Page && name == "template" && get("data-each").is_none() {
                self.warn("a <template> without data-each is removed, with all that is in it.");
                place = Place::Gone;
            }
            let contents = template.and_then(|id| page.tree.get(&id));
            if place != Place::Page {
                for (attribute, kind) in KINDS {
                    if let Some(subject) = get(attribute) {
                        let mut shown = self.shows(kind, subject, with(attribute), &get);
                        shown.left_out = true;
                        self.shown.push(shown);
                    }
                }
            }
            if place == Place::Gone {
                let inside = node.children_it(true).chain(contents);
                todo.extend(inside.map(|child| (child, None, place)));
                continue;
            }
            if let Some(id) = get("id") {
                ids.insert(id.to_string());
            }
            if is_html && name == "title" {
                has_title |= !node.immediate_text().trim().is_empty();
            }
            if name == "style" {
                self.css(&node.immediate_text());
            }
            for (attribute, value) in &attributes {
                self.attribute(&name, is_html, attribute, value, get("rel"));
            }
            if name == "img" && get("alt").is_none() {
                self.warn("an <img> has no alt. Say in alt=\"…\" what is in the picture, for people who cannot see it, or write alt=\"\" when it only decorates.");
            }

            if place == Place::Link {
                let inside = node.children_it(true).chain(contents);
                todo.extend(inside.map(|child| (child, None, place)));
                continue;
            }

            let mut inner = scope;
            for (attribute, kind) in KINDS {
                let Some(subject) = get(attribute) else {
                    continue;
                };
                let element = with(attribute);
                if kind == Kind::Each && name != "template" {
                    self.error(&format!("{element}: data-each goes on a <template>, with what one row looks like inside it."));
                }
                if kind == Kind::File && name != "img" {
                    self.error(&format!("{element}: data-file goes on an <img>."));
                }
                let mut shown = self.shows(kind, subject, element, &get);
                if kind == Kind::Each {
                    self.options(&mut shown, &get);
                }
                self.shown.push(shown);
                if matches!(kind, Kind::Each | Kind::Resource) {
                    inner = Some(self.shown.len() - 1);
                }
            }
            if let Some(column) = get("data-field") {
                let element = with("data-field");
                match inner.and_then(|at| self.shown.get_mut(at)) {
                    None => self.error(&format!("{element} is not inside a row, so there is nothing to show. Put it inside a <template data-each=\"TABLE\">, or inside an element with data-resource=\"ROW\".")),
                    Some(of) => {
                        of.columns.insert(Use {
                            column: column.to_string(),
                            element,
                            picture: name == "img",
                        });
                    }
                }
            }
            let is_field = get("data-field").is_some();
            let place = match name.as_str() {
                "template" => Place::Page,
                "a" if is_field => Place::Link,
                _ if is_field || get("data-document").is_some() => Place::Gone,
                _ => Place::Page,
            };
            let inside = node.children_it(true).chain(contents);
            todo.extend(inside.map(|child| (child, inner, place)));
        }
        if !has_title {
            self.warn("the page has no <title>. It is what a browser tab, a search engine and a shared link show.");
        }
        Ok(ids)
    }

    fn shows<'a>(
        &self,
        kind: Kind,
        subject: &str,
        element: String,
        get: &impl Fn(&str) -> Option<&'a str>,
    ) -> Shown {
        Shown {
            file: self.file.to_string(),
            element,
            kind,
            subject: subject.to_string(),
            columns: BTreeSet::new(),
            only: None,
            options: ["data-sort", "data-where", "data-limit"]
                .map(|name| get(name).map(Into::into)),
            left_out: false,
        }
    }

    /// `data-sort`, `data-where` and `data-limit`.
    fn options<'a>(&mut self, shown: &mut Shown, get: &impl Fn(&str) -> Option<&'a str>) {
        let mut uses = |column: &str, element: &str| {
            shown.columns.insert(Use {
                column: column.trim().to_string(),
                element: element.to_string(),
                picture: false,
            });
        };
        if let Some(sort) = get("data-sort").filter(|sort| !sort.is_empty()) {
            let column = sort.strip_prefix('-').unwrap_or(sort);
            uses(column, &format!("data-sort=\"{}\"", short(sort)));
        }
        if let Some(only) = get("data-where") {
            let element = format!("data-where=\"{}\"", short(only));
            match only.split_once('=') {
                Some((column, value)) => {
                    uses(column, &element);
                    shown.only = Some((column.trim().to_string(), value.trim().to_string()));
                }
                None => self.error(&format!(
                    "{element} takes a column and a value, like data-where=\"Status=Published\"."
                )),
            }
        }
        if let Some(limit) = get("data-limit") {
            if limit.is_empty() || !limit.bytes().all(|c| c.is_ascii_digit()) {
                self.error(&format!(
                    "data-limit=\"{}\" has to be a whole number, like data-limit=\"6\".",
                    short(limit)
                ));
            }
        }
    }

    /// As `cleanAttribute` in `cleanWebsite.ts`.
    fn attribute(
        &mut self,
        element: &str,
        is_html: bool,
        name: &str,
        value: &str,
        rel: Option<&str>,
    ) {
        let shown = format!("<{element} {name}=\"{}\">", short(value));
        if name.starts_with("on") || is_script(value) {
            self.warn(&format!("{name} on <{element}> is removed. {NO_SCRIPTS}"));
        } else if name == "name" && element == "img" {
            self.warn("name on <img> is removed: a picture needs none.");
        } else if NEVER.contains(&name) {
            self.warn(&format!(
                "{name} on <{element}> is removed: a page loads and sends nothing."
            ));
        } else if name == "href" && matches!(element, "a" | "area") {
            self.link(value, shown);
        } else if name == "href" && element == "link" {
            self.link_element(value, rel, &shown);
        } else if name == "href" || LOADING.contains(&name) {
            if !(value.is_empty() || value.starts_with('#') || is_inline(value)) {
                self.loads(value, &shown);
            }
        } else if name == "style" || (!is_html && value.contains('(')) {
            self.css(value);
        }
    }

    fn css(&mut self, css: &str) {
        for load in css_loads(css) {
            match load {
                Load::Import => self.warn("@import in the CSS is removed. Put the styles in a file of the website, and link it from every page."),
                Load::ImageSet => self.warn("an image-set() in the CSS that loads a file is removed. For a picture from the drive, use <img data-file=\"FILE\">."),
                Load::Address(address) => {
                    self.loads(&address, &format!("url({}) in the CSS", short(&address)));
                }
            }
        }
    }

    /// Something a page or a stylesheet loads and may not.
    fn loads(&mut self, address: &str, shown: &str) {
        const PICTURE: &str = "For a picture from the drive, use <img data-file=\"FILE\">";
        match target(self.files, self.file, address) {
            Target::File(..) | Target::Nowhere => self.error(&format!("{shown} is no picture or font: a website holds only .html and .css files. {PICTURE}.")),
            _ => self.warn(&format!("{shown} is removed: a page loads nothing from another address. {PICTURE}, and use system fonts.")),
        }
    }

    fn link(&mut self, link: &str, shown: String) {
        match target(self.files, self.file, link) {
            Target::Elsewhere => {}
            Target::File(to, id) => self.parts.extend(id.map(|id| Part {
                file: self.file.to_string(),
                element: shown,
                to,
                id,
            })),
            Target::Nowhere => {
                let pages = pages(self.files);
                self.error(&format!("{shown} leads to a page that is not there. The pages are: {pages}. Make that page, or change the link."));
            }
            Target::Private => self.error(&format!("{shown} leads to something in the drive, which visitors cannot open. Show it in a page of its own, with data-document or data-resource.")),
            Target::Unknown => self.error(&format!("{shown} is a kind of address a page may not link to. Use https:, mailto: or tel:, or a page of the website.")),
        }
    }

    /// As `cleanLinkElement` in `cleanWebsite.ts`.
    fn link_element(&mut self, link: &str, rel: Option<&str>, shown: &str) {
        let rel = rel.unwrap_or_default().to_ascii_lowercase();
        let target = target(self.files, self.file, link);
        match (rel.as_str(), &target) {
            ("stylesheet", Target::File(to, _)) if to.ends_with(".css") => {}
            ("stylesheet", Target::File(..) | Target::Nowhere) => {
                let sheets: Vec<&str> = self
                    .files
                    .keys()
                    .map(String::as_str)
                    .filter(|file| file.ends_with(".css"))
                    .collect();
                let there = match sheets.is_empty() {
                    true => "The website has no .css file yet".to_string(),
                    false => format!("The stylesheets are: /{}", sheets.join(" /")),
                };
                self.error(&format!("{shown} is a stylesheet that is not there. {there}. Add the file, or change the link."));
            }
            ("canonical", Target::Elsewhere) => {}
            (rel, _) if rel.ends_with("icon") && is_inline(link) => {}
            _ => self.warn(&format!("{shown} is removed: a page loads only the stylesheets of the website itself. Use a style.css, and system fonts.")),
        }
    }
}

/// Everything that can be said without the store, and what is left to look up.
fn read(files: &Files, clock: &Clock) -> Result<(Found, Vec<Shown>), String> {
    let mut reader = Reader {
        files,
        clock,
        file: "index.html",
        found: Found::default(),
        shown: Vec::new(),
        parts: Vec::new(),
    };
    if !files.contains_key("index.html") {
        reader.error("there is no home page. Add a file index.html.");
    }
    let mut ids = BTreeMap::new();
    for (file, text) in files {
        on_time(clock)?;
        reader.file = file;
        match file.ends_with(".css") {
            true => reader.css(text),
            false => {
                ids.insert(file.as_str(), reader.page(text)?);
            }
        }
    }
    let Reader {
        mut found,
        shown,
        parts,
        ..
    } = reader;
    for Part {
        file,
        element,
        to,
        id,
    } in &parts
    {
        if clock.late() {
            on_time(clock)?;
        }
        if ids.get(to.as_str()).is_some_and(|ids| !ids.contains(id)) {
            found.warnings.add(file, &format!("{element} leads to a part of the page that is not there: nothing in {to} has id=\"{}\".", short(id)));
        }
    }
    Ok((found, shown))
}

/// A property of the rows of a table, or of another resource.
struct Column {
    subject: String,
    /// What the table shows above it.
    name: String,
    shortname: String,
    holds_files: bool,
    /// The names and subjects of the options of a select column.
    options: Vec<(String, String)>,
}

/// What the check knows of something a page shows.
struct Known {
    resource: Resource,
    /// For a table and a resource, see [`AppHost::columns_of`].
    columns: Vec<Column>,
    /// How many of those a message lists.
    listed: usize,
}

impl Known {
    fn called(&self) -> String {
        [urls::NAME, urls::FILENAME]
            .iter()
            .find_map(|property| self.resource.get(property).ok())
            .map(|name| format!("\"{}\"", short(&name.to_string())))
            .unwrap_or_else(|| "it".into())
    }

    /// By the name it shows, its shortname or its subject.
    fn column(&self, wanted: &str) -> Option<&Column> {
        let subject = canonicalize_scheme(wanted);
        let wanted = wanted.to_lowercase();
        let is = |name: &str| name.to_lowercase() == wanted;
        let columns = &self.columns;
        columns
            .iter()
            .find(|c| is(&c.name))
            .or_else(|| columns.iter().find(|c| is(&c.shortname)))
            .or_else(|| {
                columns
                    .iter()
                    .find(|c| canonicalize_scheme(&c.subject) == subject)
            })
    }
}

/// Why something cannot be shown.
enum Wrong {
    /// This connection cannot read what is named, or it names nothing.
    Unreadable(String),
    Other(String),
}

/// As `snapshotWebsiteImage` in `websiteMedia.ts`.
const PICTURES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/// What a table calls the options it shares with other tables.
const OPTION_OVERRIDES: &str = "https://atomicdata.dev/properties/option-overrides";

/// Of every resource, and nothing a page should show.
const NOT_SHOWN: [&str; 11] = [
    urls::IS_A,
    urls::PARENT,
    urls::DRIVE_PROP,
    urls::READ,
    urls::WRITE,
    urls::APPEND,
    urls::LAST_COMMIT,
    urls::LORO_UPDATE,
    urls::GENESIS,
    urls::CREATED_BY,
    urls::SUBRESOURCES,
];

fn name_of(resource: &Resource) -> Option<String> {
    [urls::NAME, urls::SHORTNAME]
        .iter()
        .find_map(|property| resource.get(property).ok())
        .map(|name| name.to_string())
}

impl AppHost<'_> {
    /// Checks a website with these files, by what this connection may read.
    pub(super) async fn check_website(&self, files: &Files, clock: &Clock) -> Result<Json, String> {
        self.check_files(files, None, clock).await
    }

    /// Checks files that take the place of the `stored` ones. Refuses them
    /// when they name something this connection cannot read: a person
    /// publishes them later, with rights of their own. What the stored files
    /// show already may stay.
    pub(super) async fn check_to_save(
        &self,
        files: &Files,
        stored: &Files,
        clock: &Clock,
    ) -> Result<Json, String> {
        let (_, stored) = read(stored, clock)?;
        self.check_files(files, Some(&stored), clock).await
    }

    async fn check_files(
        &self,
        files: &Files,
        stored: Option<&[Shown]>,
        clock: &Clock,
    ) -> Result<Json, String> {
        let (mut found, shown) = read(files, clock)?;
        let mut known: HashMap<(String, bool), Result<Known, Wrong>> = HashMap::new();
        for each in &shown {
            on_time(clock)?;
            if each.left_out && stored.is_none() {
                continue;
            }
            // A table shows its rows, or itself with data-resource.
            let key = (each.subject.clone(), each.kind == Kind::Each);
            if !known.contains_key(&key) {
                let looked_up = self.look_up(&each.subject, each.kind).await;
                known.insert(key.clone(), looked_up);
            }
            match &known[&key] {
                Err(Wrong::Unreadable(why))
                    if stored
                        .is_some_and(|stored| !stored.iter().any(|was| each.is_within(was))) =>
                {
                    let named: String = each.subject.chars().take(200).collect();
                    return Err(format!(
                        "nothing was saved. {} names \"{}\", which this connection cannot read, so it cannot put that on a website: {why}",
                        each.file, named
                    ));
                }
                _ if each.left_out => {}
                Err(Wrong::Unreadable(why) | Wrong::Other(why)) => found
                    .errors
                    .add(&each.file, &format!("{}: {why}", each.element)),
                Ok(it) => check_shown(each, it, &mut found, clock)?,
            }
        }
        Ok(found.report())
    }

    async fn look_up(&self, subject: &str, kind: Kind) -> Result<Known, Wrong> {
        if !is_subject(subject) {
            let (what, class) = match kind {
                Kind::Each => ("a table", "table"),
                Kind::Document => ("a document", "document"),
                Kind::File => ("a file", "file"),
                Kind::Resource => ("a row", "NAME"),
            };
            return Err(Wrong::Unreadable(format!(
                "that is not a subject. It takes the subject of {what}, which this prints: query --class {class}"
            )));
        }
        let resource = self.read(subject).await.map_err(|_| {
            Wrong::Unreadable("that does not exist on this server, or this connection may not read it. List what is there with ls, search or query.".into())
        })?;
        if is_in_trash(&self.appstate.store, &resource) {
            return Err(Wrong::Other(
                "it is in the Trash. Restore it, or take it off the page.".into(),
            ));
        }
        let (columns, listed) = match kind {
            Kind::Each => {
                let class = resource.get(urls::CLASSTYPE_PROP).map(|c| c.to_string());
                match (resource.has_class(urls::TABLE), class) {
                    (true, Ok(class)) => self.columns_of(&[class], vec![]).await,
                    // Said by `check_shown`.
                    (false, _) => (vec![], 0),
                    (true, Err(_)) => {
                        return Err(Wrong::Other(
                            "that table does not say what its rows are.".into(),
                        ))
                    }
                }
            }
            Kind::Resource => {
                let own = resource.get_propvals().keys();
                let own = own.filter(|p| !NOT_SHOWN.contains(&p.as_str()));
                let own = own.cloned().collect();
                self.columns_of(&resource.class_subjects(), own).await
            }
            _ => (vec![], 0),
        };
        Ok(Known {
            resource,
            columns,
            listed,
        })
    }

    /// The columns of these classes, how many those are, and after them the
    /// properties in `more`. As `readTable` and `resourceColumns` in
    /// `websiteContent.ts`, as far as this connection may read them.
    async fn columns_of(&self, classes: &[String], more: Vec<String>) -> (Vec<Column>, usize) {
        let mut subjects = Vec::new();
        let mut names = Map::new();
        for class in classes {
            let Ok(class) = self.read(class).await else {
                continue;
            };
            for list in [urls::REQUIRES, urls::RECOMMENDS] {
                subjects.extend(class.get_subjects(list));
            }
            let shown = class.get(OPTION_OVERRIDES).map(|v| v.to_string());
            let shown = shown.ok().and_then(|v| serde_json::from_str(&v).ok());
            for (tag, shown) in shown.unwrap_or_else(Map::new) {
                names.insert(canonicalize_scheme(&tag), shown);
            }
        }
        // Every row has one, whether or not its class says so.
        if !subjects.iter().any(|subject| subject == urls::NAME) {
            subjects.insert(0, urls::NAME.to_string());
        }
        let mut seen = BTreeSet::new();
        let mut columns = Vec::new();
        for subject in subjects {
            if seen.insert(subject.clone()) {
                columns.extend(self.column_of(&subject, classes, &names).await);
            }
        }
        let listed = columns.len();
        for subject in more {
            if seen.insert(subject.clone()) {
                columns.extend(self.column_of(&subject, &[], &names).await);
            }
        }
        (columns, listed)
    }

    async fn column_of(
        &self,
        subject: &str,
        classes: &[String],
        names: &Map<String, Json>,
    ) -> Option<Column> {
        let property = self.read(subject).await.ok()?;
        let allowed = effective_constraint(&self.appstate.store, classes, subject).await;
        let mut options = Vec::new();
        for tag in allowed.enum_values.iter().flatten() {
            let Some(tag) = tag.as_str() else {
                continue;
            };
            let shown = names.get(&canonicalize_scheme(tag));
            let name = match shown.and_then(|shown| shown["name"].as_str()) {
                Some(name) => Some(name.to_string()),
                None => self.read(tag).await.ok().as_ref().and_then(name_of),
            };
            options.push((name.unwrap_or_else(|| tag.to_string()), tag.to_string()));
        }
        Some(Column {
            subject: subject.to_string(),
            name: name_of(&property)?,
            shortname: property.get(urls::SHORTNAME).ok()?.to_string(),
            holds_files: allowed.class.as_deref() == Some(urls::FILE),
            options,
        })
    }
}

fn check_shown(each: &Shown, it: &Known, found: &mut Found, clock: &Clock) -> Result<(), String> {
    let (element, called) = (&each.element, it.called());
    let mut error = |message: &str| found.errors.add(&each.file, message);
    let classes = it.resource.class_subjects();
    let is = |class: &str| classes.iter().any(|c| c == class);
    let is_picture = || {
        let mime = it.resource.get(urls::MIMETYPE).map(|m| m.to_string());
        mime.is_ok_and(|mime| PICTURES.contains(&mime.as_str()))
    };
    let wrong = match each.kind {
        Kind::Each if !is(urls::TABLE) => "is not a table, so it has no rows. For one row or another resource, use data-resource on an ordinary element; for a text, data-document",
        Kind::Document if !has_document_body(&classes) => "is not a document, so it has no text. For its fields, use data-resource",
        Kind::File if !is(urls::FILE) => "is not a file",
        Kind::File if !is_picture() => "is not a picture a website can show: a PNG, JPEG, WebP or GIF",
        _ => "",
    };
    if !wrong.is_empty() {
        error(&format!("{element}: {called} {wrong}."));
        return Ok(());
    }

    for used in &each.columns {
        // Each one is compared with every column.
        on_time(clock)?;
        match it.column(&used.column) {
            None => {
                let listed = it.columns.iter().take(it.listed);
                let listed = some_of(listed.map(|column| column.name.as_str()));
                error(&format!(
                    "{}: there is no column \"{}\" in {called}. Its columns are: {}.",
                    used.element,
                    short(&used.column),
                    listed
                ));
            }
            Some(column) if used.picture && !column.holds_files => error(&format!(
                "{}: the column \"{}\" in {called} does not hold files, so it cannot be the picture of an <img>.",
                used.element, short(&column.name)
            )),
            Some(_) => {}
        }
    }

    // A value that is no option of a select column shows no rows at all.
    let Some((column, value)) = &each.only else {
        return Ok(());
    };
    let options = it.column(column).map(|column| column.options.as_slice());
    let options = options.unwrap_or_default();
    let wanted = value.to_lowercase();
    for (name, subject) in options {
        if clock.late() {
            on_time(clock)?;
        }
        if name.to_lowercase() == wanted || subject == value {
            return Ok(());
        }
    }
    if !options.is_empty() {
        error(&format!(
            "data-where=\"{}={}\" shows no rows: that column has no such option. The options are: {}.",
            short(column),
            short(value),
            some_of(options.iter().map(|(name, _)| name.as_str()))
        ));
    }
    Ok(())
}

/// What is wrong with files that show nothing of a drive, by level.
#[cfg(test)]
pub(super) fn problems(files: &Files) -> Vec<(&'static str, String)> {
    let (found, _) = read(files, &Clock::unlimited()).unwrap();
    let of = |level, messages: Messages| messages.list().into_iter().map(move |m| (level, m));
    of("error", found.errors)
        .chain(of("warning", found.warnings))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn site(files: &[(&str, &str)]) -> Files {
        files
            .iter()
            .map(|(path, text)| (path.to_string(), text.to_string()))
            .collect()
    }

    /// A page with this in its body.
    fn page(body: &str) -> String {
        format!("<!doctype html><html lang=en><head><title>Hi</title><link rel=stylesheet href=/style.css></head><body>{body}</body></html>")
    }

    fn checked(files: &Files) -> (Vec<String>, Vec<String>) {
        let (found, _) = read(files, &Clock::unlimited()).unwrap();
        (found.errors.list(), found.warnings.list())
    }

    /// The messages about a home page with this body.
    fn home(body: &str) -> (Vec<String>, Vec<String>) {
        checked(&site(&[
            ("index.html", &page(body)),
            ("about/index.html", &page("<h2 id=team>Team</h2>")),
            ("style.css", "body { color: red }"),
        ]))
    }

    fn one(messages: &[String], says: &str) {
        assert_eq!(messages.len(), 1, "{says}: {messages:?}");
        assert!(messages[0].starts_with("index.html: "), "{messages:?}");
        assert!(messages[0].contains(says), "{says}: {messages:?}");
    }

    #[test]
    fn a_good_page_has_nothing_to_say_about() {
        for body in [
            "<a href=/about/>x</a><a href=about/>x</a><a href=./about/index.html>x</a><a href=/about/#team>x</a><a href=/about>x</a>",
            "<a href='#top'>x</a><a href='#'>x</a><a href=''>x</a><a href=/?a=b>x</a>",
            "<a href=https://example.com/x>x</a><a href=mailto:a@example.com>x</a><a href=tel:123>x</a>",
            "<img alt='' src='data:image/gif;base64,R0lGOD'><svg><title>x</title><path fill='url(#a)'/><use href='#a'/></svg>",
            "<details><summary>Menu</summary><p>One<p>Two</details>",
            "<p style='background: url(\"data:image/png;base64,x\")'>x</p>",
            "<pre>&lt;script&gt; onclick=\"x\"</pre><!-- <script> -->",
        ] {
            assert_eq!(home(body), (vec![], vec![]), "{body}");
        }
    }

    #[test]
    fn links_that_lead_nowhere_are_errors() {
        for (body, says) in [
            ("<a href=/contact/>x</a>", "The pages are: /about/ /."),
            ("<a href=menu.pdf>x</a>", "not there"),
            ("<a href=atomic:abc>x</a>", "visitors cannot open"),
            ("<a href=ftp://example.com>x</a>", "may not link to"),
            (
                "<link rel=stylesheet href=/main.css>",
                "The stylesheets are: /style.css",
            ),
            ("<link rel=stylesheet href=/about/>", "not there"),
            ("<img alt=x src=/logo.png>", "data-file"),
            ("<p style='background: url(/a.png)'>x</p>", "url(/a.png)"),
            // Also in what is repeated.
            (
                "<template data-each=atomic:x><a href=/nope/>x</a></template>",
                "not there",
            ),
            // Twice the same is said once.
            ("<a href=/x/>a</a><a href=/x/>b</a>", "/x/"),
        ] {
            let (errors, warnings) = home(body);
            one(&errors, says);
            assert!(warnings.is_empty(), "{warnings:?}");
        }
    }

    #[test]
    fn what_is_removed_is_a_warning() {
        for (body, says) in [
            ("<script>alert(1)</script>", "<script> is removed"),
            ("<p onclick='x()'>x</p>", "onclick"),
            ("<form><a href=/nope/>x</a></form>", "mailto:"),
            ("<iframe src=https://example.com></iframe>", "<iframe>"),
            ("<a href=' java\nscript:x'>x</a>", "no scripts"),
            (
                "<img alt=x src=https://example.com/a.png>",
                "another address",
            ),
            ("<img alt=x src=//example.com/a.png>", "another address"),
            ("<img alt=x srcset='/a.png 2x'>", "srcset on <img>"),
            (
                "<link rel=stylesheet href=https://example.com/a.css>",
                "system fonts",
            ),
            (
                "<link rel=preconnect href=https://example.com>",
                "system fonts",
            ),
            ("<style>@import 'x.css';</style>", "@import"),
            (
                "<p style='background: URL( https://example.com/a )'>x</p>",
                "url(https://example.com/a)",
            ),
            (
                "<svg><rect fill='url(https://example.com/a)'/></svg>",
                "another address",
            ),
            (
                "<template><a href=/nope/>x</a></template>",
                "without data-each",
            ),
            ("<a href='#nope'>x</a>", "id=\"nope\""),
            ("<a href='/about/#nope'>x</a>", "about/index.html"),
            ("<img src='data:image/gif;base64,R0lGOD'>", "no alt"),
            (
                "<p data-resource=atomic:x><img data-field=Photo></p>",
                "no alt",
            ),
        ] {
            let (errors, warnings) = home(body);
            assert!(errors.is_empty(), "{body}: {errors:?}");
            one(&warnings, says);
        }
        let (_, warnings) = checked(&site(&[(
            "index.html",
            "<meta http-equiv=refresh content=0><svg><title>no</title></svg>",
        )]));
        assert_eq!(warnings.len(), 2, "{warnings:?}");
        assert!(warnings[0].contains("http-equiv"), "{warnings:?}");
        assert!(warnings[1].contains("no <title>"), "{warnings:?}");
        let (errors, _) = checked(&site(&[("style.css", "")]));
        one(&errors, "no home page");
    }

    #[test]
    fn css_is_read_as_css() {
        assert_eq!(
            css_loads("/* url(a) @import */ a::after { content: 'url(b)' } b { background: url( 'c)d' ), url(#e), url(é.png) }"),
            [Load::Address("c)d".into()), Load::Address("é.png".into())]
        );
        for unfinished in [
            "url(", "url('", "/*", "'", "\\", "\\é", "\\\n", "@import", "@", "é", "ur",
        ] {
            css_loads(unfinished);
        }
    }

    /// An escape is a backslash with one to six hex digits and one space, or
    /// with any other character.
    #[test]
    fn names_in_css_may_be_escaped() {
        for css in [
            r"u\72l(x)",
            r"\75 rl(x)",
            r"\000075rl(x)",
            r"\75\72\6c(x)",
            r"U\52 L( 'x' )",
            r"ur\l(x)",
            r"url(\78)",
            r"url('\78 ')",
            "u\\72\r\nl(x)",
            "a { b: url(x",
            "'\nurl(x)",
        ] {
            assert_eq!(css_loads(css), [Load::Address("x".into())], "{css}");
        }
        for css in [r"@\69mport 'x;y';", r"@\49 MPORT url(x);", "@import"] {
            assert_eq!(css_loads(css), [Load::Import], "{css}");
        }
        for css in [
            r"curl(x)",
            r"\75  rl(x)",
            r"'\75rl(x)'",
            r"\0url(x)",
            "url (x)",
        ] {
            assert_eq!(css_loads(css), [], "{css}");
        }
    }

    #[test]
    fn a_set_of_pictures_holds_them_itself() {
        let inline = "'data:image/png;base64,x'";
        for css in [
            format!("image-set({inline} 1x, url({inline}) 2x type('image/png'))"),
            format!("a {{ b: -webkit-image-set({inline} 1x) }}"),
        ] {
            assert_eq!(css_loads(&css), [], "{css}");
        }
        for css in [
            format!("image-set({inline} 1x, 'x.png' 2x)"),
            format!("image-set({inline} 1x, url(x.png) 2x)"),
            "image-set(".into(),
            r"imag\65-set('x')".into(),
        ] {
            assert_eq!(css_loads(&css), [Load::ImageSet], "{css}");
        }
    }

    /// However much is wrong, little is kept of it.
    #[test]
    fn only_the_messages_that_are_printed_are_kept() {
        for (wrong, last) in [
            (40, "index.html: 39"),
            (50, "and 10 more"),
            (1040, "and 1000 more"),
            (5000, "and more than 1000 more"),
        ] {
            let mut messages = Messages::default();
            for i in (0..wrong).chain(0..wrong) {
                messages.add("index.html", &i.to_string());
            }
            assert_eq!(messages.shown.len(), MOST_MESSAGES);
            assert!(messages.more.len() <= MOST_COUNTED);
            assert_eq!(messages.list().last().unwrap(), last);
        }
    }

    /// A table with this many columns and options.
    fn wide(many: usize) -> Known {
        let mut resource = Resource::new("atomic:t".into());
        resource
            .set_unsafe(
                urls::IS_A.into(),
                atomic_lib::Value::ResourceArray(vec![urls::TABLE.into()]),
            )
            .unwrap();
        let options = (0..many).map(|i| (format!("o{i}"), format!("atomic:o{i}")));
        let options: Vec<_> = options.collect();
        let columns = (0..many).map(|i| Column {
            subject: format!("atomic:c{i}"),
            name: format!("c{i}"),
            shortname: format!("c{i}"),
            holds_files: false,
            options: if i == 0 { options.clone() } else { vec![] },
        });
        Known {
            resource,
            columns: columns.collect(),
            listed: many,
        }
    }

    fn shown(body: &str) -> Vec<Shown> {
        let files = site(&[("index.html", body)]);
        read(&files, &Clock::unlimited()).unwrap().1
    }

    #[test]
    fn a_message_names_some_columns_and_options() {
        let shown =
            shown("<template data-each=atomic:t data-sort=nope data-where=c0=nope></template>");
        let mut found = Found::default();
        check_shown(&shown[0], &wide(100), &mut found, &Clock::unlimited()).unwrap();
        let errors = found.errors.list();
        assert_eq!(errors.len(), 2, "{errors:?}");
        for (error, name) in errors.iter().zip(["c", "o"]) {
            assert!(
                error.ends_with(&format!("{name}28, {name}29 and 70 more.")),
                "{error}"
            );
        }
    }

    #[test]
    fn looking_for_columns_ends_in_time() {
        let fields: String = (0..5000)
            .map(|i| format!("<b data-field=x{i}></b>"))
            .collect();
        let shown = shown(&format!("<template data-each=atomic:t>{fields}</template>"));
        let (table, now) = (wide(5000), atomic_lib::utils::now);
        let start = std::time::Instant::now();
        let clock = Clock::until(now, now() + 100);
        let ran = check_shown(&shown[0], &table, &mut Found::default(), &clock);
        assert!(ran.unwrap_err().contains("did not finish"));
        assert!(start.elapsed().as_secs() < 3, "{:?}", start.elapsed());
    }

    /// Parts that are not on the page are read for what they name only.
    #[test]
    fn what_is_replaced_or_removed_still_names_things() {
        let body = "<div data-resource=atomic:r><p data-field=Name><img src=/x.png><a href=/x/ data-resource=atomic:a data-field=B>x</a></p></div>\
            <article data-document=atomic:d><img data-file=atomic:f></article>\
            <form><template data-each=atomic:t data-limit=x></template></form>\
            <template><i data-resource=atomic:i></i></template>";
        let files = site(&[("index.html", &page(body)), ("style.css", "")]);
        let (found, shown) = read(&files, &Clock::unlimited()).unwrap();
        assert_eq!(found.errors.list(), [""; 0]);
        assert_eq!(found.warnings.list().len(), 2);
        let mut named: Vec<(&str, bool)> = shown
            .iter()
            .map(|shown| (shown.subject.as_str(), shown.left_out))
            .collect();
        named.sort_unstable();
        assert_eq!(
            named,
            [
                ("atomic:a", true),
                ("atomic:d", false),
                ("atomic:f", true),
                ("atomic:i", true),
                ("atomic:r", false),
                ("atomic:t", true),
            ]
        );
    }

    /// A link that is filled in keeps what is in it.
    #[test]
    fn what_is_in_a_filled_in_link_stays_on_the_page() {
        let body = "<p data-resource=atomic:r><a data-field=Site><b data-field=Nope>x</b>\
            <img src=/x.png data-file=atomic:f><script></script></a></p>";
        let files = site(&[("index.html", &page(body)), ("style.css", "")]);
        let (found, shown) = read(&files, &Clock::unlimited()).unwrap();
        one(&found.errors.list(), "/x.png");
        assert_eq!(found.warnings.list().len(), 2, "no alt, and a script");
        let columns: Vec<&str> = shown[0].columns.iter().map(|u| &*u.column).collect();
        assert_eq!(columns, ["Site"]);
        assert_eq!(shown.len(), 2);
        assert!(shown[1].left_out);
    }

    #[test]
    fn a_reference_is_unchanged_when_it_shows_no_more() {
        let stored =
            "<template data-each=atomic:t data-limit=3><i data-field=A></i><i data-field=B></i></template>";
        for (body, same) in [
            (stored, true),
            (
                "<template data-limit=3 class=x data-each=atomic:t><b data-field=B></b></template>",
                true,
            ),
            (
                "<form><template data-limit=3 data-each=atomic:t></template></form>",
                true,
            ),
            (
                "<template data-each=atomic:t data-limit=3><i data-field=C></i></template>",
                false,
            ),
            ("<template data-each=atomic:t></template>", false),
            (
                "<template data-each=atomic:u data-limit=3></template>",
                false,
            ),
            ("<p data-resource=atomic:t></p>", false),
        ] {
            assert_eq!(shown(body)[0].is_within(&shown(stored)[0]), same, "{body}");
        }
        let hidden = &shown(&format!("<form>{stored}</form>"))[0];
        assert!(!shown(stored)[0].is_within(hidden));
    }

    #[test]
    fn fields_belong_to_the_row_around_them() {
        let body = "<b data-field=Lost></b>\
            <template data-each=atomic:t data-sort=-Date data-where='Status = Open' data-limit=x>\
              <li data-field=Name><i data-field=Replaced></i></li>\
              <div data-resource=atomic:r><img alt='' data-field=Photo></div>\
            </template>\
            <p data-resource=atomic:s data-field=Own></p>\
            <ul data-each=atomic:u></ul>";
        let files = site(&[("index.html", &page(body)), ("style.css", "")]);
        let (found, shown) = read(&files, &Clock::unlimited()).unwrap();
        let errors = found.errors.list();
        assert_eq!(errors.len(), 3, "{errors:?}");
        for (error, says) in
            errors
                .iter()
                .zip(["data-field=\"Lost\"", "data-limit", "goes on a <template>"])
        {
            assert!(error.contains(says), "{says}: {error}");
        }
        assert!(found.warnings.shown.is_empty());
        let columns: Vec<Vec<&str>> = shown
            .iter()
            .map(|shown| shown.columns.iter().map(|u| u.column.as_str()).collect())
            .collect();
        assert_eq!(
            columns,
            [
                vec!["Date", "Name", "Status"],
                vec!["Photo"],
                vec!["Own"],
                vec![]
            ]
        );
        assert_eq!(shown[0].subject, "atomic:t");
        assert_eq!(shown[0].only, Some(("Status".into(), "Open".into())));
    }

    #[test]
    fn paths_and_limits() {
        for (path, says) in [
            ("about.html", "about/index.html"),
            ("About/index.html", "lowercase"),
            ("../index.html", "lowercase"),
            ("_releases/x/index.html", "lowercase"),
            ("app.js", "only .html and .css"),
            ("logo.png", "only .html and .css"),
        ] {
            let error = refused(&site(&[(path, "")])).unwrap_err();
            assert!(error.contains(says), "{path}: {error}");
        }
        let good = ["index.html", "a-b/index.html", "css/a.css"];
        assert!(refused(&site(&good.map(|path| (path, "")))).is_ok());
        for path in good {
            assert!(atomic_lib::website::valid_path(path));
        }
        let many: Files = (0..=MAX_FILES)
            .map(|i| (format!("{i}.css"), String::new()))
            .collect();
        assert!(refused(&many).unwrap_err().contains("at most 60 files"));
        let big = site(&[("index.html", &"x".repeat(MAX_BYTES))]);
        assert!(refused(&big).unwrap_err().contains("bytes together"));
    }

    /// Whatever is written, reading it ends soon after the script's time.
    #[test]
    fn reading_a_website_ends_in_time() {
        for piece in [
            "<b>",
            "<div>",
            "<p>",
            "<table>",
            "<template>",
            "<a href=/x/>",
            "<svg>",
            "<style>",
            "<svg><style>",
            "<b><p>",
            "<option>",
            "<",
            "<!--",
            "<b x",
            "<div/>",
            "<a><p></a>",
            "<li><ul>",
            "<nobr>",
            "<b><i></b>",
            "</q><i>",
            "<div x='>'/>",
            "\u{0}é",
        ] {
            let files = site(&[("index.html", &piece.repeat(MAX_BYTES / piece.len()))]);
            let start = std::time::Instant::now();
            let now = atomic_lib::utils::now;
            let _ = read(&files, &Clock::until(now, now() + 500));
            let took = start.elapsed();
            assert!(took.as_secs() < 10, "{piece:?} {took:?}");
        }
    }
}
