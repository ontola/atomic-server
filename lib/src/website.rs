//! Portable static deployment contract. No graph traversal, authoring config or credentials.
use crate::errors::AtomicResult;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const MAX_BYTES: usize = 5_000_000;
/// The class of a website, and the property with its source as JSON
/// (`planning/website-pages.md`). Terms of the `website/v1` vocabulary.
pub const PROJECT_CLASS: &str = "https://atomicdata.dev/website/v1/website-project";
pub const DESIGN: &str = "https://atomicdata.dev/website/v1/website-design";
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebsitePackage {
    pub version: u32,
    pub files: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub assets: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
}
impl WebsitePackage {
    pub fn validate(&self) -> AtomicResult<()> {
        if self.version != 1 || !self.files.contains_key("index.html") || self.files.len() > 100 {
            return Err(
                "Unsupported website package or missing index.html (maximum 100 files)".into(),
            );
        }
        if self.files.iter().any(|(path, _)| !valid_path(path)) {
            return Err("Invalid website file path or unsupported file type".into());
        }
        if self.assets.len() + self.files.len() > 100
            || self.assets.iter().any(|(path, hash)| {
                !valid_asset(path) || !path.starts_with(&format!("assets/{hash}."))
            })
        {
            return Err("Invalid website image asset manifest".into());
        }
        if serde_json::to_vec(self)?.len() > MAX_BYTES {
            return Err("Website package exceeds the 5 MB pilot limit".into());
        }
        Ok(())
    }
    pub fn id(&self) -> AtomicResult<String> {
        self.validate()?;
        Ok(blake3::hash(&serde_json::to_vec(&self.manifest())?)
            .to_hex()
            .to_string())
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WebsiteManifest {
    pub version: u32,
    pub files: BTreeMap<String, String>,
    pub assets: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
}
impl WebsitePackage {
    pub fn manifest(&self) -> WebsiteManifest {
        WebsiteManifest {
            version: 2,
            files: self
                .files
                .iter()
                .map(|(path, bytes)| {
                    (
                        path.clone(),
                        blake3::hash(bytes.as_bytes()).to_hex().to_string(),
                    )
                })
                .collect(),
            assets: self.assets.clone(),
            metadata: self.metadata.clone(),
        }
    }
}

pub fn valid_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 240
        && path.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && part
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"-_.".contains(&c))
        })
        && [".html", ".css", ".js"]
            .iter()
            .any(|ext| path.ends_with(ext))
}
pub fn valid_asset(path: &str) -> bool {
    let Some(name) = path.strip_prefix("assets/") else {
        return false;
    };
    let Some((hash, ext)) = name.split_once('.') else {
        return false;
    };
    hash.len() == 64
        && hash
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        && matches!(ext, "png" | "jpeg" | "webp" | "gif")
}
pub fn project_id(subject: &str) -> String {
    // 160 bits fits in a DNS label. The bound full subject is checked on writes.
    blake3::hash(subject.as_bytes()).to_hex()[..40].to_string()
}
/// Readable part of a website's public host name: lowercase ASCII letters, digits and
/// single hyphens, at most 40 characters.
pub fn address_slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars().flat_map(char::to_lowercase) {
        // A combining accent belongs to the letter before it.
        if ('\u{300}'..='\u{36f}').contains(&c) {
            continue;
        }
        let part = match c {
            'a'..='z' | '0'..='9' => {
                out.push(c);
                continue;
            }
            'à'..='å' => "a",
            'ç' => "c",
            'è'..='ë' => "e",
            'ì'..='ï' => "i",
            'ñ' => "n",
            'ò'..='ö' | 'ø' => "o",
            'ù'..='ü' => "u",
            'ý' | 'ÿ' => "y",
            'æ' => "ae",
            'œ' => "oe",
            'ß' => "ss",
            _ if out.is_empty() || out.ends_with('-') => "",
            _ => "-",
        };
        out.push_str(part);
    }
    out.truncate(40);
    match out.trim_end_matches('-') {
        "" => "site".into(),
        slug => slug.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn address_slugs_are_dns_safe() {
        for (name, slug) in [
            ("Bakery", "bakery"),
            ("  Café -- Zoë & Co. ", "cafe-zoe-co"),
            ("Cafe\u{301}", "cafe"),
            ("Straße 12", "strasse-12"),
            ("", "site"),
            ("日本語", "site"),
        ] {
            assert_eq!(address_slug(name), slug, "{name}");
        }
        assert_eq!(address_slug(&"a".repeat(90)).len(), 40);
        // Cutting at 40 characters does not leave a hyphen at the end.
        assert_eq!(
            address_slug(&format!("{} b", "a".repeat(39))),
            "a".repeat(39)
        );
    }
    #[test]
    fn packages_are_bounded_and_content_addressed() {
        let mut p = WebsitePackage {
            version: 1,
            assets: BTreeMap::new(),
            metadata: None,
            files: BTreeMap::from([("index.html".into(), "Hello".into())]),
        };
        let id = p.id().unwrap();
        p.files.insert("index.html".into(), "Changed".into());
        assert_ne!(id, p.id().unwrap());
        for path in [
            "../index.html",
            "/index.html",
            "a//index.html",
            "a/../../x.js",
            "a\\x.js",
            "%2e.js",
            ".env",
            "x.svg",
        ] {
            assert!(!valid_path(path), "{path}");
        }
        p.files.insert("index.html".into(), "x".repeat(MAX_BYTES));
        assert!(p.validate().is_err());
    }
}
