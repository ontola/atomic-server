//! The one segment upload that is not known to have finished.
//!
//! A segment's number says which bytes it holds, and sealing the same changes
//! again gives other bytes. So the sealed bytes are stored before the first
//! request that names them. After a stop or a lost answer the next pass sends
//! exactly those, and the service can tell whether it has them.

use crate::db::trees::Tree;
use crate::db::Db;
use crate::errors::AtomicResult;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
pub(super) struct Outbox {
    pub epoch: u32,
    /// Names the lane and the segment.
    pub object_key: String,
    #[serde(with = "base64_bytes")]
    pub sealed: Vec<u8>,
}

fn row(pseudonym: &str) -> Vec<u8> {
    format!("shared_vault_outbox:{pseudonym}").into_bytes()
}

impl Outbox {
    /// One that cannot be read counts as none: its changes are not recorded
    /// as stored, so the next export has them.
    pub fn read(db: &Db, pseudonym: &str) -> AtomicResult<Option<Self>> {
        let bytes = db.kv.get(Tree::PluginMeta, &row(pseudonym))?;
        Ok(bytes.and_then(|bytes| serde_json::from_slice(&bytes).ok()))
    }

    /// On disk when this returns, with the lane state the export parked.
    pub fn write(&self, db: &Db, pseudonym: &str) -> AtomicResult<()> {
        let bytes = serde_json::to_vec(self)?;
        db.kv.insert(Tree::PluginMeta, &row(pseudonym), &bytes)?;
        db.flush()
    }

    pub fn clear(db: &Db, pseudonym: &str) -> AtomicResult<()> {
        db.kv.remove(Tree::PluginMeta, &row(pseudonym))?;
        Ok(())
    }
}

pub(super) mod base64_bytes {
    use crate::agents::{decode_base64, encode_base64};
    use serde::{de::Error, Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&encode_base64(bytes))
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        decode_base64(&String::deserialize(d)?).map_err(Error::custom)
    }
}
