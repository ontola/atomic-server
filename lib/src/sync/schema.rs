//! The schema a drive needs, sent proactively once per drive per connection.
//!
//! Hashed Properties need no authorization: the ID proves the hash inputs,
//! so whoever knows the ID may know them. The block is therefore the same
//! for every recipient ([`Db::drive_schema`]), built from the per-drive set
//! of used IDs the store keeps up to date, and admitted on its hashes alone.
//! The data protocol, including its equal-hash fast path, is unchanged.
use super::protocol::{self, DriveSchema};
use crate::{identifiers, Db};
use std::collections::HashSet;

/// The `DRIVE_SCHEMA` frames for `drive`: none when it uses no hashed
/// Property, several when the block exceeds one frame.
pub async fn drive_schema_frames(store: &Db, drive: &str) -> Vec<Vec<u8>> {
    match store.drive_schema(drive).await {
        Ok(properties) => DriveSchema::encode_frames(drive, &properties),
        Err(err) => {
            tracing::warn!("Could not build the schema of {drive}: {err}");
            Vec::new()
        }
    }
}

/// Verify and cache a received `DRIVE_SCHEMA` payload (after the tag).
/// Identities whose hash does not match are skipped. Never fails: the block
/// only fills a cache, so a malformed or newer block is logged and the
/// connection goes on. Returns how many new identities were cached.
pub fn receive(store: &Db, payload: &[u8]) -> usize {
    let Some(schema) = DriveSchema::decode(payload) else {
        tracing::warn!("Ignored a malformed drive schema");
        return 0;
    };
    store
        .cache_property_schema(&schema.properties)
        .unwrap_or_else(|err| {
            tracing::warn!("Could not cache a drive schema: {err}");
            0
        })
}

/// The drives whose schema this connection has sent.
#[derive(Default)]
pub struct SchemaSent(HashSet<String>);

impl SchemaSent {
    /// The frames to send for `drive` when the peer listed `drive-schema` in
    /// `caps` and this connection has not sent them yet.
    pub async fn offer(&mut self, store: &Db, drive: &str, caps: &[String]) -> Vec<Vec<u8>> {
        if !caps.iter().any(|c| c == protocol::CAP_DRIVE_SCHEMA)
            || !self.0.insert(identifiers::canonicalize_scheme(drive))
        {
            return Vec::new();
        }
        drive_schema_frames(store, drive).await
    }
}

#[cfg(test)]
mod tests;
