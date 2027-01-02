//! Single integration-test binary. Each module is one test suite; a single
//! binary means the server is linked once instead of once per file, keeping
//! `target/` and link times manageable.
//!
//! Run one suite with: cargo test -p atomic-server --test it <module_name>

// These tests talk to a server they started on localhost.
#![allow(clippy::disallowed_methods)]

mod common;

mod agent_log;
mod blob_gc;
mod blob_sync;
mod chunked_file_sync;
mod commit_pacing;
mod conversations;
mod drive_audiences;
mod drive_presence;
mod drive_presence_shared;
mod export_csv;
mod file_search_repro;
mod folder_backup;
mod history_attribution;
mod iroh_pairing;
mod loro_ephemeral_sync;
mod multi_client_sync;
mod push_wake;
mod put_blob;
mod rate_limit;
mod replicate;
mod server_cli;
mod shared_with_me;
mod sync;
mod ws_auth_gate;
mod ws_commit;
mod ws_commit_isolation;
mod ws_destroy;
mod ws_drive_membership;
mod ws_drive_schema;
mod ws_errors;
mod ws_fragmented;
mod ws_get;
mod ws_get_unauthorized_latency;
mod ws_paced_pull;
mod ws_parent_fanout;
mod ws_partial_drive;
mod ws_rights_revocation;
mod ws_unsub;
