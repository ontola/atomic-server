//! Verified Property identities received with replicated data. This cache is
//! intentionally separate from Resources: a peer authorized to write a drive
//! cannot install a resource (including its permissions) in another drive.

use std::collections::HashSet;

use crate::{
    db::trees::Tree, errors::AtomicResult, identifiers, property_identity, schema::Property,
    sync::protocol::SyncProperty, Db, Resource,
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

impl Db {
    /// Hash inputs only. The caller collects `used` from the property keys of
    /// accepted rows after drive admission; subjects supplied by the peer
    /// are never sufficient evidence that the definition is needed.
    pub fn cache_used_property_identities(
        &self,
        used: &HashSet<String>,
        identities: &[SyncProperty],
    ) -> AtomicResult<()> {
        for identity in identities {
            let Ok(id) = identity.id() else { continue };
            if used.contains(&id) {
                let key = format!("sync-property-v1/{id}");
                self.kv.insert(
                    Tree::PluginMeta,
                    key.as_bytes(),
                    &serde_json::to_vec(identity)?,
                )?;
            }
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

impl Db {
    /// Browser WebSocket pulls persist their accepted resource rows through the
    /// worker before submitting this optional identity section. Re-read only
    /// those rows: a peer-supplied subject or identity alone is insufficient.
    pub fn cache_stored_sync_properties(
        &self,
        drive: &str,
        subjects: &[String],
        identities: &[SyncProperty],
    ) -> AtomicResult<()> {
        let mut used = HashSet::new();
        for subject in subjects {
            let Ok(row) = self.get_resource_shallow(&crate::Subject::from(subject.as_str())) else {
                continue;
            };
            if crate::sync::engine::held_in_another_drive(self, subject, drive) {
                continue;
            }
            used.extend(
                row.get_propvals()
                    .keys()
                    .filter(|key| property_identity::is_property_id(key))
                    .map(|key| identifiers::canonicalize_scheme(key)),
            );
        }
        self.cache_used_property_identities(&used, identities)
    }
}
