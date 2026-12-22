//! The schema a drive needs, kept per drive, and verified Property identities
//! received from peers.
//!
//! A hashed Property ID (`atomic:prop:`) proves its own hash inputs, so the
//! inputs are public: no rights check decides who may learn them, and a
//! received identity is admitted on its hash alone. The cache of received
//! identities is separate from Resources: it never installs an editable
//! Resource or a permission.

use std::collections::{BTreeMap, BTreeSet};

use crate::{
    db::trees::{Method, Operation, Transaction, Tree},
    errors::AtomicResult,
    identifiers,
    property_identity::{self, used_property_ids},
    resources::PropVals,
    schema::Property,
    sync::protocol::{PropertySchema, SyncProperty},
    Db, Resource, Storelike, Subject,
};

/// `PluginMeta` key prefix of the per-drive set of used Property IDs:
/// `drive-schema-v1/{drive} 0x00 {property id}`. The entry with an empty
/// property ID marks a drive whose existing rows have been scanned once.
const DRIVE_SCHEMA_PREFIX: &str = "drive-schema-v1/";
/// `PluginMeta` key prefix of a received, verified Property identity.
const CACHE_PREFIX: &str = "sync-property-v1/";
/// `PluginMeta` key of the number of cached identities.
const CACHE_COUNT_KEY: &[u8] = b"sync-property-v1-count";
/// Most received identities one node keeps. Any signed-in peer can send
/// valid identities for Properties nobody uses, so the cache is bounded.
pub const MAX_CACHED_PROPERTIES: u64 = 100_000;

impl SyncProperty {
    pub fn from_definition(resource: &Resource) -> AtomicResult<Self> {
        Ok(Self {
            ontology: identifiers::canonicalize_scheme(
                &resource.get(crate::urls::PARENT)?.to_string(),
            ),
            shortname: resource.get(crate::urls::SHORTNAME)?.to_string(),
            datatype: resource.get(crate::urls::DATATYPE_PROP)?.to_string(),
        })
    }

    pub fn id(&self) -> AtomicResult<String> {
        property_identity::property_id(&self.ontology, &self.shortname, &self.datatype)
    }

    pub(crate) fn into_property(self, subject: String) -> AtomicResult<Property> {
        Ok(Property {
            subject,
            shortname: self.shortname,
            data_type: self.datatype.parse()?,
            description: String::new(),
            class_type: None,
            allows_only: None,
        })
    }
}

/// The canonical spelling a drive is keyed under.
fn drive_key(drive: &str) -> String {
    identifiers::canonicalize_scheme(&Subject::from(drive).pure_id())
}

fn drive_schema_key(drive: &str, id: &str) -> Vec<u8> {
    let mut key = format!("{DRIVE_SCHEMA_PREFIX}{drive}").into_bytes();
    key.push(0);
    key.extend_from_slice(id.as_bytes());
    key
}

/// The hashed Property IDs a row uses: its fields, and the fields a Class
/// requires or recommends (a Class can declare a column before any row has
/// a value for it).
fn row_property_ids(props: &PropVals) -> BTreeSet<String> {
    let mut ids: BTreeSet<String> = used_property_ids(props.keys().map(String::as_str)).collect();
    for key in [crate::urls::REQUIRES, crate::urls::RECOMMENDS] {
        if let Some(value) = props.get(key) {
            if let Ok(subjects) = value.to_subjects(None) {
                ids.extend(used_property_ids(subjects.iter().map(String::as_str)));
            }
        }
    }
    ids
}

impl Db {
    /// Add the hashed Properties a row uses to its drive's set, in the same
    /// transaction as the row. Only adds: a superset is harmless, since the
    /// identities are public.
    pub(crate) fn note_drive_schema_tx(
        &self,
        resource: &Resource,
        propvals: &PropVals,
        transaction: &mut Transaction,
    ) -> AtomicResult<()> {
        let ids = row_property_ids(propvals);
        if ids.is_empty() {
            return Ok(());
        }
        let Some(drive) = resource.get_drive() else {
            return Ok(());
        };
        let drive = drive_key(drive.as_str());
        for id in ids {
            let key = drive_schema_key(&drive, &id);
            if !self.kv.contains_key(Tree::PluginMeta, &key)? {
                transaction.push(Operation {
                    tree: Tree::PluginMeta,
                    method: Method::Insert,
                    key,
                    val: Some(Vec::new()),
                });
            }
        }
        Ok(())
    }

    /// The hashed Property IDs `drive` uses. The first call for a drive
    /// scans its existing rows once; commits keep the set current after that.
    pub async fn drive_property_ids(&self, drive: &str) -> AtomicResult<BTreeSet<String>> {
        let drive = drive_key(drive);
        let marker = drive_schema_key(&drive, "");
        if !self.kv.contains_key(Tree::PluginMeta, &marker)? {
            let subject = Subject::from_raw(&drive, self.get_base_domain().as_deref());
            for row in crate::sync::engine::collect_drive_subjects(self, &subject).await {
                let Ok(props) = self.get_propvals(&row) else {
                    continue;
                };
                for id in row_property_ids(&props) {
                    self.kv
                        .insert(Tree::PluginMeta, &drive_schema_key(&drive, &id), &[])?;
                }
            }
            self.kv.insert(Tree::PluginMeta, &marker, &[])?;
        }
        let mut ids = BTreeSet::new();
        for entry in self.kv.scan_prefix(Tree::PluginMeta, &marker) {
            let (key, _) = entry?;
            if let Ok(id) = std::str::from_utf8(&key[marker.len()..]) {
                if !id.is_empty() {
                    ids.insert(id.to_owned());
                }
            }
        }
        Ok(ids)
    }

    /// The schema block of `drive`: the hash inputs of every hashed Property
    /// it uses, from the local definition or the verified cache. The same
    /// block goes over every transport and into every Vault segment.
    pub async fn drive_schema(&self, drive: &str) -> AtomicResult<PropertySchema> {
        let mut schema = BTreeMap::new();
        for id in self.drive_property_ids(drive).await? {
            let local = self
                .get_resource_shallow(&id.as_str().into())
                .ok()
                .and_then(|r| SyncProperty::from_definition(&r).ok())
                .filter(|definition| definition.id().as_ref().ok() == Some(&id));
            let definition = match local {
                Some(definition) => Some(definition),
                None => self.cached_property_identity(&id)?,
            };
            if let Some(definition) = definition {
                schema.insert(id, definition);
            }
        }
        Ok(schema)
    }

    /// Cache every identity whose claimed ID matches its v1 hash; skip the
    /// rest. The hash check is the whole admission rule. Returns how many
    /// new identities were cached.
    pub fn cache_property_schema(&self, schema: &PropertySchema) -> AtomicResult<usize> {
        let mut count = self
            .kv
            .get(Tree::PluginMeta, CACHE_COUNT_KEY)?
            .and_then(|bytes| bytes.try_into().ok().map(u64::from_be_bytes))
            .unwrap_or(0);
        let mut added = 0;
        for (id, definition) in schema {
            if definition.id().as_ref().ok() != Some(id) {
                continue;
            }
            let key = format!("{CACHE_PREFIX}{id}");
            if self.kv.contains_key(Tree::PluginMeta, key.as_bytes())? {
                continue;
            }
            if count >= MAX_CACHED_PROPERTIES {
                tracing::warn!(
                    "Property identity cache is full ({MAX_CACHED_PROPERTIES}); not caching {id}"
                );
                break;
            }
            self.kv.insert(
                Tree::PluginMeta,
                key.as_bytes(),
                &serde_json::to_vec(definition)?,
            )?;
            count += 1;
            added += 1;
        }
        if added > 0 {
            self.kv
                .insert(Tree::PluginMeta, CACHE_COUNT_KEY, &count.to_be_bytes())?;
        }
        Ok(added)
    }

    /// Never consulted by resource existence, permissions, or commit handling.
    pub fn cached_property_identity(&self, subject: &str) -> AtomicResult<Option<SyncProperty>> {
        if !property_identity::is_property_id(subject) {
            return Ok(None);
        }
        let subject = identifiers::canonicalize_scheme(subject);
        let key = format!("{CACHE_PREFIX}{subject}");
        let Some(bytes) = self.kv.get(Tree::PluginMeta, key.as_bytes())? else {
            return Ok(None);
        };
        let definition: SyncProperty = serde_json::from_slice(&bytes)?;
        Ok((definition.id()? == subject).then_some(definition))
    }
}
