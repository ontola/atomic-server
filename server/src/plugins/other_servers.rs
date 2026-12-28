//! Which other servers what is saved while no person is present may name.
//!
//! What a person opens is shown with its pictures and the titles of what it
//! links to, and those are read from the server they are on. The person agrees
//! to each such server beforehand, where they turn on work that runs without
//! them, so such work saves only what is here or on a server they were shown.
//! A plain link names a server too, but is opened by a person or not at all.

use std::{collections::HashMap, sync::LazyLock};

use atomic_lib::{urls, values::SubResource, Db, Storelike, Subject, Value};
use regex::Regex;
use url::Url;

use super::manifest::Manifest;

/// How a background run gets a server allowed.
pub const IN_BACKGROUND: &str = "the plugin lists it in background.importHosts of its plugin.json, and a person who is shown it turns background work on";
/// How a schedule, a trigger or a sync does.
pub const IN_MANIFEST: &str = "the plugin names it in network.origins of its manifest, and a person who is shown it turns this on again";

/// The servers a person was shown before the work started.
pub struct Servers {
    /// Origins, or hosts by name.
    allowed: Vec<String>,
    remedy: &'static str,
}

/// An address in a value, and whether showing the value asks its server for it
/// also when this node holds a resource by that name.
type Contact = (String, bool);

/// The File that is a resource's picture, and the class a collection lists.
/// Looked up whatever datatype the value has.
const LOOKED_UP: &[&str] = &[
    "https://atomicdata.dev/properties/icon",
    "https://atomicdata.dev/ontology/data-browser/property/image",
    "https://atomicdata.dev/properties/coverImage",
    "https://atomicdata.dev/Folder/wp8ame4nqf/urHO7G8FKm",
    urls::COVER_IMAGE,
    urls::COLLECTION_VALUE,
];
/// Addresses that are loaded as they are.
const LOADED: &[&str] = &[urls::DOWNLOAD_URL, urls::IMAGE_URL];
/// Where a synced item is at its service. Published packages save it with every
/// row, as a relation, and nothing here shows it, so it is left out instead of
/// refused: the rest of the row is what the person asked for.
const LEFT_OUT: &str = "https://atomicdata.dev/syncables/v1/properties/syncable-open-target";
/// Names classes and properties, which may be on the public vocabulary site.
const VOCABULARY: &[&str] = &[
    urls::IS_A,
    urls::CLASSTYPE_PROP,
    urls::REQUIRES,
    urls::RECOMMENDS,
    "https://atomicdata.dev/properties/numberFormatting",
];

impl Servers {
    pub fn new(mut allowed: Vec<String>, drive: &str, remedy: &'static str) -> Self {
        allowed.extend(
            Url::parse(drive)
                .ok()
                .filter(is_http)
                .map(|url| url.origin().ascii_serialization()),
        );
        Self { allowed, remedy }
    }

    /// Those an installed release names: they were shown when it was installed.
    pub fn of_manifest(manifest: Option<&Manifest>, drive: &str) -> Self {
        let origins = manifest.into_iter().flat_map(Manifest::origins);
        Self::new(origins.collect(), drive, IN_MANIFEST)
    }

    /// Refuses a value that shows something from a server nobody was shown.
    /// What the stored value (`before`) already showed is not new.
    pub fn check(
        &self,
        store: &Db,
        property: &str,
        value: &Value,
        before: Option<&Value>,
    ) -> Result<(), String> {
        if matches!(value, Value::LoroDoc(_)) {
            return Err(format!("{property} cannot be written directly"));
        }
        let before = before.map_or_else(Vec::new, |value| contacts(property, value));
        for contact in contacts(property, value) {
            if before.contains(&contact) {
                continue;
            }
            let (address, loads) = contact;
            if VOCABULARY.contains(&property) && Subject::is_published_vocabulary(&address) {
                continue;
            }
            match self.not_allowed(store, &address, loads) {
                None => (),
                Some(Ok(url)) => {
                    return Err(format!(
                        "Saving what is shown from {} has to be allowed first: {}",
                        url.host_str().unwrap_or_default(),
                        self.remedy
                    ))
                }
                Some(Err(Unclear(address))) => {
                    return Err(format!(
                        "It is not clear which server {address:?} is on. Write it as https://example.com/path"
                    ))
                }
            }
        }
        Ok(())
    }

    /// Whether a value that `check` refuses is left out of the write instead.
    pub fn leaves_out(&self, store: &Db, property: &str, value: &Value) -> bool {
        property == LEFT_OUT && self.check(store, property, value, None).is_err()
    }

    /// Whether a page may load `address` by itself.
    pub fn may_load(&self, store: &Db, address: &str) -> bool {
        self.not_allowed(store, address, true).is_none()
    }

    fn not_allowed(&self, store: &Db, address: &str, loads: bool) -> Option<Address> {
        elsewhere(store, address, loads)
            .into_iter()
            .find(|address| match address {
                Ok(url) => !self.allowed.iter().any(|allowed| {
                    url.host_str() == Some(allowed)
                        || url.origin().ascii_serialization() == *allowed
                }),
                Err(_) => true,
            })
    }
}

/// Whether `subject` can only be read from another server.
pub fn is_elsewhere(store: &Db, subject: &str) -> bool {
    !elsewhere(store, subject, false).is_empty()
}

/// An address, as written, that readers could take for different servers.
struct Unclear(String);
type Address = Result<Url, Unclear>;

/// Reads an address only when its server is written plainly. Without that,
/// what is checked here and what a browser loads could be two servers.
fn read_address(address: &str, own: Option<&Url>) -> Address {
    // A browser drops these wherever they are.
    let plain = address.replace(['\t', '\n', '\r'], "");
    let plain = plain.trim_matches(|c: char| c <= ' ');
    let unclear = || Unclear(address.to_string());
    // Markdown writes `\` as `%5C`, and drops what is around a line break.
    if address.trim().contains(['\\', '\n', '\r'])
        || SPLIT.is_match(address)
        || SERVER
            .captures(plain)
            .is_some_and(|server| !PLAIN_SERVER.is_match(&server[1]))
    {
        return Err(unclear());
    }
    Url::parse(plain)
        .ok()
        .or_else(|| own?.join(plain).ok())
        .ok_or_else(unclear)
}

/// The texts in `value`, which may be JSON, without the escapes of JSON.
fn texts_in(value: &str) -> Vec<String> {
    use serde_json::Value as Json;
    fn walk(json: Json) -> Vec<String> {
        match json {
            Json::String(text) => texts_in(&text),
            Json::Array(items) => items.into_iter().flat_map(walk).collect(),
            Json::Object(fields) => fields
                .into_iter()
                .flat_map(|(key, value)| [texts_in(&key), walk(value)].concat())
                .collect(),
            _ => Vec::new(),
        }
    }
    serde_json::from_str(value).map_or_else(|_| vec![value.to_string()], walk)
}

/// The other servers that are asked when `address` is looked up, or loaded.
fn elsewhere(store: &Db, address: &str, loads: bool) -> Vec<Address> {
    let base = store
        .get_base_domain()
        .unwrap_or_else(|| "http://localhost".into());
    let own = Url::parse(&base).ok();
    let url = match read_address(address, own.as_ref()) {
        Ok(url) if is_http(&url) => url,
        Ok(_) => return Vec::new(),
        unclear => return vec![unclear],
    };
    let subject = Subject::from_raw(url.as_str(), Some(&base));
    if subject.is_local() || own.is_some_and(|own| own.origin() == url.origin()) {
        // An endpoint here can look up what it is given.
        return url
            .query_pairs()
            .flat_map(|(_, value)| texts_in(&value))
            .flat_map(|text| addresses(&text))
            .flat_map(|address| elsewhere(store, &address, false))
            .collect();
    }
    if !loads && store.has_stored_resource(&subject) {
        return Vec::new();
    }
    vec![Ok(url)]
}

fn is_http(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

fn contacts(property: &str, value: &Value) -> Vec<Contact> {
    match value {
        _ if LOADED.contains(&property) => vec![(value.to_string(), true)],
        Value::AtomicUrl(subject) => vec![(subject.to_string(), false)],
        Value::ResourceArray(items) => items.iter().flat_map(contacts_of).collect(),
        Value::NestedResource(item) => contacts_of(item),
        Value::Markdown(text) => contacts_in_markdown(text),
        _ if LOOKED_UP.contains(&property) => vec![(value.to_string(), false)],
        _ => Vec::new(),
    }
}

fn contacts_of(item: &SubResource) -> Vec<Contact> {
    match item {
        SubResource::Subject(subject) => vec![(subject.to_string(), false)],
        SubResource::Nested(values) => contacts_in(values),
    }
}

fn contacts_in(values: &HashMap<String, Value>) -> Vec<Contact> {
    values
        .iter()
        .flat_map(|(property, value)| {
            let mut all = contacts(property, value);
            all.push((property.clone(), false));
            all
        })
        .collect()
}

/// An image that every reader of Markdown takes for the same one.
static IMAGE: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"!\[[^\[\]`\\<$\n]*\]\(([^\s()<>\\`$]+)(?:[ \t]+"[^"\\\n`$<]*")?\)"#));
/// `vec![1]`: no image, unless the text defines what `[1]` stands for.
static NO_IMAGE: LazyLock<Regex> = LazyLock::new(|| regex(r"!\[[^\[\]`\\<$\n]*\](?:[^(\[]|$)"));
static IMAGE_TAG: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)<\s*ima?ge?\b"));
static TAG: LazyLock<Regex> = LazyLock::new(|| regex(r"<[a-zA-Z/!?]"));
/// An address in a text. Where something else follows the server's name, that
/// is part of the match, as it may be part of the address: `https://a,@b/c`.
static ADDRESS: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"(?is)(?:https?:[/\\]*|[/\\]\s*[/\\]+)[a-z0-9._:-]*(?:[/\\?#][^\s"'<>()\[\]{}`\\,]*|\s+\S|.)?"#,
    )
});
/// `//` with a line break between, which a browser drops.
static SPLIT: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s*/\s+/"));
/// The server in an address, up to where a browser ends it.
static SERVER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)^(?:https?:[/\\]*|[/\\]{2,})([^/\\?#]*)"));
static PLAIN_SERVER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(?::\d+)?$"));
static MENTION: LazyLock<Regex> = LazyLock::new(|| regex(r"\[[@/]"));
static ESCAPED: LazyLock<Regex> = LazyLock::new(|| regex(r"\\([[:punct:]])"));
static ENTITY: LazyLock<Regex> =
    LazyLock::new(|| regex(r"&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?|(\w+);)"));

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a valid pattern")
}

fn addresses(text: &str) -> Vec<String> {
    let found = ADDRESS.find_iter(text);
    // Not a line break, which a browser would drop.
    found
        .map(|address| address.as_str().replace(char::is_whitespace, " "))
        .collect()
}

/// The pictures in a Markdown value, and what it mentions. Not a second
/// parser: where a text has an image that is not written in the one plain way,
/// every address in it counts as one.
fn contacts_in_markdown(text: &str) -> Vec<Contact> {
    let mut found = Vec::new();
    // `\![a](b)` is a link after an exclamation mark, and `\<img>` is text. In
    // an address `%21` and `%3C` stand for the same characters.
    let written = text;
    let text = ESCAPED.replace_all(text, |escaped: &regex::Captures| match &escaped[1] {
        "!" => "%21".to_string(),
        "<" => "%3C".to_string(),
        _ => escaped[0].to_string(),
    });
    // Within HTML a backslash is no escape.
    let in_html = TAG.is_match(&text) && IMAGE_TAG.is_match(written);
    for text in [&*text, &without_escapes(&text)] {
        let images = IMAGE.captures_iter(text).map(|c| c[1].to_string());
        let plain = if text.contains("]:") {
            0
        } else {
            NO_IMAGE.find_iter(text).count()
        };
        let images: Vec<String> = images.collect();
        let odd = images.len() + plain < text.matches("![").count()
            || in_html
            || IMAGE_TAG.is_match(text);
        let loaded = if odd {
            addresses(&text.replace('\t', ""))
        } else {
            images
        };
        found.extend(loaded.into_iter().map(|address| (address, true)));
        if MENTION.is_match(text) {
            // Each one, also where the text before it has a loose `id="`.
            found.extend(text.match_indices("id=\"").filter_map(|(at, start)| {
                let (id, _) = text[at + start.len()..].split_once('"')?;
                Some((id.to_string(), false))
            }));
        }
    }
    found
}

/// `text` with what its escapes and entities stand for.
fn without_escapes(text: &str) -> String {
    let text = ESCAPED.replace_all(text, "$1");
    let decoded = ENTITY.replace_all(&text, |entity: &regex::Captures| {
        let number = |group, radix| u32::from_str_radix(&entity[group], radix).ok();
        let code = if entity.get(1).is_some() {
            number(1, 10)
        } else if entity.get(2).is_some() {
            number(2, 16)
        } else {
            let c = match &entity[3] {
                "colon" => ':',
                "sol" => '/',
                "bsol" => '\\',
                "period" => '.',
                "amp" | "AMP" => '&',
                "quot" | "QUOT" => '"',
                "commat" => '@',
                "equals" => '=',
                "lsqb" | "lbrack" => '[',
                "Tab" | "NewLine" => '\t',
                _ => return entity[0].to_string(),
            };
            Some(c as u32)
        };
        match code.and_then(char::from_u32) {
            // An address is read without them.
            Some('\t' | '\n' | '\r') => String::new(),
            Some(c) => c.to_string(),
            None => entity[0].to_string(),
        }
    });
    decoded.into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hosts(text: &str) -> Vec<String> {
        contacts_in_markdown(text)
            .into_iter()
            .filter_map(|(address, _)| {
                let base = Url::parse("https://here.example").unwrap();
                match read_address(&address, Some(&base)) {
                    Ok(url) => url.host_str().map(String::from),
                    Err(Unclear(_)) => Some("unclear".into()),
                }
            })
            .filter(|host| host != "here.example")
            .collect()
    }

    #[test]
    fn a_picture_is_found_however_it_is_written() {
        for text in [
            "![a](https://there.example/x.png)",
            "![](https://there.example/x.png \"title\")",
            "![a](//there.example/x.png)",
            "![a](<https://there.example/x y.png>)",
            "![a](<ht\ttps://there.example/x.png>)",
            "![a](https://there.example/x.png 'title')",
            "![a](\nhttps://there.example/x.png)",
            "![a [b] c](https://there.example/x.png)",
            "![a\\]](https://there.example/x.png)",
            "\\\\![a](https://there.example/x.png)",
            "`\\`![a](https://there.example/x.png)",
            "&#92;![a](https://there.example/x.png)",
            "![a\\!](https://there.example/x\\!.png)",
            "[![a](https://there.example/x.png)](https://here.example)",
            "![a][b]\n\n[b]: https://there.example/x.png",
            "![b]\n\n[b]: https://there.example/x.png",
            "![b][]\n\n[b]: <https://there.example/x.png>",
            "![a](https&colon;//there.example/x.png)",
            "![a](&#104;ttps://there.example/x.png)",
            "![a](ht&#x9;tps&#58;&sol;&sol;there.example/x.png)",
            "![a](https\\://there.example/x.png)",
            "a <img src=\"https://there.example/x.png\">",
            "<div>\\<img src=\"https://there.example/x.png\"></div>",
            "\\\\<img src=\"https://there.example/x.png\">",
            "a <IMAGE href='//there.example/x.png'>",
            "[@id=\"https://there.example/x\" label=\"a\"]",
            "[/ type=\"skill\" id=\"https&colon;//there.example/x\" label=\"a\"]",
        ] {
            assert!(
                hosts(text).contains(&"there.example".to_string()),
                "{text}: {:?}",
                contacts_in_markdown(text)
            );
        }
    }

    #[test]
    fn a_server_that_is_not_written_plainly_is_not_taken_for_ours() {
        for text in [
            "![a](<https://here.example,@there.example/x.png>)",
            "![a](<https://here.example @there.example/x.png>)",
            "![a](<https://here.example{@there.example/x.png>)",
            "![a](<https://here.example'@there.example/x.png>)",
            "![a](<https://here.example)@there.example/x.png>)",
            "![a](<https://here.example\\>@there.example/x.png>)",
            "![a](<https://here.example{.there.example/x.png>)",
            "![a](<//here.example,@there.example/x.png>)",
            "![a](<// @there.example/x.png>)",
            "![a](https://here.example@there.example/x.png)",
            "![a](https://here.example:80@there.example/x.png)",
            "![a](https://here.example%2F@there.example/x.png)",
            "![a](https://there.example&num;@here.example/x.png)",
            "![a](https://there.example&quest;@here.example/x.png)",
            "<img src=\"https://here.example\n.there.example/x.png\">",
            "<img src=\"&#47&#47there.example/x.png\">",
            "[@id=\"https://here.example,@there.example/x\" label=\"a\"]",
            "![a](\\\\\\\\there.example/x.png)",
            "![a](<https://here.example\\\\@there.example/x.png>)",
            "`[@id=\"` [@id=\"https://there.example/x\" label=\"a\"]",
            "[@id=\"/\n /there.example/x\" label=\"a\"]",
            "<img src=\"/\n/there.example/x.png\">",
        ] {
            assert!(
                !hosts(text).is_empty(),
                "{text}: {:?}",
                contacts_in_markdown(text)
            );
        }
    }

    #[test]
    fn a_link_is_no_picture() {
        for text in [
            "[a](https://there.example/x) and https://there.example/x",
            "<https://there.example/x>",
            "\\<img src=\"https://there.example/x.png\">",
            "Hi\\![a](https://there.example/x)",
            "Hi!\\![a](https://there.example/x)",
            "\\\\\\![a](https://there.example/x)",
            "![a](https://here.example/x.png) [a](https://there.example/x)",
            "![a](/x.png) [a](https://there.example/x)",
            "`vec![1]` and `println![\"x\"]` [a](https://there.example/x)",
            "Look![^1] [a](https://there.example/x)",
            "[b]: https://there.example/x\n\n[b]",
            "`id=\"https://there.example/x\"`",
        ] {
            assert_eq!(hosts(text), Vec::<String>::new(), "{text}");
        }
    }

    #[actix_rt::test]
    async fn only_what_no_server_here_has_is_elsewhere() {
        let db = Db::init_temp("other_servers").await.unwrap();
        let name = urls::NAME;
        for (address, looked_up, loaded) in [
            ("https://there.example/x", true, true),
            (name, false, true),
            ("//there.example/x", true, true),
            ("/x", false, false),
            ("https://localhost/x", false, false),
            ("internal:/x", false, false),
            ("did:ad:abc?drive=https://there.example", false, false),
            ("atomic:abc", false, false),
            ("data:image/png;base64,AA", false, false),
            ("https://localhost@there.example/x", true, true),
            ("https://localhost,@there.example/x", true, true),
            ("https://local\thost/x", false, false),
            ("https://localhost:port/x", true, true),
            ("/path?path=https://localhost,@there.example/x", true, true),
            // JSON: {"a":"https://localhost\"@there.example/x"}
            (
                "/query?q=%7B%22a%22%3A%22https%3A%2F%2Flocalhost%5C%22%40there.example%2Fx%22%7D",
                true,
                true,
            ),
            (
                "/query?q=%7B%22a%22%3A%22https%3A%2F%2Flocalhost%22%7D",
                false,
                false,
            ),
            (
                "/path?path=https%3A%2F%2Fthere.example%2Fx",
                true,
                true,
            ),
            (
                "https://localhost/query?q=%7B%22a%22%3A%22https%3A%5Cu002f%5Cu002fthere.example%22%7D",
                true,
                true,
            ),
        ] {
            let found = |loads| !elsewhere(&db, address, loads).is_empty();
            assert_eq!((found(false), found(true)), (looked_up, loaded), "{address}");
        }
    }
}
