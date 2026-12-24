//! Which drives have only partly arrived. A drive that this device did not have
//! comes in chunks, and after the first one it looks like any drive that is
//! here. Kept in the store, so that a transfer that was cut off is finished
//! later, also after a restart.

use crate::{db::trees::Tree, errors::AtomicResult, Db, Storelike, Subject};

fn key(store: &Db, drive: &str) -> Vec<u8> {
    let drive = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
    format!("first_transfer:{drive}").into_bytes()
}

/// The first chunk of `drive` arrived, and more follow.
pub fn started(store: &Db, drive: &str) -> AtomicResult<()> {
    store.kv.insert(Tree::PluginMeta, &key(store, drive), b"1")
}

/// An exchange about `drive` completed.
pub fn completed(store: &Db, drive: &str) -> AtomicResult<()> {
    if is_unfinished(store, drive) {
        store.kv.remove(Tree::PluginMeta, &key(store, drive))?;
    }
    Ok(())
}

/// Whether the rest of `drive` still has to arrive.
pub fn is_unfinished(store: &Db, drive: &str) -> bool {
    matches!(
        store.kv.get(Tree::PluginMeta, &key(store, drive)),
        Ok(Some(_))
    )
}
