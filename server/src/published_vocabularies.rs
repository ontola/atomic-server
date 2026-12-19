//! Vocabularies whose canonical address is a host this server can be, and
//! which it publishes only when it *is* that host.
//!
//! The syncables terms (`https://atomicdata.dev/syncables/v1/...`, one Ontology,
//! Class and its `atomic:prop:` Properties per synced API resource) are
//! generated in ontola/atomic-plugins (`ontology/syncables/v1`). The node that
//! owns their address publishes them by importing them, as
//! `docs/src/schema/classes.md` describes for any ontology bundle; every other
//! node keeps them [`atomic_lib::Subject::External`] and fetches a term from
//! that address when it needs it, like any other foreign resource.
//!
//! So they are not `lib/defaults`: those are seeded into every store, the WASM
//! build and the browser bundle, while these ~1,150 resources only need to live
//! on `atomicdata.dev`. Here they are embedded in the server binary alone and
//! imported ([`SaveOpts::Merge`]: missing terms added, schema updated, like
//! the defaults) at startup when
//! the store's own origin is the vocabulary's host.
//!
//! Publishing means anyone may read them: the generated terms carry no `read`
//! right and no public parent, so the host grants `read` to the public agent
//! on every resource that names no `read` of its own, as
//! `lib/defaults/vocabularies.json` does for `task/v1` and its siblings.
//!
//! `vocabularies/syncables-v1.json` is generated, never edited by hand:
//! `node scripts/refresh-syncables-vocabulary.mjs <atomic-plugins checkout>`
//! rewrites it and `syncables-v1.pin` (the source commit).

use atomic_lib::{
    errors::AtomicResult,
    parse::{ParseOpts, SaveOpts},
    urls, Storelike,
};

/// A vocabulary this server publishes when its origin is `host`.
pub struct PublishedVocabulary {
    /// Authority (host, and port if any) of every subject in `json_ad`.
    pub host: &'static str,
    /// Namespace prefix, for logs and tests.
    pub namespace: &'static str,
    /// A JSON-AD array.
    pub json_ad: &'static str,
}

pub const SYNCABLES_V1: PublishedVocabulary = PublishedVocabulary {
    host: "atomicdata.dev",
    namespace: "https://atomicdata.dev/syncables/v1/",
    json_ad: include_str!("../vocabularies/syncables-v1.json"),
};

pub const PUBLISHED_VOCABULARIES: &[PublishedVocabulary] = &[SYNCABLES_V1];

/// Whether a store whose base domain is `base_domain` is `host` itself.
/// Exact: a subdomain such as `staging.atomicdata.dev` is another node, and
/// fetches the terms from their address like every other node.
pub fn is_host(base_domain: Option<&str>, host: &str) -> bool {
    base_domain.is_some_and(|base| {
        base.trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_end_matches('/')
            == host
    })
}

/// Imports every [`PUBLISHED_VOCABULARIES`] entry this store is the host of.
/// A no-op on every other node. Add-only, so a restart writes nothing.
pub async fn publish_own(store: &impl Storelike) -> AtomicResult<()> {
    let base_domain = store.get_base_domain();
    for vocabulary in PUBLISHED_VOCABULARIES {
        if !is_host(base_domain.as_deref(), vocabulary.host) {
            continue;
        }
        let opts = ParseOpts {
            save: SaveOpts::Merge,
            ..ParseOpts::default()
        };
        let json_ad = publicly_readable(vocabulary.json_ad)?;
        let count = store.import(&json_ad, &opts).await.map_err(|e| {
            format!(
                "Failed to publish the vocabulary at {}: {e}",
                vocabulary.namespace
            )
        })?;
        tracing::info!(
            "Published {count} resources of {} on this host",
            vocabulary.namespace
        );
    }
    Ok(())
}

/// `json_ad` with `read: [publicAgent]` on every resource that has no `read`.
fn publicly_readable(json_ad: &str) -> AtomicResult<String> {
    let mut resources: Vec<serde_json::Map<String, serde_json::Value>> =
        serde_json::from_str(json_ad).map_err(|e| format!("Invalid JSON-AD array: {e}"))?;
    for resource in &mut resources {
        resource
            .entry(urls::READ)
            .or_insert_with(|| serde_json::json!([urls::PUBLIC_AGENT]));
    }
    Ok(serde_json::to_string(&resources).map_err(|e| e.to_string())?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_host_publishes() {
        assert!(is_host(Some("https://atomicdata.dev"), "atomicdata.dev"));
        assert!(is_host(Some("http://atomicdata.dev/"), "atomicdata.dev"));
        assert!(!is_host(
            Some("https://staging.atomicdata.dev"),
            "atomicdata.dev"
        ));
        assert!(!is_host(Some("http://localhost:9883"), "atomicdata.dev"));
        assert!(!is_host(None, "atomicdata.dev"));
    }

    #[test]
    fn every_subject_is_in_its_namespace_or_a_property_hash() {
        for vocabulary in PUBLISHED_VOCABULARIES {
            let resources: Vec<serde_json::Value> =
                serde_json::from_str(vocabulary.json_ad).expect("generated JSON-AD parses");
            assert!(!resources.is_empty());
            for resource in resources {
                let id = resource["@id"].as_str().expect("every resource has an @id");
                assert!(
                    id.starts_with(vocabulary.namespace) || id.starts_with("atomic:prop:"),
                    "{id} is outside {}",
                    vocabulary.namespace
                );
            }
        }
    }
}
