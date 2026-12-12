//! One independent Property inventory per drive and connection. The data
//! protocol (including its equal-hash fast path) needs no schema sections.
use super::{
    engine,
    protocol::{self, DriveSchema},
};
use crate::{agents::ForAgent, errors::AtomicResult, identifiers, Db};
use std::collections::HashSet;

#[derive(Default)]
pub struct SchemaExchange {
    sent: HashSet<String>,
    received: HashSet<String>,
}

impl SchemaExchange {
    /// Scope the inventory to rows this peer can see. Only the immutable
    /// identity of each referenced Property is public.
    pub async fn offer(
        &mut self,
        store: &Db,
        drive: &str,
        agent: &ForAgent,
        caps: &[String],
    ) -> Option<Vec<u8>> {
        if !caps.iter().any(|c| c == protocol::CAP_DRIVE_SCHEMA) {
            return None;
        }
        let drive = identifiers::canonicalize_scheme(drive);
        if self.sent.contains(&drive) {
            return None;
        }
        let rows = engine::drive_items_for(store, &drive, agent).await.ok()?;
        let properties = store
            .property_schema(rows.iter().map(|(id, _)| id.as_str()))
            .ok()?;
        self.sent.insert(drive.clone());
        if properties.is_empty() {
            return None;
        }
        let frame = DriveSchema { drive, properties }.encode();
        if frame.is_none() {
            tracing::warn!("Drive schema exceeds the frame budget");
        }
        frame
    }

    /// Drive-bound peer sessions accept only their own inventory. The cache
    /// is global by content ID and grants no access to the defining resource.
    pub fn receive(&mut self, store: &Db, payload: &[u8], bound: Option<&str>) -> AtomicResult<()> {
        let schema = DriveSchema::decode(payload).ok_or("Malformed drive schema")?;
        let drive = identifiers::canonicalize_scheme(&schema.drive);
        if bound.is_some_and(|id| identifiers::canonicalize_scheme(id) != drive) {
            return Err("Wrong schema drive".into());
        }
        if !self.received.contains(&drive) {
            store.cache_property_schema(&schema.properties)?;
            self.received.insert(drive);
        }
        Ok(())
    }
}
