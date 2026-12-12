//! Verified Property identities received with replicated data. This cache is
//! intentionally separate from Resources: a peer authorized to write a drive
//! cannot install a resource (including its permissions) in another drive.

use std::collections::{BTreeMap, BTreeSet};

use crate::{
    db::trees::Tree,
    errors::AtomicResult,
    identifiers,
    property_identity::{self, used_property_ids},
    schema::Property,
    sync::protocol::{PropertySchema, SyncProperty},
    Db, Resource,
};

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

/// Only immutable hash inputs travel. Ordinary Resources, including Classes,
/// retain their normal drive membership and access rules.
impl Db {
    /// Build one schema for a drive inventory. Resolve each distinct field
    /// once, even when it occurs on every row in the drive.
    pub fn property_schema<'a>(
        &self,
        subjects: impl IntoIterator<Item = &'a str>,
    ) -> AtomicResult<PropertySchema> {
        let mut fields = BTreeSet::new();
        for subject in subjects {
            let Ok(props) = self.get_propvals(subject) else {
                continue;
            };
            fields.extend(used_property_ids(props.keys().map(String::as_str)));
            // A Class can declare a column before any row has a value for it.
            for key in [crate::urls::REQUIRES, crate::urls::RECOMMENDS] {
                if let Some(value) = props.get(key) {
                    if let Ok(ids) = value.to_subjects(None) {
                        fields.extend(used_property_ids(ids.iter().map(String::as_str)));
                    }
                }
            }
        }
        let mut schema = BTreeMap::new();
        for id in fields {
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

    /// The sender's claimed ID must match the v1 hash. Metadata is never
    /// installed as an editable Resource, even for an authenticated sender.
    pub fn cache_property_schema(&self, schema: &PropertySchema) -> AtomicResult<()> {
        for (id, definition) in schema {
            if definition.id().as_ref().ok() != Some(id) {
                continue;
            }
            let key = format!("sync-property-v1/{id}");
            self.kv.insert(
                Tree::PluginMeta,
                key.as_bytes(),
                &serde_json::to_vec(definition)?,
            )?;
        }
        Ok(())
    }

    /// Never consulted by resource existence, permissions, or commit handling.
    pub fn cached_property_identity(&self, subject: &str) -> AtomicResult<Option<SyncProperty>> {
        if !property_identity::is_property_id(subject) {
            return Ok(None);
        }
        let subject = identifiers::canonicalize_scheme(subject);
        let key = format!("sync-property-v1/{subject}");
        let Some(bytes) = self.kv.get(Tree::PluginMeta, key.as_bytes())? else {
            return Ok(None);
        };
        let definition: SyncProperty = serde_json::from_slice(&bytes)?;
        Ok((definition.id()? == subject).then_some(definition))
    }
}
