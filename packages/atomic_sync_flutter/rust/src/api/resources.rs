//! Generic, typed resource access: the bridge half of the Dart `Store` and
//! `Resource` (`packages/atomic_sync`), which mirror `@tomic/lib`.
//!
//! Unlike the older flat functions these return typed values
//! ([`ResourceData`], [`AtomicValue`]) and fail with [`AtomicError`]. Writes
//! take the same path as every other local write: a signed commit, queued in
//! the outbox and pushed (`BridgePusher`).
//!
//! [`AtomicStore`] is an open store with its signing agent and drive. The
//! free functions are the same calls on the process-wide default store that
//! `open_db` and `load_agent` set.

use super::error::{AtomicError, ErrorKind};
use super::simple::state::OpenStore;
use super::simple::ws_sync::SyncSession;
use atomic_lib::host::{
    self, chat_rooms::ChatRooms, conversations::Conversations, lists, profiles::AgentProfiles,
    recents::RecentsIndex,
};
use atomic_lib::{
    commit::CommitBuilder, resources::PropVals, values::SubResource, Storelike, Value,
};

/// The datatype of an [`AtomicValue`]; says which of its fields is filled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Datatype {
    /// `text`.
    String,
    /// `text`.
    Markdown,
    /// `text`.
    Slug,
    /// `text`, an ISO date.
    Date,
    /// `text`.
    Uri,
    /// `text` is the linked resource's subject.
    Link,
    /// `text`, decimal (lossless on the web, where 64-bit ints are not exact).
    Integer,
    /// `text`, decimal.
    Float,
    /// `text`, Unix epoch milliseconds, decimal.
    Timestamp,
    /// `text` is `true` or `false`.
    Boolean,
    /// `items`: links and nested resources.
    Array,
    /// `props`: a resource without a subject of its own, inside another.
    Nested,
    /// `text` is JSON.
    Json,
    /// `props`: each property is a BCP 47 language tag, each value a string.
    Localized,
    /// `text` describes a value this bridge cannot interpret (a Loro
    /// document, an unknown datatype); `unsupported_datatype` names it.
    Unsupported,
}

/// One change or destroy somewhere in the store (see
/// [`AtomicStore::wait_for_store_event`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreEvent {
    pub kind: ResourceEvent,
    /// The resource it happened to; empty for [`ResourceEvent::Timeout`].
    pub subject: String,
}

/// A property value. `datatype` says which of the other fields carries it;
/// the rest are empty. (One flat struct instead of an enum with fields:
/// flutter_rust_bridge generates those with `freezed`, which this app does not
/// use. `packages/atomic_sync` turns it into sealed Dart classes.)
#[derive(Debug, Clone, PartialEq)]
pub struct AtomicValue {
    pub datatype: Datatype,
    pub text: String,
    pub items: Vec<AtomicValue>,
    pub props: Vec<PropValue>,
    pub unsupported_datatype: Option<String>,
}

impl AtomicValue {
    fn scalar(datatype: Datatype, text: impl Into<String>) -> Self {
        AtomicValue {
            datatype,
            text: text.into(),
            items: Vec::new(),
            props: Vec::new(),
            unsupported_datatype: None,
        }
    }
}

/// One property of a resource.
#[derive(Debug, Clone, PartialEq)]
pub struct PropValue {
    /// The property's URL.
    pub property: String,
    pub value: AtomicValue,
}

/// One item of a JSON array property put in place of the item at `index`
/// ([`AtomicStore::edit_list`]).
#[derive(Debug, Clone, PartialEq)]
pub struct ListReplace {
    pub index: u32,
    /// The new item, as JSON.
    pub item: String,
}

/// A resource as the local store holds it.
#[derive(Debug, Clone, PartialEq)]
pub struct ResourceData {
    pub subject: String,
    /// Sorted by property URL, so two reads of one state are equal.
    pub props: Vec<PropValue>,
}

/// What the owner of a calendar feed signs ([`AtomicStore::sign_calendar_feed`]).
#[derive(Debug, Clone)]
pub struct CalendarFeedSettings {
    pub token: String,
    pub sources: Vec<String>,
    pub private_sources: Vec<String>,
    pub classes: Vec<String>,
    pub mapping: String,
}

/// What [`AtomicStore::install_ontology_bundle`] did, by subject.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct OntologyInstall {
    pub created: Vec<String>,
    pub updated: Vec<String>,
    pub unchanged: Vec<String>,
}

/// One full-text search hit.
#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit {
    pub subject: String,
    pub title: String,
    pub class_name: String,
    /// The drive the hit lives in, empty when unknown.
    pub drive: String,
    pub score: f64,
}

impl SearchHit {
    fn from_row(row: &serde_json::Value) -> Self {
        let text = |key: &str| row[key].as_str().unwrap_or_default().to_string();
        SearchHit {
            subject: text("subject"),
            title: text("title"),
            class_name: text("class_name"),
            drive: text("drive"),
            score: row["score"].as_f64().unwrap_or_default(),
        }
    }
}

/// What `wait_for_resource_event` saw.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceEvent {
    Changed,
    Destroyed,
    /// Nothing happened within the timeout; call again.
    Timeout,
}

// ── Conversion ─────────────────────────────────────────────────────────────

fn sub_resource_to_value(sub: &SubResource) -> AtomicValue {
    match sub {
        SubResource::Subject(s) => AtomicValue::scalar(Datatype::Link, s.to_string()),
        SubResource::Nested(props) => AtomicValue {
            props: propvals_to_list(props),
            ..AtomicValue::scalar(Datatype::Nested, "")
        },
    }
}

pub(crate) fn value_to_atomic(value: &Value) -> AtomicValue {
    use Datatype::*;
    match value {
        Value::String(v) => AtomicValue::scalar(String, v),
        Value::Markdown(v) => AtomicValue::scalar(Markdown, v),
        Value::Slug(v) => AtomicValue::scalar(Slug, v),
        Value::Date(v) => AtomicValue::scalar(Date, v),
        Value::Uri(v) => AtomicValue::scalar(Uri, v),
        Value::AtomicUrl(s) => AtomicValue::scalar(Link, s.to_string()),
        Value::Integer(v) => AtomicValue::scalar(Integer, v.to_string()),
        Value::Float(v) => AtomicValue::scalar(Float, v.to_string()),
        Value::Timestamp(v) => AtomicValue::scalar(Timestamp, v.to_string()),
        Value::Boolean(v) => AtomicValue::scalar(Boolean, v.to_string()),
        Value::ResourceArray(items) => AtomicValue {
            items: items.iter().map(sub_resource_to_value).collect(),
            ..AtomicValue::scalar(Array, "")
        },
        Value::NestedResource(sub) => sub_resource_to_value(sub),
        Value::Json(v) => AtomicValue::scalar(Json, v.to_string()),
        Value::LocalizedText(map) => AtomicValue {
            props: map
                .iter()
                .map(|(language, text)| PropValue {
                    property: language.clone(),
                    value: AtomicValue::scalar(String, text),
                })
                .collect(),
            ..AtomicValue::scalar(Localized, "")
        },
        Value::LoroDoc(bytes) => AtomicValue {
            unsupported_datatype: Some("loroDoc".into()),
            ..AtomicValue::scalar(Unsupported, format!("{} bytes", bytes.len()))
        },
        Value::Unsupported(u) => AtomicValue {
            unsupported_datatype: Some(u.datatype.clone()),
            ..AtomicValue::scalar(Unsupported, &u.value)
        },
    }
}

fn propvals_to_list(props: &PropVals) -> Vec<PropValue> {
    let mut list: Vec<PropValue> = props
        .iter()
        .map(|(property, value)| PropValue {
            property: property.clone(),
            value: value_to_atomic(value),
        })
        .collect();
    list.sort_by(|a, b| a.property.cmp(&b.property));
    list
}

fn atomic_to_sub_resource(value: &AtomicValue) -> Result<SubResource, AtomicError> {
    match value.datatype {
        Datatype::Link => Ok(SubResource::from(value.text.as_str())),
        Datatype::Nested => Ok(SubResource::Nested(list_to_propvals(&value.props)?)),
        _ => Err(AtomicError::invalid(
            "An array holds links and nested resources only",
        )),
    }
}

fn parse<T: std::str::FromStr>(value: &AtomicValue) -> Result<T, AtomicError> {
    value.text.trim().parse().map_err(|_| {
        AtomicError::invalid(format!("{:?} is not a valid {:?}", value.text, value.datatype))
    })
}

pub(crate) fn atomic_to_value(value: &AtomicValue) -> Result<Value, AtomicError> {
    let text = || value.text.clone();
    Ok(match value.datatype {
        Datatype::String => Value::String(text()),
        Datatype::Markdown => Value::Markdown(text()),
        Datatype::Slug => Value::Slug(text()),
        Datatype::Date => Value::Date(text()),
        Datatype::Uri => Value::Uri(text()),
        Datatype::Link => Value::AtomicUrl(value.text.as_str().into()),
        Datatype::Integer => Value::Integer(parse(value)?),
        Datatype::Float => Value::Float(parse(value)?),
        Datatype::Timestamp => Value::Timestamp(parse(value)?),
        Datatype::Boolean => Value::Boolean(parse(value)?),
        Datatype::Array => Value::ResourceArray(
            value
                .items
                .iter()
                .map(atomic_to_sub_resource)
                .collect::<Result<_, _>>()?,
        ),
        Datatype::Nested => Value::NestedResource(SubResource::Nested(list_to_propvals(&value.props)?)),
        Datatype::Json => Value::Json(
            serde_json::from_str(&value.text)
                .map_err(|e| AtomicError::invalid(format!("Not valid JSON: {e}")))?,
        ),
        Datatype::Localized => Value::LocalizedText(
            value
                .props
                .iter()
                .map(|p| (p.property.clone(), p.value.text.clone()))
                .collect(),
        ),
        Datatype::Unsupported => {
            return Err(AtomicError::invalid("An unsupported value cannot be written"))
        }
    })
}

fn list_to_propvals(list: &[PropValue]) -> Result<PropVals, AtomicError> {
    list.iter()
        .map(|p| Ok((p.property.clone(), atomic_to_value(&p.value)?)))
        .collect()
}

// ── The store handle ───────────────────────────────────────────────────────

/// An open store with the agent that signs its writes and the drive it works
/// in: what `@tomic/lib`'s `Store` is to a page. Open one with
/// [`AtomicStore::open`]; the functions below this struct without a handle
/// (`get_resource_data`, ...) are the same calls on the app's default store,
/// the one `open_db` and `load_agent` set up.
///
/// A file is opened once per process: two handles on one path share the
/// store (reads, indexes, events) and differ in agent and drive only.
///
/// Each handle has its own server session ([`AtomicStore::open_ws_sync`]):
/// a write through it is signed by its agent, stored, queued in the store's
/// outbox and sent over that session. The Iroh peer is one per process
/// (`start_peer`, pairing): it serves the default store, and so also a handle
/// on the default store's file. Handles on other files do not take part in
/// peer sync.
#[flutter_rust_bridge::frb(opaque)]
pub struct AtomicStore {
    pub(crate) db: std::sync::Arc<atomic_lib::Db>,
    drive: std::sync::Mutex<Option<String>>,
    /// This handle is the process-wide default (`state::default_store`).
    default: bool,
    pub(crate) sync: std::sync::Arc<SyncSession>,
    /// Shared by every handle on the file.
    pub(crate) recents: std::sync::Arc<RecentsIndex>,
    pub(crate) conversations: std::sync::Arc<Conversations>,
    pub(crate) chat_rooms: std::sync::Arc<ChatRooms>,
    pub(crate) profiles: AgentProfiles,
    pub(crate) news: std::sync::Arc<atomic_lib::host::news::News>,
    /// A run of `follow_conversations` is going.
    pub(crate) following: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// The store file is encrypted at rest.
    encrypted: bool,
    /// Resources edited through [`AtomicStore::edit_list`], kept in memory so
    /// their undo history ([`AtomicStore::undo`]) lasts between calls.
    editing:
        std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, atomic_lib::Resource>>>,
}

impl AtomicStore {
    #[flutter_rust_bridge::frb(ignore)]
    fn build(open: OpenStore, db: atomic_lib::Db, drive: Option<String>, default: bool) -> AtomicStore {
        let db = std::sync::Arc::new(db);
        let sync = std::sync::Arc::new(SyncSession::default());
        let profiles = AgentProfiles::new(std::sync::Arc::new(crate::host::ServerProfileFetcher {
            db: db.clone(),
            sync: sync.clone(),
        }));
        AtomicStore {
            db,
            drive: std::sync::Mutex::new(drive),
            default,
            sync,
            recents: open.recents,
            conversations: Conversations::new(profiles.clone()).into(),
            chat_rooms: ChatRooms::new(profiles.clone()).into(),
            profiles,
            news: Default::default(),
            following: Default::default(),
            encrypted: open.encrypted,
            editing: Default::default(),
        }
    }

    /// The default store: the file `open_db` opened, signing as the agent
    /// `load_agent` sets (the store's own, shared by clones of its `Db`).
    #[flutter_rust_bridge::frb(ignore)]
    pub(crate) fn new_default(open: OpenStore) -> AtomicStore {
        let db = (*open.db).clone();
        AtomicStore::build(open, db, None, true)
    }

    /// Open the store in the directory `path` (created when missing) for
    /// `agent_secret` (none: no agent yet, see [`AtomicStore::setup`]),
    /// working in `drive` (none: the store's active drive).
    ///
    /// With `store_key` (32 bytes) the file is encrypted at rest: a new
    /// store is created encrypted, an encrypted one opens only with its key
    /// (a wrong key is an error that says so, the file stays as it is), and a
    /// store that already exists in plaintext stays plaintext (see
    /// [`AtomicStore::is_encrypted_at_rest`]). An encrypted store opened
    /// without a key is an error. Where the key lives is up to the caller
    /// (`AtomicFlutter.open` keeps it in the keychain / keystore).
    pub async fn open(
        path: String,
        agent_secret: Option<String>,
        drive: Option<String>,
        store_key: Option<Vec<u8>>,
    ) -> Result<AtomicStore, AtomicError> {
        let store_key: Option<[u8; 32]> = store_key
            .map(|k| {
                k.try_into().map_err(|k: Vec<u8>| {
                    AtomicError::invalid(format!(
                        "store_key must be 32 bytes, got {}",
                        k.len()
                    ))
                })
            })
            .transpose()?;
        use super::simple::state::OPEN_DB_LOCK;
        #[cfg(not(target_arch = "wasm32"))]
        let _opening = OPEN_DB_LOCK.lock().await;
        let (shared, _recovery, fresh) =
            super::simple::open_shared(std::path::Path::new(&path), store_key, true)
                .await
                .map_err(AtomicError::storage)?;
        #[cfg(not(target_arch = "wasm32"))]
        if fresh {
            super::simple::start_search_catch_up(shared.db.clone()).await;
            shared.start_recents(std::path::Path::new(&path));
        }
        #[cfg(target_arch = "wasm32")]
        let _ = fresh;
        let agent = agent_secret
            .map(|secret| atomic_lib::agents::Agent::from_secret(&secret))
            .transpose()
            .map_err(|e| AtomicError::invalid(e.to_string()))?;
        let db = shared.db.with_own_agent(agent);
        Ok(AtomicStore::build(shared, db, drive, false))
    }

    /// The handle of the default store, the one `open_db` opened: the same
    /// agent (also after the app switched to another account), server session
    /// and caches as the functions without a handle. [`AtomicStore::open`] on
    /// that file shares only the data: such a handle signs with an agent of its
    /// own and has no session until it opens one. Fails before `open_db`.
    #[flutter_rust_bridge::frb(sync)]
    pub fn default_store() -> Result<AtomicStore, AtomicError> {
        Ok(AtomicStore::global()?.another())
    }

    /// Another handle with the same agent, session and caches.
    #[flutter_rust_bridge::frb(ignore)]
    pub(crate) fn another(&self) -> AtomicStore {
        AtomicStore {
            db: self.db.clone(),
            // `set_drive` counts for one handle.
            drive: Default::default(),
            default: self.default,
            sync: self.sync.clone(),
            recents: self.recents.clone(),
            conversations: self.conversations.clone(),
            chat_rooms: self.chat_rooms.clone(),
            profiles: self.profiles.clone(),
            news: self.news.clone(),
            following: self.following.clone(),
            encrypted: self.encrypted,
            editing: self.editing.clone(),
        }
    }

    /// The default store, as `open_db` and `load_agent` left it.
    #[flutter_rust_bridge::frb(ignore)]
    pub(crate) fn global() -> Result<&'static AtomicStore, AtomicError> {
        super::simple::state::default_store().map_err(AtomicError::storage)
    }

    /// Whether this handle is on the default store's file (whose peer sync
    /// the process runs).
    #[cfg(test)]
    fn on_default_store(&self) -> bool {
        super::simple::state::db()
            .map(|g| std::sync::Arc::ptr_eq(&g.kv, &self.db.kv))
            .unwrap_or(false)
    }

    /// The pusher of this handle's writes: its session, and the peers when
    /// it is on the default store.
    #[flutter_rust_bridge::frb(ignore)]
    pub(crate) fn pusher(&self) -> std::sync::Arc<dyn atomic_lib::host::LocalWritePusher> {
        std::sync::Arc::new(crate::host::BridgePusher {
            db: self.db.clone(),
            sync: self.sync.clone(),
        })
    }

    /// Pin the working drive of a handle that is not the default (the
    /// default follows the store's active drive).
    #[flutter_rust_bridge::frb(ignore)]
    fn pin_drive(&self, drive: &str) {
        if !self.default {
            *self.drive.lock().unwrap_or_else(|e| e.into_inner()) = Some(drive.to_string());
        }
    }

    /// Whether the store file is encrypted at rest. False for a store that
    /// was created before encryption was asked for (it stays plaintext).
    #[flutter_rust_bridge::frb(sync)]
    pub fn is_encrypted_at_rest(&self) -> bool {
        self.encrypted
    }

    /// Whether both handles are on the same open store.
    #[flutter_rust_bridge::frb(sync)]
    pub fn shares_store_with(&self, other: &AtomicStore) -> bool {
        std::sync::Arc::ptr_eq(&self.db.kv, &other.db.kv)
    }

    /// Create an agent named `name` and its private drive in this store, and
    /// sign with that agent from now on, working in the new drive. Returns
    /// the agent's secret (to keep) and the drive's subject.
    pub async fn setup(&self, name: String) -> Result<StoreSetup, AtomicError> {
        self.forget_agent();
        let (agent, drive) = self.db.setup(&name).await?;
        self.pin_drive(&drive);
        // Other devices find this one in the new drive's record.
        super::simple::peer_search_again();
        Ok(StoreSetup {
            agent_secret: agent.build_secret()?,
            agent_subject: agent.subject.to_string(),
            drive,
        })
    }

    /// The subject of the agent that signs, if one is set.
    #[flutter_rust_bridge::frb(sync)]
    pub fn agent_subject(&self) -> Option<String> {
        self.db.get_default_agent().ok().map(|a| a.subject.to_string())
    }

    /// The private drive derived from the key of the agent that signs, here or
    /// not. None without an agent.
    #[flutter_rust_bridge::frb(sync)]
    pub fn private_drive_subject(&self) -> Option<String> {
        self.db.private_drive_subject().ok()
    }

    /// The drive this handle works in: the one set on it, else the store's
    /// active drive.
    #[flutter_rust_bridge::frb(sync)]
    pub fn drive(&self) -> Option<String> {
        self.drive
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .or_else(|| self.db.get_active_drive())
    }

    /// Work in `drive` from now on (this handle only).
    #[flutter_rust_bridge::frb(sync)]
    pub fn set_drive(&self, drive: String) {
        *self.drive.lock().unwrap_or_else(|e| e.into_inner()) = Some(drive);
    }

    // ── Reads ──

    /// The resource `subject` as the local store holds it. [`AtomicError::NotFound`]
    /// when this device does not have it (sync first, or ask the server).
    pub async fn get_resource_data(&self, subject: String) -> Result<ResourceData, AtomicError> {
        let resource = self.db.get_resource(&subject.as_str().into()).await?;
        Ok(ResourceData {
            subject: resource.get_subject().to_string(),
            props: propvals_to_list(resource.get_propvals()),
        })
    }

    /// The subjects under `parent`, in the order the sidebar shows them (at
    /// most `limit`), without the folders the web hides.
    pub async fn get_child_subjects(
        &self,
        parent: String,
        limit: u32,
    ) -> Result<Vec<String>, AtomicError> {
        let listed = lists::list_children(&self.db, &parent, limit as usize).await?;
        Ok(listed["children"]
            .as_array()
            .map(|rows| {
                rows.iter()
                    .filter_map(|r| r["subject"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default())
    }

    /// Full-text search, best first, across every drive or only under `drive`
    /// (the hit is `drive` itself or has it among its ancestors). With `is_a`
    /// (a class URL) only resources of that class are returned; the class is
    /// filtered in the index, before `limit`.
    pub async fn search_resources(
        &self,
        query: String,
        drive: Option<String>,
        limit: u32,
        is_a: Option<String>,
    ) -> Result<Vec<SearchHit>, AtomicError> {
        let classes: Vec<String> = is_a.into_iter().filter(|c| !c.is_empty()).collect();
        let rows = lists::search_classes(&self.db, drive.as_deref(), &query, limit as usize, &classes)?;
        Ok(rows.iter().map(SearchHit::from_row).collect())
    }

    /// [`AtomicStore::search_resources`] on the server this handle's session is
    /// open on, for what this device does not hold (yet). The server ranks and
    /// returns only what this agent may read; `score` is 0. Hits outside the
    /// drives this session follows are fetched into the local store, so each
    /// hit can be read with [`AtomicStore::get_resource_data`]. Fails with
    /// `Network` without an open session.
    pub async fn search_server(
        &self,
        query: String,
        drive: Option<String>,
        limit: u32,
        is_a: Option<String>,
    ) -> Result<Vec<SearchHit>, AtomicError> {
        let class = is_a.filter(|c| !c.is_empty());
        let opts = atomic_lib::client::search::SearchOpts {
            limit: Some(limit),
            parents: drive.filter(|d| !d.is_empty()).map(|d| vec![d]),
            filters: class.map(|c| [(atomic_lib::urls::IS_A.to_string(), c)].into()),
            ..Default::default()
        };
        let subjects = self
            .sync
            .search(&self.db, query.trim(), opts)
            .await
            .map_err(AtomicError::network)?;
        Ok(lists::rows_of_subjects(&self.db, &subjects)
            .iter()
            .map(SearchHit::from_row)
            .collect())
    }

    // ── Writes ──

    #[flutter_rust_bridge::frb(ignore)]
    pub(crate) fn node(&self) -> atomic_lib::runtime::AtomicNode {
        atomic_lib::runtime::AtomicNode::from_db((*self.db).clone()).for_person()
    }

    /// Set the `changes` properties and remove the `remove` ones of an
    /// existing resource, as one signed commit by this handle's agent.
    pub async fn save_resource_changes(
        &self,
        subject: String,
        changes: Vec<PropValue>,
        remove: Vec<String>,
    ) -> Result<(), AtomicError> {
        let mut resource = self.db.get_resource(&subject.as_str().into()).await?;
        for p in &changes {
            resource.set_unsafe(p.property.clone(), atomic_to_value(&p.value)?)?;
        }
        for property in &remove {
            resource.remove_propval(property)?;
        }
        host::save_and_push(&self.node(), self.pusher().as_ref(), &mut resource)
            .await
            .map_err(Into::into)
    }

    /// Edit the JSON array `property` of `subject` as one signed commit and
    /// one undo step: `replace` items in place, then `delete` items (by their
    /// index before the deletes), then `push` items (JSON) at the end. List
    /// operations, not a replaced array, so edits from other devices merge.
    /// [`AtomicStore::undo`] takes the edit back.
    pub async fn edit_list(
        &self,
        subject: String,
        property: String,
        replace: Vec<ListReplace>,
        delete: Vec<u32>,
        push: Vec<String>,
    ) -> Result<(), AtomicError> {
        let json = |s: &str| {
            serde_json::from_str::<serde_json::Value>(s)
                .map_err(|e| AtomicError::invalid(format!("Not JSON: {e}")))
        };
        let replace = replace
            .iter()
            .map(|r| Ok((r.index as usize, json(&r.item)?)))
            .collect::<Result<Vec<_>, AtomicError>>()?;
        let push = push
            .iter()
            .map(|p| json(p))
            .collect::<Result<Vec<_>, _>>()?;
        let delete = delete.into_iter().map(|i| i as usize).collect();
        self.edit(&subject, |r| {
            r.edit_list_items(&property, replace, delete, push)?;
            Ok(true)
        })
        .await?;
        Ok(())
    }

    /// Take back this handle's last [`AtomicStore::edit_list`] on `subject`
    /// (not another device's), as a signed commit like any edit. False when
    /// there is nothing to undo, also after the app restarted.
    pub async fn undo(&self, subject: String) -> Result<bool, AtomicError> {
        self.edit(&subject, |r| r.undo()).await
    }

    /// Do again what [`AtomicStore::undo`] took back on `subject`.
    pub async fn redo(&self, subject: String) -> Result<bool, AtomicError> {
        self.edit(&subject, |r| r.redo()).await
    }

    /// Run `change` on the editing copy of `subject` (caught up with the
    /// store first) and save it when it changed something.
    #[flutter_rust_bridge::frb(ignore)]
    async fn edit(
        &self,
        subject: &str,
        change: impl FnOnce(&mut atomic_lib::Resource) -> atomic_lib::errors::AtomicResult<bool>,
    ) -> Result<bool, AtomicError> {
        let stored = self.db.get_resource(&subject.into()).await?;
        let kept = self.editing.lock().unwrap().remove(subject);
        let mut resource = match kept {
            Some(mut r) => {
                r.catch_up_with(&stored)?;
                r
            }
            None => {
                let mut r = stored;
                r.ensure_editable()?;
                r
            }
        };
        // On an error the copy is dropped: the next edit starts afresh.
        if !change(&mut resource)? {
            self.editing
                .lock()
                .unwrap()
                .insert(subject.into(), resource);
            return Ok(false);
        }
        let response = self.node().save_locally(&mut resource).await?;
        self.editing
            .lock()
            .unwrap()
            .insert(subject.into(), resource);
        self.pusher().push(&response).await;
        Ok(true)
    }

    /// Create a resource with a new subject (a DID derived from the signed
    /// genesis commit) holding `values`, signed by this handle's agent.
    /// Returns its subject. `values` should include `isA` and `parent`.
    pub async fn create_resource_with_values(
        &self,
        values: Vec<PropValue>,
    ) -> Result<String, AtomicError> {
        if values.is_empty() {
            return Err(AtomicError::invalid("A new resource needs properties"));
        }
        let agent = self.db.get_default_agent()?;
        let mut builder = CommitBuilder::new("placeholder".into());
        for p in &values {
            builder.set(p.property.clone(), atomic_to_value(&p.value)?);
        }
        host::create::create_and_push(&self.node(), self.pusher().as_ref(), &agent, builder)
            .await
            .map_err(Into::into)
    }

    /// Store an app's ontology bundle (a JSON-AD array) in this device's store
    /// under the subjects it names, as if each term had been fetched from its
    /// address: no network, no commit, nothing synced. Idempotent; refused (and
    /// nothing written) when a stored term would change meaning. See
    /// [`atomic_lib::ontology_bundle::install_ontology_bundle`].
    pub async fn install_ontology_bundle(
        &self,
        bundle: String,
    ) -> Result<OntologyInstall, AtomicError> {
        let report =
            atomic_lib::ontology_bundle::install_ontology_bundle(self.db.as_ref(), &bundle)
                .await?;
        Ok(OntologyInstall {
            created: report.created,
            updated: report.updated,
            unchanged: report.unchanged,
        })
    }

    /// This agent's signature over the settings of the calendar feed `feed`,
    /// for its `feedSignature`: without it a server does not serve the feed.
    /// `mapping` is JSON. The same settings give the same signature. See
    /// [`atomic_lib::calendar_feed::sign`].
    pub async fn sign_calendar_feed(
        &self,
        feed: String,
        settings: CalendarFeedSettings,
    ) -> Result<String, AtomicError> {
        let agent = self.db.get_default_agent()?;
        let mapping = serde_json::from_str(&settings.mapping)
            .map_err(|_| AtomicError::invalid("The mapping of a calendar feed must be JSON"))?;
        let settings = atomic_lib::calendar_feed::Settings::new(
            settings.token,
            &settings.sources,
            &settings.private_sources,
            &settings.classes,
            mapping,
        );
        Ok(atomic_lib::calendar_feed::sign(&agent, &feed, &settings).await?)
    }

    /// Destroy `subject` and, recursively, its children: a signed destroy
    /// commit by this handle's agent, queued for the server like any write.
    /// [`AtomicError::NotFound`] when this device does not have it.
    pub async fn destroy_resource(&self, subject: String) -> Result<(), AtomicError> {
        let subject = atomic_lib::Subject::from(subject.as_str());
        let resource = self.db.get_resource(&subject).await?;
        let agent = self.db.get_default_agent()?;
        let mut builder = CommitBuilder::new(subject);
        builder.destroy(true);
        let commit = builder.sign(&agent, self.db.as_ref(), &resource).await?;
        host::apply_and_push(&self.node(), self.pusher().as_ref(), commit)
            .await
            .map_err(Into::into)
    }

    /// Create a drive named `name`, which this handle works in from now on.
    /// Returns its subject.
    pub async fn new_drive(&self, name: String) -> Result<String, AtomicError> {
        let drive = self.db.create_drive(&name).await?;
        self.pin_drive(&drive);
        Ok(drive)
    }

    /// Keep only `drives` on this device, besides the drive in use and the
    /// private drive (the list of the others), and remember that for the next
    /// starts. Other drives are not fetched any more, and copies that are here
    /// are removed from this device only: nothing is destroyed anywhere else.
    /// `None` keeps every drive again.
    pub async fn keep_only_drives(
        &self,
        drives: Option<Vec<String>>,
    ) -> Result<DroppedDrives, AtomicError> {
        let Some(mut drives) = drives else {
            self.db.keep_all_drives()?;
            return Ok(DroppedDrives::default());
        };
        // This handle may work in another drive than the store's active one.
        drives.extend(self.drive());
        let dropped = self.db.keep_only_drives(&drives).await?;
        Ok(self.dropped(dropped))
    }

    /// Drives on this device that [`Self::keep_only_drives`] left because none
    /// of the agent's lists name them: maybe the last copy there is.
    pub async fn unlisted_drives(&self) -> Result<Vec<super::node::DriveSummary>, AtomicError> {
        let drives = self.db.unlisted_drives().await?;
        Ok(drives
            .into_iter()
            .map(|d| super::node::DriveSummary {
                subject: d.subject,
                name: d.name,
                active: false,
                unreadable: false,
                emoji: None,
            })
            .collect())
    }

    /// Remove `drives` from this device only, as [`Self::keep_only_drives`]
    /// does. For what [`Self::unlisted_drives`] found, once the person agreed.
    pub async fn drop_local_drives(
        &self,
        drives: Vec<String>,
    ) -> Result<DroppedDrives, AtomicError> {
        let dropped = self.db.drop_local_drives(&drives).await?;
        Ok(self.dropped(dropped))
    }

    fn dropped(&self, dropped: atomic_lib::db::kept_drives::DroppedDrives) -> DroppedDrives {
        #[cfg(not(target_arch = "wasm32"))]
        if dropped.drives > 0 {
            // The next start may give the space back right away.
            super::simple::compaction_due(&self.db);
        }
        DroppedDrives {
            drives: dropped.drives as u32,
            resources: dropped.resources as u32,
            files: dropped.blobs as u32,
            file_kib: (dropped.blob_bytes / 1024) as u32,
            skipped: dropped.skipped,
        }
    }

    // ── Agent ──

    #[flutter_rust_bridge::frb(ignore)]
    pub(crate) fn forget_agent(&self) {
        self.sync.leave_account();
        self.db.clear_default_agent();
        atomic_lib::host::activity_status::set_undelivered(None);
        *self.drive.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    #[flutter_rust_bridge::frb(ignore)]
    async fn switch_agent(&self, secret: &str) -> Result<atomic_lib::db::AgentLoadResult, AtomicError> {
        self.sync.before_sign_in(secret)?;
        let previous = self.agent_subject();
        let loaded = self.db.load_agent_from_secret(secret).await?;
        if previous.as_deref() != Some(&loaded.agent.subject.to_string()) {
            *self.drive.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        if let Some(drive) = &loaded.agent.initial_drive {
            self.pin_drive(&drive.to_string());
        }
        Ok(loaded)
    }

    /// Sign as the agent of `secret` from now on (this handle only). When
    /// the secret names a drive, this handle works in it; otherwise it stays
    /// in its drive, or takes the agent's private drive when it has none.
    /// `needs_sync` says that drive is not in the store yet: fetch it from a
    /// server ([`AtomicStore::open_ws_sync`]) or a paired device first.
    pub async fn load_agent(&self, secret: String) -> Result<StoreAgentLoad, AtomicError> {
        let loaded = self.switch_agent(&secret).await?;
        if self.drive().is_none() {
            self.work_in_private_drive()?;
        }
        // Every app start passes here: the private drive may have arrived just
        // before the last one ended.
        self.list_waiting_drives().await;
        Ok(StoreAgentLoad {
            agent_subject: loaded.agent.subject.to_string(),
            needs_sync: self.drive_needs_sync(),
        })
    }

    /// They stay listed on this device and go on the private drive's list the
    /// next time, so failing at that must not stop a sign-in.
    #[flutter_rust_bridge::frb(ignore)]
    async fn list_waiting_drives(&self) {
        if let Err(e) = self.db.list_waiting_drives().await {
            tracing::warn!("[home] cannot list the waiting drives: {e}");
        }
    }

    /// Work in the signed-in agent's private drive, here or not.
    #[flutter_rust_bridge::frb(ignore)]
    fn work_in_private_drive(&self) -> Result<(), AtomicError> {
        let home = self.db.private_drive_subject()?;
        self.db.set_active_drive(&home)?;
        self.pin_drive(&home);
        Ok(())
    }

    /// Whether the drive this handle works in still has to come from
    /// somewhere else.
    #[flutter_rust_bridge::frb(ignore)]
    fn drive_needs_sync(&self) -> bool {
        self.drive().is_some_and(|drive| {
            if self.db.private_drive_subject().is_ok_and(|home| home == drive) {
                !self.db.holds_private_drive(&drive)
            } else {
                !self.db.has_resource_locally(&drive)
            }
        })
    }

    /// Sign in as the agent of `secret`. This handle then works in the drive
    /// the secret names, or in the agent's private drive when it names none:
    /// the drive that was open belongs to whoever was signed in before. When
    /// nobody was signed in, the drive this account last had open here goes
    /// first.
    ///
    /// When a different agent was signed in and has work, bring
    /// that work along: the old agent adds the new one to `write` on every drive
    /// it can write, and the drives are listed on the new agent's home (see
    /// `Db::bring_along`). Both writes are local and sync later. To stay in a
    /// drive that came along, switch back to it.
    ///
    /// `previous_secret` is the old agent's secret whenever there was a
    /// different old agent, work or not. The package never stores it: the app
    /// decides where it is archived.
    ///
    /// Signed out first ([`AtomicStore::sign_out`]) nothing is brought along:
    /// that is how an app switches between accounts.
    pub async fn sign_in(&self, secret: String) -> Result<StoreSignIn, AtomicError> {
        let previous = self.db.get_default_agent().ok();
        // Nobody signed in just now: continue in the drive this account last
        // had open here, which need not be the one in its secret.
        let left_off = match previous {
            None => {
                let agent = atomic_lib::agents::Agent::from_secret(&secret)?;
                self.db.with_own_agent(Some(agent)).get_active_drive()
            }
            Some(_) => None,
        };
        let loaded = self.switch_agent(&secret).await?;
        if let Some(drive) = left_off {
            self.db.set_active_drive(&drive)?;
            self.pin_drive(&drive);
        } else if loaded.agent.initial_drive.is_none() {
            self.work_in_private_drive()?;
        }
        let mut brought_along = Vec::new();
        let mut previous_secret = None;
        if let Some(previous) =
            previous.filter(|p| p.subject != loaded.agent.subject && p.private_key.is_some())
        {
            if self.db.has_work_to_bring(&previous).await? {
                brought_along = self.db.bring_along(&previous, &loaded.agent).await?.drives;
            }
            previous_secret = Some(previous.build_secret()?);
        }
        // The account's other devices look for this one in the secret's drive:
        // announce there and search it now, when the peer already runs. (The
        // search loop reads the drives each round and announces on a change.)
        super::simple::peer_search_again();
        super::simple::sync::find_missing_drives_now(&self.db);
        Ok(StoreSignIn {
            agent_subject: loaded.agent.subject.to_string(),
            needs_sync: self.drive_needs_sync(),
            brought_along,
            previous_secret,
        })
    }

    // ── Sync ──

    /// Open this handle's own WebSocket session to the server at
    /// `server_origin`: sign in as this handle's agent, subscribe to its
    /// drive (fetching it when missing), apply what the server sends, and send
    /// what waits in the store's outbox. Replaces the session this handle had.
    /// Writes through this handle go out over it from now on. `chosen`:
    /// the person, or their account, named this server for this drive, so it
    /// may replace the one the drive has. [`ErrorKind::NotFound`] means that the session is open but
    /// this server does not serve the drive.
    pub async fn open_ws_sync(
        &self,
        server_origin: String,
        chosen: bool,
    ) -> Result<(), AtomicError> {
        self.open_session(&server_origin, chosen, None).await
    }

    /// [`Self::open_ws_sync`], for a background run when `run` is given
    /// ([`SyncSession::open`]).
    #[flutter_rust_bridge::frb(ignore)]
    pub(crate) async fn open_session(
        &self,
        server_origin: &str,
        chosen: bool,
        run: Option<u32>,
    ) -> Result<(), AtomicError> {
        let drive = self.drive();
        let served = self
            .sync
            .open(&self.db, drive.clone(), server_origin, chosen, run)
            .await;
        self.sync.note_undelivered(&self.db).await;
        let served = served.map_err(AtomicError::network)?;
        // The other drives can be here even when this one is not.
        let have_drive = drive
            .as_deref()
            .is_some_and(|d| self.db.has_resource_locally(d));
        if have_drive {
            self.list_waiting_drives().await;
            if let (true, Some(drive)) = (self.default, drive) {
                // The person's other drives may be on the server; the
                // search and pairing machinery behind this is the process's.
                tokio::spawn(super::simple::follow_listed_drives(drive));
            }
            super::assistant::follow_conversations_in_background(self);
        }
        served.map_err(|why| {
            // "Not found" adds nothing here but the drive's id.
            let why = if why.contains("not found") {
                String::new()
            } else {
                format!(" ({why})")
            };
            AtomicError::new(
                ErrorKind::NotFound,
                format!(
                    "{server_origin} does not have this drive{why}. \
                     Use \u{201c}Sync drive here\u{201d} to put it there."
                ),
            )
        })
    }

    /// Close this handle's session. Writes wait in the outbox for the next
    /// [`AtomicStore::open_ws_sync`].
    pub async fn close_ws_sync(&self) {
        self.sync.close();
    }

    /// The server this handle's session was last opened on.
    #[flutter_rust_bridge::frb(sync)]
    pub fn connected_server(&self) -> Option<String> {
        self.sync.origin()
    }

    /// Whether the session is open now.
    #[flutter_rust_bridge::frb(sync)]
    pub fn is_syncing(&self) -> bool {
        self.sync.is_open()
    }

    /// Send what waits in the outbox over this handle's session now. `true`
    /// when nothing is left waiting; without a session nothing is attempted.
    pub async fn push_pending(&self) -> bool {
        self.sync.drain_outbox(&self.db).await
    }

    // ── Watching ──

    /// Wait until `subject` changes or is destroyed, or `timeout_ms` passes.
    /// Call it in a loop (re-reading the resource on `Changed`) to watch a
    /// resource.
    pub async fn wait_for_resource_event(
        &self,
        subject: String,
        timeout_ms: u32,
    ) -> Result<ResourceEvent, AtomicError> {
        Ok(super::simple::resource::wait_resource_event(
            &self.db,
            &subject,
            std::time::Duration::from_millis(timeout_ms as u64),
        )
        .await)
    }
}

impl AtomicStore {
    /// Wait until any resource in the store changes or is destroyed, or
    /// `timeout_ms` passes: the building block of watching a list.
    pub async fn wait_for_store_event(&self, timeout_ms: u32) -> Result<StoreEvent, AtomicError> {
        Ok(super::simple::resource::wait_store_event(
            &self.db,
            std::time::Duration::from_millis(timeout_ms as u64),
        )
        .await)
    }
}

impl AtomicStore {
    /// Keep `bytes` as a blob (named by its BLAKE3 hash) and create a `File`
    /// for them under `parent`, as the web app does: the data browser shows
    /// and opens it, and the server takes the blob on the next sync
    /// (downloadable at `<server>/download/files/<hash>`). At most 64 MB.
    /// Returns the File's subject.
    pub async fn upload_file(
        &self,
        parent: String,
        filename: String,
        mimetype: String,
        bytes: Vec<u8>,
    ) -> Result<String, AtomicError> {
        let origin = self.connected_server();
        atomic_lib::host::files::upload_file(
            &self.node(),
            self.pusher().as_ref(),
            &parent,
            origin.as_deref(),
            &filename,
            &mimetype,
            &bytes,
        )
        .await
        .map_err(AtomicError::from)
    }

    /// The bytes of the File `file`, when this store holds them (uploaded
    /// here, or synced in from a device or the server); `None` while they
    /// have not arrived.
    pub async fn read_file(&self, file: String) -> Result<Option<Vec<u8>>, AtomicError> {
        atomic_lib::host::files::file_blob(&self.db, &file)
            .await
            .map_err(AtomicError::from)
    }
}

/// What [`AtomicStore::load_agent`] found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreAgentLoad {
    pub agent_subject: String,
    /// The agent's drive is not in the store yet.
    pub needs_sync: bool,
}

/// What [`AtomicStore::keep_only_drives`] removed from this device.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DroppedDrives {
    pub drives: u32,
    pub resources: u32,
    pub files: u32,
    /// Size of those files together, in KiB.
    pub file_kib: u32,
    /// Drives that stayed: they have edits that no server took yet, or a kept
    /// drive sits inside them.
    pub skipped: Vec<String>,
}

/// What [`AtomicStore::sign_in`] found and did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreSignIn {
    pub agent_subject: String,
    /// The agent's drive is not in the store yet.
    pub needs_sync: bool,
    /// Drives of the agent that was signed in before that now belong to the
    /// new one too. Empty when there was no such agent or it had no work.
    pub brought_along: Vec<String>,
    /// The secret of the agent signed in before, when it was a different one.
    /// Sensitive; the caller archives it.
    pub previous_secret: Option<String>,
}

/// What [`AtomicStore::setup`] made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreSetup {
    /// The agent's secret: keep it to open the store as this agent again.
    pub agent_secret: String,
    pub agent_subject: String,
    /// The agent's private drive.
    pub drive: String,
}

// ── The default store ──────────────────────────────────────────────────────
//
// The same calls on the store `open_db` opened and the agent `load_agent`
// set, for the screens that have not moved to a handle.

/// [`AtomicStore::get_resource_data`] on the default store.
pub async fn get_resource_data(subject: String) -> Result<ResourceData, AtomicError> {
    AtomicStore::global()?.get_resource_data(subject).await
}

/// [`AtomicStore::get_child_subjects`] on the default store.
pub async fn get_child_subjects(parent: String, limit: u32) -> Result<Vec<String>, AtomicError> {
    AtomicStore::global()?.get_child_subjects(parent, limit).await
}

/// [`AtomicStore::search_resources`] on the default store.
pub async fn search_resources(
    query: String,
    drive: Option<String>,
    limit: u32,
    is_a: Option<String>,
) -> Result<Vec<SearchHit>, AtomicError> {
    AtomicStore::global()?
        .search_resources(query, drive, limit, is_a)
        .await
}

/// [`AtomicStore::save_resource_changes`] on the default store.
pub async fn save_resource_changes(
    subject: String,
    changes: Vec<PropValue>,
    remove: Vec<String>,
) -> Result<(), AtomicError> {
    AtomicStore::global()?
        .save_resource_changes(subject, changes, remove)
        .await
}

/// [`AtomicStore::create_resource_with_values`] on the default store.
pub async fn create_resource_with_values(values: Vec<PropValue>) -> Result<String, AtomicError> {
    AtomicStore::global()?.create_resource_with_values(values).await
}

/// [`AtomicStore::new_drive`] on the default store.
pub async fn new_drive(name: String) -> Result<String, AtomicError> {
    AtomicStore::global()?.new_drive(name).await
}

/// [`AtomicStore::install_ontology_bundle`] on the default store.
pub async fn install_ontology_bundle(bundle: String) -> Result<OntologyInstall, AtomicError> {
    AtomicStore::global()?.install_ontology_bundle(bundle).await
}

/// [`AtomicStore::sign_calendar_feed`] on the default store.
pub async fn sign_calendar_feed(
    feed: String,
    settings: CalendarFeedSettings,
) -> Result<String, AtomicError> {
    AtomicStore::global()?.sign_calendar_feed(feed, settings).await
}

/// [`AtomicStore::wait_for_resource_event`] on the default store.
pub async fn wait_for_resource_event(
    subject: String,
    timeout_ms: u32,
) -> Result<ResourceEvent, AtomicError> {
    AtomicStore::global()?
        .wait_for_resource_event(subject, timeout_ms)
        .await
}

/// [`AtomicStore::destroy_resource`] on the default store.
pub async fn destroy_resource(subject: String) -> Result<(), AtomicError> {
    AtomicStore::global()?.destroy_resource(subject).await
}

/// [`AtomicStore::wait_for_store_event`] on the default store.
pub async fn wait_for_store_event(timeout_ms: u32) -> Result<StoreEvent, AtomicError> {
    AtomicStore::global()?.wait_for_store_event(timeout_ms).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::simple::tests::shared_drive;
    use atomic_lib::urls;

    fn roundtrip(value: AtomicValue) {
        let lib = atomic_to_value(&value).unwrap();
        assert_eq!(value_to_atomic(&lib), value);
    }

    fn scalar(datatype: Datatype, text: &str) -> AtomicValue {
        AtomicValue::scalar(datatype, text)
    }

    #[test]
    fn values_survive_a_round_trip_through_the_library_type() {
        roundtrip(scalar(Datatype::String, "a"));
        roundtrip(scalar(Datatype::Markdown, "# a"));
        roundtrip(scalar(Datatype::Link, "https://example.com/x"));
        roundtrip(scalar(Datatype::Integer, "-4"));
        roundtrip(scalar(Datatype::Float, "1.5"));
        roundtrip(scalar(Datatype::Timestamp, "1700000000000"));
        roundtrip(scalar(Datatype::Boolean, "true"));
        roundtrip(scalar(Datatype::Json, "{\"a\":1}"));
        roundtrip(AtomicValue {
            items: vec![
                scalar(Datatype::Link, "https://example.com/a"),
                AtomicValue {
                    props: vec![PropValue {
                        property: "https://example.com/p".into(),
                        value: scalar(Datatype::Integer, "1"),
                    }],
                    ..scalar(Datatype::Nested, "")
                },
            ],
            ..scalar(Datatype::Array, "")
        });
        roundtrip(AtomicValue {
            props: vec![PropValue {
                property: "nl".into(),
                value: scalar(Datatype::String, "hallo"),
            }],
            ..scalar(Datatype::Localized, "")
        });
    }

    #[test]
    fn what_cannot_be_written_is_invalid() {
        let kind = |v: AtomicValue| atomic_to_value(&v).unwrap_err().kind;
        assert_eq!(kind(scalar(Datatype::Unsupported, "y")), ErrorKind::Invalid);
        assert_eq!(kind(scalar(Datatype::Json, "{")), ErrorKind::Invalid);
        assert_eq!(kind(scalar(Datatype::Integer, "four")), ErrorKind::Invalid);
        assert_eq!(kind(scalar(Datatype::Boolean, "yes")), ErrorKind::Invalid);
        let bad_array = AtomicValue {
            items: vec![scalar(Datatype::Integer, "1")],
            ..scalar(Datatype::Array, "")
        };
        assert_eq!(kind(bad_array), ErrorKind::Invalid);
    }

    fn text(property: &str, value: &str) -> PropValue {
        PropValue {
            property: property.into(),
            value: scalar(Datatype::String, value),
        }
    }

    fn prop<'a>(data: &'a ResourceData, property: &str) -> Option<&'a AtomicValue> {
        data.props.iter().find(|p| p.property == property).map(|p| &p.value)
    }

    #[tokio::test]
    async fn a_resource_is_created_read_changed_and_found() {
        let drive = shared_drive().await.to_string();
        let subject = create_resource_with_values(vec![
            PropValue {
                property: urls::IS_A.into(),
                value: AtomicValue {
                    items: vec![scalar(Datatype::Link, urls::FOLDER)],
                    ..scalar(Datatype::Array, "")
                },
            },
            text(urls::NAME, "Typed pelican"),
            PropValue {
                property: urls::PARENT.into(),
                value: scalar(Datatype::Link, &drive),
            },
        ])
        .await
        .unwrap();

        let data = get_resource_data(subject.clone()).await.unwrap();
        assert_eq!(data.subject, subject);
        assert_eq!(prop(&data, urls::NAME), Some(&scalar(Datatype::String, "Typed pelican")));
        assert_eq!(prop(&data, urls::PARENT), Some(&scalar(Datatype::Link, &drive)));

        save_resource_changes(
            subject.clone(),
            vec![text(urls::NAME, "Typed heron"), text(urls::DESCRIPTION, "A bird")],
            vec![],
        )
        .await
        .unwrap();
        let data = get_resource_data(subject.clone()).await.unwrap();
        assert_eq!(prop(&data, urls::NAME), Some(&scalar(Datatype::String, "Typed heron")));
        save_resource_changes(subject.clone(), vec![], vec![urls::DESCRIPTION.into()])
            .await
            .unwrap();
        assert!(prop(&get_resource_data(subject.clone()).await.unwrap(), urls::DESCRIPTION).is_none());

        let children = get_child_subjects(drive.clone(), 100).await.unwrap();
        assert!(children.contains(&subject));

        // Other tests write to this store at the same time. Each
        // `wait_for_store_event` subscribes anew, so looping over it can miss
        // ours between two calls: hold one subscription instead.
        let mut events = AtomicStore::global().unwrap().db.subscribe_events();
        destroy_resource(subject.clone()).await.unwrap();
        let destroyed = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                match events.recv().await {
                    Ok(atomic_lib::DbEvent::Destroyed { subject: s, .. }) if s.to_string() == subject => {
                        return true;
                    }
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => return false,
                }
            }
        })
        .await;
        assert_eq!(destroyed, Ok(true));
        assert_eq!(
            get_resource_data(subject.clone()).await.unwrap_err().kind,
            ErrorKind::NotFound
        );
        assert!(!get_child_subjects(drive, 100).await.unwrap().contains(&subject));
        assert_eq!(
            destroy_resource(subject).await.unwrap_err().kind,
            ErrorKind::NotFound
        );
    }

    #[tokio::test]
    async fn an_unknown_class_and_property_are_stored_and_read_back_typed() {
        let drive = shared_drive().await.to_string();
        let class = "https://example.com/classes/Task";
        let done = "https://example.com/properties/done";
        let subject = create_resource_with_values(vec![
            PropValue {
                property: urls::IS_A.into(),
                value: AtomicValue {
                    items: vec![scalar(Datatype::Link, class)],
                    ..scalar(Datatype::Array, "")
                },
            },
            text(urls::NAME, "Book flights"),
            PropValue {
                property: done.into(),
                value: scalar(Datatype::Boolean, "false"),
            },
            PropValue {
                property: urls::PARENT.into(),
                value: scalar(Datatype::Link, &drive),
            },
        ])
        .await
        .unwrap();
        save_resource_changes(
            subject.clone(),
            vec![PropValue {
                property: done.into(),
                value: scalar(Datatype::Boolean, "true"),
            }],
            vec![],
        )
        .await
        .unwrap();
        let data = get_resource_data(subject).await.unwrap();
        assert_eq!(prop(&data, done), Some(&scalar(Datatype::Boolean, "true")));
        let is_a = prop(&data, urls::IS_A).unwrap();
        assert_eq!(is_a.items, vec![scalar(Datatype::Link, class)]);
    }

    /// What the app does with the panels the person turned on or off: the page
    /// and the web read an object, not its text.
    #[tokio::test]
    async fn a_json_setting_on_the_private_drive_stays_json() {
        let home = shared_drive().await.to_string();
        let _guard = crate::api::simple::tests::PRIVATE_DRIVE.lock().await;
        let panels = "https://atomicdata.dev/preferences/v1/sidebar-panels";
        let before = get_resource_data(home.clone()).await.unwrap();
        for json in [r#"{"messages":false}"#, r#"{"later":true,"messages":true}"#] {
            save_resource_changes(
                home.clone(),
                vec![PropValue {
                    property: panels.into(),
                    value: scalar(Datatype::Json, json),
                }],
                vec![],
            )
            .await
            .unwrap();
            let args = serde_json::json!([home]).to_string();
            let answer = crate::api::embed::embed_call("getResource".into(), args).await.unwrap();
            let json_ad: String = serde_json::from_str(&answer).unwrap();
            let read: serde_json::Value = serde_json::from_str(&json_ad).unwrap();
            assert_eq!(read[panels], serde_json::from_str::<serde_json::Value>(json).unwrap());
        }

        let store = AtomicStore::global().unwrap();
        let snapshot = store.db.get_loro_snapshot(&home.as_str().into()).unwrap();
        let doc = atomic_lib::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
        let tags = doc.get_all_datatypes();
        assert_eq!(tags.get(panels).map(|t| t.to_string()).as_deref(), Some("json"));
        // Built on the drive as it was, and waiting for a server to send it to.
        let after = get_resource_data(home.clone()).await.unwrap();
        assert_eq!(prop(&after, urls::NAME), prop(&before, urls::NAME));
        assert!(store.node().outbox().has_pending(&home));
    }

    #[tokio::test]
    async fn a_missing_resource_is_not_found_and_a_bad_value_is_invalid() {
        let drive = shared_drive().await.to_string();
        let missing = get_resource_data(format!("{drive}/no-such-resource")).await;
        assert_eq!(missing.unwrap_err().kind, ErrorKind::NotFound);
        let bad = save_resource_changes(
            drive,
            vec![PropValue {
                property: urls::NAME.into(),
                value: scalar(Datatype::Json, "{"),
            }],
            vec![],
        )
        .await;
        assert_eq!(bad.unwrap_err().kind, ErrorKind::Invalid);
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "atomic-bridge-handle-{name}-{}-{}",
            std::process::id(),
            super::super::simple::state::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn folder(name: &str, parent: &str) -> Vec<PropValue> {
        vec![
            PropValue {
                property: urls::IS_A.into(),
                value: AtomicValue {
                    items: vec![scalar(Datatype::Link, urls::FOLDER)],
                    ..scalar(Datatype::Array, "")
                },
            },
            text(urls::NAME, name),
            PropValue {
                property: urls::PARENT.into(),
                value: scalar(Datatype::Link, parent),
            },
        ]
    }

    async fn open(dir: &std::path::Path) -> AtomicStore {
        AtomicStore::open(dir.to_string_lossy().into_owned(), None, None, None)
            .await
            .unwrap()
    }

    /// What an app gets that opened its store with `open_db`.
    #[tokio::test]
    async fn the_default_handle_is_the_default_store_with_its_agent_and_session() {
        let drive = shared_drive().await.to_string();
        let handle = AtomicStore::default_store().unwrap();
        let global = AtomicStore::global().unwrap();
        assert!(handle.on_default_store());
        assert!(std::sync::Arc::ptr_eq(&handle.db, &global.db));
        assert!(std::sync::Arc::ptr_eq(&handle.sync, &global.sync));
        assert_eq!(handle.agent_subject(), global.agent_subject());

        let folder = handle
            .create_resource_of_class(drive, urls::FOLDER.into(), "Default handle".into())
            .await
            .unwrap();
        let text = handle
            .read_resource_text(folder.clone(), 4000)
            .await
            .unwrap();
        assert!(text.starts_with("Default handle\n"), "{text}");
        assert_eq!(
            text,
            crate::api::context::read_resource_text(folder, 4000)
                .await
                .unwrap()
        );

        // A drive set on this handle stays with it.
        handle.set_drive("did:ad:elsewhere".into());
        assert_ne!(global.drive().as_deref(), Some("did:ad:elsewhere"));
    }

    /// Signed over what the app says, checked over what the store holds.
    #[tokio::test]
    async fn a_calendar_feed_opens_with_the_signature_of_the_handle() {
        use atomic_lib::calendar_feed::*;
        let dir = temp_dir("feed");
        let a = open(&dir).await;
        let me = a.setup("Alice".into()).await.unwrap();
        let class = "https://example.com/classes/Task";
        let mapping = r#"{"start":"https://example.com/start","defaultMinutes":60}"#;
        let token = "t".repeat(43);
        let link = |s: &str| scalar(Datatype::Link, s);
        let links = |property: &str, to: &[&str]| PropValue {
            property: property.into(),
            value: AtomicValue {
                items: to.iter().map(|s| link(s)).collect(),
                ..scalar(Datatype::Array, "")
            },
        };
        let feed = a
            .create_resource_with_values(vec![
                links(urls::IS_A, &[CALENDAR_FEED]),
                text(urls::NAME, "Mine"),
                PropValue { property: urls::PARENT.into(), value: link(&me.drive) },
                text(FEED_TOKEN, &token),
                links(FEED_SOURCES, &[&me.drive]),
                links(FEED_PRIVATE_SOURCES, &[]),
                links(FEED_CLASSES, &[class]),
                PropValue {
                    property: CALENDAR_MAPPING.into(),
                    value: scalar(Datatype::Json, mapping),
                },
            ])
            .await
            .unwrap();
        let signature = a
            .sign_calendar_feed(
                feed.clone(),
                CalendarFeedSettings {
                    token: token.clone(),
                    sources: vec![me.drive.clone()],
                    private_sources: vec![],
                    classes: vec![class.into()],
                    mapping: mapping.into(),
                },
            )
            .await
            .unwrap();
        // A server serves it, with an agent of its own.
        let server = atomic_lib::agents::Agent::new(Some("Server")).unwrap();
        let changes = vec![text(FEED_SIGNATURE, &signature)];
        assert!(render(&a.db, &feed, &token, 0).await.is_none());
        a.save_resource_changes(feed.clone(), changes, vec![]).await.unwrap();
        a.db.set_default_agent(server);
        assert!(render(&a.db, &feed, &token, 0).await.is_some());
    }

    #[tokio::test]
    async fn two_handles_on_different_files_have_their_own_agent_and_drive() {
        let (dir_a, dir_b) = (temp_dir("a"), temp_dir("b"));
        let (a, b) = (open(&dir_a).await, open(&dir_b).await);
        assert!(!a.shares_store_with(&b));
        let sa = a.setup("Alice".into()).await.unwrap();
        let sb = b.setup("Bob".into()).await.unwrap();
        assert_ne!(sa.agent_subject, sb.agent_subject);
        assert_ne!(sa.drive, sb.drive);
        assert_eq!(a.agent_subject(), Some(sa.agent_subject.clone()));
        assert_eq!(b.drive(), Some(sb.drive.clone()));

        let in_a = a
            .create_resource_with_values(folder("Alice's", &sa.drive))
            .await
            .unwrap();
        let in_b = b
            .create_resource_with_values(folder("Bob's", &sb.drive))
            .await
            .unwrap();
        assert_eq!(a.get_resource_data(in_a.clone()).await.unwrap().subject, in_a);
        assert_eq!(
            a.get_resource_data(in_b.clone()).await.unwrap_err().kind,
            ErrorKind::NotFound
        );
        assert_eq!(a.get_child_subjects(sa.drive.clone(), 10).await.unwrap(), vec![in_a]);
        assert_eq!(b.get_child_subjects(sb.drive.clone(), 10).await.unwrap(), vec![in_b]);

        // Reopening with the secret signs as the same agent.
        let again = AtomicStore::open(
            dir_a.to_string_lossy().into_owned(),
            Some(sa.agent_secret.clone()),
            Some(sa.drive.clone()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(again.agent_subject(), Some(sa.agent_subject));
        assert!(again.shares_store_with(&a));
        std::fs::remove_dir_all(dir_a).ok();
        std::fs::remove_dir_all(dir_b).ok();
    }

    #[tokio::test]
    async fn two_handles_on_one_path_share_the_store_not_the_agent() {
        let dir = temp_dir("same");
        let (a, b) = (open(&dir).await, open(&dir).await);
        assert!(a.shares_store_with(&b), "the file is opened once");
        let sa = a.setup("Alice".into()).await.unwrap();
        assert_eq!(b.agent_subject(), None, "b has no agent of its own yet");
        assert_eq!(b.private_drive_subject(), None);
        let sb = b.setup("Bob".into()).await.unwrap();
        assert_eq!(a.agent_subject(), Some(sa.agent_subject.clone()));
        assert_ne!(sa.agent_subject, sb.agent_subject);
        assert_ne!(a.drive(), b.drive());
        assert_eq!(a.private_drive_subject().as_ref(), Some(&sa.drive));
        assert_eq!(b.private_drive_subject().as_ref(), Some(&sb.drive));

        // One store: a's write is b's read, signed by a.
        let subject = a
            .create_resource_with_values(folder("Shared", &sa.drive))
            .await
            .unwrap();
        let seen = b.get_resource_data(subject.clone()).await.unwrap();
        assert_eq!(prop(&seen, urls::NAME), Some(&scalar(Datatype::String, "Shared")));
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn a_handle_on_the_default_path_shares_the_default_store() {
        shared_drive().await;
        let dir = super::super::simple::state::store_dir().unwrap();
        let handle = open(&dir).await;
        let default = AtomicStore::global().unwrap();
        assert!(handle.shares_store_with(&default));
        assert!(handle.on_default_store());
        let other = open(&temp_dir("not-default")).await;
        assert!(!other.on_default_store());
    }
    fn link_prop(property: &str, subject: &str) -> PropValue {
        PropValue {
            property: property.into(),
            value: scalar(Datatype::Link, subject),
        }
    }

    /// The embedded editor of an app that opened its own handle (not
    /// `open_db`) reads that handle's store and signs as its agent.
    #[tokio::test]
    async fn the_embed_reads_and_signs_through_its_own_handle() {
        let dir = temp_dir("embed");
        let h = open(&dir).await;
        let setup = h.setup("Writer".into()).await.unwrap();
        let doc = h
            .create_resource_with_values(folder("Team notes", &setup.drive))
            .await
            .unwrap();

        let agent: serde_json::Value =
            serde_json::from_str(&h.embed_call("agent".into(), "[]".into()).await.unwrap())
                .unwrap();
        assert_eq!(agent, serde_json::json!(setup.agent_subject));

        let rows: serde_json::Value = serde_json::from_str(
            &h.embed_call(
                "getResourcesWithSnapshots".into(),
                serde_json::json!([[doc]]).to_string(),
            )
            .await
            .unwrap(),
        )
        .unwrap();
        assert!(rows[0]["jsonAd"]
            .as_str()
            .unwrap()
            .contains("Team notes"));
        assert!(!rows[0]["snapshot"].as_str().unwrap().is_empty());
    }

    /// The page with the AI tools needs a default ontology in the drive, also
    /// in one this library made.
    #[tokio::test]
    async fn a_drive_gets_its_default_ontology_on_a_handle_and_the_default_store() {
        let _guard = crate::api::simple::tests::PRIVATE_DRIVE.lock().await;
        let shared = shared_drive().await.to_string();
        let own = open(&temp_dir("ontology")).await;
        let home = own.setup("Builder".into()).await.unwrap().drive;
        let house = own.new_drive("House".into()).await.unwrap();
        let default = AtomicStore::default_store().unwrap();
        for (store, drive) in [(&own, home), (&own, house), (&default, shared)] {
            let args = serde_json::json!([drive]).to_string();
            let method = "ensureDefaultOntology".to_string();
            let answer = if store.on_default_store() {
                crate::api::embed::embed_call(method, args).await
            } else {
                store.embed_call(method, args).await
            };
            let ontology: String = serde_json::from_str(&answer.unwrap()).unwrap();
            let read = store.db.get_resource(&drive.as_str().into()).await.unwrap();
            assert_eq!(
                read.get(urls::DEFAULT_ONTOLOGY).unwrap().to_string(),
                ontology
            );
            let made = store.db.get_resource(&ontology.as_str().into()).await.unwrap();
            assert!(made.has_class(urls::ONTOLOGY));
        }
    }

    /// A document made from a template keeps its text when the app then
    /// sets its own properties on it (for example a kind and an author).
    #[tokio::test]
    async fn a_template_document_keeps_its_text_through_a_property_save() {
        let dir = temp_dir("template-doc");
        let h = open(&dir).await;
        let setup = h.setup("Writer".into()).await.unwrap();
        let doc = h
            .create_document(
                setup.drive.clone(),
                "Proposal".into(),
                "# Proposal\n\n## Considering that\n\n- there are too few benches".into(),
            )
            .await
            .unwrap();
        let text = |r: &atomic_lib::Resource| {
            r.build_state_doc()
                .unwrap()
                .extract_document_plain_text()
        };
        let r = h.db.get_resource(&doc.as_str().into()).await.unwrap();
        assert!(text(&r).contains("Considering that"), "{}", text(&r));

        h.save_resource_changes(
            doc.clone(),
            vec![PropValue {
                property: "https://example.com/properties/kind".into(),
                value: scalar(Datatype::String, "proposal"),
            }],
            vec![],
        )
        .await
        .unwrap();
        let r = h.db.get_resource(&doc.as_str().into()).await.unwrap();
        assert!(text(&r).contains("Considering that"), "{}", text(&r));

        // What the embedded editor reads: the snapshot carries the body.
        let rows: serde_json::Value = serde_json::from_str(
            &h.embed_call(
                "getResourcesWithSnapshots".into(),
                serde_json::json!([[doc]]).to_string(),
            )
            .await
            .unwrap(),
        )
        .unwrap();
        let snapshot = rows[0]["snapshot"].as_str().unwrap();
        assert!(snapshot.len() > 200, "{snapshot}");
        if let Ok(out) = std::env::var("DUMP_SNAPSHOT") {
            std::fs::write(out, rows.to_string()).unwrap();
        }
    }

    #[tokio::test]
    async fn list_edits_undo_and_redo_one_step_at_a_time() {
        let dir = temp_dir("lists");
        let h = open(&dir).await;
        let setup = h.setup("Drawer".into()).await.unwrap();
        let strokes = "https://atomicdata.dev/ontology/canvas/property/strokeData";
        let mut values = folder("Canvas", &setup.drive);
        values.push(PropValue {
            property: strokes.into(),
            value: scalar(Datatype::Json, "[]"),
        });
        let canvas = h.create_resource_with_values(values).await.unwrap();
        let read = || async {
            let data = h.get_resource_data(canvas.clone()).await.unwrap();
            let text = data
                .props
                .iter()
                .find(|p| p.property == strokes)
                .map(|p| p.value.text.clone())
                .unwrap_or_default();
            // Numbers come back as floats (Loro keeps JSON numbers as f64).
            serde_json::from_str::<Vec<f64>>(&text)
                .unwrap_or_default()
                .into_iter()
                .map(|n| n as i64)
                .collect::<Vec<_>>()
        };
        let edit = |replace: Vec<ListReplace>, delete: Vec<u32>, push: Vec<&str>| {
            h.edit_list(
                canvas.clone(),
                strokes.into(),
                replace,
                delete,
                push.into_iter().map(String::from).collect(),
            )
        };

        edit(vec![], vec![], vec!["1", "2"]).await.unwrap();
        edit(vec![], vec![], vec!["3"]).await.unwrap();
        edit(
            vec![ListReplace {
                index: 0,
                item: "7".into(),
            }],
            vec![1],
            vec![],
        )
        .await
        .unwrap();
        assert_eq!(read().await, vec![7, 3]);

        assert!(h.undo(canvas.clone()).await.unwrap());
        assert_eq!(read().await, vec![1, 2, 3], "one undo per edit");
        assert!(h.undo(canvas.clone()).await.unwrap());
        assert_eq!(read().await, vec![1, 2]);
        assert!(h.redo(canvas.clone()).await.unwrap());
        assert_eq!(read().await, vec![1, 2, 3]);
        assert!(h.undo(canvas.clone()).await.unwrap());
        assert!(h.undo(canvas.clone()).await.unwrap());
        assert_eq!(read().await, Vec::<i64>::new());
        assert!(
            !h.undo(canvas.clone()).await.unwrap(),
            "nothing left to undo"
        );
    }

    #[tokio::test]
    async fn search_matches_by_ancestry_filters_by_class_and_names_the_class() {
        let dir = temp_dir("search");
        let h = open(&dir).await;
        let setup = h.setup("Searcher".into()).await.unwrap();
        let drive = setup.drive.clone();
        let task = "https://example.com/classes/Task";
        let shelf = h
            .create_resource_with_values(folder("Zebra shelf", &drive))
            .await
            .unwrap();
        let note = h
            .create_resource_with_values(vec![
                PropValue {
                    property: urls::IS_A.into(),
                    value: AtomicValue {
                        items: vec![scalar(Datatype::Link, task)],
                        ..scalar(Datatype::Array, "")
                    },
                },
                text(urls::NAME, "Zebra note"),
                text(urls::DESCRIPTION, "stripes"),
                link_prop(urls::PARENT, &shelf),
                // Custom properties are stored and read back, not indexed.
                PropValue {
                    property: "https://example.com/properties/tags".into(),
                    value: scalar(Datatype::Json, "[\"urgent\",\"home office\"]"),
                },
                text("https://example.com/properties/memo", "quokkaonly"),
            ])
            .await
            .unwrap();
        let other_drive = h.new_drive("Elsewhere".into()).await.unwrap();
        let elsewhere = h
            .create_resource_with_values(folder("Zebra elsewhere", &other_drive))
            .await
            .unwrap();

        let subjects = |hits: &[SearchHit]| hits.iter().map(|x| x.subject.clone()).collect::<Vec<_>>();
        let search = |drive: Option<&str>, is_a: Option<&str>| {
            h.search_resources("zebra".into(), drive.map(Into::into), 20, is_a.map(Into::into))
        };

        // A drive scope matches every descendant, not only direct children.
        let in_drive = search(Some(&drive), None).await.unwrap();
        assert!(subjects(&in_drive).contains(&shelf), "{in_drive:?}");
        assert!(subjects(&in_drive).contains(&note), "{in_drive:?}");
        assert!(!subjects(&in_drive).contains(&elsewhere), "{in_drive:?}");
        let hit = in_drive.iter().find(|x| x.subject == note).unwrap();
        assert_eq!(hit.title, "Zebra note");
        assert_eq!(hit.drive, drive, "a hit names its drive, not its parent");
        // The class name is the class's `name`, the class URL when it has none.
        assert_eq!(hit.class_name, task);
        let shelf_hit = in_drive.iter().find(|x| x.subject == shelf).unwrap();
        assert!(!shelf_hit.class_name.is_empty() && shelf_hit.class_name != urls::FOLDER);

        // Any ancestor scopes, and so does the resource itself.
        let in_shelf = search(Some(&shelf), None).await.unwrap();
        assert!(subjects(&in_shelf).contains(&note) && subjects(&in_shelf).contains(&shelf));

        // Without a scope every drive is searched.
        let everywhere = search(None, None).await.unwrap();
        assert!(subjects(&everywhere).contains(&elsewhere) && subjects(&everywhere).contains(&note));
        assert!(!search(Some(&other_drive), None).await.unwrap().iter().any(|x| x.subject == note));

        // The class filter keeps only that class (a URL).
        let tasks = search(Some(&drive), Some(task)).await.unwrap();
        assert_eq!(subjects(&tasks), vec![note.clone()]);
        let folders = search(Some(&drive), Some(urls::FOLDER)).await.unwrap();
        assert_eq!(subjects(&folders), vec![shelf.clone()]);

        // A custom property is not in the index; the description is.
        assert!(h
            .search_resources("quokkaonly".into(), None, 20, None)
            .await
            .unwrap()
            .is_empty());
        let by_description = h.search_resources("stripes".into(), None, 20, None).await.unwrap();
        assert_eq!(subjects(&by_description), vec![note.clone()]);

        // JSON (a list of strings) is stored as JSON and read back as JSON text.
        let data = h.get_resource_data(note).await.unwrap();
        let tags = prop(&data, "https://example.com/properties/tags").unwrap();
        assert_eq!(tags.datatype, Datatype::Json);
        let decoded: Vec<String> = serde_json::from_str(&tags.text).unwrap();
        assert_eq!(decoded, vec!["urgent", "home office"]);
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn loading_the_secret_on_a_fresh_device_works_in_the_secrets_drive() {
        let (dir_a, dir_b) = (temp_dir("secret-a"), temp_dir("secret-b"));
        let a = open(&dir_a).await;
        let made = a.setup("Alice".into()).await.unwrap();

        // What `AtomicFlutter.open(agentSecret:)` does without a `drive:`.
        let b = AtomicStore::open(
            dir_b.to_string_lossy().into_owned(),
            Some(made.agent_secret.clone()),
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(b.drive(), None, "a fresh device has no drive of its own");
        let loaded = b.load_agent(made.agent_secret).await.unwrap();
        assert_eq!(loaded.agent_subject, made.agent_subject);
        assert!(loaded.needs_sync, "the drive is not on this device yet");
        assert_eq!(b.drive(), Some(made.drive));
        std::fs::remove_dir_all(dir_a).ok();
        std::fs::remove_dir_all(dir_b).ok();
    }

    /// The web app hands out a secret without a drive in it. The app then
    /// showed the previous agent's drive, or none, as if the account was empty.
    #[tokio::test]
    async fn a_secret_without_a_drive_opens_the_private_drive() {
        let (dir_a, dir_b) = (temp_dir("bare-a"), temp_dir("bare-b"));
        let (a, b) = (open(&dir_a).await, open(&dir_b).await);
        let alice = a.setup("Alice".into()).await.unwrap();
        let mut agent = atomic_lib::agents::Agent::from_secret(&alice.agent_secret).unwrap();
        agent.initial_drive = None;
        let secret = agent.build_secret().unwrap();

        // A fresh device.
        let loaded = b.load_agent(secret.clone()).await.unwrap();
        assert!(loaded.needs_sync);
        assert_eq!(b.drive(), Some(alice.drive.clone()));

        // Someone else was signed in, and their work comes along.
        let bob = b.setup("Bob".into()).await.unwrap();
        let shared = b.new_drive("Shared".into()).await.unwrap();
        assert_eq!(b.drive(), Some(shared.clone()));
        let signed = b.sign_in(secret.clone()).await.unwrap();
        assert_eq!(signed.brought_along, vec![shared.clone()]);
        assert!(signed.needs_sync, "nothing of Alice is here yet");
        assert_eq!(b.drive(), Some(alice.drive.clone()));
        assert!(!b.db.has_resource_locally(&alice.drive), "and nothing is made up");
        // It counts as missing, so it is asked for.
        let wanted = super::super::simple::sync::drives_to_fetch(&b.db, &bob.drive).await.unwrap();
        assert_eq!(wanted, vec![alice.drive.clone()]);

        // An app start keeps the drive that was open.
        b.switch_drive(shared.clone()).unwrap();
        let loaded = b.load_agent(secret.clone()).await.unwrap();
        assert!(!loaded.needs_sync);
        assert_eq!(b.drive(), Some(shared));

        // The device that has the private drive needs nothing.
        a.new_drive("Other".into()).await.unwrap();
        let signed = a.sign_in(secret).await.unwrap();
        assert!(!signed.needs_sync);
        assert_eq!(a.drive(), Some(alice.drive));
        std::fs::remove_dir_all(dir_a).ok();
        std::fs::remove_dir_all(dir_b).ok();
    }

    #[tokio::test]
    async fn signing_in_as_someone_else_brings_the_old_agents_drives_along() {
        let (dir_a, dir_b) = (temp_dir("bring-a"), temp_dir("bring-b"));
        let (a, b) = (open(&dir_a).await, open(&dir_b).await);
        let alice = a.setup("Alice".into()).await.unwrap();
        let bob = b.setup("Bob".into()).await.unwrap();
        let shared = a.new_drive("Shared".into()).await.unwrap();

        let signed = a.sign_in(bob.agent_secret.clone()).await.unwrap();
        assert_eq!(signed.agent_subject, bob.agent_subject);
        assert_eq!(signed.brought_along, vec![shared.clone()]);
        let previous = atomic_lib::agents::Agent::from_secret(
            &signed.previous_secret.expect("the old secret comes back"),
        )
        .unwrap();
        assert_eq!(previous.subject.to_string(), alice.agent_subject);
        assert!(a
            .db
            .list_drives()
            .await
            .unwrap()
            .iter()
            .any(|d| d.subject == shared));

        // Again as the same agent: a plain sign-in.
        let again = a.sign_in(bob.agent_secret).await.unwrap();
        assert!(again.brought_along.is_empty());
        assert_eq!(again.previous_secret, None);
        std::fs::remove_dir_all(dir_a).ok();
        std::fs::remove_dir_all(dir_b).ok();
    }

    #[tokio::test]
    async fn signing_in_with_nothing_to_bring_still_returns_the_old_secret() {
        let (dir_a, dir_b) = (temp_dir("nobring-a"), temp_dir("nobring-b"));
        let (a, b) = (open(&dir_a).await, open(&dir_b).await);
        a.setup("Alice".into()).await.unwrap();
        let bob = b.setup("Bob".into()).await.unwrap();
        let signed = a.sign_in(bob.agent_secret).await.unwrap();
        assert!(signed.brought_along.is_empty());
        assert!(signed.previous_secret.is_some());
        std::fs::remove_dir_all(dir_a).ok();
        std::fs::remove_dir_all(dir_b).ok();
    }
}
