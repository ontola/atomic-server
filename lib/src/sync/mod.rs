//! Sync protocol — transport-agnostic drive synchronization.
//!
//! Contains the v2 binary frame protocol and the sync engine.
//! Used by WebSocket (server), Iroh QUIC (native peers), and WASM clients.

// `policy` and `protocol` are std-only; the rest needs the `db`
// feature. The module itself stays ungated so `Storelike::sync_policy`
// (always compiled) can reference `sync::policy` in a no-features build.
#[cfg(feature = "db")]
pub mod agent_logs;
/// An app's own traffic (messages, datagrams) to a peer of a drive.
#[cfg(all(feature = "iroh", feature = "db"))]
pub mod app_stream;
#[cfg(all(feature = "iroh", feature = "db"))]
pub mod call;
#[cfg(feature = "iroh")]
pub mod dial_gate;
#[cfg(feature = "iroh")]
pub mod discover;
#[cfg(feature = "db")]
pub mod engine;
#[cfg(feature = "db")]
pub mod first_transfer;
/// Redeeming a signed invite token at the inviter's device, without a server.
#[cfg(all(feature = "iroh", feature = "db"))]
pub mod invite;
#[cfg(all(test, feature = "iroh", feature = "db"))]
mod iroh_e2e;
#[cfg(feature = "iroh")]
pub mod local_directory;
#[cfg(feature = "iroh")]
pub mod machine;
#[cfg(feature = "iroh")]
mod node_key;
/// The durable dirty-subject queue a device drains to a hub.
#[cfg(feature = "db")]
pub mod outbox;
#[cfg(all(test, feature = "db"))]
mod partial_read_tests;
#[cfg(feature = "iroh")]
pub mod peer;
pub mod policy;
pub mod protocol;
/// Pushing a whole drive to a remote server, as a client. Needs the WS client.
#[cfg(feature = "ws")]
pub mod replicate;
#[cfg(feature = "db")]
pub mod schema;
#[cfg(feature = "db")]
pub mod session;
#[cfg(all(test, feature = "iroh"))]
mod tests;
#[cfg(feature = "db")]
pub mod tombstones;
#[cfg(feature = "db")]
pub mod transport;
#[cfg(feature = "db")]
pub(crate) mod wanted_blobs;
/// Browser `WebSocket` transport (wasm32, no tungstenite).
#[cfg(all(feature = "db", feature = "wasm", target_arch = "wasm32"))]
pub mod web_socket_transport;
#[cfg(feature = "db")]
pub mod ws_apply;

#[cfg(feature = "db")]
pub mod browser_peer;
#[cfg(feature = "db")]
pub(crate) mod invite_grant;
#[cfg(feature = "db")]
mod peer_rounds;
/// Peer sync with web browsers, without a server carrying the data.
#[cfg(all(feature = "webrtc", not(target_arch = "wasm32")))]
pub mod webrtc;
#[cfg(feature = "db")]
pub mod webrtc_link;
