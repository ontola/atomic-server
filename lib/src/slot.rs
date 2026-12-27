//! Slot identifiers: `atomic:slot:{blake3-hex}`.
//!
//! A slot is a resource the app makes without being asked (Trash, Comments,
//! the task table). Its ID is a hash of where it was first made (`origin`) and
//! what it is for (`key`), so two devices that each make it offline make the
//! same resource. Its start content is a *seed*: the same Loro operations on
//! every device, so the two copies merge without losing anything.
//!
//! See `planning/slot-ids.md`. The TypeScript twin is `browser/lib/src/slot.ts`;
//! both read `lib/tests/fixtures/slots.json`. The hash, the seed and the order
//! of its operations are permanent: a change makes devices disagree.

use crate::{
    errors::{AtomicError, AtomicResult},
    hierarchy::RIGHTS_PROPERTIES,
    identifiers::{self, ATOMIC_SLOT_PREFIX},
    loro::{normalize_change_timestamp_ms, AtomicLoroDoc},
    resources::PropVals,
    subject::DidKind,
    urls,
    values::{SubResource, Value},
};
use serde_json::{json, Value as Json};
use std::collections::BTreeMap;

/// Domain separation for slot IDs. Keeps them apart from other hashes.
const SLOT_CONTEXT: &str = "atomic slot identity v1";

/// Domain separation for the peer ID a seed is written under.
const SEED_CONTEXT: &str = "atomic slot seed v1";

/// The properties a seed starts with, in this order; the others follow sorted.
/// Fixed first places keep a longer seed of a later release from giving `name`
/// or `parent` a higher Lamport time than a rename or move of today's slot.
const LEADING: [&str; 4] = [urls::SLOT_ORIGIN, urls::SLOT_KEY, urls::PARENT, urls::NAME];

/// What a seed may never set, next to the rights properties: these say who made
/// the resource or where it is, or are derived.
const NOT_IN_SEED: [&str; 10] = [
    urls::DRIVE_PROP,
    urls::GENESIS,
    urls::CREATED_AT,
    urls::CREATED_BY,
    urls::LAST_COMMIT,
    urls::LORO_UPDATE,
    urls::SUBJECT,
    urls::SIGNER,
    urls::SIGNATURE,
    urls::PUBLIC_KEY,
];

/// True for a slot key: segments of `[a-z0-9]+(-[a-z0-9]+)*`, joined by `/`.
pub fn is_slot_key(key: &str) -> bool {
    key.split('/').all(|segment| {
        segment.split('-').all(|word| {
            !word.is_empty()
                && word
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
    })
}

/// Can a slot be made in this resource? Only in one with an Atomic ID, or in
/// another slot: other addresses are not the same everywhere.
pub fn is_slot_origin(subject: &str) -> bool {
    !subject.contains(['?', '#'])
        && match identifiers::identifier_kind(subject) {
            Some(DidKind::Resource) => true,
            Some(DidKind::Slot) => is_slot_id(subject),
            _ => false,
        }
}

/// The canonical spelling of a slot's origin.
fn canonical_origin(origin: &str) -> AtomicResult<String> {
    if !is_slot_origin(origin) {
        return Err(format!("Not a valid slot origin: '{origin}'").into());
    }
    Ok(identifiers::canonicalize_scheme(origin))
}

/// The `atomic:slot:{hex}` ID for the given origin and key.
pub fn slot_id(origin: &str, key: &str) -> AtomicResult<String> {
    let origin = canonical_origin(origin)?;
    if !is_slot_key(key) {
        return Err(format!("Not a valid slot key: '{key}'").into());
    }
    let mut hasher = blake3::Hasher::new_derive_key(SLOT_CONTEXT);
    hasher.update(jcs(&json!({ "key": key, "origin": origin }))?.as_bytes());
    Ok(format!(
        "{ATOMIC_SLOT_PREFIX}{}",
        hasher.finalize().to_hex()
    ))
}

fn jcs(value: &Json) -> AtomicResult<String> {
    serde_jcs::to_string(value).map_err(|e| format!("Could not canonicalize: {e}").into())
}

/// True for a well-formed `atomic:slot:` / `did:ad:slot:` identifier.
pub fn is_slot_id(subject: &str) -> bool {
    identifiers::slot_hash_hex(subject).is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// Check that `subject` (either prefix) is the ID of this origin and key.
pub fn verify_slot_id(subject: &str, origin: &str, key: &str) -> AtomicResult<()> {
    if !is_slot_id(subject) {
        return Err(format!("Not a slot identifier: '{subject}'").into());
    }
    let expected = slot_id(origin, key)?;
    if identifiers::canonicalize_scheme(subject) != expected {
        return Err(format!(
            "Slot ID mismatch: '{subject}' is not the hash of its origin and key (expected '{expected}')"
        )
        .into());
    }
    Ok(())
}

/// The answer for a slot that is not here, and for one the reader may not see.
/// Anyone who knows a drive can compute the IDs of its slots, so the two must
/// be the same.
pub fn not_found(subject: &str) -> AtomicError {
    let subject = identifiers::canonicalize_scheme(subject);
    let subject = subject.split(['?', '#']).next().unwrap_or_default();
    AtomicError::not_found(format!("DID Resource {subject} not found locally"))
}

/// Check a slot's ID against the origin and key it carries. This holds for the
/// whole life of the slot, so neither can ever change.
pub fn verify_slot_identity(subject: &str, propvals: &PropVals) -> AtomicResult<()> {
    let field = |prop: &str| propvals.get(prop).map(|v| v.to_string());
    let (Some(origin), Some(key)) = (field(urls::SLOT_ORIGIN), field(urls::SLOT_KEY)) else {
        return Err(format!(
            "Slot {subject} has no origin and key; its ID is derived from them and they cannot be removed"
        )
        .into());
    };
    verify_slot_id(subject, &origin, &key)
}

/// The start content of a slot, exactly as it goes into the Loro document:
/// `properties` holds the values and `datatypes` the tags beside them.
#[derive(Clone, Debug, PartialEq)]
pub struct SlotSeed {
    properties: BTreeMap<String, Json>,
    datatypes: BTreeMap<String, String>,
}

impl SlotSeed {
    /// `name` is the English default; a translation is an ordinary edit after
    /// the seed, and so is anything that differs per device. `extra` may hold
    /// strings, slugs, markdown, URIs, dates, booleans, references, lists of
    /// references (also empty ones) and JSON objects. Not numbers: Rust and
    /// JavaScript do not write those alike.
    pub fn new(
        origin: &str,
        key: &str,
        name: &str,
        is_a: &[&str],
        extra: Vec<(&str, Value)>,
    ) -> AtomicResult<Self> {
        let origin = canonical_origin(origin)?;
        let classes = is_a.iter().map(|c| SubResource::from(*c)).collect();
        let mut seed = SlotSeed {
            properties: BTreeMap::new(),
            datatypes: BTreeMap::new(),
        };
        let fixed = vec![
            (urls::SLOT_ORIGIN, Value::AtomicUrl(origin.clone().into())),
            (urls::SLOT_KEY, Value::String(key.into())),
            (urls::PARENT, Value::AtomicUrl(origin.into())),
            (urls::NAME, Value::String(name.into())),
            (urls::IS_A, Value::ResourceArray(classes)),
        ];
        for (prop, value) in fixed.into_iter().chain(extra) {
            seed.add(prop, &value)?;
        }
        seed.validate()?;
        Ok(seed)
    }

    fn add(&mut self, prop: &str, value: &Value) -> AtomicResult<()> {
        let prop = identifiers::canonicalize_scheme(prop);
        let json = match value {
            Value::String(s)
            | Value::Markdown(s)
            | Value::Slug(s)
            | Value::Uri(s)
            | Value::Date(s) => json!(s),
            Value::Boolean(b) => json!(b),
            Value::AtomicUrl(s) => json!(identifiers::canonicalize_scheme(&s.to_string())),
            Value::ResourceArray(items) => items
                .iter()
                .map(|item| match item {
                    SubResource::Subject(s) => {
                        Ok(json!(identifiers::canonicalize_scheme(&s.to_string())))
                    }
                    _ => Err(format!(
                        "A slot seed cannot hold a nested resource ({prop})"
                    )),
                })
                .collect::<Result<Json, String>>()?,
            Value::Json(object @ Json::Object(_)) => json!(jcs(object)?),
            other => {
                return Err(format!(
                    "A slot seed cannot hold a {} ({prop}); set it as an ordinary edit",
                    other.datatype()
                )
                .into())
            }
        };
        if let Some(tag) = crate::loro::datatype_tag(value) {
            self.datatypes.insert(prop.clone(), tag.into());
        }
        if self.properties.insert(prop.clone(), json).is_some() {
            return Err(format!("A slot seed sets {prop} twice").into());
        }
        Ok(())
    }

    /// The rules for any seed, ours or one that came in.
    fn validate(&self) -> AtomicResult<()> {
        let bad = |message: String| Err(format!("Not a valid slot seed: {message}").into());
        for prop in LEADING.iter().chain([&urls::IS_A]) {
            if !self.properties.contains_key(*prop) {
                return bad(format!("it has no {prop}"));
            }
        }
        if let Some(prop) = self
            .datatypes
            .keys()
            .find(|prop| !self.properties.contains_key(*prop))
        {
            return bad(format!("it has a tag but no value for {prop}"));
        }
        for (prop, value) in &self.properties {
            let forbidden = (RIGHTS_PROPERTIES.contains(&prop.as_str()) && prop != urls::PARENT)
                || NOT_IN_SEED.contains(&prop.as_str());
            if forbidden {
                return bad(format!("it may not set {prop}"));
            }
            // ASCII keys sort alike in Rust and JavaScript.
            if prop.is_empty()
                || !prop.bytes().all(|b| b.is_ascii_graphic())
                || identifiers::canonicalize_scheme(prop) != *prop
            {
                return bad(format!("'{prop}' is not a usable property"));
            }
            let tag = self.datatypes.get(prop).map(String::as_str);
            let canonical = |v: &Json| {
                v.as_str()
                    .is_some_and(|s| !s.is_empty() && identifiers::canonicalize_scheme(s) == s)
            };
            let fits = match (tag, value) {
                (None, Json::Bool(_)) => true,
                (None | Some("string"), Json::String(s)) => {
                    crate::loro::datatype_tag(&Value::String(s.clone())) == tag
                }
                (Some("atomicUrl"), value) => canonical(value),
                (Some("resourceArray"), Json::Array(items)) => items.iter().all(canonical),
                (Some("markdown" | "slug" | "uri" | "date"), Json::String(_)) => true,
                (Some("json"), Json::String(s)) => serde_json::from_str::<Json>(s)
                    .is_ok_and(|v| v.is_object() && jcs(&v).is_ok_and(|canon| canon == *s)),
                _ => false,
            };
            if !fits {
                return bad(format!("the value of {prop} does not fit its tag {tag:?}"));
            }
        }
        for (prop, want) in [
            (urls::SLOT_ORIGIN, Some("atomicUrl")),
            (urls::SLOT_KEY, None),
            (urls::PARENT, Some("atomicUrl")),
            (urls::NAME, None),
            (urls::IS_A, Some("resourceArray")),
        ] {
            if self.datatypes.get(prop).map(String::as_str) != want {
                return bad(format!("{prop} has the wrong type"));
            }
        }
        if canonical_origin(self.origin())? != self.origin() || !is_slot_key(self.key()) {
            return bad("its origin or key is not valid".into());
        }
        if self.properties[urls::PARENT] != self.properties[urls::SLOT_ORIGIN] {
            return bad("its parent is not its origin".into());
        }
        if self.text(urls::NAME).is_empty() {
            return bad("its name is empty".into());
        }
        if self.properties[urls::IS_A] == json!([]) {
            return bad("it has no class".into());
        }
        Ok(())
    }

    fn text(&self, prop: &str) -> &str {
        self.properties
            .get(prop)
            .and_then(Json::as_str)
            .unwrap_or("")
    }

    pub fn origin(&self) -> &str {
        self.text(urls::SLOT_ORIGIN)
    }

    pub fn name(&self) -> &str {
        self.text(urls::NAME)
    }

    pub fn key(&self) -> &str {
        self.text(urls::SLOT_KEY)
    }

    /// The ID of the slot this seed starts.
    pub fn id(&self) -> AtomicResult<String> {
        slot_id(self.origin(), self.key())
    }

    /// What the peer ID is a hash of: everything the operations hold, tags too.
    pub fn canonical(&self) -> AtomicResult<String> {
        jcs(&json!({ "datatypes": self.datatypes, "properties": self.properties }))
    }

    /// The Loro peer the seed is written under. Other content gives another
    /// peer: reusing one with other operations would make an import fail.
    pub fn peer_id(&self) -> AtomicResult<u64> {
        let mut hasher = blake3::Hasher::new_derive_key(SEED_CONTEXT);
        hasher.update(self.canonical()?.as_bytes());
        let mut bytes = [0; 8];
        bytes.copy_from_slice(&hasher.finalize().as_bytes()[..8]);
        // Loro reserves `u64::MAX`.
        Ok(u64::from_be_bytes(bytes).min(u64::MAX - 1))
    }

    /// The properties in the order they are written.
    fn ordered(&self) -> impl Iterator<Item = (&String, &Json)> {
        let leading = LEADING
            .iter()
            .filter_map(|prop| self.properties.get_key_value(*prop));
        let rest = self
            .properties
            .iter()
            .filter(|(prop, _)| !LEADING.contains(&prop.as_str()));
        leading.chain(rest)
    }

    /// A document that holds only the seed. Later edits on it get a fresh peer.
    pub fn build_doc(&self) -> AtomicResult<AtomicLoroDoc> {
        let err = |e: loro::LoroError| format!("Could not write a slot seed: {e}");
        let doc = AtomicLoroDoc::new();
        doc.set_peer_id(self.peer_id()?)?;
        let properties = doc.doc().get_map("properties");
        let datatypes = doc.doc().get_map("datatypes");
        for (prop, value) in self.ordered() {
            if let Some(tag) = self.datatypes.get(prop) {
                datatypes.insert(prop, tag.as_str()).map_err(err)?;
            }
            match value {
                Json::Array(items) => {
                    let list = properties
                        .insert_container(prop, loro::LoroList::new())
                        .map_err(err)?;
                    for item in items {
                        list.push(item.as_str().unwrap_or_default()).map_err(err)?;
                    }
                }
                Json::Bool(b) => properties.insert(prop, *b).map_err(err)?,
                other => properties
                    .insert(prop, other.as_str().unwrap_or_default())
                    .map_err(err)?,
            }
        }
        doc.doc()
            .commit_with(loro::CommitOptions::new().timestamp(0));
        doc.use_fresh_peer()?;
        Ok(doc)
    }

    /// The seed, followed by the *mark* of the agent that makes the slot: its
    /// `drive`, as an ordinary edit that carries the time and the agent. The
    /// seed itself says neither, because it is the same on every device.
    pub fn build_marked_doc(
        &self,
        drive: &str,
        agent: &str,
        made_at: i64,
    ) -> AtomicResult<AtomicLoroDoc> {
        let doc = self.build_doc()?;
        doc.set_property(
            urls::DRIVE_PROP,
            &Value::AtomicUrl(identifiers::canonicalize_scheme(drive).into()),
        )?;
        doc.doc().commit_with(
            loro::CommitOptions::new()
                .timestamp(made_at)
                .commit_msg(&identifiers::canonicalize_scheme(agent)),
        );
        Ok(doc)
    }

    /// Read the seed `peer` wrote into `doc`, and check that its operations are
    /// exactly the ones this seed has. That rules out a second document under
    /// the same peer ID, which other devices could not merge with.
    fn from_peer(doc: &AtomicLoroDoc, peer: u64) -> AtomicResult<Self> {
        let end = doc.oplog_vv().get(&peer).copied().unwrap_or(0);
        let span = loro::IdSpan::new(peer, 0, end);
        let bytes = doc
            .doc()
            .export(loro::ExportMode::updates_in_range(vec![span]))
            .map_err(|e| format!("Could not read a slot seed: {e}"))?;
        let alone = AtomicLoroDoc::new();
        if alone.import_update_status(&bytes)? {
            return Err("Not a valid slot seed: it depends on other changes".into());
        }
        let text = |v: &loro::LoroValue| match v {
            loro::LoroValue::String(s) => Some(json!(s.to_string())),
            _ => None,
        };
        let mut seed = SlotSeed {
            properties: BTreeMap::new(),
            datatypes: alone.get_all_datatypes().into_iter().collect(),
        };
        for (prop, value) in alone.get_all_properties() {
            let json = match &value {
                loro::LoroValue::Bool(b) => Some(json!(b)),
                loro::LoroValue::List(items) => items
                    .iter()
                    .map(text)
                    .collect::<Option<Vec<_>>>()
                    .map(Json::Array),
                other => text(other),
            }
            .ok_or_else(|| format!("Not a valid slot seed: it cannot hold {prop}"))?;
            seed.properties.insert(prop, json);
        }
        seed.validate()?;
        if seed.peer_id()? != peer
            || operations(&seed.build_doc()?, peer)? != operations(&alone, peer)?
        {
            return Err("Not a valid slot seed: its operations are not the canonical ones".into());
        }
        Ok(seed)
    }
}

/// Everything `peer` wrote, in a form that does not depend on how Loro cut it
/// into changes and list runs.
fn operations(doc: &AtomicLoroDoc, peer: u64) -> AtomicResult<Vec<Json>> {
    let end = doc.oplog_vv().get(&peer).copied().unwrap_or(0);
    let mut out = Vec::new();
    for change in doc
        .doc()
        .export_json_in_id_span(loro::IdSpan::new(peer, 0, end))
    {
        out.push(json!({
            "lamport": i64::from(change.lamport) - i64::from(change.id.counter),
            "timestamp": change.timestamp,
            "message": change.msg,
            "outside": change.deps.iter().filter(|dep| dep.peer != peer).count(),
        }));
        for op in &change.ops {
            let op = serde_json::to_value(op).map_err(|e| format!("Unreadable operation: {e}"))?;
            let run = op["content"]["value"].as_array().cloned();
            match run {
                Some(items) if op["content"]["type"] == "insert" => {
                    for (i, item) in items.into_iter().enumerate() {
                        let mut one = op.clone();
                        let shift = |v: &Json| json!(v.as_i64().unwrap_or(0) + i as i64);
                        one["counter"] = shift(&op["counter"]);
                        one["content"]["pos"] = shift(&op["content"]["pos"]);
                        one["content"]["value"] = item;
                        out.push(one);
                    }
                }
                _ => out.push(op),
            }
        }
    }
    // The header is the same for every change of a seed.
    let mut seen = Vec::<Json>::new();
    for item in out {
        if item.get("lamport").is_none() || !seen.contains(&item) {
            seen.push(item);
        }
    }
    Ok(seen)
}

/// Off until released apps can read slot IDs, see "Rollout" in
/// `planning/slot-ids.md`.
#[cfg(not(test))]
static MINTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

// Every test has its own thread, so its own switch.
#[cfg(test)]
thread_local! {
    static MINTING: std::sync::atomic::AtomicBool =
        const { std::sync::atomic::AtomicBool::new(false) };
}

/// Whether [`ensure_slot`] may make slots. Reading, merging and syncing them
/// does not depend on this.
pub fn minting_enabled() -> bool {
    let read = |on: &std::sync::atomic::AtomicBool| on.load(std::sync::atomic::Ordering::Relaxed);
    #[cfg(not(test))]
    return read(&MINTING);
    #[cfg(test)]
    MINTING.with(read)
}

/// Turn the making of slots on or off for this process.
pub fn set_minting(on: bool) {
    let write =
        |to: &std::sync::atomic::AtomicBool| to.store(on, std::sync::atomic::Ordering::Relaxed);
    #[cfg(not(test))]
    write(&MINTING);
    #[cfg(test)]
    MINTING.with(write)
}

/// What [`find_or_make`] did.
#[cfg(feature = "db")]
#[derive(Default)]
pub struct Ensured {
    /// The resource. `None` when there is none and none may be made.
    pub id: Option<String>,
    /// What was signed here, for a host that delivers its writes itself.
    pub commits: Vec<crate::commit::CommitResponse>,
}

/// Find or make the resource that `seed` describes, in this order:
///
/// 1. What `pointer` (a property of the origin, like `trashFolder`) names, so
///    drives from before slots keep what they have. Not when it was destroyed.
/// 2. The slot, when it is here. If it is in the Trash it is put back, because
///    something is about to go in it.
/// 3. A new slot, if [`minting_enabled`]. No server is asked.
///
/// `None` when there is none and none may be made: the caller then does what it
/// did before slots.
#[cfg(feature = "db")]
pub async fn ensure_slot(
    store: &crate::Db,
    seed: &SlotSeed,
    pointer: Option<&str>,
) -> AtomicResult<Option<String>> {
    ensure_slot_if(store, seed, pointer, minting_enabled()).await
}

#[cfg(feature = "db")]
pub(crate) async fn ensure_slot_if(
    store: &crate::Db,
    seed: &SlotSeed,
    pointer: Option<&str>,
    mint: bool,
) -> AtomicResult<Option<String>> {
    Ok(find_or_make(store, seed, pointer, vec![], mint).await?.id)
}

/// [`ensure_slot`], also telling what was signed. `edits` are ordinary edits on
/// a slot that is made here, such as a translated name. They are left out for
/// an agent that may only append: it can make the slot, not edit it.
#[cfg(feature = "db")]
pub(crate) async fn find_or_make(
    store: &crate::Db,
    seed: &SlotSeed,
    pointer: Option<&str>,
    edits: Vec<(&str, Value)>,
    mint: bool,
) -> AtomicResult<Ensured> {
    use crate::{sync::tombstones, Storelike};

    let id = seed.id()?;
    let mut done = Ensured::default();
    let mut origin = store.get_resource(&seed.origin().into()).await?;
    if let Some(existing) = pointer.and_then(|prop| origin.get(prop).ok()) {
        let existing = existing.to_string();
        // The slot itself is looked at below: it may have to leave the Trash.
        if !existing.is_empty()
            && identifiers::canonicalize_scheme(&existing) != id
            && !tombstones::is_tombstoned(store, &existing)
        {
            done.id = Some(existing);
            return Ok(done);
        }
    }
    let drive = if origin.has_class(urls::DRIVE) {
        origin.get_subject().clone()
    } else {
        crate::hierarchy::current_drive(store, &origin)
            .await
            .ok_or_else(|| format!("Cannot tell which drive {} is in", seed.origin()))?
    };
    match store.get_resource(&id.as_str().into()).await {
        Ok(slot) => {
            if may_write(store, &slot).await {
                take_from_trash(
                    store,
                    &slot,
                    seed.origin(),
                    drive.as_str(),
                    &mut done.commits,
                )
                .await?;
            }
        }
        Err(e) if !e.is_not_found() => return Err(e),
        Err(_) if !mint => return Ok(done),
        Err(_) => {
            // Made again after a deletion: also when the clock that deleted it
            // was ahead, it has to be newer.
            let after_deletion = tombstones::destroyed_at(store, &id).map_or(0, |gone| gone + 1);
            let at = crate::utils::now().max(after_deletion);
            let agent = store.get_default_agent()?;
            let commit =
                crate::commit::Commit::create_slot(seed, &drive.pure_id(), &agent, at, store)
                    .await?;
            let opts = crate::commit::CommitOpts {
                validate_signature: true,
                update_index: true,
                ..crate::commit::CommitOpts::no_validations_no_index()
            };
            done.commits.push(store.apply_commit(commit, &opts).await?);

            let mut slot = store.get_resource(&id.as_str().into()).await?;
            if !edits.is_empty() && may_write(store, &slot).await {
                for (property, value) in edits {
                    slot.set_unsafe(property.into(), value)?;
                }
                done.commits.push(slot.save_locally(store).await?);
            }
        }
    }

    // For apps that only know the pointer. Two devices write the same value.
    // Someone who may only add to the origin cannot, and finds the slot anyway.
    if let Some(pointer) = pointer {
        let points = origin
            .get(pointer)
            .is_ok_and(|now| identifiers::canonicalize_scheme(&now.to_string()) == id);
        if !points && may_write(store, &origin).await {
            origin.set_unsafe(pointer.into(), Value::AtomicUrl(id.as_str().into()))?;
            done.commits.push(origin.save_locally(store).await?);
        }
    }
    done.id = Some(id);
    Ok(done)
}

/// May the store's agent edit `resource`, also in the eyes of the server that
/// its write goes to? On its own store the agent of a node may edit anything.
#[cfg(feature = "db")]
pub(crate) async fn may_write(store: &crate::Db, resource: &crate::Resource) -> bool {
    use crate::Storelike;

    let Ok(agent) = store.get_default_agent() else {
        return false;
    };
    let rights = match store.delivers_writes() {
        true => store.with_own_agent(None),
        false => store.clone(),
    };
    crate::hierarchy::check_write(&rights, resource, &(&agent).into())
        .await
        .is_ok()
}

#[cfg(feature = "db")]
async fn take_from_trash(
    store: &crate::Db,
    slot: &crate::Resource,
    origin: &str,
    drive: &str,
    commits: &mut Vec<crate::commit::CommitResponse>,
) -> AtomicResult<()> {
    use crate::{trash, Storelike};

    let id = slot.get_subject().as_str();
    if trash::is_trashed(store, slot, drive, false) {
        commits.push(trash::restore(store, id, drive).await?);
    }
    // Something it is in can be in the Trash as well.
    let mut slot = store.get_resource(slot.get_subject()).await?;
    if trash::is_trashed(store, &slot, drive, true) {
        trash::apply_restore(&mut slot, origin)?;
        commits.push(slot.save(store).await?);
    }
    Ok(())
}

/// An agent that made the slot, and when: the change right after the seed.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Mark {
    /// Unix milliseconds.
    pub made_at: i64,
    peer: u64,
    /// Who made it.
    pub agent: String,
}

/// The marks in a slot's document, oldest first. Every device that made the
/// slot by itself left one. Empty when the document is not one of a slot.
///
/// This is what `createdAt` and `createdBy` are read from. The oldest mark is
/// the same on every replica that holds the same operations, whichever genesis
/// arrived first; the earliest change is the seed, which says neither.
pub fn marks(doc: &AtomicLoroDoc) -> Vec<Mark> {
    let vv = doc.oplog_vv();
    let first = |peer: u64| doc.doc().get_change(loro::ID::new(peer, 0));
    let mut marks: Vec<Mark> = vv
        .keys()
        .filter_map(|peer| {
            let change = first(*peer)?;
            let mut deps = change.deps.iter();
            let (dep, None) = (deps.next()?, deps.next()) else {
                return None;
            };
            let seed = first(dep.peer)?;
            let after_seed = seed.deps.is_empty()
                && seed.timestamp == 0
                && vv.get(&dep.peer) == Some(&(dep.counter + 1));
            let agent = change.message.as_deref().unwrap_or_default();
            (after_seed && change.timestamp > 0 && identifiers::is_agent_id(agent)).then(|| Mark {
                made_at: normalize_change_timestamp_ms(change.timestamp),
                peer: *peer,
                agent: identifiers::canonicalize_scheme(agent),
            })
        })
        .collect();
    marks.sort();
    marks
}

/// When a slot was last made (ms). Compared with a destroy: a slot that was
/// destroyed and made again carries a mark from after it, a stale copy does not.
pub fn made_at(doc: &AtomicLoroDoc) -> Option<i64> {
    marks(doc).last().map(|mark| mark.made_at)
}

/// [`made_at`] of a snapshot or a whole update.
pub fn made_at_of(update: &[u8]) -> Option<i64> {
    let doc = AtomicLoroDoc::new();
    doc.import_update(update).ok()?;
    made_at(&doc)
}

/// Refuse a change that brings a mark from after `limit` (Unix ms), as a commit
/// from the future is refused. `old` is what is here already; a mark that it has
/// does not stand in the way of other changes.
pub fn check_new_marks(
    new: &crate::Resource,
    old: Option<&crate::Resource>,
    limit: i64,
) -> AtomicResult<()> {
    let newest = |r: &crate::Resource| r.build_state_doc().map(|doc| made_at(&doc));
    let Some(made) = newest(new)?.filter(|made| *made > limit) else {
        return Ok(());
    };
    match old.map(newest).transpose()?.flatten() {
        Some(known) if known >= made => Ok(()),
        _ => Err("A slot cannot be made in the future".into()),
    }
}

/// What a genesis for a slot holds.
pub struct SlotGenesis {
    /// The slot's origin, on which the signer needs append rights.
    pub origin: String,
    /// The start content and the mark, and nothing else.
    pub only_seed: bool,
}

/// Check a genesis commit for a slot: the first one, and the repeat that
/// another device sends when it made the same slot by itself.
///
/// It must carry its whole history, start with nothing but real seeds of this
/// slot, and bear the mark of its signer.
pub fn verify_slot_genesis(
    subject: &str,
    update: &[u8],
    signer: &str,
    signed_at: i64,
) -> AtomicResult<SlotGenesis> {
    let doc = AtomicLoroDoc::new();
    if doc.import_update_status(update)? || doc.is_shallow() {
        return Err("A slot genesis must carry its whole history".into());
    }
    let propvals = crate::Resource::materialize_propvals_from_loro_doc(&doc);
    verify_slot_identity(subject, &propvals)?;

    let mut seed_ops = 0;
    let vv = doc.oplog_vv();
    for peer in vv.keys() {
        let change = doc
            .doc()
            .get_change(loro::ID::new(*peer, 0))
            .ok_or("A slot genesis must carry its whole history")?;
        if change.deps.is_empty() {
            let seed = SlotSeed::from_peer(&doc, *peer)?;
            if seed.id()? != identifiers::canonicalize_scheme(subject) {
                return Err("A slot genesis holds the seed of another slot".into());
            }
            seed_ops += vv.get(peer).copied().unwrap_or(0);
        }
    }
    if seed_ops == 0 {
        return Err("A slot genesis must start with a seed".into());
    }

    let origin = propvals[urls::SLOT_ORIGIN].to_string();
    let parent = propvals.get(urls::PARENT).map(|v| v.to_string());
    if parent.as_deref().map(identifiers::canonicalize_scheme) != Some(origin.clone()) {
        return Err("The parent of a new slot must be its origin".into());
    }

    let signer = identifiers::canonicalize_scheme(signer);
    let marks = marks(&doc);
    let latest = marks.last().ok_or("A slot genesis must say who made it")?;
    if marks.iter().any(|mark| mark.agent != signer) {
        return Err("A slot genesis must be signed by the agent that made the slot".into());
    }
    if latest.made_at > signed_at + crate::commit::ACCEPTABLE_TIME_DIFFERENCE {
        return Err("A slot genesis was signed before the slot was made".into());
    }

    // A mark is two operations: the drive and its tag.
    let drive_only = {
        let mark_ops = vv.values().sum::<i32>() - seed_ops;
        mark_ops == 2 * marks.len() as i32 && marks.len() == 1 && {
            let ops = operations(&doc, latest.peer)?;
            ops.iter()
                .filter(|op| op.get("content").is_some())
                .all(|op| {
                    op["content"]["key"] == urls::DRIVE_PROP && op["content"]["type"] == "insert"
                })
        }
    };
    Ok(SlotGenesis {
        origin,
        only_seed: drive_only,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const DRIVE: &str = "atomic:driveGenesis";

    fn fixture() -> Json {
        serde_json::from_str(include_str!("../tests/fixtures/slots.json")).unwrap()
    }

    /// The value the fixture means: a tag and a JSON value.
    fn fixture_value(value: &Json) -> Value {
        let (tag, v) = value.as_object().unwrap().iter().next().unwrap();
        let s = || v.as_str().unwrap().to_string();
        match tag.as_str() {
            "string" => Value::String(s()),
            "markdown" => Value::Markdown(s()),
            "slug" => Value::Slug(s()),
            "uri" => Value::Uri(s()),
            "date" => Value::Date(s()),
            "atomicUrl" => Value::AtomicUrl(s().into()),
            "boolean" => Value::Boolean(v.as_bool().unwrap()),
            "json" => Value::Json(v.clone()),
            "resourceArray" => Value::ResourceArray(
                v.as_array()
                    .unwrap()
                    .iter()
                    .map(|i| i.as_str().unwrap().into())
                    .collect(),
            ),
            other => panic!("unknown tag {other}"),
        }
    }

    fn fixture_seed(case: &Json) -> SlotSeed {
        let text = |key: &str| case[key].as_str().unwrap();
        let classes: Vec<&str> = case["isA"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c.as_str().unwrap())
            .collect();
        let extra = case["extra"].as_object().unwrap();
        SlotSeed::new(
            text("origin"),
            text("key"),
            text("name"),
            &classes,
            extra
                .iter()
                .map(|(prop, v)| (prop.as_str(), fixture_value(v)))
                .collect(),
        )
        .unwrap()
    }

    fn b64(bytes: &[u8]) -> String {
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes)
    }

    fn unb64(text: &str) -> Vec<u8> {
        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, text).unwrap()
    }

    #[test]
    fn fixed_ids() {
        for case in fixture()["ids"].as_array().unwrap() {
            let text = |key: &str| case[key].as_str().unwrap();
            let id = slot_id(text("origin"), text("key")).unwrap();
            assert_eq!(id, text("id"), "{case}");
            assert!(is_slot_id(&id));
            verify_slot_id(&id, text("origin"), text("key")).unwrap();
            let legacy = id.replace("atomic:", "did:ad:");
            verify_slot_id(&legacy, text("origin"), text("key")).unwrap();
        }
    }

    #[test]
    fn rejects_what_is_not_an_origin_or_key() {
        let fixture = fixture();
        for key in fixture["badKeys"].as_array().unwrap() {
            assert!(slot_id(DRIVE, key.as_str().unwrap()).is_err(), "{key}");
        }
        for origin in fixture["badOrigins"].as_array().unwrap() {
            assert!(
                slot_id(origin.as_str().unwrap(), "trash").is_err(),
                "{origin}"
            );
        }
        let id = slot_id(DRIVE, "trash").unwrap();
        assert!(verify_slot_id(&id, DRIVE, "comments").is_err());
        assert!(!is_slot_id(&id.to_uppercase()));
        assert!(!is_slot_id("atomic:slot:abc"));
        assert!(!is_slot_id(&id.replace(":slot:", ":prop:")));
    }

    /// The hash input, the peer and every byte of the operations are the ones
    /// the fixture has, which TypeScript is held to as well.
    #[test]
    fn fixed_seeds() {
        for case in fixture()["seeds"].as_array().unwrap() {
            let seed = fixture_seed(case);
            assert_eq!(seed.id().unwrap(), case["id"], "{case}");
            assert_eq!(seed.canonical().unwrap(), case["canonical"]);
            assert_eq!(seed.peer_id().unwrap().to_string(), case["peer"]);
            let doc = seed.build_doc().unwrap();
            assert_eq!(b64(&doc.export_all_updates()), case["update"]);
            // And it reads back as the same seed.
            let peer = seed.peer_id().unwrap();
            assert_eq!(SlotSeed::from_peer(&doc, peer).unwrap(), seed);
        }
    }

    /// The seed as each language wrote it, followed by an edit of its own.
    /// Merged either way round, both edits are there.
    #[test]
    fn a_slot_of_rust_and_one_of_typescript_merge() {
        let fixture = fixture();
        let merge = &fixture["merge"];
        let list = merge["list"].as_str().unwrap();
        let from = |side: &str| unb64(merge[side].as_str().unwrap());
        for (first, second) in [("rust", "typescript"), ("typescript", "rust")] {
            let doc = AtomicLoroDoc::new();
            assert!(!doc.import_update_status(&from(first)).unwrap());
            assert!(!doc.import_update_status(&from(second)).unwrap());
            let pv = crate::Resource::materialize_propvals_from_loro_doc(&doc);
            let mut items = pv[list].to_subjects(None).unwrap();
            items.sort();
            assert_eq!(json!(items), merge["items"]);
            assert_eq!(pv[urls::CREATED_AT].to_string(), merge["createdAt"]);
            assert_eq!(pv[urls::CREATED_BY].to_string(), merge["createdBy"]);
            verify_slot_identity(merge["id"].as_str().unwrap(), &pv).unwrap();
        }
    }

    /// Prints the fixture's generated parts. Run it only for a new case: what
    /// is in the file already may never change.
    #[test]
    #[ignore = "writes fixture values"]
    fn print_fixture() {
        for case in fixture()["seeds"].as_array().unwrap() {
            let seed = fixture_seed(case);
            let doc = seed.build_doc().unwrap();
            println!(
                "{}",
                json!({
                    "id": seed.id().unwrap(),
                    "canonical": seed.canonical().unwrap(),
                    "peer": seed.peer_id().unwrap().to_string(),
                    "update": b64(&doc.export_all_updates()),
                })
            );
        }
        let case = &fixture()["seeds"][0];
        let seed = fixture_seed(case);
        let doc = seed
            .build_marked_doc(seed.origin(), "atomic:agent:rust", 1_700_000_000_000)
            .unwrap();
        doc.push_to_loro_list(urls::RECOMMENDS, &json!("https://example.com/rust"))
            .unwrap();
        doc.commit();
        println!("{}", json!({ "rust": b64(&doc.export_all_updates()) }));
    }

    #[test]
    fn a_seed_may_not_say_whose_it_is() {
        let made = |prop: &str, value: Value| {
            SlotSeed::new(DRIVE, "x", "X", &[urls::FOLDER], vec![(prop, value)])
        };
        for prop in [
            urls::READ,
            urls::WRITE,
            urls::APPEND,
            urls::DRIVE_PROP,
            urls::CREATED_AT,
            urls::GENESIS,
        ] {
            assert!(made(prop, Value::String("x".into())).is_err(), "{prop}");
        }
        // Twice, or a number.
        assert!(made(urls::NAME, Value::String("Y".into())).is_err());
        assert!(made(urls::DESCRIPTION, Value::Integer(1)).is_err());
        made(urls::DESCRIPTION, Value::Markdown("x".into())).unwrap();
        assert!(SlotSeed::new(DRIVE, "x", "", &[urls::FOLDER], vec![]).is_err());
        assert!(SlotSeed::new(DRIVE, "x", "X", &[], vec![]).is_err());
    }

    #[test]
    fn the_oldest_mark_says_who_made_it() {
        let seed = SlotSeed::new(DRIVE, "x", "X", &[urls::FOLDER], vec![]).unwrap();
        let marked = |agent: &str, at: i64| seed.build_marked_doc(DRIVE, agent, at).unwrap();
        let (a, b) = (
            marked("atomic:agent:a", 1_700_000_002_000),
            marked("atomic:agent:b", 1_700_000_001_000),
        );
        for (first, second) in [(&a, &b), (&b, &a)] {
            let doc = AtomicLoroDoc::new();
            doc.import_update(&first.export_all_updates()).unwrap();
            doc.import_update(&second.export_all_updates()).unwrap();
            // Somebody editing later is not a maker.
            doc.set_property(urls::NAME, &Value::String("Y".into()))
                .unwrap();
            doc.doc().commit_with(
                loro::CommitOptions::new()
                    .timestamp(1_600_000_000_000)
                    .commit_msg("atomic:agent:c"),
            );
            let agents: Vec<_> = marks(&doc).into_iter().map(|m| m.agent).collect();
            assert_eq!(agents, ["atomic:agent:b", "atomic:agent:a"]);
            assert_eq!(made_at(&doc), Some(1_700_000_002_000));
        }
    }
}
