#![doc = include_str!("../README.md")]

/// The version of this library, for an app to show in its About / device views.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

pub mod agents;
/// **Internal:** aggregation helpers; outside the application API contract.
pub mod aggregate;
pub mod app_rights;
pub mod atoms;
pub mod authentication;
/// Calendars other apps subscribe to, made from resources with a date.
#[cfg(all(feature = "db", not(target_arch = "wasm32")))]
pub mod calendar_feed;
/// **Internal:** chat log models; outside the application API contract.
pub mod chat_log;
/// **Internal:** schema constraints; outside the application API contract.
pub mod class_constraints;
#[cfg(feature = "db")]
/// **Internal:** schema extension helpers; outside the application API contract.
pub mod class_extender;
pub mod client;
/// **Internal:** collection helpers; outside the application API contract.
pub mod collections;
pub mod commit;
#[cfg(feature = "config")]
/// **Internal:** filesystem configuration; outside the application API contract.
pub mod config;
#[cfg(feature = "db")]
/// **Internal:** conversation models; outside the application API contract.
pub mod conversation;
pub mod datatype;
#[cfg(feature = "db")]
/// **Internal:** database implementation and storage helpers; outside the application API contract.
pub mod db;
/// Device-local agent secret storage (IndexedDB + WebCrypto), main thread.
#[cfg(all(feature = "wasm", target_arch = "wasm32"))]
pub mod device_key;
#[cfg(feature = "discovery")]
pub mod discovery;
#[doc(hidden)]
/// **Internal:** document rendering; outside the application API contract.
pub mod document_markdown;
#[doc(hidden)]
/// **Internal:** document rendering; outside the application API contract.
pub mod document_text;
#[cfg(feature = "db")]
/// **Internal:** application endpoints; outside the application API contract.
pub mod endpoints;
#[cfg(feature = "db")]
pub mod envelopes;
pub mod errors;
#[cfg(feature = "db")]
/// **Internal:** CSV export of a Table; outside the application API contract.
pub mod export;
/// **Internal:** formula evaluation; outside the application API contract.
pub mod expression;
pub mod genesis;
pub mod hierarchy;
pub mod history;
#[cfg(feature = "db")]
mod home_seed;
/// Host logic for app shells around a local store (`host/mod.rs`).
#[cfg(all(feature = "db", not(target_arch = "wasm32")))]
pub mod host;
pub mod identifiers;
/// **Internal:** identity import helpers; outside the application API contract.
pub mod import_identity;
pub mod invite_token;
pub mod loro;
/// **Internal:** mapping helpers; outside the application API contract.
pub mod mapping;
/// **Internal:** instrumentation; outside the application API contract.
pub mod metrics;
/// The server notifier: follows, Inbox delivery, batching (`notify.rs`).
#[cfg(all(feature = "db", not(target_arch = "wasm32")))]
pub mod notify;
pub mod ontology_bundle;
/// **Internal:** parsing helpers; outside the application API contract.
pub mod parse;
#[cfg(feature = "db")]
/// **Internal:** plugin models and helpers; outside the application API contract.
pub mod plugins;
/// **Internal:** website helpers; outside the application API contract.
pub mod website;

/// **Internal:** lens implementation; outside the application API contract.
pub mod lens;
/// **Internal:** built-in data population; outside the application API contract.
pub mod populate;
/// **Internal:** property identity helpers; outside the application API contract.
pub mod property_identity;
pub mod resources;
/// The node runtime boundary (`AtomicNode`). Wraps `Db`, so it needs `db`.
#[cfg(feature = "db")]
pub mod runtime;
/// **Internal:** schema implementation; outside the application API contract.
pub mod schema;
#[cfg(feature = "db")]
pub mod search;
/// **Internal:** interchange helpers; outside the application API contract.
pub mod serialize;
#[cfg(feature = "shell")]
pub mod shell;

/// The unit tests count what a script holds, as a server does.
#[cfg(all(test, feature = "shell"))]
#[global_allocator]
static ALLOCATOR: shell::Counted<std::alloc::System> = shell::Counted(std::alloc::System);
/// **Internal:** slot identity helpers; outside the application API contract.
pub mod slot;
#[cfg(all(test, feature = "db"))]
mod slot_tests;
/// **Internal:** the slots the app makes by itself; outside the application API contract.
pub mod standard_slots;
pub mod store;
pub mod storelike;
pub mod subject;
/// Only the persisting write paths need it, and those are all behind `db`.
#[cfg(feature = "db")]
pub(crate) mod subject_lock;
pub mod sync;
/// **Internal:** test support; outside the application API contract.
pub mod test_utils;
#[cfg(feature = "db")]
/// **Internal:** trash implementation; outside the application API contract.
pub mod trash;
pub mod urls;
/// **Internal:** implementation utilities; outside the application API contract.
pub mod utils;
/// **Internal:** schema validation helpers; outside the application API contract.
pub mod validate;
pub mod values;
/// **Internal:** vault and recovery helpers; outside the application API contract.
pub mod vault;
pub mod verbs;

pub use atoms::Atom;
pub use commit::Commit;
#[cfg(feature = "db")]
pub use db::{
    AgentLoadResult, Db, DbEvent, DriveInfo, DriveUsage, ReplicationTarget, ResourceUsage,
};
pub use errors::AtomicError;
pub use errors::AtomicErrorType;
pub use identifiers::{
    agent_subject, blob_subject, canonicalize_scheme, commit_subject, emit_subject_for_caps,
    node_subject, resource_subject, scheme_alias, ATOMIC_AGENT_PREFIX, ATOMIC_BLOB_PREFIX,
    ATOMIC_COMMIT_PREFIX, ATOMIC_NODE_PREFIX, ATOMIC_PREFIX, CAP_CANONICAL_SCHEME,
    DID_AD_AGENT_PREFIX, DID_AD_BLOB_PREFIX, DID_AD_COMMIT_PREFIX, DID_AD_NODE_PREFIX,
    DID_AD_PREFIX,
};
/// The version of Iroh that the sync uses, for an app that hands over its own
/// endpoint ([`sync::peer::start_with_endpoint`]).
#[cfg(feature = "iroh")]
pub use iroh;
pub use resources::Resource;
pub use store::Store;
pub use storelike::Storelike;
pub use subject::{DidKind, Subject};
pub use values::Value;
