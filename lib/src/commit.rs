//! Describe changes / mutations to data

use crate::{
    agent_log::{agent_id, KeyAge},
    agents::{decode_base64, encode_base64},
    datatype::DataType,
    errors::{AtomicError, AtomicResult},
    hierarchy::{drive_of_parent, ParentDrive},
    urls,
    values::SubResource,
    Atom, Resource, Storelike, Subject, Value,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use urls::SIGNER;
/// The `resource_new`, `resource_old` and `commit_resource` fields are only created if the Commit is persisted.
/// When the Db is only notifying other of changes (e.g. if a new Message was added to a ChatRoom), these fields are not created.
/// When deleting a resource, the `resource_new` field is None.
#[derive(Clone, Debug)]
pub struct CommitResponse {
    pub commit: Commit,
    pub commit_resource: Resource,
    pub resource_new: Option<Resource>,
    pub resource_old: Option<Resource>,
    pub add_atoms: Vec<Atom>,
    pub remove_atoms: Vec<Atom>,
    /// The property URLs that were changed by this commit's Loro update.
    pub changed_props: HashSet<String>,
    /// Optional transport/source identity for echo suppression.
    pub source_id: Option<String>,
    /// Every op the stored doc gained while applying this commit: the
    /// author's own ops plus what the server wrote on top (`createdAt` at
    /// genesis, a derived `drive`; older servers also stamped `lastCommit`).
    /// This, not `commit.loro_update`, is
    /// what live subscribers must receive — see [`Self::fanout_delta`].
    pub broadcast_update: Option<Vec<u8>>,
    /// The doc's version before this commit was applied, so the drive event
    /// can say what the commit changed (`DriveEvent::versions`).
    pub vv_before: Option<loro::VersionVector>,
}

impl CommitResponse {
    /// A copy whose resources are [`Resource::clone_shallow`] copies, for a
    /// listener that reads what a commit did (the server's fan-out).
    pub fn clone_shallow(&self) -> Self {
        CommitResponse {
            commit: self.commit.clone(),
            commit_resource: self.commit_resource.clone_shallow(),
            resource_new: self.resource_new.as_ref().map(Resource::clone_shallow),
            resource_old: self.resource_old.as_ref().map(Resource::clone_shallow),
            add_atoms: self.add_atoms.clone(),
            remove_atoms: self.remove_atoms.clone(),
            changed_props: self.changed_props.clone(),
            source_id: self.source_id.clone(),
            broadcast_update: self.broadcast_update.clone(),
            vv_before: self.vv_before.clone(),
        }
    }

    /// The delta to push to live subscribers.
    ///
    /// The server may write ops of its own after importing the author's
    /// update (`createdAt` at genesis, a derived `drive`; `lastCommit` is no
    /// longer one, it is derived). Those are Loro ops under the server's own
    /// peer, and the next edit by anyone who loaded a snapshot depends on
    /// them. A subscriber that only ever received `commit.loro_update` lacks
    /// them, parks that edit as pending, and every later delta parks behind
    /// it: the document quietly stops being live. Falls back to the commit's
    /// own bytes when the apply did not go through a Loro doc.
    pub fn fanout_delta(&self) -> Option<&[u8]> {
        self.broadcast_update
            .as_deref()
            .or(self.commit.loro_update.as_deref())
    }

    /// The authorization relevance of this commit — which authority-defining
    /// facts it establishes or mutates. See [`crate::hierarchy::AuthImpact`].
    /// Whether this commit brought its resource into being.
    pub fn creates_resource(&self) -> bool {
        self.commit.is_genesis == Some(true)
            || (self.resource_old.is_none() && self.resource_new.is_some())
    }

    pub fn auth_impact(&self) -> crate::hierarchy::AuthImpact {
        // A creation is genesis whether or not the client flagged it: Rust
        // `save_locally`, agent first-commits and HTTP-subject creations
        // arrive with `is_genesis: None`, and the commit that brought a
        // resource into being is retained like an explicit genesis.
        let created = self.resource_old.is_none() && self.resource_new.is_some();
        crate::hierarchy::classify_auth_impact(
            &self.changed_props,
            self.commit.is_genesis == Some(true) || created,
            self.commit.destroy.unwrap_or(false),
        )
    }
}

pub struct CommitApplied {
    /// The resource before the Commit was applied
    pub resource_old: Resource,
    /// The modified resources where the commit has been applied to
    pub resource_new: Resource,
    /// The atoms that should be added to the store (for updating indexes)
    pub add_atoms: Vec<Atom>,
    /// The atoms that should be removed from the store (for updating indexes)
    pub remove_atoms: Vec<Atom>,
    /// The property URLs that were changed by this commit's Loro update.
    pub changed_props: HashSet<String>,
    /// True when importing the commit's `loroUpdate` actually advanced the
    /// doc's oplog — i.e. the ops were new. False means every op was already
    /// present (an idempotent replay), so producing no state change is
    /// expected and correct, not a silent LWW loss.
    pub imported_new_ops: bool,
    /// The doc's version before the commit's `loroUpdate` was imported, so
    /// the caller can export everything the apply added — including what
    /// the server writes afterwards — as one delta for live subscribers.
    pub vv_before: Option<loro::VersionVector>,
    /// True when the commit's `loroUpdate` carried ops whose causal
    /// dependencies are missing from the stored doc. Loro parks those ops
    /// as *pending*: they don't advance the version vector and contribute
    /// nothing to state, so without an explicit check they masquerade as
    /// an idempotent replay while the client's writes silently vanish.
    pub imported_pending_ops: bool,
    /// Raw `properties` keys the update changed (a superset of
    /// `changed_props`: includes values that do not materialize into atoms).
    pub changed_property_keys: Vec<String>,
    /// True when the update changed the `datatypes` map.
    pub datatypes_changed: bool,
    /// Chat log `entries` the update added, changed or removed.
    pub entry_changes: Vec<crate::chat_log::EntryChange>,
}

/// Sets `drive` to the drive of the parent (see [`drive_of_parent`]) at
/// genesis, whenever `parent` changed and whenever a commit touches `drive`
/// itself (the stamp is not the writer's to choose): `drive` is the scope of
/// the query index and of sync, and stands in for a missing parent when rights
/// are checked, so it must follow the resource when it moves to another drive.
/// Any other commit corrects a `drive` that is missing or behind: one removed
/// because an ancestor was unknown, or one left as it was when a folder above
/// it moved.
/// Returns whether it decided the stamp.
///
/// Without a parent on this node it leaves the value as it is and returns
/// `false`. The same goes for a genesis whose parent is here but whose drive
/// cannot be found. For an existing resource below such a parent the stamp is
/// removed: the old value would keep the old drive's rights, and a written one
/// is the writer's own claim. Rights then follow the parent chain.
async fn derive_drive(
    store: &impl Storelike,
    applied: &mut CommitApplied,
    is_new: bool,
) -> AtomicResult<bool> {
    let parent_changed = applied.changed_props.iter().any(|p| p == urls::PARENT);
    let drive_changed = applied.changed_props.iter().any(|p| p == urls::DRIVE_PROP);
    let ordinary = !(is_new || parent_changed || drive_changed);
    let current = applied.resource_new.get_drive();
    if ordinary && current.as_ref() == Some(applied.resource_new.get_subject()) {
        return Ok(false);
    }
    let Ok(parent_val) = applied.resource_new.get(urls::PARENT) else {
        return Ok(false);
    };
    let parent = Subject::from(parent_val.to_string());
    match drive_of_parent(store, &parent, None).await {
        ParentDrive::Found(drive) => {
            let drive = Subject::from(drive);
            if ordinary && current.is_some_and(|c| c.pure_id() == drive.pure_id()) {
                return Ok(true);
            }
            applied
                .resource_new
                .set_unsafe(urls::DRIVE_PROP.into(), Value::AtomicUrl(drive))?;
        }
        ParentDrive::Unknown { .. } if ordinary => return Ok(false),
        ParentDrive::Unknown { last: Some(_) } if !is_new => {
            if applied.resource_new.get(urls::DRIVE_PROP).is_ok() {
                applied.resource_new.remove_propval(urls::DRIVE_PROP)?;
            }
        }
        ParentDrive::Unknown { .. } => return Ok(false),
    }
    // The commit's diff knows only the value the writer gave.
    refile_atoms(
        (!is_new).then_some(&applied.resource_old),
        &applied.resource_new,
        urls::DRIVE_PROP,
        &mut applied.add_atoms,
        &mut applied.remove_atoms,
    );
    Ok(true)
}

#[derive(Clone, Debug)]
/// Describes options for applying a Commit.
/// Skip the checks you don't need to get better performance, or if you want to break the rules a little.
pub struct CommitOpts {
    /// Makes sure all `required` properties are present.
    pub validate_schema: bool,
    /// Checks values against the `constraints` of the resource's classes (and
    /// the shape of a Class's own map). Needs `validate_schema`. Off for peer
    /// transports: a replica must accept what another node already accepted.
    pub validate_constraints: bool,
    /// Checks the public key and the signature of the Commit.
    pub validate_signature: bool,
    /// Checks whether the Commit isn't too old, or has been created in the future.
    pub validate_timestamp: bool,
    /// Checks whether the creator of the Commit has the rights to edit the Resource.
    pub validate_rights: bool,
    /// Detects commits whose Loro update's writes silently lost LWW against
    /// the stored state — i.e. the client's Loro doc wasn't seeded from the
    /// server's current state, so its ops are concurrent with stored ops and
    /// get dropped by Loro's conflict resolution. When this happens, the
    /// commit would "succeed" but the server-visible state wouldn't reflect
    /// the client's intent. With this enabled, we reject such commits so the
    /// client can refetch and retry.
    ///
    /// Turn off for true multi-peer sync (mesh/Iroh) where concurrent writes
    /// are expected and LWW is the correct resolution.
    pub validate_loro_causality: bool,
    /// Updates the indexes in the Store. Is a bit more costly.
    pub update_index: bool,
    /// For who the right checks will be perormed. If empty, the signer of the Commit will be used.
    pub validate_for_agent: Option<String>,
    /// Optional transport/source identity for echo suppression.
    pub source_id: Option<String>,
}

impl CommitOpts {
    pub fn no_validations_no_index() -> Self {
        Self {
            validate_schema: false,
            validate_constraints: false,
            validate_signature: false,
            validate_timestamp: false,
            validate_rights: false,
            validate_loro_causality: false,
            update_index: false,
            validate_for_agent: None,
            source_id: None,
        }
    }
}

/// A Commit is a set of changes to a Resource.
/// Use CommitBuilder if you're programmatically constructing a Delta.
#[derive(Clone, Serialize)]
pub struct Commit {
    /// The subject URL that is to be modified by this Delta
    #[serde(rename = "https://atomicdata.dev/properties/subject")]
    pub subject: Subject,
    /// The date it was created, as a unix timestamp
    #[serde(rename = "https://atomicdata.dev/properties/createdAt")]
    pub created_at: i64,
    /// The URL of the one signing this Commit
    #[serde(rename = "https://atomicdata.dev/properties/signer")]
    pub signer: Subject,
    /// A Loro CRDT binary update for the entire resource document
    #[serde(rename = "https://atomicdata.dev/properties/loroUpdate")]
    pub loro_update: Option<Vec<u8>>,
    /// If set to true, deletes the entire resource
    #[serde(rename = "https://atomicdata.dev/properties/destroy")]
    pub destroy: Option<bool>,
    /// Base64 encoded signature of the JSON serialized Commit
    #[serde(rename = "https://atomicdata.dev/properties/signature")]
    pub signature: Option<String>,
    /// Optional audit pointer at an earlier envelope. Not a causal gate.
    #[serde(rename = "https://atomicdata.dev/properties/previousCommit")]
    pub previous_commit: Option<String>,
    /// Whether this is the first commit for a Resource.
    #[serde(rename = "https://atomicdata.dev/properties/isGenesis")]
    pub is_genesis: Option<bool>,
    /// The URL of the Commit
    pub url: Option<String>,
}

impl std::fmt::Debug for Commit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Commit")
            .field("subject", &self.subject)
            .field("created_at", &self.created_at)
            .field("signer", &self.signer)
            .field(
                "loro_update",
                &self
                    .loro_update
                    .as_ref()
                    .map(|v| format!("<{} bytes>", v.len())),
            )
            .field("destroy", &self.destroy)
            .field("signature", &self.signature)
            .field("previous_commit", &self.previous_commit)
            .field("is_genesis", &self.is_genesis)
            .field("url", &self.url)
            .finish()
    }
}

/// Check a Property ID against the namespace, shortname and datatype in the
/// propvals of the resource it names. All three must be present.
pub(crate) fn verify_property_genesis(
    subject: &str,
    propvals: &crate::resources::PropVals,
) -> AtomicResult<()> {
    let field = |prop: &str, name: &str| -> AtomicResult<String> {
        propvals
            .get(prop)
            .map(|v| v.to_string())
            .ok_or_else(|| format!("Property {subject} has no {name}; its ID is derived from parent, shortname and datatype").into())
    };
    let parent = field(urls::PARENT, "parent")?;
    let shortname = field(urls::SHORTNAME, "shortname")?;
    let datatype = field(urls::DATATYPE_PROP, "datatype")?;
    crate::property_identity::verify_property_id(subject, &parent, &shortname, &datatype)
}

/// True for the content-addressed kinds: Property, Lens and Slot IDs name no
/// signature and carry no genesis certificate.
pub(crate) fn is_content_addressed_id(subject: &str) -> bool {
    crate::identifiers::is_prop_id(subject)
        || crate::identifiers::is_lens_id(subject)
        || crate::identifiers::is_slot_id(subject)
}

/// Check a content-addressed ID (`atomic:prop:`, `atomic:lens:` or
/// `atomic:slot:`) against the fields in the propvals it names.
pub(crate) fn verify_content_addressed_genesis(
    subject: &str,
    propvals: &crate::resources::PropVals,
) -> AtomicResult<()> {
    if crate::identifiers::is_lens_id(subject) {
        crate::lens::verify_lens_genesis(subject, propvals)
    } else if crate::identifiers::is_slot_id(subject) {
        crate::slot::verify_slot_identity(subject, propvals)
    } else {
        verify_property_genesis(subject, propvals)
    }
}

/// Bring the index atoms of `property` in line with what the resource shows:
/// drop the diff's atoms for it and file the change between `old` and `new`.
fn refile_atoms(
    old: Option<&Resource>,
    new: &Resource,
    property: &str,
    add_atoms: &mut Vec<Atom>,
    remove_atoms: &mut Vec<Atom>,
) {
    let is_prop = |atom: &Atom| crate::identifiers::canonicalize_scheme(&atom.property) == property;
    add_atoms.retain(|atom| !is_prop(atom));
    remove_atoms.retain(|atom| !is_prop(atom));
    let before = old.and_then(|r| r.get(property).ok()).cloned();
    let after = new.get(property).ok().cloned();
    let same = match (&before, &after) {
        (None, None) => true,
        (Some(a), Some(b)) => a.datatype() == b.datatype() && a.to_string() == b.to_string(),
        _ => false,
    };
    if same {
        return;
    }
    let atom = |value| Atom::new(new.get_subject().clone(), property.into(), value);
    remove_atoms.extend(before.map(atom));
    add_atoms.extend(after.map(atom));
}

/// Derive lens values into `new` and bring the index atoms in line.
///
/// The doc diff knows only what the doc really holds. For every property a
/// lens touches, the index must instead follow what the resource shows: the
/// real value, or the derived one.
fn reconcile_lens_atoms(
    lenses: &crate::lens::LensIndex,
    old: Option<&Resource>,
    new: &mut Resource,
    add_atoms: &mut Vec<Atom>,
    remove_atoms: &mut Vec<Atom>,
) {
    new.apply_lenses(lenses);
    for prop in lenses.properties() {
        refile_atoms(old, new, prop, add_atoms, remove_atoms);
    }
}

/// A Property's identity is hashed into its ID, so `parent`, `shortname` and
/// `datatype` can never change after creation.
fn check_property_identity_unchanged(old: &Resource, new: &Resource) -> AtomicResult<()> {
    for (prop, name) in [
        (urls::PARENT, "parent"),
        (urls::SHORTNAME, "shortname"),
        (urls::DATATYPE_PROP, "datatype"),
    ] {
        let norm = |r: &Resource| {
            r.get(prop)
                .ok()
                .map(|v| crate::identifiers::canonicalize_scheme(&v.to_string()))
        };
        if norm(old) != norm(new) {
            return Err(format!(
                "Cannot change the {name} of property {}: a property's identity cannot change",
                new.get_subject()
            )
            .into());
        }
    }
    Ok(())
}

/// Who may send a genesis for a slot. `applied` is what it would do here.
///
/// - Append on the origin, always. Not on the slot's parent: it may have moved.
/// - The first one may not hand out rights, unless the signer may write to the
///   origin. (An ordinary child gets a `write` grant for its maker. A slot does
///   not: whoever comes first would own a folder that belongs to everyone.)
/// - A repeat that changes nothing anyone can see (the same start content, and
///   who else made it) needs no more. Anything else is an edit of a slot that
///   exists, so it needs write rights on it where it is now.
async fn check_slot_genesis_rights(
    store: &impl Storelike,
    genesis: &crate::slot::SlotGenesis,
    applied: &CommitApplied,
    is_new: bool,
    for_agent: &crate::agents::ForAgent,
) -> AtomicResult<()> {
    let origin = Subject::from(genesis.origin.clone());
    crate::hierarchy::check_append_on(store, &origin, for_agent).await?;

    if is_new {
        let grants = crate::hierarchy::RIGHTS_PROPERTIES
            .iter()
            .any(|prop| *prop != urls::PARENT && applied.resource_new.get(prop).is_ok());
        if grants {
            let origin = store.get_resource(&origin).await?;
            crate::hierarchy::check_write(store, &origin, for_agent).await?;
        }
        return Ok(());
    }

    let changes_nothing = !applied.imported_new_ops
        || (genesis.only_seed
            && applied.changed_property_keys.is_empty()
            && !applied.datatypes_changed);
    if changes_nothing {
        return Ok(());
    }
    crate::hierarchy::check_write(store, &applied.resource_old, for_agent).await?;
    if applied.changed_props.contains(urls::PARENT) {
        crate::hierarchy::check_append(store, &applied.resource_new, for_agent).await?;
    }
    Ok(())
}

/// Properties that describe a Commit itself. A commit may not set them on the
/// resource it is about.
const COMMIT_ONLY_PROPERTIES: [&str; 3] = [urls::SUBJECT, urls::SIGNER, urls::SIGNATURE];

impl Commit {
    /// Creates a new Commit with a `did:ad` Subject.
    /// The ID of the Subject is the signature of the Commit.
    pub async fn create_did(
        commit_builder: CommitBuilder,
        agent: &crate::agents::Agent,
        store: &impl Storelike,
    ) -> AtomicResult<Commit> {
        Self::create_did_with_cert(commit_builder, agent, store, None).await
    }

    /// The genesis of a slot: its seed and the mark of `agent`, made at `at`.
    pub async fn create_slot(
        seed: &crate::slot::SlotSeed,
        drive: &str,
        agent: &crate::agents::Agent,
        at: i64,
        store: &impl Storelike,
    ) -> AtomicResult<Commit> {
        let doc = seed.build_marked_doc(drive, agent.subject.as_str(), at)?;
        let mut builder = CommitBuilder::new(seed.id()?.into());
        builder.is_genesis = true;
        builder.loro_update = Some(doc.export_all_updates());
        sign_at(builder, agent, at, store, None, None).await
    }

    /// Like [`Self::create_did`], but uses `cert` when given instead of a
    /// random-nonce certificate. The private drive path passes
    /// [`crate::genesis::GenesisCert::for_private_drive`] so every device
    /// mints the same subject.
    pub async fn create_did_with_cert(
        mut commit_builder: CommitBuilder,
        agent: &crate::agents::Agent,
        store: &impl Storelike,
        cert: Option<crate::genesis::GenesisCert>,
    ) -> AtomicResult<Commit> {
        let now = crate::utils::now();
        // Create a temporary commit with empty signature and subject
        // The subject is needed for serialization, but it will be removed for the signature check (and thus creation)
        let temp_subject = "did:ad:genesis".to_string();
        commit_builder.subject = temp_subject.clone().into();

        // Race-free rights: stamp the resource's `drive` at genesis so a child's
        // rights check can consult the (stable) drive grant directly instead of
        // walking a parent chain that may not be materialized yet under
        // concurrent creation (the parent-before-child 401 race). Top-level
        // resources (no parent) ARE their own drive, so they get no stamp, and
        // neither does a child whose drive cannot be found on this node.
        if !commit_builder.set.contains_key(urls::DRIVE_PROP) {
            if let Some(parent_val) = commit_builder.set.get(urls::PARENT).cloned() {
                let parent = Subject::from(parent_val.to_string());
                if let ParentDrive::Found(drive) = drive_of_parent(store, &parent, None).await {
                    commit_builder.set.insert(
                        urls::DRIVE_PROP.into(),
                        crate::values::Value::AtomicUrl(drive.into()),
                    );
                }
            }
        }

        // ---- Self-verifying genesis certificate ----
        // The resource's identity (DID) is the agent's Ed25519 signature over a
        // compact binary cert (signer, createdAt, nonce, parent, drive), stored
        // inline as the immutable `genesis` propval. This makes authorship +
        // identity verifiable offline, with no commit fetch. The cert — NOT the
        // commit — is what the DID is derived from. See
        // `planning/genesis-self-verifying.md`.
        let signer_pubkey: [u8; 32] = crate::agents::decode_base64(&agent.public_key)?
            .try_into()
            .map_err(|_| "Agent public key must be 32 bytes for the genesis certificate")?;
        let cert = match cert {
            Some(cert) => {
                if cert.signer_pubkey != signer_pubkey {
                    return Err(
                        "Genesis certificate signer does not match the creating agent".into(),
                    );
                }
                cert
            }
            None => {
                let mut nonce = [0u8; 16];
                {
                    use rand::RngCore;
                    rand::thread_rng().fill_bytes(&mut nonce);
                }
                let parent = commit_builder
                    .set
                    .get(urls::PARENT)
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                let drive = commit_builder
                    .set
                    .get(urls::DRIVE_PROP)
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                let made_at = commit_builder.genesis_date.unwrap_or(now);
                crate::genesis::GenesisCert::new_v2(
                    signer_pubkey,
                    made_at,
                    nonce,
                    None,
                    parent,
                    drive,
                )
            }
        };
        let cert_b64 = crate::agents::encode_base64(&cert.encode());
        let genesis_signature = crate::agents::sign_as(agent, &cert.encode()).await?;
        let did = crate::genesis::GenesisCert::subject_for_signature(&genesis_signature);

        // Build the Loro doc WITH the `genesis` propval — whether or not a
        // loro_update was pre-set (e.g. by `save_remote`). The cert rides inline.
        let doc = crate::loro::AtomicLoroDoc::new();
        if let Some(update) = &commit_builder.loro_update {
            doc.import_update(update)?;
        } else {
            for (prop, val) in &commit_builder.set {
                doc.set_property(prop, val)?;
            }
            for prop in &commit_builder.remove {
                doc.remove_property(prop)?;
            }
        }
        doc.set_property(urls::GENESIS, &crate::values::Value::String(cert_b64))?;
        // The genesis change carries the creator's subject as its message,
        // exactly as the browser writes it: `createdBy` reads it, and the
        // signed genesis envelope is matched back to this change by it
        // (`crate::envelopes::attribute_history`).
        doc.commit_with_message(agent.subject.as_str());
        // Signed as an update, not a snapshot: see `export_all_updates`.
        let loro_update = Some(doc.export_all_updates());

        let mut commit = Commit {
            subject: temp_subject.into(),
            signer: agent.subject.clone(),
            loro_update,
            destroy: Some(commit_builder.destroy),
            created_at: now,
            previous_commit: None,
            is_genesis: Some(true),
            signature: None,
            url: None,
        };

        // The commit also carries a CONTENT signature (authorship of the initial
        // state) — distinct from the cert signature that mints the DID. Genesis
        // commits serialize without the subject, so deriving the subject from the
        // cert below does not affect this signature.
        let stringified = commit
            .serialize_deterministically_json_ad(store)
            .await
            .map_err(|e| format!("Failed serializing commit: {}", e))?;

        let signature = crate::agents::sign_as(agent, stringified.as_bytes())
            .await
            .map_err(|e| {
                format!(
                    "Failed to sign message for new did:ad commit with agent {}: {}",
                    agent.subject, e
                )
            })?;

        commit.signature = Some(signature);
        commit.subject = did.into();

        Ok(commit)
    }

    /// Check if the Commit's signature matches the signer's public key. This
    /// is the check for a commit that wants to change something now: a key
    /// that the signer has replaced does not count, except for a deletion that
    /// someone else passes on.
    ///
    /// Every failure is an authentication failure (a server answers 401):
    /// there is no signature, the signer is unknown here, its key is not a
    /// key, or the signature does not verify.
    pub async fn validate_signature(&self, store: &impl Storelike) -> AtomicResult<()> {
        let age = self.validate_kept_signature(store).await?;
        if age == KeyAge::Current || self.is_passed_on_deletion(store).await {
            return Ok(());
        }
        // An unreadable key log says so itself.
        if let Some(id) = agent_id(self.signer.as_str()) {
            crate::agent_log::current_key(store, &id).map_err(AtomicError::into_unauthorized)?;
        }
        Err(AtomicError::from(format!(
            "This Commit is signed with a key that {} has replaced",
            self.signer
        ))
        .with_code(crate::sync::protocol::error_code::INVALID_SIGNATURE)
        .into_unauthorized())
    }

    /// The check for a commit that was accepted before, here or elsewhere, and
    /// is now read as history: who signed it? Any key that the signer has ever
    /// used counts.
    pub async fn validate_kept_signature(&self, store: &impl Storelike) -> AtomicResult<KeyAge> {
        self.check_signature(store)
            .await
            .map_err(AtomicError::into_unauthorized)
    }

    /// A device that was offline can get a deletion that was signed before the
    /// signer replaced their key. The signature does not say when it was made,
    /// so what counts is who brings it: someone who could delete this
    /// themselves.
    #[cfg(feature = "db")]
    async fn is_passed_on_deletion(&self, store: &impl Storelike) -> bool {
        let (Some(true), Some(by)) = (self.destroy, crate::sync::ws_apply::passed_on_by()) else {
            return false;
        };
        match store.get_resource(&self.subject).await {
            Ok(resource) => crate::hierarchy::check_write(store, &resource, &by)
                .await
                .is_ok(),
            // Nothing to delete, which the caller answers.
            Err(e) => e.error_type == crate::errors::AtomicErrorType::NotFoundError,
        }
    }

    #[cfg(not(feature = "db"))]
    async fn is_passed_on_deletion(&self, _store: &impl Storelike) -> bool {
        false
    }

    async fn check_signature(&self, store: &impl Storelike) -> AtomicResult<KeyAge> {
        let commit = self;
        let signature = match commit.signature.as_ref() {
            Some(sig) => sig,
            None => {
                return Err(AtomicError::from("No signature set")
                    .with_code(crate::sync::protocol::error_code::INVALID_SIGNATURE))
            }
        };
        let signer_subject = store.normalize_subject(&commit.signer);
        // For agent DIDs, the public key IS the DID — extract directly.
        let pubkey_b64 = if commit.signer.is_agent_did() {
            commit
                .signer
                .agent_public_key()
                .ok_or("Invalid atomic:agent / did:ad:agent signer")?
                .to_string()
        } else if let Some(path_key) = crate::agents::legacy_agent_pubkey(commit.signer.as_str()) {
            // Legacy HTTP agents (`https://host/agents/{pubkey}`): rights
            // checks treat this signer as `did:ad:agent:{pubkey}`, so the key
            // in the path is the identity being claimed and is what the
            // signature must verify against. A resource stored (or fetched)
            // at that URL must not override it: anyone can publish a resource
            // at `https://theirs/agents/<victim key>` carrying their own key.
            path_key
        } else if signer_subject.is_local() {
            match store.get_resource(&signer_subject).await {
                Ok(resource) => resource.get(urls::PUBLIC_KEY)?.to_string(),
                Err(_) => return Err(format!("Signer {} not found in store", commit.signer).into()),
            }
        } else {
            // Never fetch a signer over the network to learn its key: the
            // fetch is unauthenticated SSRF and the body would be stored as
            // a trusted resource.
            return Err(format!(
                "Signer {} is hosted elsewhere; only did:ad:agent signers or agents known to this store can sign commits here",
                commit.signer
            )
            .into());
        };
        let agent_pubkey = decode_base64(&pubkey_b64)?;
        let stringified_commit = commit.serialize_deterministically_json_ad(store).await?;
        let pubkey_bytes: [u8; 32] = agent_pubkey
            .try_into()
            .map_err(|_| "Ed25519 public key must be 32 bytes")?;
        ed25519_dalek::VerifyingKey::from_bytes(&pubkey_bytes)
            .map_err(|e| format!("Invalid public key: {}", e))?;
        let signature_bytes = decode_base64(signature)?;
        let sig_bytes: [u8; 64] = signature_bytes
            .try_into()
            .map_err(|_| "Ed25519 signature must be 64 bytes")?;
        let sig = ed25519_dalek::Signature::from_bytes(&sig_bytes);
        use ed25519_dalek::Verifier;
        // A commit does not say which key signed it, only which agent did.
        let signer_id = agent_id(commit.signer.as_str());
        let keys = match &signer_id {
            Some(id) => crate::agent_log::known_keys(store, id)?,
            None => vec![(pubkey_bytes, KeyAge::Current)],
        };
        let signed_by = |key: &crate::agent_log::Key| {
            ed25519_dalek::VerifyingKey::from_bytes(key)
                .is_ok_and(|key| key.verify(stringified_commit.as_bytes(), &sig).is_ok())
        };
        let Some((_, age)) = keys.iter().find(|(key, _)| signed_by(key)) else {
            return Err(AtomicError::from(format!(
                "Incorrect signature for Commit. This could be due to an error during signing or serialization of the commit. Compare this to the serialized commit in the server: {}",
                stringified_commit,
            ))
            .with_code(crate::sync::protocol::error_code::INVALID_SIGNATURE));
        };
        let age = *age;

        // For a genesis DID resource, identity is verified one of two ways
        // (dual-accept, during the migration to self-verifying certs):
        //
        //  1. SELF-VERIFYING CERTIFICATE (preferred): the subject `did:ad:<sig>`
        //     is the agent's signature over a compact binary `GenesisCert`,
        //     carried inline as the `genesis` propval. Verify the cert and that
        //     its signer is this commit's signer. Server-minted resources take
        //     this path (see planning/genesis-self-verifying.md).
        //
        //  2. LEGACY commit-signature DID: the subject `did:ad:<sig>` is the
        //     agent's signature over the genesis *commit* itself. Browser-minted
        //     resources still take this path until the client mints certs.
        //
        // The discriminator is the explicit `is_genesis: true` flag — NOT
        // `previous_commit.is_none()`, which is also true for destroy and other
        // non-genesis commits. Agent DIDs (did:ad:agent:{pubkey}) are
        // identity-based and exempt.
        if commit.is_genesis == Some(true)
            && commit.subject.is_did()
            && !commit.subject.is_agent_did()
        {
            // A Property ID names no signature and has no cert: its hash must
            // match the namespace, shortname and datatype in the doc.
            if is_content_addressed_id(commit.subject.as_str()) {
                let propvals = commit
                    .loro_update
                    .as_ref()
                    .and_then(|u| crate::Resource::propvals_from_loro_update(u))
                    .ok_or("A property, lens or slot genesis commit must carry its fields")?;
                verify_content_addressed_genesis(commit.subject.as_str(), &propvals)?;
                return Ok(age);
            }
            let subject_val = crate::identifiers::identifier_body(commit.subject.as_str())
                .filter(|body| !body.contains(':'))
                .ok_or("Invalid atomic: / did:ad: resource subject")?;

            let doc_propvals = commit
                .loro_update
                .as_ref()
                .and_then(|u| crate::Resource::propvals_from_loro_update(u));
            let cert_b64 = doc_propvals
                .as_ref()
                .and_then(|p| p.get(urls::GENESIS).map(|v| v.to_string()));

            if let Some(cert_b64) = cert_b64 {
                // Path 1: self-verifying genesis certificate.
                let cert_bytes = decode_base64(&cert_b64)?;
                let (cert, creator) = crate::genesis::GenesisCert::decode_with_agent(&cert_bytes)?;
                cert.verify_signed_bytes(&cert_bytes, subject_val)?;
                if creator != pubkey_bytes || !cert.is_by(store, &creator)? {
                    return Err(
                        "Genesis certificate signer does not match the commit signer".into(),
                    );
                }
                // The cert binds the original `parent` and `drive`; the doc
                // carries the (mutable) propvals. At genesis they must agree,
                // or a doc could place the resource somewhere the cert's
                // signer never put it while the DID still verifies.
                if let Some(propvals) = &doc_propvals {
                    for (name, cert_val, prop) in [
                        ("parent", cert.parent.as_str(), urls::PARENT),
                        ("drive", cert.drive.as_str(), urls::DRIVE_PROP),
                    ] {
                        if cert_val.is_empty() {
                            continue;
                        }
                        if let Some(doc_val) = propvals.get(prop) {
                            // A v1 cert carries the string as it was signed
                            // (`did:ad:` for every pre-rename resource) while
                            // the materialized doc is canonical (`atomic:`).
                            // Both name the same resource; compare on one
                            // spelling or every old client's genesis fails.
                            let doc_str = doc_val.to_string();
                            if crate::identifiers::canonicalize_scheme(&doc_str)
                                != crate::identifiers::canonicalize_scheme(cert_val)
                            {
                                return Err(format!(
                                    "Genesis certificate {name} ({cert_val}) does not match the resource's {name} ({doc_val})"
                                )
                                .into());
                            }
                        }
                    }
                }
            } else if subject_val != signature {
                // Path 2: legacy commit-signature DID.
                return Err(format!(
                    "Invalid did:ad subject. Expected 'did:ad:{}' but got '{}'",
                    signature, commit.subject
                )
                .into());
            }
        }
        Ok(age)
    }

    /// A second genesis for an existing subject is mergeable when it carries a
    /// self-verifying cert for this subject whose signer is this commit's
    /// signer. That is the personal-drive case: every device mints the same
    /// cert, so the same DID, and Loro merges the two docs.
    fn repeat_genesis_is_mergeable(&self, store: &impl Storelike) -> AtomicResult<bool> {
        if !self.subject.is_did() || self.subject.is_agent_did() {
            return Ok(false);
        }
        if is_content_addressed_id(self.subject.as_str()) {
            // Two devices mint the same Property or Lens ID independently. No
            // cert: the hash of the incoming doc's fields is the proof.
            return Ok(self
                .loro_update
                .as_ref()
                .and_then(|u| crate::Resource::propvals_from_loro_update(u))
                .is_some_and(|p| {
                    verify_content_addressed_genesis(self.subject.as_str(), &p).is_ok()
                }));
        }
        let subject_val = crate::identifiers::identifier_body(self.subject.as_str())
            .filter(|body| !body.contains(':'))
            .ok_or("Invalid atomic: / did:ad: resource subject")?;
        let Some(cert_b64) = self
            .loro_update
            .as_ref()
            .and_then(|u| crate::Resource::genesis_cert_b64_from_loro_update(u))
        else {
            return Ok(false);
        };
        let cert_bytes = decode_base64(&cert_b64)?;
        let (cert, creator) = crate::genesis::GenesisCert::decode_with_agent(&cert_bytes)?;
        if cert.verify_signed_bytes(&cert_bytes, subject_val).is_err() {
            return Ok(false);
        }
        let signer_key = self
            .signer
            .agent_public_key()
            .ok_or("Repeat genesis requires an atomic:agent / did:ad:agent signer")?;
        let signer_bytes: [u8; 32] = decode_base64(signer_key)?
            .try_into()
            .map_err(|_| "Agent public key must be 32 bytes")?;
        Ok(creator == signer_bytes && cert.is_by(store, &creator)?)
    }

    /// Performs the checks specified in CommitOpts and constructs a new Resource.
    /// Warning: Does not save the new resource to the Store - doet not delete if it `destroy: true`.
    /// Use [Storelike::apply_commit] to save the resource to the Store.
    pub async fn validate_and_build_response(
        self,
        opts: &CommitOpts,
        store: &impl Storelike,
    ) -> AtomicResult<CommitResponse> {
        let commit = self;
        let subject = commit.subject.clone();

        if subject.is_did() && crate::identifiers::is_atomic_identifier(subject.as_str()) {
            let pure_id = subject.pure_id();
            if crate::identifiers::is_prop_id(&pure_id) {
                if !crate::property_identity::is_property_id(&pure_id) {
                    return Err("Invalid property ID: expected 64 lowercase hex characters".into());
                }
            } else if crate::identifiers::is_lens_id(&pure_id) {
                if !crate::lens::is_lens_id(&pure_id) {
                    return Err("Invalid lens ID: expected 64 lowercase hex characters".into());
                }
            } else if crate::identifiers::is_slot_id(&pure_id) {
                if !crate::slot::is_slot_id(&pure_id) {
                    return Err("Invalid slot ID: expected 64 lowercase hex characters".into());
                }
            } else {
                let b64_part = if subject.is_agent_did() {
                    crate::identifiers::agent_public_key(&pure_id)
                } else if subject.is_commit_did() {
                    crate::identifiers::commit_signature(&pure_id)
                } else {
                    crate::identifiers::identifier_body(&pure_id)
                }
                .ok_or("Invalid Atomic identifier format")?;

                let decoded = crate::agents::decode_base64(b64_part)
                    .map_err(|_| "Invalid DID: not valid base64")?;

                let expected_len = if subject.is_agent_did() { 32 } else { 64 };
                if decoded.len() != expected_len {
                    return Err(format!(
                    "Invalid DID: expected {} bytes, got {}. DID subjects cannot contain a path.",
                    expected_len,
                    decoded.len()
                )
                    .into());
                }
            }
        }

        let subject_url = match &subject {
            Subject::Internal { url, .. } => url.clone(),
            Subject::External(u) => u.clone(),
            Subject::Did { url, .. } => url.clone(),
        };

        if subject_url.query().is_some() {
            return Err("Subject URL cannot have query parameters".into());
        }

        if opts.validate_signature {
            commit.validate_signature(store).await?;
        }
        if opts.validate_timestamp {
            commit.validate_timestamp()?;
        }

        // Create a new resource if it doesn't exist yet.
        // For agent DIDs, get_resource() returns a synthetic "just-in-time" agent
        // even when no data is stored, and a profile the server stored without
        // a commit (an invite) is not created yet either. Both lack a
        // `lastCommit`, which is served from the row of the last applied
        // commit, so a missing one means "no commit has created this".
        let (mut resource_old, mut is_new) = match store.get_resource(&commit.subject.clone()).await
        {
            Ok(rs) => {
                let is_synthetic_agent =
                    commit.subject.is_agent_did() && rs.get(urls::LAST_COMMIT).is_err();
                if is_synthetic_agent {
                    // Treat synthetic fallback agents as non-existent so genesis
                    // commits work and the Loro doc is built from scratch.
                    (
                        Resource::new(store.normalize_subject(&commit.subject.clone()).to_string()),
                        true,
                    )
                } else {
                    (rs, false)
                }
            }
            Err(_) => (
                Resource::new(store.normalize_subject(&commit.subject.clone()).to_string()),
                true,
            ),
        };

        // Anyone who knows a drive's id can compute the ids of its slots. A
        // signer who may not see this one gets the answers for a slot that is
        // not here, so no refusal below says that it is.
        let is_slot = crate::identifiers::is_slot_id(subject.as_str());
        if is_slot && !is_new && opts.validate_rights {
            let for_agent = opts
                .validate_for_agent
                .clone()
                .unwrap_or_else(|| commit.signer.to_string())
                .into();
            if !crate::hierarchy::may_know_slot(store, &resource_old, &for_agent).await {
                resource_old =
                    Resource::new(store.normalize_subject(&commit.subject.clone()).to_string());
                is_new = true;
            }
        }

        // Nothing to destroy: a client that deletes a placeholder it never saved
        // (`_new:…`), or replays a delete that already landed, names a resource
        // this node does not hold. That is not a drive being created or a write
        // to a foreign domain, so say what happened before rights and admission
        // read it as one. Clients treat this message as settled.
        if is_new && commit.destroy.unwrap_or(false) && opts.validate_rights {
            return Err(AtomicError::from(format!(
                "Destroy commit for {} has no such resource to destroy on this node",
                commit.subject
            ))
            .with_code(crate::sync::protocol::error_code::DESTROY_SETTLED));
        }

        // A slot has no certificate: what its genesis holds is the proof, the
        // first time and when another device made the same slot by itself.
        let slot_genesis = match (&commit.loro_update, commit.destroy.unwrap_or(false)) {
            (Some(update), false)
                if is_slot
                    && commit.is_genesis != Some(false)
                    && (is_new || commit.is_genesis == Some(true)) =>
            {
                Some(crate::slot::verify_slot_genesis(
                    subject.as_str(),
                    update,
                    commit.signer.as_str(),
                    commit.created_at,
                )?)
            }
            _ => None,
        };

        if let Some(explicit_genesis) = commit.is_genesis {
            if explicit_genesis && !is_new {
                // Deterministic subjects (private drive) emit a repeat genesis
                // from every device. Accept when the cert verifies and names
                // this commit's signer; apply_changes merges the Loro update.
                if !commit.repeat_genesis_is_mergeable(store)? {
                    return Err(AtomicError::from(format!(
                        "Commit for {} has is_genesis: true, but the resource already exists.",
                        commit.subject
                    ))
                    .with_code(crate::sync::protocol::error_code::GENESIS_COLLISION));
                }
            }
            if !explicit_genesis && is_new {
                let settled = commit.destroy.unwrap_or(false);
                return Err(AtomicError::from(format!(
                    "Commit for {} has is_genesis: false, but the resource does not exist yet.",
                    commit.subject
                ))
                .with_code(if settled {
                    crate::sync::protocol::error_code::DESTROY_SETTLED
                } else {
                    0
                }));
            }
        }

        // For a slot this comes after the rights check: only who may make it
        // there may learn that it was destroyed.
        if is_new && !is_slot && !commit.destroy.unwrap_or(false) && opts.validate_rights {
            commit.reject_genesis_older_than_destroy(store)?;
        }

        // `previous_commit` is optional audit metadata. It is NOT a
        // validation gate. Concurrency is handled by the Loro CRDT:
        // each commit's `loro_update` carries the op's peer-scoped
        // Lamport clock, and concurrent edits merge deterministically.

        // Reject commits that carry no Loro update and aren't a destroy.
        // Loro is the single source of truth for all user data; a commit
        // without it cannot change any searchable state. Previously, such
        // commits (typically legacy `set`/`push` bodies from old client code)
        // appeared to succeed but left the resource un-indexed — the search
        // index read from propvals, which only get materialized when Loro
        // imports fire. A destroy commit is the one exception.
        let is_destroy = commit.destroy.unwrap_or(false);
        if commit.loro_update.is_none() && !is_destroy {
            return Err(format!(
                "Commit for {} has no `loroUpdate` and is not a destroy. Loro \
                 is required for all state-changing commits — legacy `set` / \
                 `push` / `remove` maps are not applied. Please upgrade the \
                 client to send Loro updates.",
                commit.subject
            )
            .into());
        }

        let mut applied = commit.apply_changes(resource_old).await.map_err(|e| {
            let message = format!(
                "Error applying changes to Resource {}. {}",
                commit.subject, e
            );
            e.wrap(message)
        })?;

        // Parent chains are finite and bounded. A commit that gives the
        // resource a parent (at genesis or by moving it) is checked against
        // the ancestry it would get. That includes a resource named as its
        // own parent.
        if !is_destroy && (is_new || applied.changed_props.contains(urls::PARENT)) {
            if let Ok(parent_val) = applied.resource_new.get(urls::PARENT) {
                crate::hierarchy::check_parent_chain(
                    store,
                    &commit.subject,
                    &Subject::from(parent_val.to_string()),
                    None,
                )
                .await?;
            }
        }

        // `subject`, `signer` and `signature` describe a Commit. They are not
        // properties of the resource a commit is about. Taking one off a
        // resource that already has it is fine.
        if !is_destroy && !crate::hierarchy::is_commit_resource(&applied.resource_new) {
            if let Some(prop) = COMMIT_ONLY_PROPERTIES.iter().find(|prop| {
                applied.changed_props.contains(**prop) && applied.resource_new.get(prop).is_ok()
            }) {
                return Err(format!(
                    "Commit for {} changes {prop}, which only a Commit resource may carry",
                    commit.subject
                )
                .into());
            }
        }

        if is_slot && !is_destroy && opts.validate_rights {
            let limit = crate::utils::now().max(commit.created_at) + ACCEPTABLE_TIME_DIFFERENCE;
            let old = (!is_new).then_some(&applied.resource_old);
            crate::slot::check_new_marks(&applied.resource_new, old, limit)?;
        }

        if is_content_addressed_id(commit.subject.as_str()) && !is_destroy {
            // A slot's parent may change, so its hash can be checked on every
            // commit. That also keeps its origin and key as they are.
            if is_new || is_slot {
                verify_content_addressed_genesis(
                    commit.subject.as_str(),
                    applied.resource_new.get_propvals(),
                )?;
            } else if crate::identifiers::is_lens_id(commit.subject.as_str()) {
                crate::lens::check_lens_identity_unchanged(
                    &applied.resource_old,
                    &applied.resource_new,
                )?;
            } else {
                check_property_identity_unchanged(&applied.resource_old, &applied.resource_new)?;
            }
        }

        // NOTE: `createdAt` / `createdBy` are server-managed creation metadata
        // (materialized from the genesis certificate or oplog change). We do NOT
        // reject commits that carry them: the materialized values round-trip back
        // to clients in JSON-AD, so a later edit legitimately re-sends them (e.g.
        // saving an agent's name). Rejecting broke those saves. The certificate's
        // date overrules the one in the doc when the state is materialized
        // (`planning/genesis-self-verifying.md`).

        // Pending-import guard: the commit's loroUpdate contained ops whose
        // causal dependencies are missing from the stored doc (e.g. the
        // client's earlier commit never arrived, or the server's state was
        // rolled back). Loro parks those ops as "pending": the version
        // vector doesn't advance and the diff is empty, which makes the
        // commit look exactly like an idempotent replay below — silently
        // ACKing the client while its writes go nowhere, and every later
        // delta from that client inherits the same fate. Reject instead so
        // the client keeps its save cursor, refetches, and re-sends the
        // full range.
        if opts.validate_loro_causality && applied.imported_pending_ops {
            tracing::warn!(
                subject = %commit.subject,
                loro_bytes = commit.loro_update.as_ref().map(|b| b.len()).unwrap_or(0),
                "[causality-guard] rejecting commit whose Loro update depends on ops missing from the stored doc (import left ops pending)"
            );

            return Err(AtomicError::from(format!(
                "Commit's Loro update depends on ops the server does not have — the update \
                 was parked as pending and none of its changes could be applied. An earlier \
                 commit from this client likely never arrived. Refetch the resource and \
                 re-send the missing changes. subject={}",
                commit.subject,
            ))
            .with_code(crate::sync::protocol::error_code::PENDING_DEPS));
        }

        // Causality guard: a commit with a non-trivial loroUpdate that
        // produces ZERO net state change.
        //
        // Two cases look identical at the projection level but mean opposite
        // things, so they must be distinguished:
        //
        //  1. Idempotent replay — the commit's ops are already in the doc's
        //     oplog (importing the update did not advance the version
        //     vector). Re-applying it changed nothing because there was
        //     nothing new to apply. This is correct and safe — Loro
        //     deduplicates ops by ID — so ACCEPT. The browser outbox relies
        //     on this when it retransmits a commit the server already has.
        //
        //  2. Silent LWW loss — the commit's ops ARE new (the VV advanced)
        //     but lost last-writer-wins against stored state, contributing
        //     nothing. Happens when the client's Loro doc was not seeded
        //     from the server's state (fresh peer ID, concurrent writes).
        //     REJECT so the silent data loss surfaces — but only when the
        //     doc really was unseeded, which its version vector says and
        //     the values do not: a client that holds the stored history and
        //     lost to a newer peer is LWW working as designed, and refusing
        //     it only teaches the client to send the same bytes again.
        //
        // Exemptions:
        // - destroy commits (no Loro merge to evaluate).
        // - tiny/empty loroUpdate (client didn't really try to write).
        // - genesis commits (is_new): no stored state to lose to.
        // - REPEAT genesis: a second genesis for a subject that already exists
        //   is legitimate (`repeat_genesis_is_mergeable`) — every device mints
        //   the same cert for a private drive, so the same DID. Its propvals
        //   are the creation defaults, and losing them to whatever the resource
        //   has since become is the expected outcome, not evidence that the
        //   client failed to seed from server state. Without this, a device
        //   that renamed its home drive rejected its own stashed genesis
        //   forever: the intent says `name = "My drive"`, the stored state says
        //   the chosen name, they do not match, and the outbox retries every
        //   30s for as long as the app is open.
        if opts.validate_loro_causality
            && !is_new
            && commit.is_genesis != Some(true)
            // ...and not a repeat materialization that merely forgot to say so.
            // A second device deriving the same private drive builds its doc
            // from the creation defaults; whether that reaches us flagged
            // `is_genesis` or as an ordinary commit is an accident of which
            // client path drained it. The cert decides, not the flag: it has to
            // verify against this subject AND name this signer, which for a
            // `did:ad:` subject can only be the same author. Observed in the
            // field as a 500 loop on the owner's own home drive, from their
            // second browser.
            && !commit.repeat_genesis_is_mergeable(store).unwrap_or(false)
            && !commit.destroy.unwrap_or(false)
            && commit.loro_update.as_ref().map(|b| b.len()).unwrap_or(0) > 16
            && applied.add_atoms.is_empty()
            && applied.remove_atoms.is_empty()
        {
            if !applied.imported_new_ops {
                // Case 1: every op was already present — idempotent replay.
                tracing::debug!(
                    subject = %commit.subject,
                    "[causality-guard] accepting idempotent replay (ops already in oplog)"
                );
            } else {
                // The ops were new but produced no atom change. Decode the
                // incoming update in isolation to see what the client
                // INTENDED to write. Works cleanly for snapshots; may be
                // empty for pure deltas.
                let incoming_intent = commit
                    .loro_update
                    .as_ref()
                    .map(|bytes| {
                        let doc = crate::loro::AtomicLoroDoc::new();
                        let _ = doc.import_update(bytes);
                        doc.get_all_properties()
                    })
                    .unwrap_or_default();
                // Read the open documents where there are ones: building a
                // state doc exports and imports the whole document.
                let (merged_built, stored_built);
                let merged_doc = match applied.resource_new.loaded_state_doc() {
                    Some(doc) => doc,
                    None => {
                        merged_built = applied.resource_new.build_state_doc()?;
                        &merged_built
                    }
                };
                let merged_state = merged_doc.get_all_properties();

                // Semantic no-op: the client re-set values that already match
                // stored state (e.g. a UI flow calls `set(x, v)` with the
                // current `v`, then saves). New ops, but no real change —
                // accept rather than reject.
                //
                // `lastCommit` and `createdAt` are SERVER-MANAGED in the
                // client snapshot: the client's `setLastCommitValue` writes
                // its own view of the latest commit (whichever commit it
                // last received via WS). With concurrent peers (e.g. two
                // tabs on the same agent), the server's `lastCommit`
                // races ahead of the client's between Tab A's save landing
                // and Tab B's snapshot export. Comparing those values is
                // guaranteed to mismatch under concurrent writes and
                // produce a spurious reject — the client never *intended*
                // to write that value, it's just a side-effect of how
                // `applyIncoming` stores commit metadata in the Loro doc.
                // Skip both in the all-match check; only user-controlled
                // properties need to round-trip cleanly for the guard to
                // mean what its name claims.
                let server_managed: &[&str] = &[crate::urls::LAST_COMMIT, crate::urls::CREATED_AT];

                // Empty `incoming_intent` means the loroUpdate didn't write
                // any *propvals* — but Loro docs can carry non-propval state
                // (TipTap document body via `loro-prosemirror` containers,
                // canvas stroke trees, etc.) that lives outside the
                // `properties` map this guard reads from. Rejecting on
                // empty intent would block every document/canvas content
                // edit (`documents.spec.ts:25` regression — heading inserts
                // never reach the server). The fact that `imported_new_ops`
                // was true here proves the commit *did* contribute work to
                // the Loro doc; we just can't observe it through the
                // propval projection. Accept and trust Loro CRDT.
                // Atom diffs only cover properties. A document or canvas
                // merge can change another root while historical property
                // writes lose LWW. Count that visible change as well, just as
                // we already accept commits that change at least one atom.
                let body_state = |doc: &crate::loro::AtomicLoroDoc| {
                    let loro::LoroValue::Map(roots) = doc.doc().get_deep_value() else {
                        return std::collections::BTreeMap::new();
                    };
                    roots
                        .iter()
                        .filter(|(key, _)| !matches!(key.as_str(), "properties" | "datatypes"))
                        .map(|(key, value)| (key.to_string(), value.clone()))
                        .collect::<std::collections::BTreeMap<_, _>>()
                };
                let stored_doc = match applied.resource_old.loaded_state_doc() {
                    Some(doc) => doc,
                    None => {
                        stored_built = applied.resource_old.build_state_doc()?;
                        &stored_built
                    }
                };
                let body_changed = body_state(stored_doc) != body_state(merged_doc);
                // The writes that did not survive the merge, each with what the
                // commit sent and what the store kept. Empty means nothing was
                // dropped. Collecting the losers rather than answering
                // yes-or-no is what lets the rejection name them: a key list
                // alone leaves the one question the reader has ("which write
                // lost, and to what?") to be guessed from the server's own
                // logs, which whoever reads the error usually cannot see.
                let dropped: Vec<(String, String)> = if body_changed || incoming_intent.is_empty() {
                    Vec::new()
                } else {
                    incoming_intent
                        .iter()
                        .filter(|(key, _)| !server_managed.contains(&key.as_str()))
                        .filter_map(|(key, incoming_val)| {
                            let stored = merged_state.get(key);

                            if stored.is_some_and(|mv| same_up_to_scheme(mv, incoming_val)) {
                                return None;
                            }

                            Some((
                                key.to_string(),
                                format!("{key}: sent {incoming_val:?}, stored {stored:?}"),
                            ))
                        })
                        .collect()
                };

                // Whether this client had ever seen the stored state. A doc
                // seeded from the server carries the server's peers in its own
                // version vector, however far behind it has since fallen; a doc
                // built from scratch carries only its own. That is the
                // difference this guard exists to catch — case 2 above says so
                // in as many words, "fresh peer ID" — and comparing values
                // cannot see it, because a write that never saw the server and
                // a write that merely lost a race to a newer peer both fail to
                // survive the merge. Losing a race is what LWW is for, so a
                // client that holds the history is told nothing; a client whose
                // writes vanished without it ever having read the resource
                // still is. `update_range` reads the version out of the blob
                // header, so this costs a parse and not a second doc build.
                let client_holds_stored_history = commit
                    .loro_update
                    .as_deref()
                    .and_then(|bytes| crate::loro::AtomicLoroDoc::update_range(bytes).ok())
                    .is_some_and(|(_, incoming_vv)| {
                        let stored_vv = stored_doc.oplog_vv();
                        incoming_vv.iter().any(|(peer, counter)| {
                            *counter > 0 && stored_vv.get(peer).copied().unwrap_or(0) > 0
                        })
                    });

                // The rejection goes to a caller whose rights have not been
                // checked yet (that happens below). It may therefore name the
                // properties the caller itself sent, never what is stored: the
                // stored values go to the server log only.
                let dropped_keys: Vec<&str> = dropped.iter().map(|(k, _)| k.as_str()).collect();
                let dropped: Vec<&str> = dropped.iter().map(|(_, d)| d.as_str()).collect();

                if dropped.is_empty() {
                    tracing::debug!(
                        subject = %commit.subject,
                        keys = ?incoming_intent.keys().collect::<Vec<_>>(),
                        empty_intent = incoming_intent.is_empty(),
                        "[causality-guard] accepting commit (propval intent is empty or matches stored state)"
                    );
                } else if client_holds_stored_history {
                    tracing::debug!(
                        subject = %commit.subject,
                        dropped = ?dropped,
                        "[causality-guard] accepting a concurrent loss (the client's doc carries the stored history, so LWW decided against it rather than it never having read the resource)"
                    );
                } else {
                    tracing::warn!(
                        subject = %commit.subject,
                        loro_bytes = commit.loro_update.as_ref().map(|b| b.len()).unwrap_or(0),
                        dropped = ?dropped,
                        incoming_intent = ?incoming_intent,
                        merged_state = ?merged_state,
                        "[causality-guard] rejecting commit with non-trivial loroUpdate that produced no state changes (silent LWW loss)"
                    );

                    return Err(AtomicError::from(format!(
                        "Commit's Loro update produced no state changes — its writes were \
                         silently dropped by LWW against stored state. The client's Loro doc \
                         wasn't seeded from the server's current state. Refetch the resource \
                         and retry the commit. subject={} dropped={:?}",
                        commit.subject, dropped_keys,
                    ))
                    .with_code(crate::sync::protocol::error_code::CAUSALITY_CONFLICT));
                }
            }
        }

        // F11 (planning/unified-sync.md): this subject is being (re)created —
        // if it was previously destroyed (and thus tombstoned to stop
        // bulk-sync from resurrecting it), that invariant is now stale. Clear
        // it so a legitimate re-create isn't invisible to future
        // `SYNC_PUSH`/`SYNC_VV` bulk-sync with other replicas (`is_tombstoned`
        // would otherwise keep skipping it there forever). Not gated on
        // `validate_rights`: a repeat genesis of a deterministic subject
        // (the private drive) is applied locally without it. No-op if there
        // was nothing to clear.
        // A slot's genesis can be written by anyone who can compute its id, so
        // there the tombstone goes only after the rights checks below.
        if is_new && !is_slot {
            store.clear_tombstone(commit.subject.as_str());
        }

        if opts.validate_rights {
            let parent_changed = applied.changed_props.iter().any(|p| p == urls::PARENT);
            let signer_str = commit.signer.to_string();
            let validate_for = opts.validate_for_agent.as_ref().unwrap_or(&signer_str);
            // A repeat genesis of a Property ID needs append rights on the
            // parent, like the first one: the earlier minter's write grant
            // does not extend to another agent.
            let repeat_property_genesis = !is_new
                && commit.is_genesis == Some(true)
                && !is_slot
                && is_content_addressed_id(commit.subject.as_str());
            if let Some(genesis) = &slot_genesis {
                check_slot_genesis_rights(store, genesis, &applied, is_new, &validate_for.into())
                    .await?;
                if is_new {
                    commit.reject_genesis_older_than_destroy(store)?;
                }
            } else if repeat_property_genesis {
                crate::hierarchy::check_append(store, &applied.resource_new, &validate_for.into())
                    .await?;
            } else if is_new {
                crate::hierarchy::check_append(store, &applied.resource_new, &validate_for.into())
                    .await?;

                // A chat log page: the creator gets no `write` (below), so
                // the page cannot be rewritten by whoever happened to create
                // it, and it may not hand itself or anyone else `write` at
                // genesis either unless the creator may write to the chat.
                // Every entry in it must be the creator's own.
                if crate::hierarchy::is_chat_log(&applied.resource_new) {
                    let for_agent: crate::agents::ForAgent = validate_for.into();
                    if applied.resource_new.get(urls::WRITE).is_ok() {
                        let parent = applied.resource_new.get_parent(store).await?;
                        crate::hierarchy::check_write(store, &parent, &for_agent)
                            .await
                            .map_err(|_| {
                                crate::errors::AtomicError::unauthorized(
                                    "Only a writer of the chat may set `write` on a chat log page"
                                        .to_string(),
                                )
                            })?;
                    }
                    crate::hierarchy::check_chat_log_member_commit(
                        store,
                        &for_agent,
                        &[],
                        false,
                        &applied.entry_changes,
                    )?;
                }

                // For new DID resources, grant the signer explicit write access so future
                // commits don't need drive-level rights. Agents are excluded because they
                // already have self-write via their subject matching the agent check.
                if matches!(applied.resource_new.get_subject(), Subject::Did { .. })
                    && !crate::hierarchy::is_chat_log(&applied.resource_new)
                {
                    let is_agent = applied
                        .resource_new
                        .get(urls::IS_A)
                        .ok()
                        .and_then(|v| v.to_subjects(None).ok())
                        .unwrap_or_default()
                        .iter()
                        .any(|c| c == urls::AGENT);
                    if !is_agent {
                        let mut writers: Vec<String> = applied
                            .resource_new
                            .get(urls::WRITE)
                            .ok()
                            .and_then(|v| v.to_subjects(None).ok())
                            .unwrap_or_default();
                        if !writers.contains(&signer_str) {
                            writers.push(signer_str.clone());
                            applied
                                .resource_new
                                .set_unsafe(urls::WRITE.into(), writers.into())?;
                        }
                    }
                }
            } else {
                // This should use the _old_ resource, not the new one, as the new one might maliciously give itself write rights.
                let write_check = crate::hierarchy::check_write(
                    store,
                    &applied.resource_old,
                    &validate_for.into(),
                )
                .await;
                match write_check {
                    Ok(_) => {}
                    // A chat log page takes entry changes from anyone with
                    // `append` on it, as long as each is their own.
                    Err(write_err) if crate::hierarchy::is_chat_log(&applied.resource_old) => {
                        let for_agent: crate::agents::ForAgent = validate_for.into();
                        if commit.destroy.unwrap_or(false) {
                            return Err(write_err);
                        }
                        crate::hierarchy::check_rights(
                            store,
                            &applied.resource_old,
                            &for_agent,
                            crate::hierarchy::Right::Append,
                        )
                        .await?;
                        crate::hierarchy::check_chat_log_member_commit(
                            store,
                            &for_agent,
                            &applied.changed_property_keys,
                            applied.datatypes_changed,
                            &applied.entry_changes,
                        )?;
                    }
                    Err(e) => return Err(e),
                }

                // Moving needs the same right as creating there: `append` on
                // the new parent. The write check above only covers the
                // resource itself, so without this a signer could create in
                // their own drive and then move into any other drive.
                // (A chat log member holding only `append` never gets here
                // with a parent change: `check_chat_log_member_commit`
                // refuses every property but the server-managed ones.)
                if parent_changed && !commit.destroy.unwrap_or(false) {
                    crate::hierarchy::check_append(
                        store,
                        &applied.resource_new,
                        &validate_for.into(),
                    )
                    .await?;
                }
            }

            // Entries are client time; refuse ones from the far future.
            if !commit.destroy.unwrap_or(false)
                && (if is_new {
                    crate::hierarchy::is_chat_log(&applied.resource_new)
                } else {
                    crate::hierarchy::is_chat_log(&applied.resource_old)
                })
            {
                crate::hierarchy::check_chat_log_entry_times(&applied.entry_changes)?;
            }

            if commit.destroy.unwrap_or(false) && !is_new {
                commit.reject_destroy_older_than_genesis(&applied.resource_old)?;
            }

            // `drive` scopes the query index, sync and the fan-out, and stands in
            // for a parent that is not held here when rights are checked
            // (`check_rights`). It must therefore agree with the
            // current parent, and must be derived here rather than trusted from
            // the client. Re-derive it at genesis and on any commit that moves the
            // resource — otherwise a resource moved out of a publicly readable
            // drive keeps that drive's grants and stays publicly readable from its
            // new, private home.
            //
            // Deriving it also covers creation paths that never stamped it — a
            // guest replying in a drive shared with them — which the commit fan-out
            // needs in order to route to the owning drive's subscribers. See
            // planning/commit-fanout-drive-isolation.md.
            //
            // A commit that touches `drive` itself is re-derived too: the stamp
            // is not the writer's to choose. When there is nothing to derive it
            // from (no parent, or a parent not materialized here), a stamp that
            // names a drive this node holds must be earned with `append` on that
            // drive, as `check_append` already asks of a child whose parent is
            // missing. A stamp naming a drive this node does not hold is left:
            // it grants nothing here, and refusing it would break a genesis that
            // races ahead of its drive.
            let drive_changed = applied.changed_props.contains(urls::DRIVE_PROP);
            let derived = derive_drive(store, &mut applied, is_new).await?;
            if !derived
                && (is_new || parent_changed || drive_changed)
                && !commit.destroy.unwrap_or(false)
            {
                if let Ok(stamp) = applied.resource_new.get(urls::DRIVE_PROP) {
                    let drive_subject = crate::Subject::from(stamp.to_string());
                    if &drive_subject != applied.resource_new.get_subject() {
                        if let Ok(drive) = store.get_resource(&drive_subject).await {
                            crate::hierarchy::check_rights(
                                store,
                                &drive,
                                &validate_for.into(),
                                crate::hierarchy::Right::Append,
                            )
                            .await
                            .map_err(|e| {
                                AtomicError::unauthorized(format!(
                                    "This resource names {drive_subject} as its drive, \
                                         but the signer may not append to it: {e}"
                                ))
                            })?;
                        }
                    }
                }
            }

            // Managed admission gate. No-op under the default OpenPolicy, so
            // self-hosted / FOSS is unaffected. On a managed node, the drive this
            // commit belongs to must be enrolled (allowlist + quota), with a
            // bootstrap grace so a freshly-created drive can sync while its
            // enrollment propagates. Agents (`did:ad:agent:…`) are exempt — they
            // are outside the enrollment model, which is exactly what a naïve
            // drive check got wrong before.
            //
            // The exemption MUST be keyed on the commit's own subject structure
            // (`is_agent_did`), never on a claimed `IS_A` value: `IS_A` is an
            // ordinary, fully client-controlled property with no required-props
            // gate on the `Agent` class, so checking it here would let any client
            // skip the gate for arbitrary data by tagging it `IS_A: [Agent]`.
            {
                let res = &applied.resource_new;
                let is_agent = commit.subject.is_agent_did();
                if !is_agent {
                    // The drive this resource belongs to: its `drive` stamp, or
                    // (a drive root / top-level resource) its own subject.
                    let drive_subject = res
                        .get(urls::DRIVE_PROP)
                        .map(|v| v.to_string())
                        .unwrap_or_else(|_| res.get_subject().to_string());
                    match store.sync_policy().admit_decision(&drive_subject) {
                        crate::sync::policy::AdmitDecision::Admitted => {}
                        crate::sync::policy::AdmitDecision::NotEnrolled => {
                            // A drive nobody here has seen is either its owner
                            // setting one up or a stranger helping themselves to
                            // the disk. Only the policy can tell those apart, so
                            // ask it — and only for a drive being created, never
                            // as a way back in for one already refused.
                            //
                            // Whose signature this is has been checked by now
                            // (`validate_signature`, far above). When that check
                            // was skipped the commit did not come off the wire at
                            // all — it is initialization, a migration, or an
                            // import — so the writer is this node itself.
                            let writer = if opts.validate_signature {
                                crate::agents::ForAgent::AgentSubject(commit.signer.clone())
                            } else {
                                crate::agents::ForAgent::Sudo
                            };

                            let policy = store.sync_policy();

                            if is_new && store.may_enroll_drive(&drive_subject, &writer) {
                                tracing::info!(
                                    "Enrolling new drive {} for {}",
                                    drive_subject,
                                    writer
                                );
                                policy.enroll_drive(&drive_subject);
                            } else {
                                return Err(AtomicError::from(
                                    policy.not_enrolled_message(&drive_subject),
                                )
                                .with_code(crate::sync::protocol::error_code::SYNC_REJECTED));
                            }
                        }
                        crate::sync::policy::AdmitDecision::OverQuota => {
                            return Err(AtomicError::from(format!(
                                "Drive {drive_subject} has reached its storage quota on this node."
                            ))
                            .with_code(crate::sync::protocol::error_code::SYNC_REJECTED));
                        }
                    }
                }
            }
        } else {
            // Applied without rights checks (this device's own writes, peer
            // commits): `drive` still has to follow `parent`, or a resource
            // moved to another drive stays indexed, listed and synced under the
            // old one.
            derive_drive(store, &mut applied, is_new).await?;
        };
        if is_slot && !commit.destroy.unwrap_or(false) {
            if is_new {
                store.clear_tombstone(commit.subject.as_str());
            } else if slot_genesis.is_some() {
                // Another maker may turn out to be the first one.
                refile_atoms(
                    Some(&applied.resource_old),
                    &applied.resource_new,
                    urls::CREATED_BY,
                    &mut applied.add_atoms,
                    &mut applied.remove_atoms,
                );
            }
        }
        if !commit.destroy.unwrap_or(false) {
            // The commit's diff knows only the date an app wrote, which the
            // genesis certificate overrules.
            refile_atoms(
                (!is_new).then_some(&applied.resource_old),
                &applied.resource_new,
                urls::CREATED_AT,
                &mut applied.add_atoms,
                &mut applied.remove_atoms,
            );
        }
        // Check if all required props are there
        if opts.validate_schema {
            applied.resource_new.check_required_props(store).await?;
            // `envelopes` only exists with the `db` feature (clients such as
            // atomic-cli build without it and never store envelopes).
            #[cfg(feature = "db")]
            if applied.changed_props.contains(urls::RETENTION) {
                crate::envelopes::check_retention_value(&applied.resource_new)?;
            }
        }
        // Value constraints from the resource's classes, the shape of a
        // Class's own `constraints` map, and the datatype and `allowsOnly` of
        // each Property the commit changed (#2160). Reconcile writes snapshots
        // straight to the store and never gets here; peer commits opt out.
        if opts.validate_schema && opts.validate_constraints {
            crate::class_constraints::validate_constraints_prop(&applied.resource_new)?;
            crate::class_constraints::check_resource(store, &applied.resource_new).await?;
            crate::class_constraints::check_changed_properties(
                store,
                &applied.resource_new,
                &applied.changed_props,
            )
            .await?;
        }

        let commit_resource: Resource = commit.into_resource(store).await?;

        let destroyed = commit.destroy.unwrap_or(false);

        // Lenses derive values for the properties the doc does not really
        // hold. The index follows the derived values like real ones.
        if !destroyed {
            if let Some(lenses) = store.lens_index() {
                reconcile_lens_atoms(
                    &lenses,
                    (!is_new).then_some(&applied.resource_old),
                    &mut applied.resource_new,
                    &mut applied.add_atoms,
                    &mut applied.remove_atoms,
                );
            }
            // `lastCommit` is derived, never written into the doc: it is the
            // id of the envelope this commit keeps, set on the propvals only
            // (the stored row carries it from there; `Db::get_resource` serves
            // it on read). It used to be a ~100 byte server-peer Loro change
            // per commit. An unsigned write has no envelope: it leaves the
            // previous value (still the newest envelope), and only a resource
            // that has none yet gets the commit's own id, so clients can tell
            // it exists.
            let previous = (!is_new)
                .then(|| applied.resource_old.get(urls::LAST_COMMIT).ok().cloned())
                .flatten();
            let id = match (commit.signature.is_some(), previous) {
                (false, Some(previous)) => previous,
                _ => Value::AtomicUrl(commit_resource.get_subject().clone()),
            };
            applied.resource_new.set_derived_last_commit(id);
        }

        // Export what the doc gained during this apply — the author's ops and
        // the stamp above — for the live fan-out (`CommitResponse::fanout_delta`).
        let broadcast_update = applied
            .vv_before
            .as_ref()
            .and_then(|vv| applied.resource_new.export_updates_since(vv));

        Ok(CommitResponse {
            commit,
            add_atoms: applied.add_atoms,
            remove_atoms: applied.remove_atoms,
            commit_resource,
            resource_new: if destroyed {
                None
            } else {
                Some(applied.resource_new)
            },
            resource_old: if is_new {
                None
            } else {
                Some(applied.resource_old)
            },
            changed_props: applied.changed_props,
            source_id: opts.source_id.clone(),
            broadcast_update,
            vv_before: applied.vv_before,
        })
    }

    /// A signed destroy is a durable artifact: it sits on the tombstone,
    /// travels in `SYNC_DIFF.removeCommits`, and is re-sent to replicas that
    /// were offline. That is what makes it replayable against a subject
    /// that was legitimately recreated after the destroy. A destroy that
    /// predates the genesis of the resource it names cannot be about this
    /// resource. (`Db::apply_commit` separately refuses a destroy commit it
    /// has already stored.)
    fn reject_destroy_older_than_genesis(&self, resource_old: &Resource) -> AtomicResult<()> {
        // A slot can be made more than once: what counts is the last time. Its
        // two times are compared exactly, as bulk sync does, so that every
        // device ends up with the same answer, also when the app makes it
        // again within seconds.
        let is_slot = crate::identifiers::is_slot_id(self.subject.as_str());
        let allowance = if is_slot {
            0
        } else {
            ACCEPTABLE_TIME_DIFFERENCE
        };
        let made_at = if is_slot {
            crate::slot::made_at(&resource_old.build_state_doc()?)
        } else {
            None
        };
        let created_at = resource_old
            .get(urls::CREATED_AT)
            .and_then(|v| v.to_int())
            .ok();
        if let Some(genesis_at) = made_at.or(created_at) {
            if self.created_at + allowance < genesis_at {
                return Err(AtomicError::from(format!(
                    "Destroy commit for {} (created {}) predates the resource's genesis ({}); refusing replay",
                    self.subject, self.created_at, genesis_at
                ))
                .with_code(crate::sync::protocol::error_code::DESTROY_SETTLED));
            }
        }
        Ok(())
    }

    /// The counterpart of [`Self::reject_destroy_older_than_genesis`]: a
    /// genesis is as durable as a destroy (envelopes, bulk sync, an outbox
    /// that retransmits). One that was signed before the destroy this store
    /// holds for its subject describes the resource that was destroyed, not a
    /// new one. A re-create is signed after the destroy and passes.
    ///
    /// The two clocks may differ, so this has the same allowance as the
    /// counterpart. The genesis that this store has already applied is
    /// refused whatever its timestamp says (`Db::apply_commit`), as a stored
    /// destroy is.
    ///
    /// The refusal has its own code, `GENESIS_BEFORE_DESTROY`: unlike after a
    /// `GENESIS_COLLISION` the resource does not exist, so the sender has to
    /// be told that its write was not kept.
    fn reject_genesis_older_than_destroy(&self, store: &impl Storelike) -> AtomicResult<()> {
        if let Some(destroyed_at) = store.destroyed_at(self.subject.as_str()) {
            // A slot made before the destroy may be signed again after it. It
            // has to be newer, without an allowance: see the counterpart.
            let stale = if crate::identifiers::is_slot_id(self.subject.as_str()) {
                let made_at = self
                    .loro_update
                    .as_deref()
                    .and_then(crate::slot::made_at_of)
                    .unwrap_or(self.created_at);
                made_at.min(self.created_at) <= destroyed_at
            } else {
                self.created_at + ACCEPTABLE_TIME_DIFFERENCE < destroyed_at
            };
            if stale {
                return Err(AtomicError::from(format!(
                    "Genesis commit for {} (created {}) does not postdate the destroy of that subject ({}); refusing replay",
                    self.subject, self.created_at, destroyed_at
                ))
                .with_code(crate::sync::protocol::error_code::GENESIS_BEFORE_DESTROY));
            }
        }
        Ok(())
    }

    /// Checks if the Commit has been created in the future or if it is expired.
    #[tracing::instrument(skip_all)]
    pub fn validate_timestamp(&self) -> AtomicResult<()> {
        crate::utils::check_timestamp_in_past(self.created_at, ACCEPTABLE_TIME_DIFFERENCE)
    }

    /// Applies the Loro CRDT update and/or destroy to the Resource.
    /// Returns the diff as atoms for index updates, plus the set of changed property URLs.
    #[tracing::instrument(skip_all)]
    pub async fn apply_changes(&self, resource: Resource) -> AtomicResult<CommitApplied> {
        // The unedited resource keeps the document it was loaded with. With a
        // Loro update the edited one gets the merged document below, so it
        // starts from the property values alone.
        let resource_unedited = resource;
        let mut resource = if self.loro_update.is_some() {
            resource_unedited.clone_shallow()
        } else {
            resource_unedited.clone()
        };

        let mut remove_atoms: Vec<Atom> = Vec::new();
        let mut add_atoms: Vec<Atom> = Vec::new();
        let mut changed_props: HashSet<String> = HashSet::new();
        let mut imported_new_ops = false;
        let mut vv_before: Option<loro::VersionVector> = None;
        let mut imported_pending_ops = false;
        let mut changed_property_keys: Vec<String> = Vec::new();
        let mut datatypes_changed = false;
        let mut entry_changes: Vec<crate::chat_log::EntryChange> = Vec::new();

        if let Some(loro_update_bytes) = &self.loro_update {
            // Seed from the current resource state when no snapshot exists yet so
            // older resources can still apply snapshot/delta updates correctly.
            let loro_doc = resource_unedited.build_state_doc()?;

            // Whether the import actually advances the oplog tells idempotent
            // replay (every op already present → VV unchanged) apart from a
            // genuine new write. See the causality guard in `apply_commit`.
            let vv_map_before = loro_doc.oplog_vv_map();
            vv_before = Some(loro_doc.oplog_vv());

            // Import the update and compute the property-level diff for indexing
            let diff = loro_doc
                .import_update_with_diff(loro_update_bytes, &resource.get_subject().to_string())?;
            imported_new_ops = loro_doc.oplog_vv_map() != vv_map_before;
            imported_pending_ops = diff.imported_pending_ops;
            changed_property_keys = diff.changed_property_keys;
            datatypes_changed = diff.datatypes_changed;
            entry_changes = diff.entry_changes;

            // Validate the author's state as well as the merged state. Concurrent
            // LWW decisions may retain our baseline while accepting a stale value.
            // Reconstruct the incoming causal frontier so that losing metadata
            // cannot turn an import into an unchecked ordinary edit.
            if imported_new_ops
                && (resource_unedited.get(urls::IMPORT_BASELINE).is_ok()
                    || resource_unedited.get(urls::IMPORT_REFERENCE_REVIEW).is_ok()
                    || diff
                        .add_atoms
                        .iter()
                        .any(|atom| atom.property == urls::IMPORT_REFERENCE_REVIEW))
            {
                let meta = loro::LoroDoc::decode_import_blob_meta(loro_update_bytes, true)
                    .map_err(|e| format!("Invalid import update metadata: {e}"))?;
                let mut ends = loro::Frontiers::new();
                for (peer, counter) in meta.partial_end_vv.iter() {
                    if *counter > 0 {
                        ends.push(loro::ID::new(*peer, *counter - 1));
                    }
                }
                if !ends.is_empty() {
                    let intended_doc =
                        loro_doc.fork_at(&crate::loro::VersionID::from_frontiers(&ends))?;
                    let mut intended = resource_unedited.clone();
                    intended.apply_state_doc(intended_doc)?;
                    crate::import_identity::validate_baseline(Some(&resource_unedited), &intended)?;
                    crate::import_identity::validate_reference_review(
                        Some(&resource_unedited),
                        &intended,
                    )?;
                }
            }

            // Track which properties changed
            for atom in &diff.add_atoms {
                changed_props.insert(atom.property.clone());
            }
            for atom in &diff.remove_atoms {
                changed_props.insert(atom.property.clone());
            }

            add_atoms.extend(diff.add_atoms);
            remove_atoms.extend(diff.remove_atoms);

            // Rebuild the materialized resource state from the merged Loro doc so
            // deleted properties disappear from propvals as well.
            resource.apply_state_doc(loro_doc)?;
        }

        // Remove all atoms from index if destroy
        if let Some(destroy) = self.destroy {
            if destroy {
                for atom in resource.to_atoms().into_iter() {
                    remove_atoms.push(atom);
                }
            }
        }

        Ok(CommitApplied {
            resource_old: resource_unedited,
            resource_new: resource,
            add_atoms,
            remove_atoms,
            changed_props,
            imported_new_ops,
            vv_before,
            imported_pending_ops,
            changed_property_keys,
            datatypes_changed,
            entry_changes,
        })
    }

    /// Parses a signed JSON-AD commit straight into a [`Commit`], without
    /// building an Atomic Resource first. A genesis commit omits `subject`;
    /// it is derived from the signature. Unknown keys (`@id`, `isA`, ...)
    /// are ignored: only the fields below are signed.
    pub fn from_json_ad(json: &str) -> AtomicResult<Commit> {
        let map: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(json).map_err(|e| {
                crate::AtomicError::parse_error(&format!("Invalid JSON: {e}"), None, None)
            })?;
        Self::from_json_map(&map)
    }

    /// [`Commit::from_json_ad`] for an already parsed object.
    pub fn from_json_map(map: &serde_json::Map<String, serde_json::Value>) -> AtomicResult<Commit> {
        let bad = |msg: &str, prop: &str| crate::AtomicError::parse_error(msg, None, Some(prop));
        let text = |prop: &str| -> AtomicResult<Option<String>> {
            match map.get(prop) {
                None => Ok(None),
                Some(serde_json::Value::String(s)) => Ok(Some(s.clone())),
                Some(_) => Err(bad("must be a string", prop)),
            }
        };
        let flag = |prop: &str| -> AtomicResult<Option<bool>> {
            match map.get(prop) {
                None => Ok(None),
                Some(serde_json::Value::Bool(b)) => Ok(Some(*b)),
                Some(_) => Err(bad("must be a boolean", prop)),
            }
        };
        let url_of = |prop: &str| -> AtomicResult<Option<String>> {
            let found = text(prop)?;
            if let Some(url) = &found {
                crate::utils::check_valid_url(url)?;
            }
            Ok(found)
        };
        let signature = text(urls::SIGNATURE)?.ok_or_else(|| {
            crate::AtomicError::parse_error("No signature field in Commit.", None, None)
        })?;
        let subject = match url_of(urls::SUBJECT)? {
            Some(subject) => subject,
            None => crate::identifiers::resource_subject(&signature),
        };
        let created_at = map
            .get(urls::CREATED_AT)
            .and_then(|v| v.as_i64())
            .ok_or_else(|| bad("createdAt must be an integer", urls::CREATED_AT))?;
        let signer = url_of(SIGNER)?.ok_or_else(|| bad("signer is required", SIGNER))?;
        let loro_update = text(urls::LORO_UPDATE)?
            .map(|b64| {
                base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &b64)
                    .map_err(|e| format!("loroUpdate is not valid Base64: {e}"))
            })
            .transpose()?;
        Ok(Commit {
            subject: subject.into(),
            created_at,
            signer: signer.into(),
            loro_update,
            destroy: flag(urls::DESTROY)?,
            previous_commit: url_of(urls::PREVIOUS_COMMIT)?,
            is_genesis: flag(urls::IS_GENESIS)?,
            url: Some(crate::identifiers::commit_subject(&signature)),
            signature: Some(signature),
        })
    }

    /// Converts a Resource of a Commit into a Commit
    pub fn from_resource(resource: Resource) -> AtomicResult<Commit> {
        let subject = resource.get(urls::SUBJECT)?.to_string();
        let created_at = resource.get(urls::CREATED_AT)?.to_int()?;
        let signer = resource.get(SIGNER)?.to_string();
        let loro_update = match resource.get(urls::LORO_UPDATE) {
            Ok(Value::LoroDoc(bin)) => Some(bin.clone()),
            _ => None,
        };
        let destroy = match resource.get(urls::DESTROY) {
            Ok(found) => Some(found.to_bool()?),
            Err(_) => None,
        };
        let previous_commit = match resource.get(urls::PREVIOUS_COMMIT) {
            Ok(found) => Some(found.to_string()),
            Err(_) => None,
        };
        let is_genesis = match resource.get(urls::IS_GENESIS) {
            Ok(found) => Some(found.to_bool()?),
            Err(_) => None,
        };
        let signature = resource.get(urls::SIGNATURE)?.to_string();
        let url = Some(resource.get_subject().to_string());

        Ok(Commit {
            subject: subject.into(),
            created_at,
            signer: signer.into(),
            loro_update,
            destroy,
            previous_commit,
            is_genesis,
            signature: Some(signature),
            url,
        })
    }

    /// Converts the Commit into a Resource with Atomic Values.
    /// Creates an identifier using the server_url
    /// Works for both Signed and Unsigned Commits
    #[tracing::instrument(skip_all)]
    pub async fn into_resource(&self, _store: &impl Storelike) -> AtomicResult<Resource> {
        let commit_subject = match self.signature.as_ref() {
            Some(sig) => crate::identifiers::commit_subject(sig),
            None => {
                let now = crate::utils::now();
                format!("internal:/commitsUnsigned/{}", now)
            }
        };
        // With `isA: Commit` set from the start the resource is `is_native()`
        // from here on: every `set_unsafe` below takes the propval-only
        // branch and never materializes a Loro state doc. That is exactly
        // what keeps the commit's `loroUpdate` (its signed payload) from
        // being re-derived as a doc snapshot. Not `new_instance`, which reads
        // the Commit class from the store: every signature check comes here.
        let classes: Value = vec![urls::COMMIT.to_string()].into();
        let mut resource = Resource::from_propvals(
            std::iter::once((urls::IS_A.to_string(), classes)).collect(),
            commit_subject.into(),
        );
        resource.set_unsafe(
            urls::SUBJECT.into(),
            Value::new(self.subject.as_str(), &DataType::AtomicUrl)?,
        )?;
        resource.set_unsafe(
            urls::CREATED_AT.into(),
            Value::new(&self.created_at.to_string(), &DataType::Timestamp)?,
        )?;
        resource.set_unsafe(
            SIGNER.into(),
            Value::new(self.signer.as_str(), &DataType::AtomicUrl)?,
        )?;
        if let Some(destroy) = self.destroy {
            if destroy {
                resource.set_unsafe(urls::DESTROY.into(), true.into())?;
            }
        }
        if let Some(previous_commit) = &self.previous_commit {
            resource.set_unsafe(
                urls::PREVIOUS_COMMIT.into(),
                Value::AtomicUrl(previous_commit.clone().into()),
            )?;
        }
        if let Some(is_genesis) = self.is_genesis {
            resource.set_unsafe(urls::IS_GENESIS.into(), is_genesis.into())?;
        }
        if let Some(loro_update) = &self.loro_update {
            if !loro_update.is_empty() {
                resource.set_unsafe(
                    urls::LORO_UPDATE.into(),
                    Value::LoroDoc(loro_update.clone()),
                )?;
            }
        }
        if let Some(signature) = &self.signature {
            resource.set_unsafe(urls::SIGNATURE.into(), signature.clone().into())?;
        }
        Ok(resource)
    }

    pub fn get_subject(&self) -> &Subject {
        &self.subject
    }

    /// Generates a deterministic serialized JSON-AD representation of the Commit.
    /// Removes the signature from the object before serializing, since this function is used to check if the signature is correct.
    #[tracing::instrument(skip_all)]
    pub async fn serialize_deterministically_json_ad(
        &self,
        store: &impl Storelike,
    ) -> AtomicResult<String> {
        let mut commit_resource = self.into_resource(store).await?;
        // A deterministic serialization should not contain the hash (signature), since that would influence the hash.
        commit_resource.remove_propval(urls::SIGNATURE)?;

        let is_genesis_flag = self.is_genesis == Some(true);
        let has_previous = self.previous_commit.is_some();

        // The is_genesis flag is what distinguishes signing conventions
        // (genesis signs without `subject`; non-genesis signs with it),
        // so the two states must be internally consistent — but
        // `previous_commit` is no longer treated as a validation gate;
        // it's recorded as a propval for audit/history only.
        if is_genesis_flag && has_previous {
            return Err(format!(
                "Commit has is_genesis=true but also has a previous_commit ({}). A genesis commit cannot have a predecessor.",
                self.previous_commit.as_ref().unwrap()
            ).into());
        }

        // For genesis commits the subject is derived from the signature, so it
        // must not be part of the signed bytes (circular dependency).
        // is_genesis stays in the bytes so both sides sign/verify the same content.
        if is_genesis_flag {
            commit_resource.remove_propval(urls::SUBJECT)?;
        }
        let json_obj = crate::serialize::propvals_to_json_ad_map(
            commit_resource.get_propvals(),
            None,
            &store
                .get_base_domain()
                .unwrap_or_else(|| "internal".to_string()),
            false,
        )?;
        let json = serde_jcs::to_string(&json_obj)
            .map_err(|e| format!("Failed to serialize Commit: {}", e))?;
        Ok(json)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CommitBuilderJSON {
    pub subject: String,
    pub loro_update: Option<String>,
    pub destroy: bool,
    pub previous_commit: Option<String>,
}

/// Use this for creating Commits.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CommitBuilder {
    /// The subject URL that is to be modified by this Delta.
    pub subject: Subject,
    /// Property changes accumulated on the server side.
    /// These get converted to a Loro update at sign time.
    set: std::collections::HashMap<String, Value>,
    /// Properties to remove. Converted to Loro operations at sign time.
    remove: HashSet<String>,
    /// A Loro CRDT binary update (from client). Takes precedence over set/remove.
    loro_update: Option<Vec<u8>>,
    /// If set to true, deletes the entire resource
    destroy: bool,
    /// Optional audit pointer at an earlier envelope. Not a causal gate.
    previous_commit: Option<String>,
    /// Whether this is a genesis commit (the first commit for a DID resource).
    pub is_genesis: bool,
    /// See [`Self::set_genesis_date`].
    #[serde(default)]
    genesis_date: Option<i64>,
}

impl CommitBuilder {
    /// Start constructing a Commit.
    pub fn new(subject: Subject) -> Self {
        CommitBuilder {
            subject,
            set: HashMap::new(),
            remove: HashSet::new(),
            loro_update: None,
            destroy: false,
            previous_commit: None,
            is_genesis: false,
            genesis_date: None,
        }
    }

    /// The date (Unix ms) the genesis certificate gets instead of now, for
    /// something that was made before it could be stored.
    pub fn set_genesis_date(&mut self, at: i64) {
        self.genesis_date = Some(at);
    }

    pub fn from_commit_builder_json(commit_builder_json: CommitBuilderJSON) -> AtomicResult<Self> {
        let mut commit_builder = CommitBuilder::new(commit_builder_json.subject.into());

        commit_builder.destroy(commit_builder_json.destroy);

        if let Some(loro_b64) = commit_builder_json.loro_update {
            let bin = crate::agents::decode_base64(&loro_b64)
                .map_err(|e| format!("Invalid base64 in loro_update: {e}"))?;
            commit_builder.set_loro_update(bin);
        }

        Ok(commit_builder)
    }

    /// Returns true if this builder has any pending change that would
    /// produce a non-empty commit. Used by callers (`Resource::save`,
    /// `Resource::save_locally`) to skip a sign+apply round-trip when
    /// the caller asked to "save" a resource that hasn't been touched —
    /// `apply_commit` would otherwise reject the resulting empty commit
    /// with "no `loroUpdate` and is not a destroy", which surfaces as a
    /// hard error from idiomatic test code like
    /// `Resource::new_generate_subject(&store).save_locally(&store)`.
    pub fn has_changes(&self) -> bool {
        !self.set.is_empty()
            || !self.remove.is_empty()
            || self.loro_update.is_some()
            || self.destroy
    }

    /// Creates the Commit and signs it using a signature.
    /// Does not send it - see [atomic_lib::client::post_commit].
    /// Private key is the base64 encoded pkcs8 for the signer.
    pub async fn sign(
        mut self,
        agent: &crate::agents::Agent,
        store: &impl Storelike,
        resource: &Resource,
    ) -> AtomicResult<Commit> {
        // previousCommit is optional audit metadata. Callers that want a
        // chain put it on the builder; Loro is the causal authority.

        // If the resource has a live Loro doc but no snapshot was eagerly
        // exported to the commit builder, export it now (single export).
        // Skip when `set`/`remove` are pending — sign_at must merge those onto
        // `existing_loro_snapshot`. Exporting the live doc here would freeze a
        // stale snapshot and ignore commitbuilder.set (e.g. gallery folderId).
        //
        // The delta base is derived from the resource's *persisted* state
        // (`loroUpdate` propval), not the live doc: the live doc already holds
        // this commit's pending edits, so its own version would yield an empty
        // delta. See `AtomicLoroDoc::tokened_base_vv` for why not its full vv.
        let persisted_base: Option<Vec<u8>> = match resource.get(urls::LORO_UPDATE) {
            Ok(Value::LoroDoc(snapshot)) if !snapshot.is_empty() => Some(snapshot.clone()),
            _ => None,
        };
        let base_vv = persisted_base
            .as_deref()
            .and_then(|s| crate::loro::AtomicLoroDoc::from_snapshot(s).ok())
            .and_then(|d| d.tokened_base_vv());
        if self.loro_update.is_none() && self.set.is_empty() && self.remove.is_empty() {
            let delta = base_vv
                .as_ref()
                .and_then(|vv| resource.export_open_delta(vv));
            let all = || resource.export_open_delta(&Default::default());
            if let Some(update) = delta.or_else(all) {
                self.loro_update = Some(update);
            }
        }

        // Pass the resource's existing Loro snapshot so sign_at can build
        // incremental updates on top of it instead of creating a detached doc.
        //
        // Prefer the in-memory Loro doc over the persisted `loroUpdate` propval.
        // `push_list_item` (strokes) updates the live doc but not the propval
        // until after save. Using the propval here drops stroke edits when
        // `touch_date_edited` also dirtied the commit builder via `set_unsafe`.
        //
        // Fall back to propvals / build_state_doc for resources without a live doc.
        let existing_snapshot: Option<Vec<u8>> =
            resource
                .export_open_state()
                .or_else(|| match resource.get(urls::LORO_UPDATE) {
                    Ok(Value::LoroDoc(snapshot)) => Some(snapshot.clone()),
                    _ => resource
                        .build_state_doc()
                        .ok()
                        .map(|doc| doc.export_snapshot()),
                });

        let mut now = crate::utils::now();
        if self.destroy && crate::identifiers::is_slot_id(self.subject.as_str()) {
            // A slot that was made after its deletion stays, so by the clock of
            // this device it may not seem older than the slot it is about.
            let made_at = crate::slot::made_at(&resource.build_state_doc()?);
            now = now.max(made_at.unwrap_or(0));
        }
        sign_at(
            self,
            agent,
            now,
            store,
            existing_snapshot.as_deref(),
            base_vv,
        )
        .await
    }

    /// Set a property value. On sign, this gets converted to a Loro update.
    pub fn set(&mut self, prop: String, val: Value) {
        self.set.insert(prop, val);
    }

    /// Mark a property for removal. On sign, this gets converted to a Loro update.
    pub fn remove(&mut self, prop: String) {
        self.remove.insert(prop);
    }

    /// Appends a URL or nested Resource to a ResourceArray.
    pub fn push_propval(&mut self, property: &str, value: SubResource) -> AtomicResult<()> {
        let mut vec = match self.set.get(property) {
            Some(Value::ResourceArray(resources)) => resources.to_owned(),
            _ => Vec::new(),
        };
        vec.push(value);
        self.set.insert(property.into(), Value::ResourceArray(vec));
        Ok(())
    }

    /// Set a new subject for this Commit
    pub fn set_subject(&mut self, subject: Subject) {
        self.subject = subject;
    }

    /// Set a Loro CRDT binary update for this commit.
    pub fn set_loro_update(&mut self, update: Vec<u8>) {
        self.loro_update = Some(update);
    }

    /// Set an optional audit pointer at an earlier envelope. Not a causal gate.
    pub fn set_previous_commit(&mut self, previous_commit: String) {
        self.previous_commit = Some(previous_commit);
    }

    /// Whether the resource needs to be removed fully
    pub fn destroy(&mut self, destroy: bool) {
        self.destroy = destroy
    }
}

/// Signs a CommitBuilder at a specific unix timestamp.
/// `existing_loro_snapshot` is the resource's current Loro state, if any.
/// When provided, the set/remove operations are applied on top of it.
/// `base_vv` is what the receiver is
/// assumed to hold (`AtomicLoroDoc::tokened_base_vv` of the persisted state;
/// `existing_loro_snapshot` may extend that with pending live edits): when
/// given, the signed payload is the delta since it. Without it, a full snapshot
/// is created (appropriate for genesis commits or when no prior state exists).
#[tracing::instrument(skip_all)]
async fn sign_at(
    commitbuilder: CommitBuilder,
    agent: &crate::agents::Agent,
    sign_date: i64,
    store: &impl Storelike,
    existing_loro_snapshot: Option<&[u8]>,
    base_vv: Option<::loro::VersionVector>,
) -> AtomicResult<Commit> {
    // Build the Loro payload: merge set/remove onto existing state when present.
    // If both `loro_update` and set/remove are set, apply set/remove on top of the
    // builder update (import as snapshot or incremental — prefer full snapshot from
    // existing_loro_snapshot + set/remove when set/remove exist).
    let loro_update = if !commitbuilder.set.is_empty() || !commitbuilder.remove.is_empty() {
        let doc = if let Some(snapshot) = existing_loro_snapshot {
            crate::loro::AtomicLoroDoc::from_snapshot(snapshot)?
        } else if let Some(update) = &commitbuilder.loro_update {
            crate::loro::AtomicLoroDoc::from_snapshot(update)?
        } else {
            crate::loro::AtomicLoroDoc::new()
        };
        // Incremental loro_update from `sync_loro_changes_to_commit_builder`
        // (stroke appends) must be merged before applying commitbuilder.set.
        if let Some(update) = &commitbuilder.loro_update {
            let _ = doc.import_update(update);
        }
        for (prop, val) in &commitbuilder.set {
            doc.set_property(prop, val)?;
        }
        for prop in &commitbuilder.remove {
            doc.remove_property(prop)?;
        }
        // One tokened change per commit, like the browser: history buckets
        // versions by it and the envelope is attributed to it.
        doc.commit_with_message(&format!(
            "c-{:x}-{}",
            crate::utils::now(),
            crate::utils::random_string(6)
        ));
        match base_vv {
            // Existing state: ship only what this commit added, so the
            // envelope does not grow with the document.
            Some(vv) => Some(doc.export_updates_since(&vv)),
            // Genesis / no prior state: the whole history.
            None => Some(doc.export_all_updates()),
        }
    } else {
        commitbuilder.loro_update
    };

    let mut commit = Commit {
        subject: commitbuilder.subject,
        signer: agent.subject.clone(),
        loro_update,
        destroy: Some(commitbuilder.destroy),
        created_at: sign_date,
        previous_commit: commitbuilder.previous_commit,
        is_genesis: if commitbuilder.is_genesis {
            Some(true)
        } else {
            None
        },
        signature: None,
        url: None,
    };
    let stringified = commit
        .serialize_deterministically_json_ad(store)
        .await
        .map_err(|e| format!("Failed serializing commit: {}", e))?;
    let signature = crate::agents::sign_as(agent, stringified.as_bytes())
        .await
        .map_err(|e| {
            format!(
                "Failed to sign message for resource {} with agent {}: {}",
                commit.subject, agent.subject, e
            )
        })?;
    commit.signature = Some(signature);
    Ok(commit)
}

/// Signs a string using a base64 encoded ed25519 private key. Outputs a base64 encoded ed25519 signature.
#[tracing::instrument(skip_all)]
pub fn sign_message(message: &str, private_key: &str, public_key: &str) -> AtomicResult<String> {
    let private_key_bytes = decode_base64(private_key)
        .map_err(|e| format!("Failed decoding private key {}: {}", private_key, e))?;
    let public_key_bytes = decode_base64(public_key)
        .map_err(|e| format!("Failed decoding public key {}: {}", public_key, e))?;
    let seed: [u8; 32] = private_key_bytes
        .try_into()
        .map_err(|_| "Ed25519 private key must be 32 bytes")?;
    let signing_key = ed25519_dalek::SigningKey::from_bytes(&seed);
    // Verify the public key matches
    let derived_public = signing_key.verifying_key();
    if derived_public.as_bytes() != public_key_bytes.as_slice() {
        return Err("Public key does not match private key".into());
    }
    use ed25519_dalek::Signer;
    let message_bytes = message.as_bytes();
    let signature = signing_key.sign(message_bytes);
    Ok(encode_base64(&signature.to_bytes()))
}

/// The amount of milliseconds that a Commit signature is valid for.
pub(crate) const ACCEPTABLE_TIME_DIFFERENCE: i64 = 10000;

/// Whether two Loro values are equal once `atomic:` and the legacy `did:ad:`
/// spelling of an identifier are treated as one. A client on the canonical
/// scheme re-sending a reference stored in the legacy spelling lost LWW to
/// itself; that is an already-applied write, not a client that never read the
/// resource. Genuinely different identifiers or values still differ.
fn same_up_to_scheme(a: &loro::LoroValue, b: &loro::LoroValue) -> bool {
    use loro::LoroValue;
    match (a, b) {
        (LoroValue::String(x), LoroValue::String(y)) => {
            crate::identifiers::canonicalize_scheme(x) == crate::identifiers::canonicalize_scheme(y)
        }
        (LoroValue::List(x), LoroValue::List(y)) => {
            x.len() == y.len() && x.iter().zip(y.iter()).all(|(x, y)| same_up_to_scheme(x, y))
        }
        _ => a == b,
    }
}

#[cfg(test)]
mod test {
    lazy_static::lazy_static! {
        pub static ref OPTS: CommitOpts = CommitOpts {
            validate_schema: true,
            validate_constraints: true,
            validate_signature: true,
            validate_timestamp: true,
            validate_loro_causality: true,
            validate_rights: false,
            validate_for_agent: None,
            update_index: true,
            source_id: None,
        };
    }

    use super::*;
    use crate::{agents::Agent, Store, Storelike};

    #[tokio::test]
    async fn agent_and_commit() {
        let store = Store::init().await.unwrap();
        store.set_base_url("http://localhost:9883");
        store.populate().await.unwrap();
        let agent = store.create_agent(Some("test_actor")).await.unwrap();
        let subject = "https://localhost/new_thing";
        let resource = Resource::new(subject.into());
        let mut commitbuiler = crate::commit::CommitBuilder::new(subject.into());
        let property1 = crate::urls::DESCRIPTION;
        let value1 = Value::new("Some value", &DataType::Markdown).unwrap();
        commitbuiler.set(property1.into(), value1.clone());
        let property2 = crate::urls::SHORTNAME;
        let value2 = Value::new("someval", &DataType::Slug).unwrap();
        commitbuiler.set(property2.into(), value2);
        let commit = commitbuiler.sign(&agent, &store, &resource).await.unwrap();
        let _created_resource = store.apply_commit(commit, &OPTS).await.unwrap();

        let resource = store.get_resource(&subject.into()).await.unwrap();
        assert!(resource.get(property1).unwrap().to_string() == value1.to_string());
    }

    #[tokio::test]
    async fn serialize_commit() {
        let store = Store::init().await.unwrap();
        store.set_base_url("http://localhost:9883");
        store.populate().await.unwrap();
        // Build a Loro update with some properties
        let doc = crate::loro::AtomicLoroDoc::new();
        doc.set_property(urls::SHORTNAME, &Value::String("shortname".into()))
            .unwrap();
        doc.set_property(urls::DESCRIPTION, &Value::String("Some description".into()))
            .unwrap();
        let loro_update = doc.export_snapshot();

        let commit = Commit {
            subject: "https://localhost/test".into(),
            created_at: 1603638837,
            signer: "https://localhost/author".into(),
            loro_update: Some(loro_update),
            previous_commit: None,
            is_genesis: None,
            destroy: None,
            signature: None,
            url: None,
        };
        let serialized = commit
            .serialize_deterministically_json_ad(&store)
            .await
            .unwrap();
        // Verify deterministic: serialize twice, must match
        let serialized2 = commit
            .serialize_deterministically_json_ad(&store)
            .await
            .unwrap();
        assert_eq!(serialized, serialized2);
        // Must contain loroUpdate and core fields
        assert!(serialized.contains("loroUpdate"));
        assert!(serialized.contains("https://atomicdata.dev/properties/signer"));
    }

    /// Regression: `sign()` must not export a stale live Loro snapshot when the
    /// commit builder still has `set` entries (e.g. gallery `folderId` moves).
    #[tokio::test]
    async fn sign_merges_commit_set_onto_existing_loro_snapshot() {
        let store = Store::init().await.unwrap();
        store.set_base_url("http://localhost:9883");
        store.populate().await.unwrap();
        let agent = store.create_agent(Some("folder_signer")).await.unwrap();

        const FOLDER_PROP: &str = "https://atomicdata.dev/ontology/canvas/folderId";
        let mut resource = Resource::new("https://localhost/canvas-folder-sign-test".into());
        let doc = crate::loro::AtomicLoroDoc::new();
        doc.set_property(crate::urls::NAME, &Value::String("Test canvas".into()))
            .unwrap();
        let snapshot = doc.export_snapshot();
        resource
            .set_unsafe(crate::urls::LORO_UPDATE.into(), Value::LoroDoc(snapshot))
            .unwrap();
        resource.ensure_materialized().unwrap();

        resource
            .set_unsafe(
                FOLDER_PROP.into(),
                Value::String("did:ad:folder:test".into()),
            )
            .unwrap();

        let commit = resource
            .get_commit_builder()
            .clone()
            .sign(&agent, &store, &resource)
            .await
            .unwrap();
        let update = commit
            .loro_update
            .as_ref()
            .expect("commit should carry loroUpdate");
        let merged = crate::loro::AtomicLoroDoc::from_snapshot(update).unwrap();
        let props = merged.get_all_properties();
        assert!(
            props.contains_key(FOLDER_PROP),
            "signed commit must include folderId in Loro state, keys: {:?}",
            props.keys().collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn signature_matches() {
        let store = Store::init().await.unwrap();
        store.set_base_url("http://localhost:9883");
        let private_key = "CapMWIhFUT+w7ANv9oCPqrHrwZpkP2JhzF9JnyT6WcI="; // ggignore
        let agent = Agent::new_from_private_key(None, private_key).unwrap();
        assert_eq!(
            agent.subject,
            // base64url (URL_SAFE_NO_PAD): agent DIDs must be URL-safe.
            "atomic:agent:7LsjMW5gOfDdJzK_atgjQ1t20J_rw8MjVg6xwqm-h8U"
        );
        store
            .add_resource(&agent.to_resource().unwrap())
            .await
            .unwrap();
        let subject = "https://localhost/new_thing";
        let mut commitbuilder = crate::commit::CommitBuilder::new(subject.into());
        let property1 = crate::urls::DESCRIPTION;
        let value1 = Value::new("Some value", &DataType::String).unwrap();
        commitbuilder.set(property1.into(), value1);
        let property2 = crate::urls::SHORTNAME;
        let value2 = Value::new("someval", &DataType::String).unwrap();
        commitbuilder.set(property2.into(), value2);
        let commit = sign_at(commitbuilder, &agent, 0, &store, None, None)
            .await
            .unwrap();
        let serialized = commit
            .serialize_deterministically_json_ad(&store)
            .await
            .unwrap();

        // Commits now use loroUpdate instead of set
        assert!(
            serialized.contains("loroUpdate"),
            "Commit should contain loroUpdate, got: {}",
            serialized
        );
        assert!(
            !serialized.contains("\"set\""),
            "Commit should not contain legacy set field"
        );
        // Verify signature is valid
        commit.validate_signature(&store).await.unwrap();
    }

    #[test]
    fn signature_basics() {
        let private_key = "CapMWIhFUT+w7ANv9oCPqrHrwZpkP2JhzF9JnyT6WcI="; // ggignore
        let public_key = "7LsjMW5gOfDdJzK/atgjQ1t20J/rw8MjVg6xwqm+h8U=";
        // base64url (URL_SAFE_NO_PAD) — `sign_message` emits this form.
        let signature_expected = "YtDR_xo0272LHNBQtDer4LekzdkfUANFTI0eHxZhITXnbC3j0LCqDWhr6itNvo4tFnep6DCbev5OKAHH89-TDA";
        let message = "val";
        let signature = sign_message(message, private_key, public_key).unwrap();
        assert_eq!(signature, signature_expected);
    }

    #[tokio::test]
    async fn invalid_subjects() {
        let store = Store::init().await.unwrap();
        store.set_base_url("http://localhost:9883");
        store.populate().await.unwrap();
        let agent = store.create_agent(Some("test_actor")).await.unwrap();
        let resource = Resource::new("https://localhost/test_resource".into());

        // Helper — commits now must carry a loro_update (enforced by
        // validate_and_build_response). Attach an empty-but-present Loro doc
        // so the test exercises subject validation, not Loro absence.
        let minimal_loro = || {
            let doc = crate::loro::AtomicLoroDoc::new();
            doc.export_snapshot()
        };

        // Note: "invalid URL" now parses as Subject::Internal, which is valid
        // in the in-memory Store. Subject validation is handled by the Subject type itself.
        {
            let subject = "https://localhost/?q=invalid";
            let mut commitbuilder = crate::commit::CommitBuilder::new(subject.into());
            commitbuilder.set_loro_update(minimal_loro());
            let commit = commitbuilder.sign(&agent, &store, &resource).await.unwrap();
            store.apply_commit(commit, &OPTS).await.unwrap_err();
        }
        {
            let subject = "https://localhost/valid";
            let mut commitbuilder = crate::commit::CommitBuilder::new(subject.into());
            commitbuilder.set_loro_update(minimal_loro());
            let commit = commitbuilder.sign(&agent, &store, &resource).await.unwrap();
            store.apply_commit(commit, &OPTS).await.unwrap();
        }
        {
            // A did:ad: subject with a subpath is structurally invalid.
            // sign() requires is_genesis=true for a new DID resource, so we
            // set that here. apply_commit then rejects the subpath as
            // "Invalid DID".
            let subject = "did:ad:cbXxQGm7UBBS5JPvl/NR/p9RJNbSMUjvA7lRYQt9lZvKZrU1FBo6Icl5uctr7i1AMZ/mElWZ3X1dApo5ifzmBg==/subpath";
            let mut commitbuilder = crate::commit::CommitBuilder::new(subject.into());
            commitbuilder.is_genesis = true;
            commitbuilder.set_loro_update(minimal_loro());
            let commit = commitbuilder.sign(&agent, &store, &resource).await.unwrap();
            let err = store.apply_commit(commit, &OPTS).await.unwrap_err();
            assert!(
                err.to_string().contains("Invalid DID"),
                "Expected Invalid DID error, got: {}",
                err
            );
        }
    }

    // ── DID commit tests ────────────────────────────────────────────────────

    /// Helper: build a store with a known agent whose private key we control.
    async fn store_with_known_agent() -> (crate::Store, Agent) {
        let store = Store::init().await.unwrap();
        store.set_base_url("http://localhost:9883");
        store.populate().await.unwrap();
        let private_key = "CapMWIhFUT+w7ANv9oCPqrHrwZpkP2JhzF9JnyT6WcI="; // ggignore
        let agent = Agent::new_from_private_key(None, private_key).unwrap();
        store
            .add_resource(&agent.to_resource().unwrap())
            .await
            .unwrap();
        (store, agent)
    }

    /// A creation signs a Loro update. One that signed a snapshot (every
    /// creation before 2026-12, and any client that has not updated) still
    /// verifies, applies and gives the same resource.
    #[tokio::test]
    async fn a_creation_signs_an_update_and_a_signed_snapshot_still_applies() {
        let agent = Agent::new(Some("creator")).unwrap();
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::DRIVE.into()]),
        );
        builder.set(urls::NAME.into(), Value::String("Created".into()));
        builder.set(urls::DESCRIPTION.into(), Value::Markdown("*text*".into()));
        builder.set(
            urls::WRITE.into(),
            Value::ResourceArray(vec![agent.subject.to_string().into()]),
        );
        let opts = CommitOpts {
            validate_signature: true,
            validate_schema: true,
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };
        let new_db = crate::Db::init_temp("creation_update").await.unwrap();
        let commit = Commit::create_did(builder, &agent, &new_db).await.unwrap();
        let update = commit.loro_update.clone().unwrap();
        let span = crate::loro::AtomicLoroDoc::update_span(&update).unwrap();
        assert!(!span.snapshot, "a creation signs an update");

        // The same creation as an older client signed it.
        let old_db = crate::Db::init_temp("creation_snapshot").await.unwrap();
        let mut legacy = commit.clone();
        let snapshot = crate::loro::AtomicLoroDoc::from_snapshot(&update)
            .unwrap()
            .export_snapshot();
        assert!(
            crate::loro::AtomicLoroDoc::update_span(&snapshot)
                .unwrap()
                .snapshot
        );
        legacy.loro_update = Some(snapshot);
        legacy.signature = None;
        let signed = legacy
            .serialize_deterministically_json_ad(&old_db)
            .await
            .unwrap();
        legacy.signature = Some(
            crate::agents::sign_as(&agent, signed.as_bytes())
                .await
                .unwrap(),
        );
        assert_ne!(legacy.signature, commit.signature);

        let subject = commit.subject.clone();
        assert_eq!(legacy.subject, subject, "the id comes from the certificate");
        new_db.apply_commit(commit, &opts).await.unwrap();
        old_db.apply_commit(legacy, &opts).await.unwrap();
        let state = |db: &crate::Db| {
            let bytes = db.get_loro_snapshot_bytes(&subject.pure_id()).unwrap();
            let doc = crate::loro::AtomicLoroDoc::from_snapshot(&bytes).unwrap();
            (doc.get_all_properties(), doc.get_all_datatypes())
        };
        let (properties, datatypes) = state(&new_db);
        assert_eq!(
            properties[urls::NAME],
            loro::LoroValue::from("Created"),
            "{properties:?}"
        );
        assert!(properties.contains_key(urls::GENESIS));
        assert_eq!((properties, datatypes), state(&old_db));
    }

    /// Creating a new `did:ad:` resource via genesis commit should succeed and
    /// the resulting resource subject must start with `did:ad:`.
    #[tokio::test]
    async fn did_genesis_commit_creates_resource() {
        let (store, agent) = store_with_known_agent().await;
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::DESCRIPTION.into(),
            Value::new("hello", &DataType::Markdown).unwrap(),
        );
        let commit = Commit::create_did(builder, &agent, &store).await.unwrap();
        assert!(
            commit.subject.is_did(),
            "genesis subject should be a DID, got {}",
            commit.subject
        );
        assert!(!commit.subject.is_agent_did());
        let opts = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            ..CommitOpts::no_validations_no_index()
        };
        let result = store.apply_commit(commit, &opts).await.unwrap();
        let new_subject = result
            .resource_new
            .as_ref()
            .map(|r| r.get_subject().to_string())
            .unwrap_or_default();
        assert!(
            crate::identifiers::is_resource_id(&new_subject),
            "created resource subject should be an atomic: resource, got: {}",
            new_subject
        );

        // Verify the resource is actually retrievable from the store
        let stored = store
            .get_resource(&new_subject.as_str().into())
            .await
            .expect("DID resource should be retrievable after genesis commit");
        assert_eq!(
            stored.get(crate::urls::DESCRIPTION).unwrap().to_string(),
            "hello",
            "Stored resource should have the description from the commit"
        );
    }

    /// Two devices holding the same key mint the same personal-drive DID.
    /// Applying both geneses merges the Loro docs instead of rejecting the
    /// second as "already exists".
    #[tokio::test]
    async fn repeat_private_drive_genesis_merges() {
        let (store, agent) = store_with_known_agent().await;
        let pubkey: [u8; 32] = crate::agents::decode_base64(&agent.public_key)
            .unwrap()
            .try_into()
            .unwrap();
        let cert = crate::genesis::GenesisCert::for_private_drive(pubkey);
        let opts = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            validate_loro_causality: true,
            ..CommitOpts::no_validations_no_index()
        };

        let mut first = CommitBuilder::new("placeholder".into());
        first.set(
            crate::urls::IS_A.into(),
            Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
        );
        first.set(
            crate::urls::NAME.into(),
            Value::String("Device A home".into()),
        );
        first.set(
            crate::urls::WRITE.into(),
            Value::ResourceArray(vec![agent.subject.to_string().into()]),
        );
        let commit_a = Commit::create_did_with_cert(first, &agent, &store, Some(cert.clone()))
            .await
            .unwrap();
        let subject = commit_a.subject.clone();
        assert_eq!(
            subject.to_string(),
            crate::genesis::GenesisCert::private_drive_subject(agent.private_key.as_ref().unwrap())
                .unwrap()
        );
        store.apply_commit(commit_a, &opts).await.unwrap();

        let mut second = CommitBuilder::new("placeholder".into());
        second.set(
            crate::urls::IS_A.into(),
            Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
        );
        second.set(
            crate::urls::NAME.into(),
            Value::String("Device B home".into()),
        );
        second.set(
            crate::urls::DESCRIPTION.into(),
            Value::String("from the second device".into()),
        );
        second.set(
            crate::urls::WRITE.into(),
            Value::ResourceArray(vec![agent.subject.to_string().into()]),
        );
        let commit_b = Commit::create_did_with_cert(second, &agent, &store, Some(cert))
            .await
            .unwrap();
        assert_eq!(commit_b.subject, subject);
        store
            .apply_commit(commit_b, &opts)
            .await
            .expect("repeat genesis for the same personal-drive DID must merge");

        let merged = store.get_resource(&subject).await.unwrap();
        assert_eq!(
            merged.get(crate::urls::DESCRIPTION).unwrap().to_string(),
            "from the second device",
            "property only set on the second device must survive the merge"
        );
        assert!(merged.get(crate::urls::NAME).is_ok());
        assert_eq!(
            merged
                .get(crate::urls::IS_A)
                .unwrap()
                .to_subjects(None)
                .unwrap()[0],
            crate::urls::DRIVE
        );
    }

    /// A repeat genesis whose every value loses to the resource's current
    /// state must still be accepted.
    ///
    /// The device that created the drive keeps a stashed genesis commit. Rename
    /// the drive, and that stash now says `name = "My drive"` while the stored
    /// state says the chosen name. It contributes new ops but changes no atom,
    /// which is exactly the shape the causality guard rejects — so the client
    /// re-posted it every 30 seconds for as long as the app stayed open.
    #[tokio::test]
    async fn repeat_genesis_losing_every_value_is_accepted() {
        let (store, agent) = store_with_known_agent().await;
        let pubkey: [u8; 32] = crate::agents::decode_base64(&agent.public_key)
            .unwrap()
            .try_into()
            .unwrap();
        let cert = crate::genesis::GenesisCert::for_private_drive(pubkey);
        let opts = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            validate_loro_causality: true,
            ..CommitOpts::no_validations_no_index()
        };

        let mut genesis = CommitBuilder::new("placeholder".into());
        genesis.set(
            crate::urls::IS_A.into(),
            Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
        );
        genesis.set(crate::urls::NAME.into(), Value::String("My drive".into()));
        genesis.set(
            crate::urls::WRITE.into(),
            Value::ResourceArray(vec![agent.subject.to_string().into()]),
        );
        let first = Commit::create_did_with_cert(genesis, &agent, &store, Some(cert.clone()))
            .await
            .unwrap();
        let subject = first.subject.clone();
        store.apply_commit(first, &opts).await.unwrap();

        // The user names their home drive.
        let stored = store.get_resource(&subject).await.unwrap();
        let mut rename = CommitBuilder::new(subject.clone());
        rename.set(
            crate::urls::NAME.into(),
            Value::String("Joeps drijf".into()),
        );
        let rename = rename.sign(&agent, &store, &stored).await.unwrap();
        store.apply_commit(rename, &opts).await.unwrap();

        // Another device mints the same cert — same DID, creation defaults.
        // Every propval it carries now loses to the rename.
        let mut stale = CommitBuilder::new("placeholder".into());
        stale.set(
            crate::urls::IS_A.into(),
            Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
        );
        stale.set(crate::urls::NAME.into(), Value::String("My drive".into()));
        stale.set(
            crate::urls::WRITE.into(),
            Value::ResourceArray(vec![agent.subject.to_string().into()]),
        );
        let stale = Commit::create_did_with_cert(stale, &agent, &store, Some(cert))
            .await
            .unwrap();
        assert_eq!(stale.subject, subject);

        store
            .apply_commit(stale, &opts)
            .await
            .expect("a repeat genesis that changes nothing must be accepted, not retried forever");

        let merged = store.get_resource(&subject).await.unwrap();
        assert_eq!(
            merged.get(crate::urls::NAME).unwrap().to_string(),
            "Joeps drijf",
            "the chosen name must survive the repeat genesis"
        );
    }

    /// The same materialization, arriving WITHOUT the `is_genesis` flag, must
    /// merge too.
    ///
    /// Whether a second device's from-scratch doc drains as a genesis or as an
    /// ordinary commit is an accident of which client path exported it. Seen in
    /// the field as a 500 loop on the owner's own home drive, posted from their
    /// second browser: the commit carried the creation defaults, every one lost
    /// to stored state, and the causality guard read that as silent data loss.
    /// The cert is what decides — it verifies against this subject and names
    /// this signer, so it can only be the same author.
    #[tokio::test]
    async fn repeat_materialization_merges_even_when_not_flagged_genesis() {
        let (store, agent) = store_with_known_agent().await;
        let pubkey: [u8; 32] = crate::agents::decode_base64(&agent.public_key)
            .unwrap()
            .try_into()
            .unwrap();
        let cert = crate::genesis::GenesisCert::for_private_drive(pubkey);
        let opts = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            validate_loro_causality: true,
            ..CommitOpts::no_validations_no_index()
        };

        let defaults = |builder: &mut CommitBuilder| {
            builder.set(
                crate::urls::IS_A.into(),
                Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
            );
            builder.set(crate::urls::NAME.into(), Value::String("My drive".into()));
            builder.set(
                crate::urls::WRITE.into(),
                Value::ResourceArray(vec![agent.subject.to_string().into()]),
            );
        };

        let mut genesis = CommitBuilder::new("placeholder".into());
        defaults(&mut genesis);
        let first = Commit::create_did_with_cert(genesis, &agent, &store, Some(cert.clone()))
            .await
            .unwrap();
        let subject = first.subject.clone();
        store.apply_commit(first, &opts).await.unwrap();

        let stored = store.get_resource(&subject).await.unwrap();
        let mut rename = CommitBuilder::new(subject.clone());
        rename.set(crate::urls::NAME.into(), Value::String("Home".into()));
        let rename = rename.sign(&agent, &store, &stored).await.unwrap();
        store.apply_commit(rename, &opts).await.unwrap();

        // Second device: same cert, same defaults — but drained as an ordinary
        // commit, so `is_genesis` never gets set.
        let mut second = CommitBuilder::new("placeholder".into());
        defaults(&mut second);
        let mut second = Commit::create_did_with_cert(second, &agent, &store, Some(cert))
            .await
            .unwrap();
        assert_eq!(second.subject, subject);
        second.is_genesis = None;
        // Re-sign: the flag is part of the signed payload.
        let stringified = second
            .serialize_deterministically_json_ad(&store)
            .await
            .unwrap();
        second.signature = Some(
            sign_message(
                &stringified,
                &agent.private_key.clone().unwrap(),
                &agent.public_key,
            )
            .unwrap(),
        );

        store.apply_commit(second, &opts).await.expect(
            "a repeat materialization is the same author by construction — merge it, do not \
             refuse it as silent data loss",
        );

        let merged = store.get_resource(&subject).await.unwrap();
        assert_eq!(
            merged.get(crate::urls::NAME).unwrap().to_string(),
            "Home",
            "the chosen name must survive the second device's defaults"
        );
    }

    /// A genesis retry without a verifiable cert still fails — only a
    /// same-signer, same-subject cert is treated as a merge.
    #[tokio::test]
    async fn repeat_genesis_without_cert_is_still_rejected() {
        let (store, agent) = store_with_known_agent().await;
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(crate::urls::NAME.into(), Value::String("once".into()));
        let genesis = Commit::create_did(builder, &agent, &store).await.unwrap();
        let subject = genesis.subject.clone();
        let opts = CommitOpts {
            validate_signature: false,
            validate_timestamp: false,
            validate_rights: false,
            ..CommitOpts::no_validations_no_index()
        };
        store.apply_commit(genesis, &opts).await.unwrap();

        let loro_doc = crate::loro::AtomicLoroDoc::new();
        loro_doc
            .set_property(crate::urls::NAME, &Value::String("twice".into()))
            .unwrap();
        let retry = Commit {
            subject: subject.clone(),
            signer: agent.subject.clone(),
            loro_update: Some(loro_doc.export_snapshot()),
            destroy: Some(false),
            created_at: crate::utils::now(),
            previous_commit: None,
            is_genesis: Some(true),
            signature: Some("not-checked".into()),
            url: None,
        };
        let err = store.apply_commit(retry, &opts).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::sync::protocol::error_code::GENESIS_COLLISION,
            "expected the old reject, got: {err}"
        );
    }

    /// Loro-only genesis commit (empty set map, only loroUpdate) — mimics browser behavior.
    /// The resource should be stored and retrievable with materialized properties.
    #[tokio::test]
    async fn did_loro_only_genesis_commit_stores_resource() {
        let (store, agent) = store_with_known_agent().await;

        // Build a Loro doc with properties (mimics browser-side Loro)
        let loro_doc = crate::loro::AtomicLoroDoc::new();
        loro_doc
            .set_property(crate::urls::NAME, &Value::String("My Table".into()))
            .unwrap();
        loro_doc
            .set_property(
                crate::urls::DESCRIPTION,
                &Value::String("A test table".into()),
            )
            .unwrap();
        loro_doc
            .set_property(
                crate::urls::PUBLIC_KEY,
                &Value::String(agent.public_key.clone()),
            )
            .unwrap();

        // Export as snapshot (this is what the browser sends for genesis)
        let snapshot = loro_doc.export_snapshot();

        // Create a CommitBuilder with ONLY loroUpdate (no set map)
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set_loro_update(snapshot);

        let commit = Commit::create_did(builder, &agent, &store).await.unwrap();
        let did_subject = commit.subject.clone();

        assert!(
            commit.loro_update.is_some(),
            "commit should have loroUpdate"
        );

        let opts = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };

        let result = store.apply_commit(commit, &opts).await.unwrap();
        assert!(result.resource_new.is_some(), "should have resource_new");

        // THE KEY TEST: verify the resource is retrievable from the store
        let stored = store
            .get_resource(&did_subject.as_str().into())
            .await
            .expect("Loro-only DID resource should be retrievable after commit");

        assert_eq!(
            stored.get(crate::urls::NAME).unwrap().to_string(),
            "My Table",
            "Name should be materialized from Loro"
        );
        assert_eq!(
            stored.get(crate::urls::DESCRIPTION).unwrap().to_string(),
            "A test table",
            "Description should be materialized from Loro"
        );
    }

    /// A follow-up commit to a `did:ad:` resource (after genesis) should
    /// succeed when signed by the same agent.
    #[tokio::test]
    async fn did_followup_commit_succeeds() {
        let (store, agent) = store_with_known_agent().await;
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::DESCRIPTION.into(),
            Value::new("v1", &DataType::Markdown).unwrap(),
        );
        let genesis = Commit::create_did(builder, &agent, &store).await.unwrap();
        let did_subject = genesis.subject.clone();
        let _genesis_url = genesis.url.clone();
        let opts_no_rights = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            ..CommitOpts::no_validations_no_index()
        };
        store.apply_commit(genesis, &opts_no_rights).await.unwrap();

        // Load the existing resource and edit on top of its Loro state
        let mut resource = store
            .get_resource(&did_subject.as_str().into())
            .await
            .unwrap();
        resource
            .set_unsafe(
                crate::urls::DESCRIPTION.into(),
                Value::new("v2", &DataType::Markdown).unwrap(),
            )
            .unwrap();
        let update = resource
            .get_commit_builder()
            .clone()
            .sign(&agent, &store, &resource)
            .await
            .unwrap();
        store.apply_commit(update, &opts_no_rights).await.unwrap();

        let updated = store
            .get_resource(&did_subject.as_str().into())
            .await
            .unwrap();
        assert_eq!(
            updated.get(crate::urls::DESCRIPTION).unwrap().to_string(),
            "v2"
        );
    }

    /// The server stamps `lastCommit` after importing a commit. That stamp is
    /// an op under the server's own peer, and a peer that boots from the
    /// stored snapshot builds its next edit on top of it. The author only
    /// ever gets its own commit echoed back; if that echo is the commit's raw
    /// bytes, the author lacks the stamp, the peer's edit parks as pending
    /// and the document stops being live for the author. `fanout_delta` is
    /// what the echo must carry.
    #[tokio::test]
    async fn fanout_delta_lets_the_author_apply_a_peer_edit_built_on_the_stored_snapshot() {
        let (store, agent) = store_with_known_agent().await;
        let agent_subject: Subject = format!("did:ad:agent:{}", agent.public_key).into();

        let author = crate::loro::AtomicLoroDoc::new();
        author
            .set_property(urls::PUBLIC_KEY, &Value::String(agent.public_key.clone()))
            .unwrap();
        author
            .set_property(urls::IS_A, &Value::ResourceArray(vec![urls::AGENT.into()]))
            .unwrap();

        let mut builder = CommitBuilder::new(agent_subject.clone());
        builder.set_loro_update(author.export_snapshot());
        builder.is_genesis = true;
        let empty_resource = Resource::new(agent_subject.to_string());
        let genesis = builder.sign(&agent, &store, &empty_resource).await.unwrap();

        let opts = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };
        let response = store.apply_commit(genesis, &opts).await.unwrap();

        // The echo of the author's own commit, as the live channel fans it out.
        let echo = response
            .fanout_delta()
            .expect("a Loro commit fans out a delta")
            .to_vec();
        assert_ne!(
            Some(echo.as_slice()),
            response.commit.loro_update.as_deref(),
            "the fan-out must carry more than the author's own bytes: the server's stamp"
        );
        author.import_update(&echo).unwrap();

        // A second peer boots from what the server stored and edits on top.
        let stored = store.get_resource(&agent_subject).await.unwrap();
        let peer = stored.build_state_doc().unwrap();
        let peer_before = peer.oplog_vv();
        peer.set_property(urls::NAME, &Value::String("typed by the peer".into()))
            .unwrap();
        let peer_delta = peer.export_updates_since(&peer_before);

        author.import_update(&peer_delta).unwrap();
        assert_eq!(
            author.get_string_property(urls::NAME),
            Some("typed by the peer".into()),
            "the author must apply the peer's edit without a catch-up fetch"
        );
    }

    /// Agent DID genesis commit should succeed even though get_resource()
    /// returns a synthetic "just-in-time" agent. The Loro snapshot must be
    /// persisted so follow-up commits can merge deltas correctly.
    #[tokio::test]
    async fn agent_did_genesis_and_followup_persists_loro() {
        let (store, agent) = store_with_known_agent().await;

        let agent_subject: Subject = format!("did:ad:agent:{}", agent.public_key).into();

        // Build a genesis Loro doc (mimics browser's handleNew)
        let loro_doc = crate::loro::AtomicLoroDoc::new();
        loro_doc
            .set_property(urls::PUBLIC_KEY, &Value::String(agent.public_key.clone()))
            .unwrap();
        loro_doc
            .set_property(urls::IS_A, &Value::ResourceArray(vec![urls::AGENT.into()]))
            .unwrap();
        let genesis_snapshot = loro_doc.export_snapshot();
        let genesis_version = loro_doc.oplog_vv();

        // Create the genesis commit via CommitBuilder (agent DIDs have a known subject)
        let mut builder = CommitBuilder::new(agent_subject.clone());
        builder.set_loro_update(genesis_snapshot);
        builder.is_genesis = true;
        let empty_resource = Resource::new(agent_subject.to_string());
        let genesis = builder.sign(&agent, &store, &empty_resource).await.unwrap();

        let opts = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };

        let result = store.apply_commit(genesis, &opts).await.unwrap();
        let genesis_commit_url = result.commit_resource.get_subject().to_string();
        assert!(
            result.resource_new.is_some(),
            "genesis should produce resource_new"
        );

        // Verify the stored resource has a loroUpdate
        let stored = store.get_resource(&agent_subject).await.unwrap();
        assert!(
            stored.get(urls::LORO_UPDATE).is_ok(),
            "Agent resource should have loroUpdate after genesis"
        );
        assert_eq!(
            stored.get(urls::PUBLIC_KEY).unwrap().to_string(),
            agent.public_key,
        );

        // Now create a follow-up commit that adds properties (mimics persistAgentAfterInvite)
        let loro_doc2 = crate::loro::AtomicLoroDoc::new();
        loro_doc2
            .import_update(&loro_doc.export_snapshot())
            .unwrap();
        loro_doc2
            .set_property(urls::NAME, &Value::String("Test Agent".into()))
            .unwrap();
        loro_doc2
            .set_property(urls::DESCRIPTION, &Value::String("My private drive".into()))
            .unwrap();
        let delta = loro_doc2.export_updates_since(&genesis_version);

        let mut builder2 = CommitBuilder::new(agent_subject.clone());
        builder2.set_loro_update(delta);
        builder2.previous_commit = Some(genesis_commit_url);
        let followup = builder2.sign(&agent, &store, &stored).await.unwrap();

        let result2 = store.apply_commit(followup, &opts).await.unwrap();
        assert!(result2.resource_new.is_some());

        // THE KEY ASSERTION: the follow-up properties must be materialized
        let stored2 = store.get_resource(&agent_subject).await.unwrap();
        assert_eq!(
            stored2.get(urls::NAME).unwrap().to_string(),
            "Test Agent",
            "Name from follow-up commit should be persisted"
        );
        assert_eq!(
            stored2.get(urls::DESCRIPTION).unwrap().to_string(),
            "My private drive",
            "Description from follow-up commit should be persisted"
        );
        assert_eq!(
            stored2.get(urls::PUBLIC_KEY).unwrap().to_string(),
            agent.public_key,
            "publicKey from genesis should still be present"
        );
    }

    #[tokio::test]
    async fn loro_update_without_stored_snapshot_seeds_from_propvals_and_removes_deleted_props() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/loro_seeded_resource";

        let mut existing = Resource::new(subject.into());
        existing
            .set_unsafe(
                crate::urls::NAME.into(),
                Value::String("Before delete".into()),
            )
            .unwrap();
        existing
            .set_unsafe(
                crate::urls::DESCRIPTION.into(),
                Value::String("Delete me".into()),
            )
            .unwrap();

        let base_doc = crate::loro::AtomicLoroDoc::new();
        base_doc
            .set_property(crate::urls::NAME, &Value::String("Before delete".into()))
            .unwrap();
        base_doc
            .set_property(crate::urls::DESCRIPTION, &Value::String("Delete me".into()))
            .unwrap();

        let client_doc =
            crate::loro::AtomicLoroDoc::from_snapshot(&base_doc.export_snapshot()).unwrap();
        client_doc
            .remove_property(crate::urls::DESCRIPTION)
            .unwrap();
        client_doc
            .set_property(crate::urls::NAME, &Value::String("After delete".into()))
            .unwrap();

        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(client_doc.export_snapshot());
        let commit = builder.sign(&agent, &store, &existing).await.unwrap();

        let applied = commit.apply_changes(existing).await.unwrap();
        let updated = applied.resource_new;

        assert_eq!(
            updated.get(crate::urls::NAME).unwrap().to_string(),
            "After delete"
        );
        assert!(
            updated.get(crate::urls::DESCRIPTION).is_err(),
            "deleted properties should be removed from materialized propvals"
        );
        assert!(
            matches!(
                updated.get(crate::urls::LORO_UPDATE),
                Ok(Value::LoroDoc(snapshot)) if !snapshot.is_empty()
            ),
            "updated resource should keep a persisted Loro snapshot"
        );
    }

    #[tokio::test]
    async fn did_child_keeps_parent_and_can_be_edited_with_inherited_write_rights() {
        let (store, agent) = store_with_known_agent().await;

        let drive_subject = "did:ad:test-drive";
        let mut drive = Resource::new(drive_subject.into());
        drive
            .set_unsafe(
                crate::urls::IS_A.into(),
                Value::ResourceArray(vec![crate::urls::DRIVE.to_string().into()]),
            )
            .unwrap();
        drive
            .set_unsafe(
                crate::urls::WRITE.into(),
                Value::ResourceArray(vec![agent.subject.to_string().into()]),
            )
            .unwrap();
        store.add_resource(&drive).await.unwrap();

        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::PARENT.into(),
            Value::AtomicUrl(drive_subject.into()),
        );
        builder.set(
            crate::urls::NAME.into(),
            Value::String("First version".into()),
        );

        let genesis = Commit::create_did(builder, &agent, &store).await.unwrap();
        let did_subject = genesis.subject.clone();

        let opts_with_rights = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: true,
            validate_for_agent: Some(agent.subject.to_string()),
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };

        store
            .apply_commit(genesis, &opts_with_rights)
            .await
            .unwrap();

        let created = store.get_resource(&did_subject).await.unwrap();
        // Added as `did:ad:`, materialized in the canonical spelling.
        assert_eq!(
            created.get(crate::urls::PARENT).unwrap().to_string(),
            crate::identifiers::canonicalize_scheme(drive_subject)
        );

        let mut updated_resource = created.clone();
        updated_resource
            .set_unsafe(
                crate::urls::DESCRIPTION.into(),
                Value::String("Second version".into()),
            )
            .unwrap();
        let update = updated_resource
            .get_commit_builder()
            .clone()
            .sign(&agent, &store, &updated_resource)
            .await
            .unwrap();

        store.apply_commit(update, &opts_with_rights).await.unwrap();

        let updated = store.get_resource(&did_subject).await.unwrap();
        assert_eq!(
            updated.get(crate::urls::PARENT).unwrap().to_string(),
            crate::identifiers::canonicalize_scheme(drive_subject)
        );
        assert_eq!(
            updated.get(crate::urls::DESCRIPTION).unwrap().to_string(),
            "Second version"
        );
    }

    /// Regression test for a real vulnerability: the admission-gate's agent
    /// exemption must key off the commit's actual subject structure
    /// (`is_agent_did`), never off a claimed `IS_A` propval. `IS_A` is an
    /// ordinary, fully client-controlled property (the `Agent` class has no
    /// required props gating it), so a version of the gate that trusted `IS_A`
    /// let any client skip drive-enrollment/quota checks entirely by tagging
    /// arbitrary data `IS_A: [Agent]`.
    #[cfg(feature = "db")]
    #[tokio::test]
    async fn admission_gate_rejects_spoofed_agent_tag_on_unenrolled_drive() {
        use crate::sync::policy::AllowlistPolicy;
        use std::sync::Arc;
        use std::time::Duration;

        let db = crate::Db::init_temp("gate_spoof_test").await.unwrap();
        let (agent, drive_subject) = db.setup("Alice").await.unwrap();

        // Managed node with an empty allowlist and no bootstrap grace: nothing
        // is enrolled, so any non-agent drive write must be rejected outright.
        let policy = Arc::new(AllowlistPolicy::new());
        policy.set_grace(Duration::ZERO);
        db.set_sync_policy(policy);

        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::PARENT.into(),
            Value::AtomicUrl(drive_subject.clone().into()),
        );
        // The spoof: claim to be an Agent so a naive check would exempt this
        // commit from the gate, even though the subject is an ordinary
        // resource under `drive_subject`, not an agent DID.
        builder.set(
            crate::urls::IS_A.into(),
            Value::ResourceArray(vec![crate::urls::AGENT.to_string().into()]),
        );
        let commit = Commit::create_did(builder, &agent, &db).await.unwrap();

        let opts_with_rights = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: true,
            validate_for_agent: Some(agent.subject.to_string()),
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };

        let result = db.apply_commit(commit, &opts_with_rights).await;
        assert!(
            result.is_err(),
            "a spoofed IS_A: [Agent] tag must not bypass the drive-enrollment gate"
        );
    }

    /// Companion to the spoof-rejection test above: a genuine agent DID commit
    /// (the commit's own subject is `did:ad:agent:…`) must still be admitted
    /// even when its "drive" isn't enrolled — agents are legitimately outside
    /// the enrollment model.
    #[cfg(feature = "db")]
    #[tokio::test]
    async fn admission_gate_admits_real_agent_did_on_unenrolled_node() {
        use crate::sync::policy::AllowlistPolicy;
        use std::sync::Arc;
        use std::time::Duration;

        let db = crate::Db::init_temp("gate_real_agent_test").await.unwrap();
        let (agent, _drive_subject) = db.setup("Alice").await.unwrap();

        let policy = Arc::new(AllowlistPolicy::new());
        policy.set_grace(Duration::ZERO);
        db.set_sync_policy(policy);

        // The agent updates its own DID resource — a legitimate agent write,
        // unrelated to any enrolled drive.
        let mut agent_resource = db.get_resource(&agent.subject).await.unwrap();
        agent_resource
            .set_unsafe(crate::urls::NAME.into(), Value::String("Alice R.".into()))
            .unwrap();
        let commit = agent_resource
            .get_commit_builder()
            .clone()
            .sign(&agent, &db, &agent_resource)
            .await
            .unwrap();

        let opts_with_rights = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: true,
            validate_for_agent: Some(agent.subject.to_string()),
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };

        db.apply_commit(commit, &opts_with_rights)
            .await
            .expect("a real agent DID commit must be exempt from the drive-enrollment gate");
    }

    /// F11 (planning/unified-sync.md): a rights-checked genesis commit for a
    /// subject that was previously destroyed (and thus tombstoned, to stop
    /// bulk-sync from resurrecting it) must clear that tombstone — otherwise
    /// the legitimate re-create is invisible to future `SYNC_PUSH`/`SYNC_VV`
    /// bulk-sync with other replicas forever, since `is_tombstoned` keeps
    /// skipping it there.
    #[cfg(feature = "db")]
    #[tokio::test]
    async fn genesis_commit_clears_stale_tombstone_on_own_subject() {
        let db = crate::Db::init_temp("f11_clear_tombstone_test")
            .await
            .unwrap();
        let (agent, drive_subject) = db.setup("Alice").await.unwrap();

        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::PARENT.into(),
            Value::AtomicUrl(drive_subject.into()),
        );
        builder.set(crate::urls::NAME.into(), Value::String("Reborn".into()));
        let genesis = Commit::create_did(builder, &agent, &db).await.unwrap();
        let subject = genesis.subject.clone();

        // Simulate a prior local deletion of this exact subject.
        crate::sync::tombstones::record_tombstone(&db, subject.as_str());
        assert!(crate::sync::tombstones::is_tombstoned(
            &db,
            subject.as_str()
        ));

        let opts_with_rights = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: true,
            validate_for_agent: Some(agent.subject.to_string()),
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };
        db.apply_commit(genesis, &opts_with_rights).await.unwrap();

        assert!(
            !crate::sync::tombstones::is_tombstoned(&db, subject.as_str()),
            "F11: a rights-checked genesis re-create must clear a stale tombstone on its own subject"
        );
    }

    /// A refusal carries its code from where it is raised; no layer reads the
    /// message to find out what it was.
    #[tokio::test]
    async fn lookup_refusals_carry_their_code() {
        use crate::sync::protocol::error_code;
        let (store, _agent) = store_with_known_agent().await;

        let class = store.get_class("https://localhost/no-such-class").await;
        assert_eq!(class.unwrap_err().code, error_code::MISSING_CLASS);

        let mut orphan = Resource::new("https://localhost/orphan".into());
        orphan
            .set_unsafe(
                urls::PARENT.into(),
                Value::AtomicUrl("https://localhost/no-such-parent".into()),
            )
            .unwrap();
        let parent = orphan.get_parent(&store).await;
        assert_eq!(parent.unwrap_err().code, error_code::MISSING_PARENT);
    }

    /// Tampering with the signature of an otherwise valid commit must be
    /// rejected when signature validation is enabled.
    #[tokio::test]
    async fn tampered_signature_is_rejected() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/tamper_target";
        let resource = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set(
            crate::urls::DESCRIPTION.into(),
            Value::new("legit", &DataType::Markdown).unwrap(),
        );
        let mut commit = builder.sign(&agent, &store, &resource).await.unwrap();
        // Flip the first character of the signature to invalidate it.
        commit.signature = Some(format!("XXXX{}", &commit.signature.unwrap()[4..]));

        let opts = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            ..CommitOpts::no_validations_no_index()
        };
        let err = store.apply_commit(commit, &opts).await.unwrap_err();
        assert_eq!(
            err.code,
            crate::sync::protocol::error_code::INVALID_SIGNATURE,
            "{err}"
        );
        assert!(
            err.to_string().to_lowercase().contains("signature"),
            "expected a signature error, got: {}",
            err
        );
    }

    /// Signing a commit with agent B but writing to a resource that agent A
    /// created (and owns) must fail signature validation.
    #[tokio::test]
    async fn wrong_agent_signature_is_rejected() {
        let (store, agent_a) = store_with_known_agent().await;
        let agent_b = store.create_agent(Some("agent_b")).await.unwrap();

        let subject = "https://localhost/agent_a_resource";
        let resource = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set(
            crate::urls::DESCRIPTION.into(),
            Value::new("by agent_a", &DataType::Markdown).unwrap(),
        );
        // Sign with agent_b but claim agent_a signed it by manually overriding the signer.
        let mut commit = builder.sign(&agent_b, &store, &resource).await.unwrap();
        commit.signer = agent_a.subject.clone();

        let opts = CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: false,
            ..CommitOpts::no_validations_no_index()
        };
        let err = store.apply_commit(commit, &opts).await.unwrap_err();
        assert!(
            err.to_string().to_lowercase().contains("signature"),
            "expected a signature error, got: {}",
            err
        );
    }

    /// A genesis commit's deterministic serialization must NOT include `@id`,
    /// so that the subject (= the signature) is not part of the signed bytes.
    #[tokio::test]
    async fn genesis_deterministic_serialization_excludes_id() {
        let (store, agent) = store_with_known_agent().await;
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::DESCRIPTION.into(),
            Value::new("test", &DataType::Markdown).unwrap(),
        );
        let commit = Commit::create_did(builder, &agent, &store).await.unwrap();
        let serialized = commit
            .serialize_deterministically_json_ad(&store)
            .await
            .unwrap();
        assert!(
            !serialized.contains("@id"),
            "deterministic serialization must not contain @id, got: {}",
            serialized
        );
    }

    /// Regression: renaming a resource with two sequential commits should
    /// persist the SECOND name. Previously observed symptom: the client types
    /// "New Drive" one character at a time, each keystroke sends a commit,
    /// but only the first one sticks — the stored name remains "N".
    ///
    /// This exercises the real `store.apply_commit` path (not just
    /// `apply_changes`) so persistence + rehydration are part of the test.
    #[tokio::test]
    async fn two_sequential_commits_both_land() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/rename_target";

        // Commit 1: create resource with name="N"
        let client_doc = crate::loro::AtomicLoroDoc::new();
        client_doc
            .set_property(crate::urls::NAME, &Value::String("N".into()))
            .unwrap();
        client_doc
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        client_doc
            .set_property(crate::urls::SHORTNAME, &Value::String("n".into()))
            .unwrap();
        client_doc
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();

        let empty = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(client_doc.export_snapshot());
        let commit1 = builder.sign(&agent, &store, &empty).await.unwrap();
        store.apply_commit(commit1, &OPTS).await.unwrap();

        let after_first = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(
            after_first.get(crate::urls::NAME).unwrap().to_string(),
            "N",
            "commit 1 should set name to N"
        );

        // Commit 2: rename to "Ne" — same Loro doc (incremental), so the
        // exported snapshot represents one op of the same peer ID.
        client_doc
            .set_property(crate::urls::NAME, &Value::String("Ne".into()))
            .unwrap();
        let mut builder2 = CommitBuilder::new(subject.into());
        builder2.set_loro_update(client_doc.export_snapshot());
        // previousCommit is optional audit metadata; the TS client still
        // sets it, but sign() does not auto-fill a causal chain.
        let commit2 = builder2.sign(&agent, &store, &after_first).await.unwrap();
        store.apply_commit(commit2, &OPTS).await.unwrap();

        let after_second = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(
            after_second.get(crate::urls::NAME).unwrap().to_string(),
            "Ne",
            "commit 2 should rename name to Ne — if this fails, sequential commits aren't merging properly"
        );
    }

    #[tokio::test]
    async fn body_merge_with_restored_properties_passes_causality_guard() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/body_merge_guard";
        let opts = CommitOpts {
            validate_schema: false,
            validate_constraints: false,
            validate_signature: true,
            validate_timestamp: false,
            validate_loro_causality: true,
            validate_rights: false,
            validate_for_agent: None,
            update_index: true,
            source_id: None,
        };
        let original = crate::loro::AtomicLoroDoc::new();
        original
            .set_property(crate::urls::NAME, &Value::String("Original".into()))
            .unwrap();
        original
            .doc()
            .get_map("doc")
            .insert("intro", "Original body")
            .unwrap();
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(original.export_snapshot());
        let first = builder
            .sign(&agent, &store, &Resource::new(subject.into()))
            .await
            .unwrap();
        store.apply_commit(first, &opts).await.unwrap();
        let stored = store.get_resource(&subject.into()).await.unwrap();
        let original = stored.build_state_doc().unwrap();
        let fork = crate::loro::AtomicLoroDoc::new();
        fork.import_update(&original.export_snapshot()).unwrap();
        let before = original.oplog_vv();
        fork.set_property(crate::urls::NAME, &Value::String("Fork".into()))
            .unwrap();
        fork.set_property(
            "https://atomicdata.dev/properties/originalSubject",
            &Value::String(subject.into()),
        )
        .unwrap();
        fork.doc()
            .get_map("doc")
            .insert("added", "Fork body edit")
            .unwrap();
        original.import_update(&fork.export_snapshot()).unwrap();
        original
            .set_property(crate::urls::NAME, &Value::String("Original".into()))
            .unwrap();
        original
            .remove_property("https://atomicdata.dev/properties/originalSubject")
            .unwrap();
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(original.export_updates_since(&before));
        let merged = builder.sign(&agent, &store, &stored).await.unwrap();
        store
            .apply_commit(merged, &opts)
            .await
            .expect("body changes are not a lost property write");
        let after = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(
            after.get(crate::urls::NAME).unwrap().to_string(),
            "Original"
        );
        assert_eq!(
            after
                .build_state_doc()
                .unwrap()
                .doc()
                .get_map("doc")
                .get("added")
                .unwrap()
                .get_deep_value(),
            loro::LoroValue::from("Fork body edit")
        );
    }

    /// Re-applying a commit the server has already applied must be accepted
    /// as an idempotent replay — NOT rejected as a silent LWW loss. The
    /// browser outbox relies on this when it retransmits a commit. The
    /// causality guard distinguishes "ops already in the oplog" (accept)
    /// from "new ops that lost LWW" (reject).
    #[tokio::test]
    async fn idempotent_commit_replay_is_accepted() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/idempotent_replay_target";

        // Causality guard ON, previous-commit check OFF — matches the real
        // `/commit` apply path (a replay legitimately carries a stale
        // `previousCommit`, so that check is not the gate under test).
        let opts = CommitOpts {
            validate_schema: true,
            validate_constraints: true,
            validate_signature: true,
            validate_timestamp: false,
            validate_loro_causality: true,
            validate_rights: false,
            validate_for_agent: None,
            update_index: true,
            source_id: None,
        };

        // Commit 1: create the resource.
        let client_doc = crate::loro::AtomicLoroDoc::new();
        client_doc
            .set_property(crate::urls::NAME, &Value::String("Original".into()))
            .unwrap();
        client_doc
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        client_doc
            .set_property(crate::urls::SHORTNAME, &Value::String("orig".into()))
            .unwrap();
        client_doc
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();
        let empty = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(client_doc.export_snapshot());
        let commit1 = builder.sign(&agent, &store, &empty).await.unwrap();
        store.apply_commit(commit1, &opts).await.unwrap();

        // Commit 2: a rename.
        let after_first = store.get_resource(&subject.into()).await.unwrap();
        client_doc
            .set_property(crate::urls::NAME, &Value::String("Renamed".into()))
            .unwrap();
        let mut builder2 = CommitBuilder::new(subject.into());
        builder2.set_loro_update(client_doc.export_snapshot());
        let commit2 = builder2.sign(&agent, &store, &after_first).await.unwrap();

        // Apply commit 2, then RE-APPLY the identical commit. Its ops are
        // already in the resource's oplog, so the second apply must be
        // accepted (idempotent replay), not rejected.
        store.apply_commit(commit2.clone(), &opts).await.unwrap();
        store
            .apply_commit(commit2, &opts)
            .await
            .expect("idempotent replay of an already-applied commit must be accepted");

        let after = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(
            after.get(crate::urls::NAME).unwrap().to_string(),
            "Renamed",
            "state must be unchanged by the idempotent replay",
        );
    }

    /// Class `constraints` are enforced on commits, a bad map is refused when
    /// the Class is written, and a peer-style apply (`validate_constraints`
    /// off) keeps what another node already accepted.
    #[tokio::test]
    async fn class_constraints_are_enforced_on_commits() {
        let (store, agent) = store_with_known_agent().await;
        let opts = CommitOpts {
            validate_schema: true,
            validate_constraints: true,
            validate_signature: true,
            validate_timestamp: false,
            validate_loro_causality: false,
            validate_rights: false,
            validate_for_agent: None,
            update_index: true,
            source_id: None,
        };
        let class_subject = "https://localhost/constrained_class";

        async fn commit_doc(
            store: &crate::Store,
            agent: &crate::agents::Agent,
            subject: &str,
            props: &[(&str, Value)],
            opts: &CommitOpts,
        ) -> AtomicResult<()> {
            let doc = crate::loro::AtomicLoroDoc::new();
            for (prop, value) in props {
                doc.set_property(prop, value)?;
            }
            let mut builder = CommitBuilder::new(subject.into());
            builder.set_loro_update(doc.export_snapshot());
            let commit = builder
                .sign(agent, store, &Resource::new(subject.into()))
                .await?;
            store.apply_commit(commit, opts).await.map(|_| ())
        }

        let class_props = |constraints: serde_json::Value| {
            vec![
                (
                    crate::urls::IS_A,
                    Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
                ),
                (crate::urls::SHORTNAME, Value::String("constrained".into())),
                (crate::urls::DESCRIPTION, Value::String("desc".into())),
                (crate::urls::CONSTRAINTS, Value::Json(constraints)),
            ]
        };

        let bad = commit_doc(
            &store,
            &agent,
            "https://localhost/bad_class",
            &class_props(serde_json::json!({ crate::urls::NAME: { "minimun": 1 } })),
            &opts,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(bad.contains("Unknown constraint keyword"), "{bad}");

        commit_doc(
            &store,
            &agent,
            class_subject,
            &class_props(serde_json::json!({ crate::urls::NAME: { "maxLength": 3 } })),
            &opts,
        )
        .await
        .unwrap();

        let instance = |name: &str| {
            vec![
                (
                    crate::urls::IS_A,
                    Value::ResourceArray(vec![class_subject.to_string().into()]),
                ),
                (crate::urls::NAME, Value::String(name.into())),
            ]
        };

        commit_doc(
            &store,
            &agent,
            "https://localhost/ok_inst",
            &instance("abc"),
            &opts,
        )
        .await
        .unwrap();

        let err = commit_doc(
            &store,
            &agent,
            "https://localhost/long_inst",
            &instance("abcd"),
            &opts,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(
            err.contains("Value for name breaks maxLength on class constrained:"),
            "{err}"
        );

        let peer_opts = CommitOpts {
            validate_constraints: false,
            ..opts.clone()
        };
        commit_doc(
            &store,
            &agent,
            "https://localhost/peer_inst",
            &instance("abcd"),
            &peer_opts,
        )
        .await
        .unwrap();
    }

    /// A client commit is refused when a property it changes breaks its
    /// Property's datatype or `allowsOnly` (#2160). Untouched bad data does not
    /// block an edit, a class `constraints` map may allow more options than
    /// the Property, and a peer-style apply keeps what it gets.
    #[tokio::test]
    async fn property_datatype_and_allows_only_are_enforced_on_client_commits() {
        let (store, agent) = store_with_known_agent().await;
        let opts = CommitOpts {
            validate_schema: true,
            validate_constraints: true,
            validate_signature: true,
            validate_timestamp: false,
            validate_loro_causality: false,
            validate_rights: false,
            validate_for_agent: None,
            update_index: true,
            source_id: None,
        };
        let count_prop = "https://localhost/properties/count";
        let color_prop = "https://localhost/properties/color";
        let notes_prop = "https://localhost/properties/notes";
        let red = "https://localhost/colors/red";
        let blue = "https://localhost/colors/blue";

        for (subject, name, datatype, allows) in [
            (count_prop, "count", crate::urls::INTEGER, None),
            (color_prop, "color", crate::urls::ATOMIC_URL, Some(red)),
            (notes_prop, "notes", crate::urls::MARKDOWN, None),
        ] {
            let mut p = Resource::new(subject.into());
            p.set_unsafe(
                crate::urls::IS_A.into(),
                Value::ResourceArray(vec![crate::urls::PROPERTY.to_string().into()]),
            )
            .unwrap();
            p.set_unsafe(crate::urls::SHORTNAME.into(), Value::String(name.into()))
                .unwrap();
            p.set_unsafe(
                crate::urls::DESCRIPTION.into(),
                Value::String("desc".into()),
            )
            .unwrap();
            p.set_unsafe(
                crate::urls::DATATYPE_PROP.into(),
                Value::AtomicUrl(datatype.into()),
            )
            .unwrap();
            if let Some(allows) = allows {
                p.set_unsafe(
                    crate::urls::ALLOWS_ONLY.into(),
                    Value::ResourceArray(vec![allows.into()]),
                )
                .unwrap();
            }
            store.add_resource(&p).await.unwrap();
        }

        async fn commit_doc(
            store: &crate::Store,
            agent: &crate::agents::Agent,
            subject: &str,
            props: &[(&str, Value)],
            opts: &CommitOpts,
        ) -> AtomicResult<()> {
            let doc = crate::loro::AtomicLoroDoc::new();
            for (prop, value) in props {
                doc.set_property(prop, value)?;
            }
            let mut builder = CommitBuilder::new(subject.into());
            builder.set_loro_update(doc.export_snapshot());
            let commit = builder
                .sign(agent, store, &Resource::new(subject.into()))
                .await?;
            store.apply_commit(commit, opts).await.map(|_| ())
        }
        let name = |n: &str| (crate::urls::NAME, Value::String(n.into()));

        commit_doc(
            &store,
            &agent,
            "https://localhost/ok",
            &[
                name("ok"),
                (count_prop, Value::Integer(3)),
                (color_prop, Value::AtomicUrl(red.into())),
                (notes_prop, Value::Markdown("# hi".into())),
            ],
            &opts,
        )
        .await
        .unwrap();

        // What a JavaScript client writes: the number as a double, the
        // Markdown untagged.
        let doc = crate::loro::AtomicLoroDoc::new();
        doc.set_property(crate::urls::NAME, &Value::String("js".into()))
            .unwrap();
        let props = doc.doc().get_map("properties");
        props.insert(count_prop, 3.0f64).unwrap();
        props.insert(notes_prop, "plain text").unwrap();
        doc.commit();
        let mut builder = CommitBuilder::new("https://localhost/js".into());
        builder.set_loro_update(doc.export_snapshot());
        let commit = builder
            .sign(
                &agent,
                &store,
                &Resource::new("https://localhost/js".into()),
            )
            .await
            .unwrap();
        store.apply_commit(commit, &opts).await.unwrap();

        let err = commit_doc(
            &store,
            &agent,
            "https://localhost/wrong_type",
            &[name("x"), (count_prop, Value::String("three".into()))],
            &opts,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(err.contains("Value for count breaks datatype"), "{err}");

        let err = commit_doc(
            &store,
            &agent,
            "https://localhost/wrong_choice",
            &[name("x"), (color_prop, Value::AtomicUrl(blue.into()))],
            &opts,
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(err.contains("Value for color breaks allowsOnly"), "{err}");

        // A class may offer more options than the Property: its map wins.
        let class_subject = "https://localhost/palette";
        commit_doc(
            &store,
            &agent,
            class_subject,
            &[
                (
                    crate::urls::IS_A,
                    Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
                ),
                (crate::urls::SHORTNAME, Value::String("palette".into())),
                (crate::urls::DESCRIPTION, Value::String("desc".into())),
                (
                    crate::urls::CONSTRAINTS,
                    Value::Json(serde_json::json!({ color_prop: { "enum": [red, blue] } })),
                ),
            ],
            &opts,
        )
        .await
        .unwrap();
        commit_doc(
            &store,
            &agent,
            "https://localhost/blue_in_palette",
            &[
                (
                    crate::urls::IS_A,
                    Value::ResourceArray(vec![class_subject.to_string().into()]),
                ),
                name("x"),
                (color_prop, Value::AtomicUrl(blue.into())),
            ],
            &opts,
        )
        .await
        .unwrap();

        // A peer-style apply keeps the bad value.
        let peer_opts = CommitOpts {
            validate_constraints: false,
            ..opts.clone()
        };
        commit_doc(
            &store,
            &agent,
            "https://localhost/legacy",
            &[name("legacy"), (count_prop, Value::String("three".into()))],
            &peer_opts,
        )
        .await
        .unwrap();

        // A client edit that does not touch the bad property still passes.
        let legacy = store
            .get_resource(&"https://localhost/legacy".into())
            .await
            .unwrap();
        let doc = legacy.build_state_doc().unwrap();
        doc.set_property(crate::urls::NAME, &Value::String("renamed".into()))
            .unwrap();
        let mut builder = CommitBuilder::new("https://localhost/legacy".into());
        builder.set_loro_update(doc.export_snapshot());
        let commit = builder.sign(&agent, &store, &legacy).await.unwrap();
        store.apply_commit(commit, &opts).await.unwrap();
    }

    /// A commit whose Loro delta depends on ops the server never received
    /// must be REJECTED — not silently accepted as an "idempotent replay".
    /// Loro parks such ops as pending (VV doesn't advance, diff is empty),
    /// which without an explicit guard is indistinguishable from a replay:
    /// the server ACKs, the client advances its save cursor, and the missing
    /// edit is permanently lost on both sides. Regression test for a real
    /// incident where a form's `form-pages` update vanished this way.
    #[tokio::test]
    async fn commit_with_pending_loro_deps_is_rejected() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/pending_deps_target";

        let opts = CommitOpts {
            validate_schema: true,
            validate_constraints: true,
            validate_signature: true,
            validate_timestamp: false,
            validate_loro_causality: true,
            validate_rights: false,
            validate_for_agent: None,
            update_index: true,
            source_id: None,
        };

        // Commit 1: create the resource from a full snapshot.
        let client_doc = crate::loro::AtomicLoroDoc::new();
        client_doc
            .set_property(crate::urls::NAME, &Value::String("Original".into()))
            .unwrap();
        client_doc
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        client_doc
            .set_property(crate::urls::SHORTNAME, &Value::String("orig".into()))
            .unwrap();
        client_doc
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();
        let empty = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(client_doc.export_snapshot());
        let commit1 = builder.sign(&agent, &store, &empty).await.unwrap();
        store.apply_commit(commit1, &opts).await.unwrap();
        let after_first = store.get_resource(&subject.into()).await.unwrap();
        let vv_synced = client_doc.oplog_vv();

        // Edit A: never reaches the server (its commit was lost in transit).
        client_doc
            .set_property(
                crate::urls::DESCRIPTION,
                &Value::String("the lost edit".into()),
            )
            .unwrap();
        client_doc.commit_with_message("edit A");
        let vv_after_lost_edit = client_doc.oplog_vv();

        // Edit B: exported as a delta that starts AFTER edit A, so its ops
        // causally depend on ops the server never got.
        client_doc
            .set_property(crate::urls::NAME, &Value::String("Renamed".into()))
            .unwrap();
        client_doc.commit_with_message("edit B");
        let orphan_delta = client_doc.export_updates_since(&vv_after_lost_edit);

        let mut builder2 = CommitBuilder::new(subject.into());
        builder2.set_loro_update(orphan_delta);
        let commit2 = builder2.sign(&agent, &store, &after_first).await.unwrap();
        let err = store
            .apply_commit(commit2, &opts)
            .await
            .expect_err("a delta depending on ops the server never received must be rejected");
        assert!(
            err.to_string().contains("pending"),
            "rejection should name the pending import, got: {err}"
        );

        let after = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(
            after.get(crate::urls::NAME).unwrap().to_string(),
            "Original",
            "the orphaned delta must not have changed stored state"
        );

        // Recovery: re-sending the FULL missing range (everything since the
        // last acked version) is accepted and lands both edits.
        let full_delta = client_doc.export_updates_since(&vv_synced);
        let mut builder3 = CommitBuilder::new(subject.into());
        builder3.set_loro_update(full_delta);
        let commit3 = builder3.sign(&agent, &store, &after_first).await.unwrap();
        store
            .apply_commit(commit3, &opts)
            .await
            .expect("re-sending the full range must be accepted");
        let recovered = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(
            recovered.get(crate::urls::NAME).unwrap().to_string(),
            "Renamed"
        );
        assert_eq!(
            recovered.get(crate::urls::DESCRIPTION).unwrap().to_string(),
            "the lost edit"
        );
    }

    /// Same as above but each commit comes from a FRESH Loro doc seeded from
    /// the server's previous snapshot — simulates a client that rebuilds its
    /// Loro state between commits (or a peer that joins mid-session).
    #[tokio::test]
    async fn two_commits_with_fresh_doc_per_commit_both_land() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/rename_fresh_doc";

        // Commit 1: name="N" from a fresh doc.
        let doc1 = crate::loro::AtomicLoroDoc::new();
        doc1.set_property(crate::urls::NAME, &Value::String("N".into()))
            .unwrap();
        doc1.set_property(
            crate::urls::IS_A,
            &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
        )
        .unwrap();
        doc1.set_property(crate::urls::SHORTNAME, &Value::String("n".into()))
            .unwrap();
        doc1.set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();

        let empty = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(doc1.export_snapshot());
        let commit1 = builder.sign(&agent, &store, &empty).await.unwrap();
        store.apply_commit(commit1, &OPTS).await.unwrap();

        let after_first = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(after_first.get(crate::urls::NAME).unwrap().to_string(), "N");

        // Commit 2: client rebuilds Loro doc from the server's stored state,
        // then mutates. This models "fresh doc per commit" client behaviour.
        let stored_snapshot = match after_first.get(crate::urls::LORO_UPDATE).unwrap() {
            Value::LoroDoc(b) => b.clone(),
            other => panic!("expected LoroDoc, got {:?}", other),
        };
        let doc2 = crate::loro::AtomicLoroDoc::from_snapshot(&stored_snapshot).unwrap();
        doc2.set_property(crate::urls::NAME, &Value::String("Ne".into()))
            .unwrap();

        let mut builder2 = CommitBuilder::new(subject.into());
        builder2.set_loro_update(doc2.export_snapshot());
        let commit2 = builder2.sign(&agent, &store, &after_first).await.unwrap();
        store.apply_commit(commit2, &OPTS).await.unwrap();

        let after_second = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(
            after_second.get(crate::urls::NAME).unwrap().to_string(),
            "Ne",
            "fresh-doc-per-commit should still land the second rename"
        );
    }

    /// A client that booted from the stored state and then lost a race to
    /// another peer branching off the same version is not a client that failed
    /// to seed. Its write is gone, and that is last-writer-wins doing its job,
    /// so the commit stands. Refusing it is what turned this into a retry loop
    /// in the field: the client can only resend the same bytes, which lose
    /// again.
    ///
    /// Both contenders branch from the same stored version, so their `name`
    /// ops carry the same lamport and the peer ID decides. Pinned so the
    /// client is the one that loses.
    #[tokio::test]
    async fn a_concurrent_loss_by_a_seeded_client_is_accepted() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/seeded_concurrent_loss";

        let first = crate::loro::AtomicLoroDoc::new();
        first.set_peer_id(u64::MAX - 1).unwrap();
        first
            .set_property(crate::urls::NAME, &Value::String("first".into()))
            .unwrap();
        first
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        first
            .set_property(crate::urls::SHORTNAME, &Value::String("first".into()))
            .unwrap();
        first
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();

        let empty = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(first.export_snapshot());
        let commit1 = builder.sign(&agent, &store, &empty).await.unwrap();
        store.apply_commit(commit1, &OPTS).await.unwrap();

        // The client boots from what the server stored, writes, and holds the
        // bytes while someone else gets there first.
        let stored = store.get_resource(&subject.into()).await.unwrap();
        let client = stored.build_state_doc().unwrap();
        client.set_peer_id(1).unwrap();
        client
            .set_property(crate::urls::NAME, &Value::String("from the client".into()))
            .unwrap();
        let client_update = client.export_snapshot();

        // A second peer branches from the same stored version and wins the
        // tiebreak on peer ID.
        let other = stored.build_state_doc().unwrap();
        other.set_peer_id(u64::MAX - 2).unwrap();
        other
            .set_property(crate::urls::NAME, &Value::String("from the peer".into()))
            .unwrap();
        let mut builder2 = CommitBuilder::new(subject.into());
        builder2.set_loro_update(other.export_snapshot());
        let commit2 = builder2.sign(&agent, &store, &stored).await.unwrap();
        store.apply_commit(commit2, &OPTS).await.unwrap();

        let after_peer = store.get_resource(&subject.into()).await.unwrap();
        let mut builder3 = CommitBuilder::new(subject.into());
        builder3.set_loro_update(client_update);
        let commit3 = builder3.sign(&agent, &store, &after_peer).await.unwrap();
        store
            .apply_commit(commit3, &OPTS)
            .await
            .expect("a client that holds the stored history may lose a race");

        assert_eq!(
            store
                .get_resource(&subject.into())
                .await
                .unwrap()
                .get(crate::urls::NAME)
                .unwrap()
                .to_string(),
            "from the peer",
            "the write that won LWW is the one that stands"
        );
    }

    /// The same loss from a doc that never read the resource stays a
    /// rejection. Nothing here shares a peer with the stored state, so the
    /// client's writes did not lose a race, they vanished.
    #[tokio::test]
    async fn a_loss_by_a_client_that_never_saw_the_stored_state_is_rejected() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/unseeded_loss";

        let stored_doc = crate::loro::AtomicLoroDoc::new();
        stored_doc.set_peer_id(u64::MAX - 1).unwrap();
        stored_doc
            .set_property(crate::urls::NAME, &Value::String("A".into()))
            .unwrap();
        stored_doc
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        stored_doc
            .set_property(crate::urls::SHORTNAME, &Value::String("a".into()))
            .unwrap();
        stored_doc
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();

        let empty = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(stored_doc.export_snapshot());
        let commit1 = builder.sign(&agent, &store, &empty).await.unwrap();
        store.apply_commit(commit1, &OPTS).await.unwrap();

        let fresh = crate::loro::AtomicLoroDoc::new();
        fresh.set_peer_id(1).unwrap();
        fresh
            .set_property(crate::urls::NAME, &Value::String("B".into()))
            .unwrap();
        fresh
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        fresh
            .set_property(crate::urls::SHORTNAME, &Value::String("b".into()))
            .unwrap();
        fresh
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();

        let after_first = store.get_resource(&subject.into()).await.unwrap();
        let mut builder2 = CommitBuilder::new(subject.into());
        builder2.set_loro_update(fresh.export_snapshot());
        let commit2 = builder2.sign(&agent, &store, &after_first).await.unwrap();
        let error = store
            .apply_commit(commit2, &OPTS)
            .await
            .expect_err("an unseeded doc losing every write is still a rejection");
        assert_eq!(
            error.code,
            crate::sync::protocol::error_code::CAUSALITY_CONFLICT
        );
        let error = error.to_string();

        assert!(
            error.contains("Commit's Loro update produced no state changes"),
            "the rejection says what happened: {error}"
        );
        assert!(
            error.contains(crate::urls::NAME)
                && !error.contains("stored Some")
                && !error.contains("sent "),
            "the rejection names the property that was dropped, not what is stored: {error}"
        );
    }

    /// The same drive spelled `atomic:` by the client and `did:ad:` in the
    /// store is the same value. A profile save re-sends `personalDrive` in the
    /// canonical spelling; losing LWW to the legacy spelling of itself is not
    /// a dropped write, and must not fail the commit.
    #[tokio::test]
    async fn a_loss_to_the_legacy_spelling_of_the_same_identifier_is_accepted() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/legacy_spelling_loss";
        let prop = "https://atomicdata.dev/properties/personalDrive";
        let rest = "hcmCsncX42v9xXHahzYtM7mqjdcC2gvTQ9R7B79nI3fnqWS_grBh2MHhB1IY-zSN8gpxnXGAeY6QMu5QFxqyDw";

        let stored_doc = crate::loro::AtomicLoroDoc::new();
        stored_doc.set_peer_id(u64::MAX - 1).unwrap();
        stored_doc
            .set_property(prop, &Value::String(format!("did:ad:{rest}")))
            .unwrap();
        stored_doc
            .set_property(crate::urls::NAME, &Value::String("A".into()))
            .unwrap();
        let empty = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(stored_doc.export_snapshot());
        let commit1 = builder.sign(&agent, &store, &empty).await.unwrap();
        store.apply_commit(commit1, &OPTS).await.unwrap();

        let fresh = crate::loro::AtomicLoroDoc::new();
        fresh.set_peer_id(1).unwrap();
        fresh
            .set_property(prop, &Value::String(format!("atomic:{rest}")))
            .unwrap();
        fresh
            .set_property(crate::urls::NAME, &Value::String("A".into()))
            .unwrap();
        let after_first = store.get_resource(&subject.into()).await.unwrap();
        let mut builder2 = CommitBuilder::new(subject.into());
        builder2.set_loro_update(fresh.export_snapshot());
        let commit2 = builder2.sign(&agent, &store, &after_first).await.unwrap();
        store
            .apply_commit(commit2, &OPTS)
            .await
            .expect("a re-spelled but identical identifier is not a dropped write");
    }

    /// Two commits where each commit comes from a FRESH Loro doc with a
    /// different peer ID, NOT seeded from the server's state. Writes to the
    /// same key are concurrent — Loro's LWW tiebreak by peer ID decides which
    /// one wins. We pin the peer IDs so docA always wins LWW: docB's writes
    /// are guaranteed to be silently dropped against the merged state, which
    /// is exactly the case the causality guard exists to catch.
    #[tokio::test]
    async fn body_changes_count_when_concurrent_properties_lose() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/concurrent_peers";

        // Commit 1: docA → name="A". Pin peer ID high so this peer wins LWW
        // tiebreaks against docB.
        let doc_a = crate::loro::AtomicLoroDoc::new();
        doc_a.set_peer_id(u64::MAX - 1).unwrap();
        doc_a
            .set_property(crate::urls::NAME, &Value::String("A".into()))
            .unwrap();
        doc_a
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        doc_a
            .set_property(crate::urls::SHORTNAME, &Value::String("a".into()))
            .unwrap();
        doc_a
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();

        let empty = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(doc_a.export_snapshot());
        let commit1 = builder.sign(&agent, &store, &empty).await.unwrap();
        store.apply_commit(commit1, &OPTS).await.unwrap();

        // Commit 2: docB = FRESH, NOT seeded from server. Pin peer ID low so
        // this peer always loses LWW tiebreaks against docA.
        let doc_b = crate::loro::AtomicLoroDoc::new();
        doc_b.set_peer_id(1).unwrap();
        doc_b
            .set_property(crate::urls::NAME, &Value::String("B".into()))
            .unwrap();
        doc_b
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        doc_b
            .set_property(crate::urls::SHORTNAME, &Value::String("b".into()))
            .unwrap();
        doc_b
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();

        doc_b
            .doc()
            .get_map("doc")
            .insert("added", "Body edit")
            .unwrap();
        let after_first = store.get_resource(&subject.into()).await.unwrap();
        let mut builder2 = CommitBuilder::new(subject.into());
        builder2.set_loro_update(doc_b.export_snapshot());
        let commit2 = builder2.sign(&agent, &store, &after_first).await.unwrap();
        store
            .apply_commit(commit2, &OPTS)
            .await
            .expect("a body edit is a state change");

        let after_second = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(
            after_second.get(crate::urls::NAME).unwrap().to_string(),
            "A",
            "stored name should still be `A` since commit 2 was rejected"
        );
        assert_eq!(
            after_second
                .build_state_doc()
                .unwrap()
                .doc()
                .get_map("doc")
                .get("added")
                .unwrap()
                .get_deep_value(),
            loro::LoroValue::from("Body edit")
        );
    }

    #[tokio::test]
    async fn two_commits_with_independent_docs_both_peers_same_key() {
        let (store, agent) = store_with_known_agent().await;
        let subject = "https://localhost/concurrent_peers";

        // Commit 1: docA → name="A". Pin peer ID high so this peer wins LWW
        // tiebreaks against docB.
        let doc_a = crate::loro::AtomicLoroDoc::new();
        doc_a.set_peer_id(u64::MAX - 1).unwrap();
        doc_a
            .set_property(crate::urls::NAME, &Value::String("A".into()))
            .unwrap();
        doc_a
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        doc_a
            .set_property(crate::urls::SHORTNAME, &Value::String("a".into()))
            .unwrap();
        doc_a
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();

        let empty = Resource::new(subject.into());
        let mut builder = CommitBuilder::new(subject.into());
        builder.set_loro_update(doc_a.export_snapshot());
        let commit1 = builder.sign(&agent, &store, &empty).await.unwrap();
        store.apply_commit(commit1, &OPTS).await.unwrap();

        // Commit 2: docB = FRESH, NOT seeded from server. Pin peer ID low so
        // this peer always loses LWW tiebreaks against docA.
        let doc_b = crate::loro::AtomicLoroDoc::new();
        doc_b.set_peer_id(1).unwrap();
        doc_b
            .set_property(crate::urls::NAME, &Value::String("B".into()))
            .unwrap();
        doc_b
            .set_property(
                crate::urls::IS_A,
                &Value::ResourceArray(vec![crate::urls::CLASS.to_string().into()]),
            )
            .unwrap();
        doc_b
            .set_property(crate::urls::SHORTNAME, &Value::String("b".into()))
            .unwrap();
        doc_b
            .set_property(crate::urls::DESCRIPTION, &Value::String("desc".into()))
            .unwrap();

        let after_first = store.get_resource(&subject.into()).await.unwrap();
        let mut builder2 = CommitBuilder::new(subject.into());
        builder2.set_loro_update(doc_b.export_snapshot());
        let commit2 = builder2.sign(&agent, &store, &after_first).await.unwrap();
        let err = store.apply_commit(commit2, &OPTS).await.unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("silently dropped"),
            "expected silent-drop error from causality guard, got: {msg}"
        );

        // Stored state is unchanged; commit 2 was rejected.
        let after_second = store.get_resource(&subject.into()).await.unwrap();
        assert_eq!(
            after_second.get(crate::urls::NAME).unwrap().to_string(),
            "A",
            "stored name should still be `A` since commit 2 was rejected"
        );
    }

    #[tokio::test]
    async fn deserialize_from_json() {
        let json = r#"
        {
            "subject": "https://localhost/test",
            "loro_update": "bG9ybw==",
            "destroy": false
        }
        "#;

        let commit_builder_json: CommitBuilderJSON = serde_json::from_str(json).unwrap();
        let commit_builder = CommitBuilder::from_commit_builder_json(commit_builder_json).unwrap();

        assert_eq!(commit_builder.subject, "https://localhost/test");
        assert!(commit_builder.loro_update.is_some());
        assert!(!commit_builder.destroy);
    }

    fn rights_opts() -> CommitOpts {
        CommitOpts {
            validate_signature: true,
            validate_rights: true,
            ..CommitOpts::no_validations_no_index()
        }
    }

    /// A stranger's genesis naming someone else's drive as `parent`, with a
    /// `write` array that lists the stranger, must be refused. The new
    /// resource's grants are whatever the signer put in the commit under
    /// check, so they can never stand in for `append` on the parent.
    #[tokio::test]
    async fn genesis_cannot_grant_itself_append_via_its_own_write_array() {
        let (store, owner) = store_with_known_agent().await;

        let mut drive_builder = CommitBuilder::new("placeholder".into());
        drive_builder.set(
            urls::IS_A.into(),
            Value::from(vec![urls::DRIVE.to_string()]),
        );
        drive_builder.set(
            urls::WRITE.into(),
            Value::from(vec![owner.subject.to_string()]),
        );
        let drive_commit = Commit::create_did(drive_builder, &owner, &store)
            .await
            .unwrap();
        let drive = store
            .apply_commit(drive_commit, &rights_opts())
            .await
            .expect("an owner may create a parentless drive")
            .resource_new
            .unwrap()
            .get_subject()
            .to_string();

        // Unknown to the store: a bare keypair is all an attacker needs.
        let stranger = Agent::new(Some("stranger")).unwrap();
        let mut child_builder = CommitBuilder::new("placeholder".into());
        child_builder.set(urls::PARENT.into(), Value::AtomicUrl(drive.as_str().into()));
        child_builder.set(
            urls::WRITE.into(),
            Value::from(vec![stranger.subject.to_string()]),
        );
        child_builder.set(urls::NAME.into(), Value::String("squatted".into()));
        let child_commit = Commit::create_did(child_builder, &stranger, &store)
            .await
            .unwrap();
        let child_subject = child_commit.subject.to_string();

        let err = store
            .apply_commit(child_commit, &rights_opts())
            .await
            .expect_err("a stranger must not create children in someone else's drive");
        assert_eq!(
            err.code,
            crate::sync::protocol::error_code::UNAUTHORIZED_WRITE,
            "{err}"
        );
        assert!(
            store
                .get_resource(&child_subject.as_str().into())
                .await
                .is_err(),
            "refused child must not have been stored: {err}"
        );

        // The owner can still do exactly the same thing.
        let mut own_child = CommitBuilder::new("placeholder".into());
        own_child.set(urls::PARENT.into(), Value::AtomicUrl(drive.as_str().into()));
        own_child.set(urls::NAME.into(), Value::String("mine".into()));
        let own_commit = Commit::create_did(own_child, &owner, &store).await.unwrap();
        store
            .apply_commit(own_commit, &rights_opts())
            .await
            .expect("the drive's writer may append to it");
    }

    /// `did:ad:agent:{key}` is an identity. Nobody but that key (or the node
    /// itself) may create it, or an attacker could squat a user's Agent
    /// resource, complete with their own `write` grant, before the user's
    /// first sign-in.
    #[tokio::test]
    async fn agent_resource_can_only_be_created_by_its_own_key() {
        let (store, _known) = store_with_known_agent().await;
        let victim = Agent::new(Some("victim")).unwrap();
        let stranger = Agent::new(Some("stranger")).unwrap();

        let squat = |signer: &Agent| {
            let mut b = CommitBuilder::new(victim.subject.clone());
            b.is_genesis = true;
            b.set(
                urls::IS_A.into(),
                Value::from(vec![urls::AGENT.to_string()]),
            );
            b.set(urls::NAME.into(), Value::String("me".into()));
            b.set(
                urls::WRITE.into(),
                Value::from(vec![signer.subject.to_string()]),
            );
            b
        };

        let by_stranger = squat(&stranger)
            .sign(
                &stranger,
                &store,
                &Resource::new(victim.subject.to_string()),
            )
            .await
            .unwrap();
        store
            .apply_commit(by_stranger, &rights_opts())
            .await
            .expect_err("only the agent itself may create its Agent resource");
        assert!(
            store
                .get_resource(&victim.subject)
                .await
                .map(|r| r.get(urls::WRITE).is_err())
                .unwrap_or(true),
            "the squatter's write grant must not have been stored"
        );

        let by_victim = squat(&victim)
            .sign(&victim, &store, &Resource::new(victim.subject.to_string()))
            .await
            .unwrap();
        store
            .apply_commit(by_victim, &rights_opts())
            .await
            .expect("an agent creates its own Agent resource");
    }

    /// The same holds when the genesis names a parent the signer may append
    /// to: a parent's grants do not make someone else's identity creatable.
    #[tokio::test]
    async fn agent_resource_under_a_parent_can_only_be_created_by_its_own_key() {
        let (store, _known) = store_with_known_agent().await;
        let victim = Agent::new(Some("victim")).unwrap();
        let stranger = Agent::new(Some("stranger")).unwrap();
        let drive = owned_drive(&store, &stranger).await;

        let genesis = |signer: &Agent| {
            let mut b = CommitBuilder::new(victim.subject.clone());
            b.is_genesis = true;
            b.set(
                urls::IS_A.into(),
                Value::from(vec![urls::AGENT.to_string()]),
            );
            b.set(urls::NAME.into(), Value::String("me".into()));
            b.set(urls::PARENT.into(), Value::AtomicUrl(drive.clone().into()));
            b.set(
                urls::WRITE.into(),
                Value::from(vec![signer.subject.to_string()]),
            );
            b
        };

        let by_stranger = genesis(&stranger)
            .sign(
                &stranger,
                &store,
                &Resource::new(victim.subject.to_string()),
            )
            .await
            .unwrap();
        store
            .apply_commit(by_stranger, &rights_opts())
            .await
            .expect_err("a parent does not let anyone else create an Agent resource");
        assert!(
            store.get_resource(&victim.subject).await.is_err(),
            "the refused Agent resource must not have been stored"
        );

        let by_victim = genesis(&victim)
            .sign(&victim, &store, &Resource::new(victim.subject.to_string()))
            .await
            .unwrap();
        store
            .apply_commit(by_victim, &rights_opts())
            .await
            .expect("an agent creates its own Agent resource");
    }

    /// A parentless DID drive whose `write` names `owner`; returns its DID.
    async fn owned_drive(store: &Store, owner: &Agent) -> String {
        let mut b = CommitBuilder::new("placeholder".into());
        b.set(
            urls::IS_A.into(),
            Value::from(vec![urls::DRIVE.to_string()]),
        );
        b.set(
            urls::WRITE.into(),
            Value::from(vec![owner.subject.to_string()]),
        );
        let commit = Commit::create_did(b, owner, store).await.unwrap();
        store
            .apply_commit(commit, &rights_opts())
            .await
            .expect("anyone may create a parentless DID drive")
            .resource_new
            .unwrap()
            .get_subject()
            .to_string()
    }

    /// A genesis for a child of `missing_parent`, stamped for `drive`.
    async fn genesis_under_missing_parent(
        store: &Store,
        signer: &Agent,
        missing_parent: &str,
        drive: &str,
    ) -> Commit {
        let mut b = CommitBuilder::new("placeholder".into());
        b.set(urls::PARENT.into(), Value::AtomicUrl(missing_parent.into()));
        b.set(urls::DRIVE_PROP.into(), Value::AtomicUrl(drive.into()));
        b.set(urls::NAME.into(), Value::String("child".into()));
        Commit::create_did(b, signer, store).await.unwrap()
    }

    /// The parent-before-child path (B2 / C20): a genesis naming a parent
    /// that is not materialized here yet is judged on its `drive` stamp,
    /// and the stamp only counts for an agent who may append to the drive
    /// it names. A stranger stamping a victim's drive gets nothing.
    #[tokio::test]
    async fn unresolved_parent_falls_back_to_the_drive_stamp_only_for_drive_writers() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;
        let missing_parent =
            "did:ad:notmaterializedyet0000000000000000000000000000000000000000000000000000000==";

        let stranger = Agent::new(Some("stranger")).unwrap();
        let by_stranger =
            genesis_under_missing_parent(&store, &stranger, missing_parent, &drive).await;
        let squatted = by_stranger.subject.to_string();
        let err = store
            .apply_commit(by_stranger, &rights_opts())
            .await
            .expect_err("a drive stamp is not a right to append to that drive");
        assert!(
            store.get_resource(&squatted.as_str().into()).await.is_err(),
            "refused child must not have been stored: {err}"
        );

        let by_owner = genesis_under_missing_parent(&store, &owner, missing_parent, &drive).await;
        store
            .apply_commit(by_owner, &rights_opts())
            .await
            .expect("a drive writer may create children before their parent arrives");
    }

    /// The `drive` propval of `subject` as stored, in its canonical spelling.
    async fn stored_drive(store: &Store, subject: &str) -> Option<String> {
        store
            .get_resource(&subject.into())
            .await
            .ok()?
            .get(urls::DRIVE_PROP)
            .ok()
            .map(|v| crate::identifiers::canonicalize_scheme(&v.to_string()))
    }

    /// `drive` follows the parent, whatever an update commit says. An owner
    /// editing their own resource cannot file it under another drive.
    #[tokio::test]
    async fn an_update_cannot_restamp_a_resource_into_another_drive() {
        let (store, owner) = store_with_known_agent().await;
        let owner_drive = owned_drive(&store, &owner).await;
        let other = Agent::new(Some("other")).unwrap();
        let other_drive = owned_drive(&store, &other).await;

        let mut b = CommitBuilder::new("placeholder".into());
        b.set(
            urls::PARENT.into(),
            Value::AtomicUrl(other_drive.clone().into()),
        );
        b.set(urls::NAME.into(), Value::String("mine".into()));
        let genesis = Commit::create_did(b, &other, &store).await.unwrap();
        let subject = genesis.subject.to_string();
        store.apply_commit(genesis, &rights_opts()).await.unwrap();
        let own = crate::identifiers::canonicalize_scheme(&other_drive);
        assert_eq!(
            stored_drive(&store, &subject).await.as_deref(),
            Some(own.as_str())
        );

        let mut resource = store.get_resource(&subject.as_str().into()).await.unwrap();
        resource
            .set_unsafe(
                urls::DRIVE_PROP.into(),
                Value::AtomicUrl(owner_drive.clone().into()),
            )
            .unwrap();
        let update = resource
            .get_commit_builder()
            .clone()
            .sign(&other, &store, &resource)
            .await
            .unwrap();
        // Refused or re-derived; either way the stored stamp is the parent's.
        let _ = store.apply_commit(update, &rights_opts()).await;
        assert_eq!(
            stored_drive(&store, &subject).await.as_deref(),
            Some(own.as_str()),
            "an update must not move the drive stamp away from the parent's drive"
        );

        // Removing it does not unpin it either: it comes back from the parent.
        let mut resource = store.get_resource(&subject.as_str().into()).await.unwrap();
        resource.remove_propval(urls::DRIVE_PROP).unwrap();
        let builder = resource.get_commit_builder().clone();
        if let Ok(update) = builder.sign(&other, &store, &resource).await {
            let _ = store.apply_commit(update, &rights_opts()).await;
        }
        let after = stored_drive(&store, &subject).await;
        assert!(
            after.is_none() || after.as_deref() == Some(own.as_str()),
            "after removing the stamp it is absent or the parent's again, got {after:?}"
        );
    }

    /// A parentless genesis has no parent to derive `drive` from, so a stamp
    /// it carries must be earned: `append` on the drive it names. A drive
    /// this node does not know proves nothing and is left alone.
    #[tokio::test]
    async fn a_parentless_genesis_may_only_stamp_a_drive_its_signer_may_append_to() {
        let (store, owner) = store_with_known_agent().await;
        let owner_drive = owned_drive(&store, &owner).await;
        let other = Agent::new(Some("other")).unwrap();
        let other_drive = owned_drive(&store, &other).await;

        let parentless = |signer: &Agent, drive: &str| {
            let mut b = CommitBuilder::new("placeholder".into());
            b.set(urls::DRIVE_PROP.into(), Value::AtomicUrl(drive.into()));
            b.set(urls::NAME.into(), Value::String("form".into()));
            let signer = signer.clone();
            let store = &store;
            async move { Commit::create_did(b, &signer, store).await.unwrap() }
        };

        let stray = parentless(&other, &owner_drive).await;
        let stray_subject = stray.subject.to_string();
        let result = store.apply_commit(stray, &rights_opts()).await;
        assert!(
            result.is_err(),
            "another agent's parentless genesis must not carry the owner's drive"
        );
        assert!(store
            .get_resource(&stray_subject.as_str().into())
            .await
            .is_err());

        // Its own drive, or one this node has never seen: fine.
        let own = parentless(&other, &other_drive).await;
        store
            .apply_commit(own, &rights_opts())
            .await
            .expect("a stamp naming the signer's own drive is allowed");
        let unknown = parentless(
            &other,
            "did:ad:unknowndrive000000000000000000000000000000000000000000000000000000000000==",
        )
        .await;
        store
            .apply_commit(unknown, &rights_opts())
            .await
            .expect("a stamp naming a drive this node does not hold is tolerated");

        // The owner may stamp their own drive.
        let by_owner = parentless(&owner, &owner_drive).await;
        store
            .apply_commit(by_owner, &rights_opts())
            .await
            .expect("a drive writer may stamp their own drive");
    }

    /// A parentless non-DID subject claiming `isA: Drive` reserves a server
    /// path. Only the node's own agent (or Sudo) may do that; a signed-in
    /// stranger with rights validation on is refused.
    #[tokio::test]
    async fn stranger_cannot_create_a_top_level_url_drive() {
        let (store, owner) = store_with_known_agent().await;
        let subject = "http://localhost:9883/squatted-drive";

        let drive_commit = |signer: &Agent| {
            let mut b = CommitBuilder::new(subject.into());
            b.set(
                urls::IS_A.into(),
                Value::from(vec![urls::DRIVE.to_string()]),
            );
            b.set(
                urls::WRITE.into(),
                Value::from(vec![signer.subject.to_string()]),
            );
            b
        };

        let stranger = Agent::new(Some("stranger")).unwrap();
        let by_stranger = drive_commit(&stranger)
            .sign(&stranger, &store, &Resource::new(subject.into()))
            .await
            .unwrap();
        let err = store
            .apply_commit(by_stranger, &rights_opts())
            .await
            .expect_err("a stranger must not reserve a top-level path on this node")
            .to_string();
        assert!(err.contains("own agent"), "{err}");
        assert!(
            store
                .get_resource(&subject.into())
                .await
                .map(|r| r.get(urls::WRITE).is_err())
                .unwrap_or(true),
            "the squatter's drive must not have been stored"
        );

        // The node's own agent still can — that is how setup creates one.
        store.set_default_agent(owner.clone());
        let by_owner = drive_commit(&owner)
            .sign(&owner, &store, &Resource::new(subject.into()))
            .await
            .unwrap();
        store
            .apply_commit(by_owner, &rights_opts())
            .await
            .expect("the node's own agent may create a top-level drive");
    }

    /// The genesis cert binds the resource's original `parent` and `drive`.
    /// A doc that names another parent under the same (valid) cert would put
    /// the resource where the cert's signer never put it: refused.
    #[tokio::test]
    async fn genesis_cert_parent_must_match_the_document() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;

        let mut b = CommitBuilder::new("placeholder".into());
        b.set(urls::PARENT.into(), Value::AtomicUrl(drive.as_str().into()));
        b.set(urls::NAME.into(), Value::String("doc".into()));
        let genuine = Commit::create_did(b, &owner, &store).await.unwrap();
        genuine
            .validate_signature(&store)
            .await
            .expect("cert and document agree");

        // Same cert (so the same DID), a document that names another parent.
        let doc = crate::loro::AtomicLoroDoc::new();
        doc.import_update(genuine.loro_update.as_ref().unwrap())
            .unwrap();
        doc.set_property(
            urls::PARENT,
            &Value::AtomicUrl(
                "did:ad:somewhereelse00000000000000000000000000000000000000000000000000000000000=="
                    .into(),
            ),
        )
        .unwrap();
        let mut forged = CommitBuilder::new(genuine.subject.clone());
        forged.is_genesis = true;
        forged.set_loro_update(doc.export_snapshot());
        let forged = forged
            .sign(&owner, &store, &Resource::new(genuine.subject.to_string()))
            .await
            .unwrap();
        let err = forged
            .validate_signature(&store)
            .await
            .expect_err("the document's parent contradicts the cert")
            .to_string();
        assert!(
            err.contains("does not match the resource's parent"),
            "{err}"
        );
    }
    // --- Content-addressed Property IDs (`atomic:prop:{hash}`) ---

    /// Genesis commit for a property whose subject is `id`, with the given fields.
    async fn property_genesis(
        store: &Store,
        signer: &Agent,
        id: &str,
        parent: Option<&str>,
        shortname: Option<&str>,
        datatype: Option<&str>,
    ) -> Commit {
        let mut b = CommitBuilder::new(id.into());
        b.is_genesis = true;
        if let Some(parent) = parent {
            b.set(urls::PARENT.into(), Value::AtomicUrl(parent.into()));
        }
        if let Some(shortname) = shortname {
            b.set(urls::SHORTNAME.into(), Value::Slug(shortname.into()));
        }
        if let Some(datatype) = datatype {
            b.set(
                urls::DATATYPE_PROP.into(),
                Value::AtomicUrl(datatype.into()),
            );
        }
        b.set(urls::DESCRIPTION.into(), Value::Markdown("first".into()));
        b.sign(signer, store, &Resource::new(id.into()))
            .await
            .unwrap()
    }

    /// Non-genesis commit on an existing property.
    async fn property_edit(
        store: &Store,
        signer: &Agent,
        id: &str,
        edit: impl FnOnce(&mut CommitBuilder),
    ) -> Commit {
        let mut b = CommitBuilder::new(id.into());
        edit(&mut b);
        let existing = store.get_resource(&id.into()).await.unwrap();
        b.sign(signer, store, &existing).await.unwrap()
    }

    #[tokio::test]
    async fn property_genesis_with_matching_hash_is_created() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;
        let id = crate::property_identity::property_id(&drive, "colour", urls::STRING).unwrap();
        let c = property_genesis(
            &store,
            &owner,
            &id,
            Some(&drive),
            Some("colour"),
            Some(urls::STRING),
        )
        .await;
        store
            .apply_commit(c, &rights_opts())
            .await
            .expect("a property with a correct ID is valid");
        let prop = store.get_property(&id).await.unwrap();
        assert_eq!(prop.shortname, "colour");
        assert_eq!(prop.subject, id);
        let res = store.get_resource(&id.as_str().into()).await.unwrap();
        // No cert: creation metadata degrades to the oplog fallback.
        assert!(res.genesis_signer().is_none());
        assert!(res.get(urls::GENESIS).is_err());
    }

    #[tokio::test]
    async fn property_genesis_with_wrong_hash_is_rejected() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;
        let old_id = crate::property_identity::property_id(&drive, "colour", urls::STRING).unwrap();
        let c = property_genesis(
            &store,
            &owner,
            &old_id,
            Some(&drive),
            Some("color"),
            Some(urls::STRING),
        )
        .await;
        let err = store.apply_commit(c, &rights_opts()).await.unwrap_err();
        assert!(err.to_string().contains("Property ID mismatch"), "{err}");
        assert!(store.get_resource(&old_id.as_str().into()).await.is_err());
    }

    #[tokio::test]
    async fn property_genesis_needs_parent_shortname_and_datatype() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;
        let id = crate::property_identity::property_id(&drive, "colour", urls::STRING).unwrap();
        for (parent, shortname, datatype, missing) in [
            (None, Some("colour"), Some(urls::STRING), "parent"),
            (Some(drive.as_str()), None, Some(urls::STRING), "shortname"),
            (Some(drive.as_str()), Some("colour"), None, "datatype"),
        ] {
            let c = property_genesis(&store, &owner, &id, parent, shortname, datatype).await;
            let err = store.apply_commit(c, &rights_opts()).await.unwrap_err();
            assert!(err.to_string().contains(&format!("no {missing}")), "{err}");
        }
        assert!(store.get_resource(&id.as_str().into()).await.is_err());
    }

    #[tokio::test]
    async fn property_genesis_needs_append_rights_on_parent() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;
        let id = crate::property_identity::property_id(&drive, "colour", urls::STRING).unwrap();
        let stranger = Agent::new(Some("stranger")).unwrap();
        let c = property_genesis(
            &store,
            &stranger,
            &id,
            Some(&drive),
            Some("colour"),
            Some(urls::STRING),
        )
        .await;
        store
            .apply_commit(c, &rights_opts())
            .await
            .expect_err("a stranger cannot append to the drive");
        // And a parentless property can never use the parentless-DID shortcut.
        let parentless =
            crate::property_identity::property_id("atomic:x", "colour", urls::STRING).unwrap();
        let c = property_genesis(
            &store,
            &owner,
            &parentless,
            None,
            Some("colour"),
            Some(urls::STRING),
        )
        .await;
        store.apply_commit(c, &rights_opts()).await.unwrap_err();
    }

    #[tokio::test]
    async fn repeat_property_genesis_merges_with_append_rights_only() {
        let (store, owner) = store_with_known_agent().await;
        let appender = Agent::new(Some("appender")).unwrap();
        let stranger = Agent::new(Some("stranger")).unwrap();
        let mut b = CommitBuilder::new("placeholder".into());
        b.set(
            urls::IS_A.into(),
            Value::from(vec![urls::DRIVE.to_string()]),
        );
        b.set(
            urls::WRITE.into(),
            Value::from(vec![owner.subject.to_string()]),
        );
        b.set(
            urls::APPEND.into(),
            Value::from(vec![appender.subject.to_string()]),
        );
        let drive = store
            .apply_commit(
                Commit::create_did(b, &owner, &store).await.unwrap(),
                &rights_opts(),
            )
            .await
            .unwrap()
            .resource_new
            .unwrap()
            .get_subject()
            .to_string();
        let id = crate::property_identity::property_id(&drive, "colour", urls::STRING).unwrap();
        let first = property_genesis(
            &store,
            &owner,
            &id,
            Some(&drive),
            Some("colour"),
            Some(urls::STRING),
        )
        .await;
        store.apply_commit(first, &rights_opts()).await.unwrap();

        let by_stranger = property_genesis(
            &store,
            &stranger,
            &id,
            Some(&drive),
            Some("colour"),
            Some(urls::STRING),
        )
        .await;
        store
            .apply_commit(by_stranger, &rights_opts())
            .await
            .expect_err("a repeat genesis still needs rights");

        let by_appender = property_genesis(
            &store,
            &appender,
            &id,
            Some(&drive),
            Some("colour"),
            Some(urls::STRING),
        )
        .await;
        store
            .apply_commit(by_appender, &rights_opts())
            .await
            .expect("the same property minted by another device merges");
        assert_eq!(store.get_property(&id).await.unwrap().shortname, "colour");
    }

    #[tokio::test]
    async fn property_identity_fields_are_immutable() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;
        let other_drive = owned_drive(&store, &owner).await;
        let id = crate::property_identity::property_id(&drive, "colour", urls::STRING).unwrap();
        let c = property_genesis(
            &store,
            &owner,
            &id,
            Some(&drive),
            Some("colour"),
            Some(urls::STRING),
        )
        .await;
        store.apply_commit(c, &rights_opts()).await.unwrap();

        let c = property_edit(&store, &owner, &id, |b| {
            b.set(urls::SHORTNAME.into(), Value::Slug("color".into()))
        })
        .await;
        let err = store.apply_commit(c, &rights_opts()).await.unwrap_err();
        assert!(err.to_string().contains("shortname"), "{err}");
        assert!(err.to_string().contains("identity cannot change"), "{err}");

        let c = property_edit(&store, &owner, &id, |b| {
            b.set(
                urls::DATATYPE_PROP.into(),
                Value::AtomicUrl(urls::INTEGER.into()),
            )
        })
        .await;
        let err = store.apply_commit(c, &rights_opts()).await.unwrap_err();
        assert!(err.to_string().contains("datatype"), "{err}");

        let c = property_edit(&store, &owner, &id, |b| {
            b.set(
                urls::PARENT.into(),
                Value::AtomicUrl(other_drive.as_str().into()),
            )
        })
        .await;
        let err = store.apply_commit(c, &rights_opts()).await.unwrap_err();
        assert!(err.to_string().contains("parent"), "{err}");

        let c = property_edit(&store, &owner, &id, |b| b.remove(urls::SHORTNAME.into())).await;
        store.apply_commit(c, &rights_opts()).await.unwrap_err();

        let c = property_edit(&store, &owner, &id, |b| {
            b.set(urls::DESCRIPTION.into(), Value::Markdown("changed".into()))
        })
        .await;
        store
            .apply_commit(c, &rights_opts())
            .await
            .expect("a description is not part of the identity");
        let prop = store.get_property(&id).await.unwrap();
        assert_eq!(prop.shortname, "colour");
        assert_eq!(prop.description, "changed");
    }

    #[tokio::test]
    async fn resource_stores_value_under_property_id_key() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;
        let id = crate::property_identity::property_id(&drive, "colour", urls::STRING).unwrap();
        let c = property_genesis(
            &store,
            &owner,
            &id,
            Some(&drive),
            Some("colour"),
            Some(urls::STRING),
        )
        .await;
        store.apply_commit(c, &rights_opts()).await.unwrap();

        let mut b = CommitBuilder::new("placeholder".into());
        b.set(urls::PARENT.into(), Value::AtomicUrl(drive.as_str().into()));
        b.set(id.clone(), Value::String("red".into()));
        let c = Commit::create_did(b, &owner, &store).await.unwrap();
        let subject = c.subject.clone();
        store.apply_commit(c, &rights_opts()).await.unwrap();

        let res = store.get_resource(&subject).await.unwrap();
        assert_eq!(res.get(&id).unwrap().to_string(), "red");
        let found = res
            .resolve_shortname_to_property(&id, &store)
            .await
            .unwrap();
        assert_eq!(found.shortname, "colour");
    }

    /// A child of `parent`, created by `agent` with a rights-checked genesis.
    async fn child_of(store: &Store, agent: &Agent, parent: &str) -> AtomicResult<String> {
        let mut b = CommitBuilder::new("placeholder".into());
        b.set(urls::PARENT.into(), Value::AtomicUrl(parent.into()));
        let genesis = Commit::create_did(b, agent, store).await?;
        let subject = genesis.subject.to_string();
        store.apply_commit(genesis, &rights_opts()).await?;
        Ok(subject)
    }

    /// A rights-checked commit by `agent` that sets one property of `subject`.
    async fn set_property(
        store: &Store,
        agent: &Agent,
        subject: &str,
        property: &str,
        value: Value,
    ) -> AtomicResult<CommitResponse> {
        let mut resource = store.get_resource(&subject.into()).await?;
        resource.set_unsafe(property.into(), value)?;
        let update = resource
            .get_commit_builder()
            .clone()
            .sign(agent, store, &resource)
            .await?;
        store.apply_commit(update, &rights_opts()).await
    }

    async fn stored_parent(store: &Store, subject: &str) -> String {
        let resource = store.get_resource(&subject.into()).await.unwrap();
        crate::identifiers::canonicalize_scheme(&resource.get(urls::PARENT).unwrap().to_string())
    }

    /// Parent chains are finite: a commit may not move a resource below one of
    /// its own descendants, however long the way round is.
    #[tokio::test]
    async fn a_commit_cannot_close_a_parent_loop() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;
        let a = child_of(&store, &owner, &drive).await.unwrap();
        let b = child_of(&store, &owner, &a).await.unwrap();
        let c = child_of(&store, &owner, &b).await.unwrap();

        for new_parent in [&b, &c, &a] {
            let err = set_property(
                &store,
                &owner,
                &a,
                urls::PARENT,
                Value::AtomicUrl(new_parent.as_str().into()),
            )
            .await
            .expect_err("a resource cannot become its own ancestor");
            assert!(err.to_string().contains("Circular parent"), "{err}");
        }
        assert_eq!(
            stored_parent(&store, &a).await,
            crate::identifiers::canonicalize_scheme(&drive)
        );

        // An ordinary move is unaffected.
        set_property(
            &store,
            &owner,
            &c,
            urls::PARENT,
            Value::AtomicUrl(a.as_str().into()),
        )
        .await
        .expect("moving a resource to another ancestor is fine");
        assert_eq!(
            stored_parent(&store, &c).await,
            crate::identifiers::canonicalize_scheme(&a)
        );
    }

    /// Parent chains are bounded: a tree may be deep, up to the depth every
    /// walker is prepared to follow, and no deeper.
    #[tokio::test]
    async fn a_commit_cannot_nest_deeper_than_the_depth_bound() {
        let (store, owner) = store_with_known_agent().await;
        let mut parent = owned_drive(&store, &owner).await;
        // The drive is ancestor 1 of the first child.
        for level in 1..=crate::hierarchy::MAX_RIGHTS_DEPTH {
            parent = child_of(&store, &owner, &parent)
                .await
                .unwrap_or_else(|e| panic!("level {level} is within the bound: {e}"));
        }
        let leaf = store.get_resource(&parent.as_str().into()).await.unwrap();
        crate::hierarchy::check_write(&store, &leaf, &(&owner).into())
            .await
            .expect("the deepest allowed resource is still writable by its owner");

        let err = child_of(&store, &owner, &parent)
            .await
            .expect_err("one level more is past the bound");
        assert!(err.to_string().contains("deeper than"), "{err}");
    }

    /// `subject`, `signer` and `signature` belong to Commits. A commit cannot
    /// put them on the resource it is about, at genesis or later.
    #[tokio::test]
    async fn a_commit_cannot_set_commit_properties_on_a_resource() {
        let (store, owner) = store_with_known_agent().await;
        let drive = owned_drive(&store, &owner).await;
        let doc = child_of(&store, &owner, &drive).await.unwrap();

        for (property, value) in [
            (urls::SUBJECT, Value::AtomicUrl(drive.as_str().into())),
            (urls::SIGNER, Value::AtomicUrl(owner.subject.clone())),
            (urls::SIGNATURE, Value::String("c2lnbmF0dXJl".into())),
        ] {
            let err = set_property(&store, &owner, &doc, property, value.clone())
                .await
                .expect_err("an update must not set a commit property");
            assert!(
                err.to_string().contains("only a Commit resource may carry"),
                "{err}"
            );

            let mut b = CommitBuilder::new("placeholder".into());
            b.set(urls::PARENT.into(), Value::AtomicUrl(drive.as_str().into()));
            b.set(property.into(), value);
            let genesis = Commit::create_did(b, &owner, &store).await.unwrap();
            let subject = genesis.subject.clone();
            store
                .apply_commit(genesis, &rights_opts())
                .await
                .expect_err("a genesis must not set a commit property");
            assert!(store.get_resource(&subject).await.is_err());
        }

        let stored = store.get_resource(&doc.as_str().into()).await.unwrap();
        for property in [urls::SUBJECT, urls::SIGNER, urls::SIGNATURE] {
            assert!(stored.get(property).is_err(), "{property} was not stored");
        }
        // Everything else about the resource is still editable.
        set_property(
            &store,
            &owner,
            &doc,
            urls::NAME,
            Value::String("renamed".into()),
        )
        .await
        .expect("an ordinary edit is unaffected");
    }

    /// A resource that already carries a commit property (stored before the
    /// rule above) can have it taken off, and is an ordinary resource after.
    #[cfg(feature = "db")]
    #[tokio::test]
    async fn a_commit_may_remove_a_commit_property_stored_earlier() {
        let db = crate::Db::init_temp("remove_commit_property")
            .await
            .unwrap();
        let (owner, drive) = db.setup("Alice").await.unwrap();
        let mut b = CommitBuilder::new("placeholder".into());
        b.set(urls::PARENT.into(), Value::AtomicUrl(drive.as_str().into()));
        let genesis = Commit::create_did(b, &owner, &db).await.unwrap();
        let doc = genesis.subject.clone();
        db.apply_commit(genesis, &rights_opts()).await.unwrap();

        // Stored as it is, without a commit.
        let mut legacy = db.get_resource(&doc).await.unwrap();
        legacy
            .set_unsafe(
                urls::SUBJECT.into(),
                Value::AtomicUrl(drive.as_str().into()),
            )
            .unwrap();
        db.add_resource_opts(&legacy, false, true, true)
            .await
            .unwrap();

        let mut cleaned = db.get_resource(&doc).await.unwrap();
        assert!(cleaned.get(urls::SUBJECT).is_ok());
        cleaned.remove_propval(urls::SUBJECT).unwrap();
        let removal = cleaned
            .get_commit_builder()
            .clone()
            .sign(&owner, &db, &cleaned)
            .await
            .unwrap();
        db.apply_commit(removal, &rights_opts())
            .await
            .expect("removing a commit property from an ordinary resource is allowed");
        assert!(db
            .get_resource(&doc)
            .await
            .unwrap()
            .get(urls::SUBJECT)
            .is_err());

        let mut renamed = db.get_resource(&doc).await.unwrap();
        renamed
            .set_unsafe(urls::NAME.into(), Value::String("renamed".into()))
            .unwrap();
        let update = renamed
            .get_commit_builder()
            .clone()
            .sign(&owner, &db, &renamed)
            .await
            .unwrap();
        db.apply_commit(update, &rights_opts())
            .await
            .expect("an ordinary edit afterwards is unaffected");
        let stored = db.get_resource(&doc).await.unwrap();
        assert!(stored.get(urls::SUBJECT).is_err());
        assert_eq!(stored.get(urls::NAME).unwrap().to_string(), "renamed");
    }

    /// A genesis is as durable as a destroy. Once a subject was destroyed, a
    /// genesis for it has to be newer than that destroy: the one that created
    /// the destroyed resource is not, a re-create is. The refusal has its own
    /// code, so a sender can tell it from a genesis whose resource exists.
    #[cfg(feature = "db")]
    #[tokio::test]
    async fn a_genesis_for_a_destroyed_subject_must_postdate_the_destroy() {
        let db = crate::Db::init_temp("genesis_after_destroy").await.unwrap();
        db.setup("Alice").await.unwrap();
        let bob = Agent::new(Some("bob")).unwrap();
        db.add_resource(&bob.to_resource().unwrap()).await.unwrap();
        let pubkey: [u8; 32] = crate::agents::decode_base64(&bob.public_key)
            .unwrap()
            .try_into()
            .unwrap();
        // A deterministic subject, so the same resource can be created twice.
        let cert = crate::genesis::GenesisCert::for_private_drive(pubkey);
        // A genesis for that subject, signed as if the clock read `created_at`.
        let genesis_at = |name: &'static str, created_at: i64| {
            let (db, bob, cert) = (&db, &bob, cert.clone());
            async move {
                let mut b = CommitBuilder::new("placeholder".into());
                b.set(
                    urls::IS_A.into(),
                    Value::ResourceArray(vec![urls::DRIVE.into()]),
                );
                b.set(urls::NAME.into(), Value::String(name.into()));
                b.set(
                    urls::WRITE.into(),
                    Value::ResourceArray(vec![bob.subject.to_string().into()]),
                );
                let mut commit = Commit::create_did_with_cert(b, bob, db, Some(cert))
                    .await
                    .unwrap();
                commit.created_at = created_at;
                commit.signature = None;
                let stringified = commit
                    .serialize_deterministically_json_ad(db)
                    .await
                    .unwrap();
                commit.signature = Some(
                    sign_message(
                        &stringified,
                        bob.private_key.as_ref().unwrap(),
                        &bob.public_key,
                    )
                    .unwrap(),
                );
                commit
            }
        };

        // Signed just before the destroy, so only its identity tells it from
        // a re-create.
        let genesis = genesis_at("First life", crate::utils::now()).await;
        let subject = genesis.subject.clone();
        db.apply_commit(genesis.clone(), &rights_opts())
            .await
            .expect("the first genesis creates the resource");

        let resource = db.get_resource(&subject).await.unwrap();
        let mut b = CommitBuilder::new(subject.clone());
        b.destroy(true);
        let destroy = b.sign(&bob, &db, &resource).await.unwrap();
        let destroyed_at = destroy.created_at;
        db.apply_commit(destroy, &rights_opts())
            .await
            .expect("the owner destroys it");
        assert!(db.get_resource(&subject).await.is_err());
        assert_eq!(db.destroyed_at(subject.as_str()), Some(destroyed_at));

        let refused = |err: AtomicError, wording: &str| {
            assert!(err.to_string().contains(wording), "{err}");
            assert_eq!(
                err.code,
                crate::sync::protocol::error_code::GENESIS_BEFORE_DESTROY
            );
        };

        // The genesis that was applied here is not a re-create, however
        // close to the destroy it was signed.
        let err = db
            .apply_commit(genesis, &rights_opts())
            .await
            .expect_err("the genesis of the destroyed resource is not a re-create");
        refused(err, "already applied here");

        // Nor is another genesis that was signed well before the destroy.
        let stale = genesis_at("Stale life", destroyed_at - 60_000).await;
        let err = db
            .apply_commit(stale, &rights_opts())
            .await
            .expect_err("a genesis older than the destroy is not a re-create");
        refused(err, "does not postdate");

        assert!(db.get_resource(&subject).await.is_err());
        assert!(crate::sync::tombstones::is_tombstoned(
            &db,
            subject.as_str()
        ));

        // A re-create brings the subject back. Its device's clock may differ
        // from the clock that signed the destroy by the usual allowance.
        let again = genesis_at("Second life", destroyed_at - ACCEPTABLE_TIME_DIFFERENCE / 2).await;
        assert_eq!(again.subject, subject);
        db.apply_commit(again, &rights_opts())
            .await
            .expect("a re-create within the clock allowance is accepted");
        let reborn = db.get_resource(&subject).await.unwrap();
        assert_eq!(reborn.get(urls::NAME).unwrap().to_string(), "Second life");
        assert!(!crate::sync::tombstones::is_tombstoned(
            &db,
            subject.as_str()
        ));
        assert_eq!(db.destroyed_at(subject.as_str()), None);
    }
}

/// Owner mode: only the node's owner may put a *new* drive here.
///
/// The managed-node tests above cover an allowlist a control plane populates.
/// These cover the self-hosted gate, where the answer turns on *who is signing*
/// rather than on what some other system already enrolled.
#[cfg(all(test, feature = "db"))]
mod owner_mode_tests {
    use super::*;
    use crate::sync::policy::OwnerPolicy;
    use crate::Value;
    use std::sync::Arc;

    fn signed_opts(agent: &crate::agents::Agent) -> CommitOpts {
        CommitOpts {
            validate_signature: true,
            validate_timestamp: false,
            validate_rights: true,
            validate_for_agent: Some(agent.subject.to_string()),
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        }
    }

    /// A commit that brings a new drive into being, signed by `agent`.
    async fn new_drive_commit(db: &crate::Db, agent: &crate::agents::Agent) -> Commit {
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::IS_A.into(),
            Value::ResourceArray(vec![crate::urls::DRIVE.to_string().into()]),
        );
        builder.set(crate::urls::NAME.into(), Value::String("A Drive".into()));
        Commit::create_did(builder, agent, db).await.unwrap()
    }

    #[tokio::test]
    async fn a_stranger_cannot_create_a_drive_on_someone_elses_node() {
        let db = crate::Db::init_temp("owner_gate_stranger").await.unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();
        let stranger = db.create_agent(Some("Stranger")).await.unwrap();

        db.set_sync_policy(Arc::new(OwnerPolicy::new(owner.subject.to_string())));

        let commit = new_drive_commit(&db, &stranger).await;
        let err = db
            .apply_commit(commit, &signed_opts(&stranger))
            .await
            .expect_err("a stranger must not be able to genesis a drive on a gated node")
            .to_string();

        // The person reading this clicked a button; the message has to be about
        // them, not about enrollment bookkeeping.
        assert!(err.contains("does not host new Drives"), "{err}");
    }

    #[tokio::test]
    async fn members_of_the_member_drive_can_create_drives() {
        let db = crate::Db::init_temp("owner_gate_members").await.unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();
        let reader = db.create_agent(Some("Reader")).await.unwrap();
        let writer = db.create_agent(Some("Writer")).await.unwrap();
        let migrated = db.create_agent(Some("Migrated")).await.unwrap();
        let appender = db.create_agent(Some("Appender")).await.unwrap();
        let stranger = db.create_agent(Some("Stranger")).await.unwrap();

        let commit = new_drive_commit(&db, &owner).await;
        let members = commit.subject.clone();
        db.apply_commit(commit, &signed_opts(&owner)).await.unwrap();
        // The drive is public as well, which must not make everyone a member.
        let set_rights = |read: Vec<String>, write: Vec<String>, append: Vec<String>| {
            let (db, members) = (db.clone(), members.clone());
            async move {
                let mut drive = db.get_resource(&members).await.unwrap();
                for (right, agents) in [
                    (crate::urls::READ, read),
                    (crate::urls::WRITE, write),
                    (crate::urls::APPEND, append),
                ] {
                    let agents = agents.into_iter().map(Into::into).collect();
                    drive
                        .set_unsafe(right.into(), Value::ResourceArray(agents))
                        .unwrap();
                }
                db.add_resource_opts(&drive, false, true, true)
                    .await
                    .unwrap();
            }
        };
        let public = crate::urls::PUBLIC_AGENT.to_string();
        // Named by its other spelling: one agent, whichever scheme.
        let reader_did = reader.subject.to_string().replace("atomic:", "did:ad:");
        // And as a store from before DIDs still has it.
        let migrated_legacy = format!("internal:/agents/{}", migrated.public_key);
        set_rights(
            vec![public.clone(), reader_did, migrated_legacy],
            vec![owner.subject.to_string(), writer.subject.to_string()],
            vec![appender.subject.to_string()],
        )
        .await;

        db.set_sync_policy(Arc::new(
            OwnerPolicy::new(owner.subject.to_string()).with_member_drive(members.to_string()),
        ));

        for member in [&reader, &writer, &migrated, &appender] {
            let commit = new_drive_commit(&db, member).await;
            let drive = commit.subject.to_string();
            db.apply_commit(commit, &signed_opts(member))
                .await
                .expect("a member may create a drive");
            assert!(db.sync_policy().admit_drive_write(&drive));
        }

        let commit = new_drive_commit(&db, &stranger).await;
        let err = db
            .apply_commit(commit, &signed_opts(&stranger))
            .await
            .expect_err("reading a public member drive is not membership")
            .to_string();
        assert!(err.contains("for its members"), "{err}");
        assert!(!db.may_enroll_drive("atomic:new", &crate::agents::ForAgent::Public));

        // Membership is read when it matters, so leaving counts at once.
        set_rights(vec![public], vec![owner.subject.to_string()], vec![]).await;
        let commit = new_drive_commit(&db, &reader).await;
        db.apply_commit(commit, &signed_opts(&reader))
            .await
            .expect_err("a former member may not create another drive");
    }

    #[tokio::test]
    async fn the_owner_can_still_create_drives() {
        let db = crate::Db::init_temp("owner_gate_owner").await.unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();

        db.set_sync_policy(Arc::new(OwnerPolicy::new(owner.subject.to_string())));

        let commit = new_drive_commit(&db, &owner).await;
        let subject = commit.subject.to_string();

        db.apply_commit(commit, &signed_opts(&owner))
            .await
            .expect("the owner must be able to create a drive on their own node");

        // And it was enrolled, so the *next* write to it is admitted without
        // re-deciding who may enroll.
        assert!(
            db.sync_policy().admit_drive_write(&subject),
            "creating a drive must enroll it"
        );
    }

    #[tokio::test]
    async fn drives_that_predate_the_gate_keep_working() {
        // The switch from open to owner must never revoke access to data
        // already on the disk — including a guest's drive from before.
        let db = crate::Db::init_temp("owner_gate_snapshot").await.unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();
        let guest = db.create_agent(Some("Guest")).await.unwrap();

        let commit = new_drive_commit(&db, &guest).await;
        let guest_drive = commit.subject.to_string();
        db.apply_commit(commit, &signed_opts(&guest))
            .await
            .expect("open node accepts the guest drive");

        // Now the operator names an owner and restarts.
        let policy = OwnerPolicy::new(owner.subject.to_string());
        policy.enroll_existing(db.drive_subjects().await);
        db.set_sync_policy(Arc::new(policy));

        assert!(
            db.sync_policy().admit_drive_write(&guest_drive),
            "a drive created before the gate went up must stay writable"
        );
    }

    /// A signed commit that destroys `subject`, as the resource looks now.
    async fn destroy_commit(
        db: &crate::Db,
        agent: &crate::agents::Agent,
        subject: &crate::Subject,
    ) -> Commit {
        use crate::storelike::Storelike;
        let resource = match db.get_resource(subject).await {
            Ok(r) => r,
            Err(_) => crate::Resource::new(subject.to_string()),
        };
        let mut builder = CommitBuilder::new(subject.clone());
        builder.destroy(true);
        builder.sign(agent, db, &resource).await.unwrap()
    }

    /// A signed commit creating a child of `parent`.
    async fn child_commit(db: &crate::Db, agent: &crate::agents::Agent, parent: &str) -> Commit {
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(
            crate::urls::IS_A.into(),
            Value::ResourceArray(vec![crate::urls::FOLDER.to_string().into()]),
        );
        builder.set(crate::urls::PARENT.into(), Value::AtomicUrl(parent.into()));
        builder.set(crate::urls::NAME.into(), Value::String("Child".into()));
        Commit::create_did(builder, agent, db).await.unwrap()
    }

    /// A normal (non-genesis) edit of an existing resource.
    async fn rename_commit(
        db: &crate::Db,
        agent: &crate::agents::Agent,
        subject: &crate::Subject,
    ) -> Commit {
        use crate::storelike::Storelike;
        let resource = db.get_resource(subject).await.unwrap();
        let mut builder = CommitBuilder::new(subject.clone());
        builder.set(crate::urls::NAME.into(), Value::String("Renamed".into()));
        builder.sign(agent, db, &resource).await.unwrap()
    }

    /// Behind a TLS-terminating proxy the boot origin is plain http while the
    /// owner's drive is enrolled at boot from what the store lists.
    #[tokio::test]
    async fn the_owner_can_write_and_delete_in_a_drive_enrolled_at_boot() {
        use crate::storelike::Storelike;
        let db = crate::Db::init_temp("owner_gate_boot_enrolled")
            .await
            .unwrap();
        let (owner, drive) = db.setup("Owner").await.unwrap();
        let db = db.clone_with_url("http://atomic.example.de".into());

        let policy = OwnerPolicy::new(owner.subject.to_string());
        policy.enroll_existing(db.drive_subjects().await);
        db.set_sync_policy(Arc::new(policy));

        let commit = rename_commit(&db, &owner, &crate::Subject::from(drive.clone())).await;
        db.apply_commit(commit, &signed_opts(&owner))
            .await
            .expect("owner edits the root of a drive hosted at boot");

        let commit = child_commit(&db, &owner, &drive).await;
        let child = commit.subject.clone();
        db.apply_commit(commit, &signed_opts(&owner))
            .await
            .expect("owner writes a child of a drive hosted at boot");

        let commit = destroy_commit(&db, &owner, &child).await;
        db.apply_commit(commit, &signed_opts(&owner))
            .await
            .expect("owner deletes that child");
        assert!(db.get_resource(&child).await.is_err());
    }

    /// Create a drive on a gated node, "restart" (new policy from what is
    /// stored) and keep editing the drive root.
    #[tokio::test]
    async fn a_drive_the_owner_created_survives_a_restart() {
        let db = crate::Db::init_temp("owner_gate_restart").await.unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();
        let db = db.clone_with_url("http://atomic.example.de".into());
        db.set_sync_policy(Arc::new(OwnerPolicy::new(owner.subject.to_string())));

        let commit = new_drive_commit(&db, &owner).await;
        let drive = commit.subject.clone();
        db.apply_commit(commit, &signed_opts(&owner))
            .await
            .expect("owner creates a drive");

        let commit = rename_commit(&db, &owner, &drive).await;
        db.apply_commit(commit, &signed_opts(&owner))
            .await
            .expect("owner edits the drive they just created");

        let policy = OwnerPolicy::new(owner.subject.to_string());
        policy.enroll_existing(db.drive_subjects().await);
        db.set_sync_policy(Arc::new(policy));

        let commit = rename_commit(&db, &owner, &drive).await;
        db.apply_commit(commit, &signed_opts(&owner))
            .await
            .expect("and after a restart");
    }

    /// A never-saved `_new:` placeholder that gets destroyed reaches the server
    /// as a destroy of a resource it has never seen. That is not a drive being
    /// created and must not be answered with the owner-mode refusal.
    #[tokio::test]
    async fn destroying_a_resource_the_node_never_stored_is_not_a_drive_enrollment() {
        let db = crate::Db::init_temp("owner_gate_destroy_unknown")
            .await
            .unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();
        let stranger = db.create_agent(Some("Stranger")).await.unwrap();
        let db = db.clone_with_url("http://atomic.example.de".into());
        let policy = OwnerPolicy::new(owner.subject.to_string());
        policy.enroll_existing(db.drive_subjects().await);
        db.set_sync_policy(Arc::new(policy));

        for (agent, who) in [(&owner, "owner"), (&stranger, "stranger")] {
            for raw in [
                "internal:/_new:01m370mvgky7aszw76azkqxtxn",
                "https://atomic.example.de/_new:01m370mvgky7aszw76azkqxtxn",
            ] {
                let subject = crate::Subject::from_raw(raw, Some("http://atomic.example.de"));
                let commit = destroy_commit(&db, agent, &subject).await;
                let e = db
                    .apply_commit(commit, &signed_opts(agent))
                    .await
                    .expect_err("there is nothing to destroy");
                assert_eq!(
                    e.code,
                    crate::sync::protocol::error_code::DESTROY_SETTLED,
                    "{who} {raw}: {e}"
                );
            }
        }
    }

    /// The owner named in the `did:ad:agent:` spelling creates a drive.
    #[tokio::test]
    async fn owner_genesis_is_accepted_for_either_agent_spelling() {
        let db = crate::Db::init_temp("owner_gate_spelling").await.unwrap();
        let (owner, _) = db.setup("Owner").await.unwrap();
        let legacy = crate::identifiers::to_legacy_scheme(&owner.subject.to_string());
        db.set_sync_policy(Arc::new(OwnerPolicy::new(legacy)));

        let commit = new_drive_commit(&db, &owner).await;
        db.apply_commit(commit, &signed_opts(&owner))
            .await
            .expect("owner creates a drive");
    }

    #[tokio::test]
    async fn an_open_node_still_takes_a_drive_from_anyone() {
        // The default path, and the one every existing deployment is on.
        let db = crate::Db::init_temp("owner_gate_open").await.unwrap();
        let (_owner, _) = db.setup("Owner").await.unwrap();
        let stranger = db.create_agent(Some("Stranger")).await.unwrap();

        let commit = new_drive_commit(&db, &stranger).await;
        db.apply_commit(commit, &signed_opts(&stranger))
            .await
            .expect("an open node must behave exactly as it did before host mode existed");
    }
}

/// How `drive` is derived from the parent chain, on the path without rights
/// checks: a device applying its own commits.
#[cfg(all(test, feature = "db", not(target_arch = "wasm32")))]
mod derive_drive_tests {
    use super::*;
    use crate::host::own_commit_opts;
    use crate::loro::AtomicLoroDoc;
    use crate::{Db, Resource};

    const MISSING: &str = "https://elsewhere.example/not-on-this-node";

    /// A store with one drive, and its owner as the default agent.
    async fn device(id: &str) -> (Db, crate::agents::Agent, String) {
        let db = Db::init_temp(id).await.unwrap();
        let (agent, drive) = db.setup("Alice").await.unwrap();
        (db, agent, drive)
    }

    /// A folder without a `drive` stamp, as an older client stored it.
    async fn unstamped_folder(db: &Db, subject: &str, parent: &str) {
        let mut folder = Resource::new(subject.into());
        folder.set_class(urls::FOLDER).unwrap();
        folder
            .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(parent.into()))
            .unwrap();
        db.add_resource_opts(&folder, false, true, true)
            .await
            .unwrap();
        assert_eq!(drive_of(db, subject).await, None);
    }

    /// Gives `agent` write on a resource stored by [`unstamped_folder`].
    async fn grant_write(db: &Db, subject: &str, agent: &crate::agents::Agent) {
        let mut resource = db.get_resource(&subject.into()).await.unwrap();
        let writers = Value::ResourceArray(vec![agent.subject.to_string().into()]);
        resource.set_unsafe(urls::WRITE.into(), writers).unwrap();
        db.add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
    }

    /// Applies a signed commit that sets one link on `subject`.
    async fn set_and_apply(
        db: &Db,
        agent: &crate::agents::Agent,
        subject: &str,
        property: &str,
        value: &str,
        validate_rights: bool,
    ) {
        let current = db.get_resource(&subject.into()).await.unwrap();
        let mut builder = CommitBuilder::new(subject.into());
        builder.set(property.into(), Value::AtomicUrl(value.into()));
        let commit = builder.sign(agent, db, &current).await.unwrap();
        let opts = CommitOpts {
            validate_rights,
            ..own_commit_opts()
        };
        db.apply_commit(commit, &opts).await.unwrap();
    }

    fn child_builder(parent: &str, drive: Option<&str>) -> CommitBuilder {
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(urls::PARENT.into(), Value::AtomicUrl(parent.into()));
        builder.set(urls::NAME.into(), Value::String("Child".into()));
        if let Some(drive) = drive {
            builder.set(urls::DRIVE_PROP.into(), Value::AtomicUrl(drive.into()));
        }
        builder
    }

    fn unsaved_child(parent: &str) -> Resource {
        let mut child = Resource::new("did:ad:placeholder".into());
        child
            .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(parent.into()))
            .unwrap();
        child.set_name("Child").unwrap();
        child
    }

    /// Creates the child with `create_did`, applies it without rights checks
    /// and returns its subject.
    async fn create(db: &Db, agent: &crate::agents::Agent, builder: CommitBuilder) -> String {
        let commit = Commit::create_did(builder, agent, db).await.unwrap();
        let subject = commit.subject.to_string();
        db.apply_commit(commit, &own_commit_opts()).await.unwrap();
        subject
    }

    async fn drive_of(db: &Db, subject: &str) -> Option<String> {
        let resource = db.get_resource(&subject.into()).await.unwrap();
        resource.get(urls::DRIVE_PROP).ok().map(|v| v.to_string())
    }

    /// The `drive` a commit's own signed bytes carry.
    fn signed_drive(commit: &Commit) -> Option<String> {
        let doc = AtomicLoroDoc::from_snapshot(commit.loro_update.as_ref().unwrap()).unwrap();
        let mut decoded = Resource::new(commit.subject.to_string());
        decoded.apply_state_doc(doc).unwrap();
        assert!(decoded.get(urls::PARENT).is_ok(), "the commit is readable");
        decoded.get(urls::DRIVE_PROP).ok().map(|v| v.to_string())
    }

    #[tokio::test]
    async fn a_genesis_gets_the_drive_of_its_parent_not_the_one_it_carries() {
        let (db, agent, drive_a) = device("derive_drive_carried").await;
        let drive_b = db.create_drive("B").await.unwrap();
        let folder = db
            .create_resource(urls::FOLDER, &drive_a, "Folder", None)
            .await
            .unwrap();
        for parent in [&drive_a, &folder] {
            let commit = Commit::create_did(child_builder(parent, Some(&drive_b)), &agent, &db)
                .await
                .unwrap();
            assert_eq!(signed_drive(&commit).as_deref(), Some(drive_b.as_str()));
            let subject = commit.subject.to_string();
            db.apply_commit(commit, &own_commit_opts()).await.unwrap();
            assert_eq!(drive_of(&db, &subject).await.as_ref(), Some(&drive_a));
        }
    }

    /// When the parent, or an ancestor of an unstamped parent, is not on this
    /// node, a carried stamp stays and none is invented.
    #[tokio::test]
    async fn an_unknown_ancestor_leaves_the_stamp_as_it_was() {
        let (db, agent, drive) = device("derive_drive_missing").await;
        let folder = "https://localhost/folder-below-missing";
        unstamped_folder(&db, folder, MISSING).await;
        for parent in [MISSING, folder] {
            let stamped = create(&db, &agent, child_builder(parent, Some(&drive))).await;
            assert_eq!(drive_of(&db, &stamped).await.as_ref(), Some(&drive));

            let unstamped = create(&db, &agent, child_builder(parent, None)).await;
            assert_eq!(drive_of(&db, &unstamped).await, None);
        }
    }

    /// A move below a folder whose own drive is not known here must not keep
    /// the old drive's stamp: `check_rights` would still grant that drive's
    /// rights. A stamp written there is removed too. Once the missing ancestor
    /// arrives, the parent chain says which drive may push the resource.
    #[tokio::test]
    async fn a_move_below_an_unknown_ancestor_drops_the_old_drive() {
        for validate_rights in [false, true] {
            let id = format!("derive_drive_move_missing_{validate_rights}");
            let (db, agent, drive) = device(&id).await;
            let drive_b = db.create_drive("B").await.unwrap();
            let folder = "https://localhost/moved-below-missing";
            unstamped_folder(&db, folder, MISSING).await;
            grant_write(&db, folder, &agent).await;
            // Its genesis certificate names the old drive as well.
            let subject = create(&db, &agent, child_builder(&drive, None)).await;
            assert_eq!(drive_of(&db, &subject).await.as_ref(), Some(&drive));

            for (property, value) in [(urls::PARENT, folder), (urls::DRIVE_PROP, drive.as_str())] {
                set_and_apply(&db, &agent, &subject, property, value, validate_rights).await;
                assert_eq!(drive_of(&db, &subject).await, None);
                let row = db.get_resource_shallow(&subject.as_str().into()).unwrap();
                assert!(row.get(urls::DRIVE_PROP).is_err());
                let doc = db.get_resource(&subject.as_str().into()).await.unwrap();
                let doc = doc.build_state_doc().unwrap();
                assert!(!doc.get_all_properties().contains_key(urls::DRIVE_PROP));
                assert!(!doc.get_all_datatypes().contains_key(urls::DRIVE_PROP));
            }

            let mut newer = db.get_resource(&subject.as_str().into()).await.unwrap();
            newer.set_name("Edited elsewhere").unwrap();
            let bytes = newer.build_state_doc().unwrap().export_snapshot();
            let push_to = |to: &str| {
                let entries = [(subject.as_str(), bytes.as_slice())];
                let frame = crate::sync::protocol::encode_sync_push(to, &entries, true);
                crate::sync::protocol::decode_sync_push(&frame[1..]).unwrap()
            };
            let from = crate::agents::ForAgent::from(&agent);
            for to in [&drive, &drive_b] {
                let (count, _) =
                    crate::sync::engine::import_sync_push(&push_to(to), &db, &from, false)
                        .await
                        .unwrap();
                assert_eq!(count, 0, "its drive is not known yet");
            }

            unstamped_folder(&db, MISSING, &drive_b).await;
            for (to, accepted) in [(&drive, 0), (&drive_b, 1)] {
                let (count, _) =
                    crate::sync::engine::import_sync_push(&push_to(to), &db, &from, false)
                        .await
                        .unwrap();
                assert_eq!(count, accepted);
            }
            let stored = db.get_resource(&subject.as_str().into()).await.unwrap();
            assert_eq!(
                stored.get(urls::NAME).unwrap().to_string(),
                "Edited elsewhere"
            );
        }
    }

    /// Any edit gives a resource its missing `drive` once the chain is known,
    /// also on a managed node, which admits a commit by its drive.
    #[tokio::test]
    async fn an_ordinary_edit_fills_in_a_missing_drive() {
        for validate_rights in [false, true] {
            let id = format!("derive_drive_repair_{validate_rights}");
            let (db, agent, drive) = device(&id).await;
            let folder = "https://localhost/repair-below-missing";
            unstamped_folder(&db, folder, MISSING).await;
            grant_write(&db, folder, &agent).await;
            let subject = create(&db, &agent, child_builder(&drive, None)).await;
            set_and_apply(&db, &agent, &subject, urls::PARENT, folder, validate_rights).await;
            assert_eq!(drive_of(&db, &subject).await, None);

            let edit = |value: &'static str| {
                let property = urls::DESTINATION;
                set_and_apply(&db, &agent, &subject, property, value, validate_rights)
            };
            edit("https://localhost/one").await;
            assert_eq!(drive_of(&db, &subject).await, None, "still unknown");

            unstamped_folder(&db, MISSING, &drive).await;
            let other = db.create_drive("Other").await.unwrap();
            for scope in [&drive, &other] {
                let listed = listed_in(&db, &subject, scope).await;
                assert!(listed, "without a drive it is not kept out of any");
            }
            let policy = crate::sync::policy::AllowlistPolicy::new();
            policy.set_grace(std::time::Duration::ZERO);
            policy.enroll(drive.clone());
            db.set_sync_policy(std::sync::Arc::new(policy));
            edit("https://localhost/two").await;
            assert_eq!(drive_of(&db, &subject).await.as_ref(), Some(&drive));
            assert!(indexed_under(&db, &subject, &drive).await);
            assert!(listed_in(&db, &subject, &drive).await);
            assert!(!listed_in(&db, &subject, &other).await);
        }
    }

    /// A move to another drive writes only the moved resource. What is below it
    /// keeps the old drive's stamp, and must still follow the new drive: for
    /// who may read it, for new children, for later edits (sent to the
    /// subscribers of the drive in the stamp) and for pushes from a peer.
    #[tokio::test]
    async fn what_is_below_a_moved_resource_leaves_the_old_drive() {
        use crate::agents::ForAgent;
        use crate::hierarchy::{check_read, check_rights_cached, Right};

        for validate_rights in [false, true] {
            let id = format!("derive_drive_below_move_{validate_rights}");
            let (db, agent, open) = device(&id).await;
            let private = db.create_drive("Private").await.unwrap();
            let mut drive = db.get_resource(&open.as_str().into()).await.unwrap();
            drive
                .push(urls::READ, urls::PUBLIC_AGENT.into(), true)
                .unwrap();
            drive.save_locally(&db).await.unwrap();
            // `create_drive` makes a publicly readable one.
            let mut drive = db.get_resource(&private.as_str().into()).await.unwrap();
            drive.remove_propval(urls::READ).unwrap();
            drive.save_locally(&db).await.unwrap();

            let folder = create(&db, &agent, child_builder(&open, None)).await;
            let item = create(&db, &agent, child_builder(&folder, None)).await;
            let file = create(&db, &agent, child_builder(&item, None)).await;
            let public_reads = |subject: String| {
                let db = &db;
                async move {
                    let resource = db.get_resource(&subject.as_str().into()).await.unwrap();
                    let cache = std::sync::Mutex::new(Default::default());
                    let who = ForAgent::Public;
                    let cached =
                        check_rights_cached(db, &resource, &who, Right::Read, Some(&cache)).await;
                    let direct = check_read(db, &resource, &who).await;
                    assert_eq!(cached.is_ok(), direct.is_ok());
                    direct.is_ok()
                }
            };
            for subject in [&folder, &item, &file] {
                assert!(public_reads(subject.clone()).await, "readable at first");
            }

            set_and_apply(
                &db,
                &agent,
                &folder,
                urls::PARENT,
                &private,
                validate_rights,
            )
            .await;
            // The stamps below are out of date, as in a store from before this
            // was handled. They no longer count.
            for subject in [&item, &file] {
                assert_eq!(drive_of(&db, subject).await.as_ref(), Some(&open));
            }
            for subject in [&folder, &item, &file] {
                assert!(
                    !public_reads(subject.clone()).await,
                    "{subject} is still readable"
                );
            }

            // A peer admitted for the old drive cannot write it; one admitted
            // for the new drive can.
            let mut newer = db.get_resource(&file.as_str().into()).await.unwrap();
            newer.set_name("Edited elsewhere").unwrap();
            let bytes = newer.build_state_doc().unwrap().export_snapshot();
            for (to, accepted) in [(&open, 0), (&private, 1)] {
                let entries = [(file.as_str(), bytes.as_slice())];
                let frame = crate::sync::protocol::encode_sync_push(to, &entries, true);
                let push = crate::sync::protocol::decode_sync_push(&frame[1..]).unwrap();
                let from = ForAgent::from(&agent);
                let (count, _) = crate::sync::engine::import_sync_push(&push, &db, &from, false)
                    .await
                    .unwrap();
                assert_eq!(count, accepted);
            }

            let added = create(&db, &agent, child_builder(&item, Some(&open))).await;
            assert_eq!(drive_of(&db, &added).await.as_ref(), Some(&private));
            assert!(!public_reads(added).await);

            let value = "https://localhost/one";
            set_and_apply(
                &db,
                &agent,
                &file,
                urls::DESTINATION,
                value,
                validate_rights,
            )
            .await;
            assert_eq!(drive_of(&db, &file).await.as_ref(), Some(&private));
            assert!(indexed_under(&db, &file, &private).await);
            assert!(!indexed_under(&db, &file, &open).await);

            // And back: published again with everything below it.
            set_and_apply(&db, &agent, &folder, urls::PARENT, &open, validate_rights).await;
            for subject in [&folder, &item, &file] {
                assert!(public_reads(subject.clone()).await, "{subject} is hidden");
            }
        }
    }

    /// A Drive is its own drive: an edit does not file it under its parent's.
    #[tokio::test]
    async fn an_edit_leaves_a_nested_drive_its_own() {
        let (db, agent, drive) = device("derive_drive_nested").await;
        let nested = "https://localhost/nested-drive";
        let mut resource = Resource::new(nested.into());
        resource.set_class(urls::DRIVE).unwrap();
        resource
            .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive.into()))
            .unwrap();
        db.add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
        let value = "https://localhost/one";
        set_and_apply(&db, &agent, nested, urls::DESTINATION, value, true).await;
        assert_eq!(drive_of(&db, nested).await, None);
    }

    /// Rights follow the parent chain: what is inside a folder moves along with
    /// it, at every depth, whatever `drive` it still carries.
    #[tokio::test]
    async fn the_contents_of_a_moved_folder_follow_its_rights() {
        use crate::agents::ForAgent;
        use crate::hierarchy::{check_rights, Right};

        for validate_rights in [false, true] {
            let id = format!("moved_folder_rights_{validate_rights}");
            let (db, agent, _) = device(&id).await;
            let drive_a = db.create_drive("A").await.unwrap();
            let drive_b = db.create_drive("B").await.unwrap();
            // A new drive is readable by anyone.
            for drive in [&drive_a, &drive_b] {
                let mut resource = db.get_resource(&drive.as_str().into()).await.unwrap();
                resource
                    .set_unsafe(urls::READ.into(), Value::ResourceArray(vec![]))
                    .unwrap();
                db.add_resource_opts(&resource, false, true, true)
                    .await
                    .unwrap();
            }
            let member_a = db.create_agent(Some("Member of A")).await.unwrap();
            let member_b = db.create_agent(Some("Member of B")).await.unwrap();
            grant_write(&db, &drive_a, &member_a).await;
            grant_write(&db, &drive_b, &member_b).await;

            let folder = create(&db, &agent, child_builder(&drive_a, None)).await;
            let child = create(&db, &agent, child_builder(&folder, None)).await;
            let grandchild = create(&db, &agent, child_builder(&child, None)).await;
            let may = |subject: String, who: &crate::agents::Agent| {
                let (db, who) = (db.clone(), ForAgent::from(who));
                async move {
                    let resource = db.get_resource(&subject.as_str().into()).await.unwrap();
                    let read = check_rights(&db, &resource, &who, Right::Read).await;
                    let write = check_rights(&db, &resource, &who, Right::Write).await;
                    assert_eq!(read.is_ok(), write.is_ok());
                    read.is_ok()
                }
            };
            for subject in [&folder, &child, &grandchild] {
                assert!(may(subject.clone(), &member_a).await);
                assert!(!may(subject.clone(), &member_b).await);
            }

            set_and_apply(
                &db,
                &agent,
                &folder,
                urls::PARENT,
                &drive_b,
                validate_rights,
            )
            .await;
            for subject in [&folder, &child, &grandchild] {
                assert!(!may(subject.clone(), &member_a).await, "the old drive");
                assert!(may(subject.clone(), &member_b).await, "the new drive");
            }

            // Its state cannot be pushed through the old drive either.
            let mut edited = db.get_resource(&child.as_str().into()).await.unwrap();
            edited.set_name("Pushed").unwrap();
            let bytes = edited.build_state_doc().unwrap().export_snapshot();
            let entries = [(child.as_str(), bytes.as_slice())];
            let frame = crate::sync::protocol::encode_sync_push(&drive_a, &entries, true);
            let push = crate::sync::protocol::decode_sync_push(&frame[1..]).unwrap();
            let from = ForAgent::from(&member_a);
            let (count, _) = crate::sync::engine::import_sync_push(&push, &db, &from, false)
                .await
                .unwrap();
            assert_eq!(count, 0);

            // An ordinary edit brings `drive` up to date, deepest first: what
            // is above it is still behind then.
            for subject in [&grandchild, &child] {
                assert_eq!(drive_of(&db, subject).await.as_ref(), Some(&drive_a));
                let value = "https://localhost/one";
                set_and_apply(
                    &db,
                    &agent,
                    subject,
                    urls::DESTINATION,
                    value,
                    validate_rights,
                )
                .await;
                assert_eq!(drive_of(&db, subject).await.as_ref(), Some(&drive_b));
                assert!(indexed_under(&db, subject, &drive_b).await);
                assert!(!indexed_under(&db, subject, &drive_a).await);
            }
        }
    }

    /// Folders that refer to each other as parent have no drive.
    #[tokio::test]
    async fn a_parent_loop_has_no_drive() {
        let (db, _agent, _drive) = device("derive_drive_loop").await;
        let (a, b) = ("https://localhost/loop-a", "https://localhost/loop-b");
        unstamped_folder(&db, a, b).await;
        unstamped_folder(&db, b, a).await;
        let found = drive_of_parent(&db, &a.into(), None).await;
        assert_eq!(
            found,
            ParentDrive::Unknown {
                last: Some(a.into())
            }
        );
    }

    /// A chain longer than a commit may make ends as unknown.
    #[tokio::test]
    async fn a_chain_past_the_bound_has_no_drive() {
        let (db, _agent, drive) = device("derive_drive_deep").await;
        let folder = |i: usize| format!("https://localhost/deep-{i}");
        let mut parent = drive.clone();
        for i in 1..=crate::hierarchy::MAX_PARENT_DEPTH {
            unstamped_folder(&db, &folder(i), &parent).await;
            parent = folder(i);
        }
        // The drive is the last ancestor within the bound, then one past it.
        let within = folder(crate::hierarchy::MAX_PARENT_DEPTH - 1);
        let found = drive_of_parent(&db, &within.into(), None).await;
        assert_eq!(found, ParentDrive::Found(drive));
        let found = drive_of_parent(&db, &parent.into(), None).await;
        assert_eq!(
            found,
            ParentDrive::Unknown {
                last: Some(folder(1))
            }
        );
    }

    /// Whether a `drive = value` query returns `subject`.
    async fn indexed_under(db: &Db, subject: &str, value: &str) -> bool {
        let query = crate::storelike::Query::new_prop_val(urls::DRIVE_PROP, value);
        let found = db.query(&query).await.unwrap();
        let subject = db.normalize_subject(&subject.into()).pure_id();
        found.subjects.iter().any(|s| s.pure_id() == subject)
    }

    /// Whether a query scoped to `drive`, on a property the move does not
    /// touch, lists `subject`. The first call builds the query's index.
    async fn listed_in(db: &Db, subject: &str, drive: &str) -> bool {
        let mut query = crate::storelike::Query::new_prop_val(urls::NAME, "Child");
        query.sort_by = Some(urls::CREATED_AT.into());
        query.drive = Some(drive.into());
        let found = db.query(&query).await.unwrap();
        let subject = db.normalize_subject(&subject.into()).pure_id();
        let hits = found.subjects.iter().filter(|s| s.pure_id() == subject);
        match hits.count() {
            0 => false,
            1 => true,
            n => panic!("listed {n} times"),
        }
    }

    /// The index follows the derived stamp, not only what the commit wrote.
    #[tokio::test]
    async fn the_index_drops_the_old_drive() {
        for validate_rights in [false, true] {
            let id = format!("derive_drive_index_{validate_rights}");
            let (db, agent, drive_a) = device(&id).await;
            let drive_b = db.create_drive("B").await.unwrap();
            let folder = "https://localhost/index-below-missing";
            unstamped_folder(&db, folder, MISSING).await;
            grant_write(&db, folder, &agent).await;
            let subject = create(&db, &agent, child_builder(&drive_a, None)).await;
            assert!(indexed_under(&db, &subject, &drive_a).await);
            assert!(listed_in(&db, &subject, &drive_a).await);
            assert!(!listed_in(&db, &subject, &drive_b).await);

            set_and_apply(
                &db,
                &agent,
                &subject,
                urls::PARENT,
                &drive_b,
                validate_rights,
            )
            .await;
            assert_eq!(drive_of(&db, &subject).await.as_ref(), Some(&drive_b));
            assert!(!indexed_under(&db, &subject, &drive_a).await, "moved away");
            assert!(indexed_under(&db, &subject, &drive_b).await);
            assert!(!listed_in(&db, &subject, &drive_a).await, "moved away");
            assert!(listed_in(&db, &subject, &drive_b).await);

            // A stamp the commit writes itself is overruled, in the index too.
            set_and_apply(
                &db,
                &agent,
                &subject,
                urls::DRIVE_PROP,
                &drive_a,
                validate_rights,
            )
            .await;
            assert_eq!(drive_of(&db, &subject).await.as_ref(), Some(&drive_b));
            assert!(!indexed_under(&db, &subject, &drive_a).await, "overruled");
            assert!(indexed_under(&db, &subject, &drive_b).await);

            // Removed: under no drive at all.
            set_and_apply(&db, &agent, &subject, urls::PARENT, folder, validate_rights).await;
            for drive in [&drive_a, &drive_b] {
                assert!(!indexed_under(&db, &subject, drive).await, "removed");
            }
        }
    }

    #[tokio::test]
    async fn a_genesis_below_unstamped_folders_gets_the_root_drive() {
        let (db, agent, drive) = device("derive_drive_unstamped").await;
        let outer = "https://localhost/outer-folder";
        let inner = "https://localhost/inner-folder";
        unstamped_folder(&db, outer, &drive).await;
        unstamped_folder(&db, inner, outer).await;
        for parent in [outer, inner] {
            let commit = Commit::create_did(child_builder(parent, None), &agent, &db)
                .await
                .unwrap();
            assert_eq!(signed_drive(&commit).as_ref(), Some(&drive));
            let subject = commit.subject.to_string();
            db.apply_commit(commit, &own_commit_opts()).await.unwrap();
            assert_eq!(drive_of(&db, &subject).await.as_ref(), Some(&drive));

            let mut child = unsaved_child(parent);
            child.save_as_genesis(&db).await.unwrap();
            let subject = child.get_subject().to_string();
            assert_eq!(drive_of(&db, &subject).await.as_ref(), Some(&drive));
        }
    }

    /// `save_as_genesis` signs a child without a stamp; the device adds it
    /// when it applies the commit. A hub that only gets the signed commits
    /// still accepts the next edit and files the child in the same drive.
    #[tokio::test]
    async fn a_hub_accepts_the_edit_of_a_child_stamped_after_signing() {
        let (device, agent, _) = device("derive_drive_device").await;
        let hub = Db::init_temp("derive_drive_hub").await.unwrap();
        let hub_opts = CommitOpts {
            validate_signature: true,
            validate_rights: true,
            validate_loro_causality: true,
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };

        let mut root = Resource::new("did:ad:placeholder".into());
        root.set_class(urls::DRIVE).unwrap();
        root.set_unsafe(
            urls::WRITE.into(),
            Value::ResourceArray(vec![agent.subject.to_string().into()]),
        )
        .unwrap();
        let created = root.save_as_genesis(&device).await.unwrap();
        let drive = root.get_subject().to_string();
        hub.apply_commit(created.commit, &hub_opts).await.unwrap();

        // Edited through the instance that was saved, and through a fresh read.
        for reload in [false, true] {
            let mut child = unsaved_child(&drive);
            let genesis = child.save_as_genesis(&device).await.unwrap().commit;
            let subject = child.get_subject().to_string();
            assert_eq!(signed_drive(&genesis), None, "signed without a stamp");
            assert_eq!(drive_of(&device, &subject).await.as_ref(), Some(&drive));

            if reload {
                child = device.get_resource(&subject.as_str().into()).await.unwrap();
            }
            child.set_name("Edited").unwrap();
            let edit = child.save_locally(&device).await.unwrap().commit;

            hub.apply_commit(genesis, &hub_opts)
                .await
                .expect("the hub accepts the genesis");
            hub.apply_commit(edit, &hub_opts)
                .await
                .expect("the hub accepts the edit");
            let stored = hub.get_resource(&subject.as_str().into()).await.unwrap();
            assert_eq!(stored.get(urls::NAME).unwrap().to_string(), "Edited");
            assert_eq!(drive_of(&hub, &subject).await.as_ref(), Some(&drive));
        }
    }
}
