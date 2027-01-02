/*!
Handlers are Actix-powered endpoints that handle requests.
See `routes.rs` for the routing logic.
Most of the logic for routing and handling resides in [atomic_lib::Storelike::get_resource_extended] and its Plugins.
However, some features reside in atomic-server.
*/

pub mod agent_log;
pub mod app_agent;
#[cfg(feature = "wasm-plugins")]
pub mod app_background;
#[cfg(all(test, feature = "wasm-plugins"))]
mod app_background_test;
#[cfg(feature = "wasm-plugins")]
pub mod app_document;
#[cfg(all(test, feature = "wasm-plugins"))]
mod app_document_test;
#[cfg(all(test, feature = "wasm-plugins"))]
pub(crate) mod app_endpoints_test;
#[cfg(feature = "wasm-plugins")]
pub mod app_errors;
#[cfg(feature = "wasm-plugins")]
pub mod app_write;
pub mod blob;
pub mod calendar_feed;
pub mod client_reports;
pub mod client_telemetry;
pub mod collection_frame;
pub mod commit;
pub mod download;
pub mod drive_usage;
pub mod export;
pub mod forget_peer;
pub mod form;
pub mod genesis;
pub mod get_resource;
pub mod history_attribution;
#[cfg(feature = "wasm-plugins")]
pub mod host_call;
#[cfg(all(test, feature = "wasm-plugins"))]
mod host_call_test;
#[cfg(feature = "image")]
pub mod image;
#[cfg(all(test, feature = "wasm-plugins"))]
mod plugin_approval_test;
#[cfg(feature = "wasm-plugins")]
pub mod plugin_connection;
#[cfg(feature = "wasm-plugins")]
pub mod plugin_external;
#[cfg(feature = "wasm-plugins")]
pub mod plugin_release;
#[cfg(all(test, feature = "wasm-plugins"))]
mod plugin_release_test;
#[cfg(feature = "wasm-plugins")]
pub mod plugin_run;
#[cfg(feature = "wasm-plugins")]
pub mod plugin_schedule;
pub mod plugin_secret;
#[cfg(feature = "wasm-plugins")]
pub mod plugin_trigger;
#[cfg(feature = "wasm-plugins")]
pub mod plugin_ui;
pub mod post_resource;
pub mod search;
pub mod shared_with_me;
pub mod single_page_app;
pub mod sync_feed;
pub mod task_activity;
pub mod upload;
#[cfg(feature = "vector-search")]
pub mod vector_search;
pub mod web_sockets;
pub mod ws_v2;

#[cfg(feature = "wasm-plugins")]
pub mod plugin_sync;

#[cfg(feature = "wasm-plugins")]
pub mod integration_action;

pub mod website;
