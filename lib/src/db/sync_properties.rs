//! Verified Property identities received with replicated data. This cache is
//! intentionally separate from Resources: a peer authorized to write a drive
//! cannot install a resource (including its permissions) in another drive.

use std::collections::{BTreeSet, HashMap, HashSet};

use crate::{
    db::trees::Tree,
    errors::AtomicResult,
    identifiers,
    property_identity::{self, used_property_ids},
    schema::Property,
    sync::protocol::SyncProperty,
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

    /// Collect the external Property identities needed by one outgoing row.
    /// The caller resolves a field for this transfer's audience. The shared
    /// cache includes denied fields so each definition is checked once.
    pub(crate) async fn used_property_identities<F, Fut>(
        fields: BTreeSet<String>,
        members: &HashSet<String>,
        definitions: &mut HashMap<String, Option<SyncProperty>>,
        mut resolve: F,
    ) -> AtomicResult<Vec<SyncProperty>>
    where
        F: FnMut(String) -> Fut,
        Fut: std::future::Future<Output = AtomicResult<Option<SyncProperty>>>,
    {
        let mut used = Vec::new();
        for field in fields {
            if members.contains(&field) {
                continue;
            }
            let identity = match definitions.entry(field.clone()) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    let identity = resolve(field.clone())
                        .await?
                        .filter(|identity| identity.id().ok().as_ref() == Some(&field));
                    entry.insert(identity)
                }
            };
            if let Some(identity) = identity {
                used.push(identity.clone());
            }
        }
        Ok(used)
    }
}

impl Db {
    /// Resolve hash inputs against the authoritative Property and its current ACL.
    /// Obtain the fields from the row selected for that recipient.
    pub async fn readable_property_identities(
        &self,
        fields: impl IntoIterator<Item = String>,
        agent: &crate::agents::ForAgent,
    ) -> Vec<SyncProperty> {
        self.readable_property_identities_cached(
            fields.into_iter().collect(),
            &HashSet::new(),
            agent,
            &mut HashMap::new(),
        )
        .await
    }

    /// The batch encoder reuses one lookup cache per recipient and transfer.
    pub(crate) async fn readable_property_identities_cached(
        &self,
        fields: BTreeSet<String>,
        members: &HashSet<String>,
        agent: &crate::agents::ForAgent,
        definitions: &mut HashMap<String, Option<SyncProperty>>,
    ) -> Vec<SyncProperty> {
        SyncProperty::used_property_identities(fields, members, definitions, |field| async move {
            let Ok(resource) = self.get_resource_shallow(&field.as_str().into()) else {
                return Ok(None);
            };
            if crate::hierarchy::check_read(self, &resource, agent)
                .await
                .is_err()
            {
                return Ok(None);
            }
            Ok(SyncProperty::from_definition(&resource).ok())
        })
        .await
        .unwrap_or_default()
    }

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
            used.extend(used_property_ids(
                row.get_propvals().keys().map(String::as_str),
            ));
        }
        self.cache_used_property_identities(&used, identities)
    }
}
