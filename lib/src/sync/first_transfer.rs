//! Which drives have only partly arrived. A drive that this device did not have
//! comes in chunks, and after the first one it looks like any drive that is
//! here. Kept in the store, so that a transfer that was cut off is finished
//! later, also after a restart.

use crate::{db::trees::Tree, errors::AtomicResult, Db, Storelike, Subject};
use std::collections::HashMap;

fn key(store: &Db, drive: &str) -> Vec<u8> {
    let drive = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
    format!("first_transfer:{drive}").into_bytes()
}

/// The first chunk of `drive` arrived, and more follow.
pub fn started(store: &Db, drive: &str) -> AtomicResult<()> {
    if is_unfinished(store, drive) {
        return Ok(());
    }
    store.kv.insert(Tree::PluginMeta, &key(store, drive), b"1")
}

/// An exchange about `drive` with `other` (a node id or server origin)
/// completed. `had_it`: the other side held the drive before this exchange. If
/// not, it only has the part that is here now, so it can't finish the transfer,
/// and being level with it later says nothing either.
pub fn completed(store: &Db, drive: &str, other: &str, had_it: bool) -> AtomicResult<()> {
    let key = key(store, drive);
    if !had_it {
        return given_to(store, &key, other);
    }
    if is_unfinished(store, drive) && !was_given_to(store, &key, other) {
        store.kv.remove(Tree::PluginMeta, &key)?;
    }
    Ok(())
}

/// Note on the marker `key`, if it is there, that what it marks was handed to
/// `other`. The marker is `1` and then one line for each of them.
pub(crate) fn given_to(store: &Db, key: &[u8], other: &str) -> AtomicResult<()> {
    let Some(marker) = store.kv.get(Tree::PluginMeta, key)? else {
        return Ok(());
    };
    if was_given_to(store, key, other) {
        return Ok(());
    }
    let marker = format!("{}\n{other}", String::from_utf8_lossy(&marker));
    store.kv.insert(Tree::PluginMeta, key, marker.as_bytes())
}

pub(crate) fn was_given_to(store: &Db, key: &[u8], other: &str) -> bool {
    let marker = store.kv.get(Tree::PluginMeta, key).ok().flatten();
    marker.is_some_and(|marker| {
        String::from_utf8_lossy(&marker)
            .lines()
            .any(|id| id == other)
    })
}

/// Whether the rest of `drive` still has to arrive.
pub fn is_unfinished(store: &Db, drive: &str) -> bool {
    matches!(
        store.kv.get(Tree::PluginMeta, &key(store, drive)),
        Ok(Some(_))
    )
}

/// Whether the sender of a SYNC_DIFF lacks `drive` itself: it asks for the
/// drive's own resource, sends none of it, and names nothing it has of it.
pub(crate) fn sender_lacks_drive(
    is_drive: impl Fn(&str) -> bool,
    pull: &[String],
    push: &[String],
    pull_from: &HashMap<String, HashMap<String, i32>>,
) -> bool {
    pull.iter().any(|s| is_drive(s))
        && !push.iter().any(|s| is_drive(s))
        && !pull_from
            .iter()
            .any(|(s, vv)| is_drive(s) && !vv.is_empty())
}
