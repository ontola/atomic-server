//! External Property identities in encrypted drive backups.
//!
//! Every holder of a drive's key can open the same pack. An identity from
//! another drive can travel only if every data-drive reader may learn it.

use super::dek::{DriveVaultKey, Purpose};
use crate::{
    agents::ForAgent,
    db::trees::Tree,
    errors::{AtomicErrorType, AtomicResult},
    hierarchy::check_read,
    identifiers::canonicalize_scheme,
    property_identity::is_property_id,
    sync::protocol::SyncProperty,
    urls, Db, Resource, Subject,
};
use std::collections::{BTreeSet, HashMap, HashSet};

/// A replica may only have a cached preimage, with no authoritative external
/// resource on which to recheck permissions. Such an identity may be reused
/// for another checkpoint sealed for the very same vault key and pseudonym
/// that already carried it. An unrelated sync cache entry is insufficient.
pub(super) fn receipt_prefix(key: &DriveVaultKey, pseudonym: &str) -> String {
    let domain = blake3::keyed_hash(&key.subkey(Purpose::Index), pseudonym.as_bytes());
    format!("vault-property-v1/{}/", domain.to_hex())
}

pub(super) struct ExportProperties {
    receipt: String,
    readers: Option<Vec<ForAgent>>,
    definitions: HashMap<String, Option<SyncProperty>>,
}

impl ExportProperties {
    pub fn new(store: &Db, drive: &Subject, key: &DriveVaultKey, pseudonym: &str) -> Self {
        Self {
            receipt: receipt_prefix(key, pseudonym),
            readers: store
                .get_resource_shallow(drive)
                .ok()
                .and_then(|root| readers(&root)),
            definitions: HashMap::new(),
        }
    }

    pub async fn for_entry(
        &mut self,
        store: &Db,
        subject: &str,
        members: &HashSet<String>,
    ) -> AtomicResult<Vec<SyncProperty>> {
        let props = store.get_propvals(subject)?;
        let keys: BTreeSet<_> = props
            .keys()
            .filter(|p| is_property_id(p))
            .map(|p| canonicalize_scheme(p))
            .collect();
        let mut result = Vec::new();
        for field in keys {
            if members.contains(&field) {
                continue;
            }
            if !self.definitions.contains_key(&field) {
                let definition = match store.get_resource_shallow(&field.as_str().into()) {
                    Ok(resource) if self.can_export(store, &resource).await => {
                        SyncProperty::from_definition(&resource)
                            .ok()
                            .filter(|p| p.id().ok().as_ref() == Some(&field))
                    }
                    Ok(_) => None,
                    Err(e) if e.error_type == AtomicErrorType::NotFoundError => {
                        let receipt = format!("{}{field}", self.receipt);
                        if store
                            .kv
                            .get(Tree::PluginMeta, receipt.as_bytes())?
                            .is_some()
                        {
                            store.cached_property_identity(&field)?
                        } else {
                            None
                        }
                    }
                    Err(e) => return Err(e),
                };
                self.definitions.insert(field.clone(), definition);
            }
            if let Some(definition) = &self.definitions[&field] {
                result.push(definition.clone());
            }
        }
        Ok(result)
    }

    async fn can_export(&self, store: &Db, resource: &Resource) -> bool {
        if check_read(store, resource, &ForAgent::Public).await.is_ok() {
            return true;
        }
        let Some(readers) = &self.readers else {
            return false;
        };
        for reader in readers {
            if check_read(store, resource, reader).await.is_err() {
                return false;
            }
        }
        true
    }
}

/// For a plain drive root the effective audience is its read/write grants.
/// Fall back to publicly readable schema for inherited or unrecognised grants.
fn readers(root: &Resource) -> Option<Vec<ForAgent>> {
    if root.get(urls::PARENT).is_ok()
        || root.get(urls::SUBJECT).is_ok()
        || root
            .get(urls::DRIVE_PROP)
            .is_ok_and(|v| Subject::from(v.to_string()) != *root.get_subject())
    {
        return None;
    }
    let mut agents = BTreeSet::new();
    for key in [urls::READ, urls::WRITE] {
        if let Ok(value) = root.get(key) {
            for id in value.to_subjects(None).ok()? {
                if !Subject::from_raw(&id, None).is_agent_did() {
                    return None;
                }
                agents.insert(id);
            }
        }
    }
    (!agents.is_empty()).then(|| {
        agents
            .into_iter()
            .map(|id| ForAgent::AgentSubject(id.into()))
            .collect()
    })
}

pub(super) fn restore(
    store: &Db,
    resource: &Resource,
    definitions: &[SyncProperty],
    receipt: &str,
) -> AtomicResult<()> {
    if definitions.is_empty() {
        return Ok(());
    }
    let used: HashSet<_> = resource
        .get_propvals()
        .keys()
        .filter(|k| is_property_id(k))
        .map(|k| canonicalize_scheme(k))
        .collect();
    store.cache_used_property_identities(&used, definitions)?;
    for definition in definitions {
        if let Ok(id) = definition.id() {
            if used.contains(&id) {
                store
                    .kv
                    .insert(Tree::PluginMeta, format!("{receipt}{id}").as_bytes(), &[1])?;
            }
        }
    }
    Ok(())
}
