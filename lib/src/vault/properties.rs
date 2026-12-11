//! External Property identities in encrypted drive backups.
//!
//! Every holder of a drive's key can open the same pack. An identity from
//! another drive can travel only if every data-drive reader may learn it.

use super::dek::{DriveVaultKey, Purpose};
use crate::{
    agents::ForAgent,
    db::trees::Tree,
    errors::{AtomicErrorType, AtomicResult},
    hierarchy::{check_read, drive_readers},
    property_identity::used_property_ids,
    sync::protocol::SyncProperty,
    Db, Resource, Subject,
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
                .and_then(|root| drive_readers(&root)),
            definitions: HashMap::new(),
        }
    }

    pub async fn for_entry(
        &mut self,
        store: &Db,
        fields: BTreeSet<String>,
        members: &HashSet<String>,
    ) -> AtomicResult<Vec<SyncProperty>> {
        let readers = self.readers.as_deref();
        let prefix = &self.receipt;
        SyncProperty::used_property_identities(
            fields,
            members,
            &mut self.definitions,
            |field| async move {
                match store.get_resource_shallow(&field.as_str().into()) {
                    Ok(resource) if can_export(store, &resource, readers).await => {
                        Ok(SyncProperty::from_definition(&resource).ok())
                    }
                    Ok(_) => Ok(None),
                    Err(err) if err.error_type == AtomicErrorType::NotFoundError => {
                        let receipt = format!("{prefix}{field}");
                        if store
                            .kv
                            .get(Tree::PluginMeta, receipt.as_bytes())?
                            .is_some()
                        {
                            store.cached_property_identity(&field)
                        } else {
                            Ok(None)
                        }
                    }
                    Err(err) => Err(err),
                }
            },
        )
        .await
    }
}

async fn can_export(store: &Db, resource: &Resource, readers: Option<&[ForAgent]>) -> bool {
    if check_read(store, resource, &ForAgent::Public).await.is_ok() {
        return true;
    }
    let Some(readers) = readers else {
        return false;
    };
    for reader in readers {
        if check_read(store, resource, reader).await.is_err() {
            return false;
        }
    }
    true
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
    let used = used_property_ids(resource.get_propvals().keys().map(String::as_str)).collect();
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
