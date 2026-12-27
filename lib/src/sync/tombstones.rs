//! Tombstones for resources destroyed locally. Used during Iroh/WS bulk sync so
//! peers delete instead of re-uploading or resurrecting deleted subjects.
//!
//! A tombstone is a one-byte marker on the `PluginMeta` tree, followed by the
//! time of the deletion when the subject is a slot. The *signed*
//! destroy commit, when there is one, is not stored here: it is the subject's
//! latest row in [`crate::envelopes`] (`Tree::Envelopes`), which
//! `apply_commit` writes for every signed commit. [`destroy_envelope`] reads
//! it from there so `SYNC_DIFF.removeCommits` can carry the same envelope the
//! live `COMMIT` path forwards.

use crate::db::trees::Tree;
use crate::Db;

const PREFIX: &[u8] = b"tombstone:";

fn tombstone_key(subject: &str) -> Vec<u8> {
    let pure = crate::Subject::from_raw(subject, None).pure_id();
    let mut key = Vec::with_capacity(PREFIX.len() + pure.len());
    key.extend_from_slice(PREFIX);
    key.extend_from_slice(pure.as_bytes());
    key
}

/// Remember that this subject was intentionally destroyed on this device.
///
/// A slot's id comes back when the slot is made again, so there the marker also
/// says when the deletion was: now, unless it says so already.
pub fn record_tombstone(store: &Db, subject: &str) {
    if is_slot(subject) {
        if marked_at(store, subject).is_none() {
            record_tombstone_at(store, subject, crate::utils::now());
        }
        return;
    }
    let key = tombstone_key(subject);
    let _ = store.kv.insert(Tree::PluginMeta, &key, &[1]);
}

/// [`record_tombstone`] for a deletion that was made at `at` (Unix ms), like a
/// signed destroy that arrives later. The newest deletion counts.
pub fn record_tombstone_at(store: &Db, subject: &str, at: i64) {
    if !is_slot(subject) {
        return record_tombstone(store, subject);
    }
    let at = marked_at(store, subject).map_or(at, |known| known.max(at));
    let mut value = vec![1];
    value.extend_from_slice(&at.to_be_bytes());
    let _ = store
        .kv
        .insert(Tree::PluginMeta, &tombstone_key(subject), &value);
}

fn is_slot(subject: &str) -> bool {
    crate::identifiers::is_slot_id(subject)
}

/// The time kept in a slot's marker.
fn marked_at(store: &Db, subject: &str) -> Option<i64> {
    let value = store
        .kv
        .get(Tree::PluginMeta, &tombstone_key(subject))
        .ok()??;
    Some(i64::from_be_bytes(value.get(1..9)?.try_into().ok()?))
}

/// Whether `update` (a snapshot or a whole history) is the copy of a subject
/// that was destroyed here, so it may not come back. Anything tombstoned is,
/// except a slot that was made again after the deletion.
pub fn refuses(store: &Db, subject: &str, update: &[u8]) -> bool {
    is_tombstoned(store, subject)
        && !(is_slot(subject) && outlives(store, subject, crate::slot::made_at_of(update)))
}

/// Whether a slot made at `made_at` is newer than its deletion here.
pub(crate) fn outlives(store: &Db, subject: &str, made_at: Option<i64>) -> bool {
    made_at.is_some_and(|made| destroyed_at(store, subject).is_none_or(|gone| made > gone))
}

/// The signed destroy commit JSON for this tombstone, if this node kept it:
/// the subject's latest envelope, when that envelope is a destroy. `None`
/// for an unsigned tombstone (cascade delete, cache eviction, a peer that
/// sent `remove[]` without an envelope) or a missing one.
pub fn destroy_envelope(store: &Db, subject: &str) -> Option<String> {
    if !is_tombstoned(store, subject) {
        return None;
    }
    crate::envelopes::latest_envelope(store, subject)
        .filter(|envelope| envelope.is_destroy())
        .map(|envelope| envelope.json)
}

/// `createdAt` of the signed destroy commit kept for this tombstone, if any
/// (see [`destroy_envelope`] for when there is none). For a slot also the time
/// of a deletion without one, such as that of the folder it was in.
pub fn destroyed_at(store: &Db, subject: &str) -> Option<i64> {
    if !is_tombstoned(store, subject) {
        return None;
    }
    let signed = crate::envelopes::latest_envelope(store, subject)
        .filter(|envelope| envelope.is_destroy())
        .map(|envelope| envelope.created_at);
    if is_slot(subject) {
        return signed.max(marked_at(store, subject));
    }
    signed
}

/// True if we previously destroyed this subject here (do not re-import from peers).
pub fn is_tombstoned(store: &Db, subject: &str) -> bool {
    let key = tombstone_key(subject);
    store
        .kv
        .get(Tree::PluginMeta, &key)
        .ok()
        .flatten()
        .is_some()
}

/// True if any subject starting with `prefix` was destroyed here.
pub(crate) fn any_with_prefix(store: &Db, prefix: &str) -> bool {
    let key = [PREFIX, prefix.as_bytes()].concat();
    store
        .kv
        .scan_prefix(Tree::PluginMeta, &key)
        .next()
        .is_some()
}

/// Clear a tombstone — the subject was legitimately re-created (F11,
/// planning/unified-sync.md). A tombstone only means "don't resurrect this
/// deleted subject"; once a genesis commit re-creates it, that invariant is
/// stale and must not keep suppressing it from future bulk-sync imports
/// (`is_tombstoned` gates `import_sync_push` and the `SYNC_VV` remove-list)
/// or the newly-recreated resource silently never reaches other replicas.
/// No-op if there was no tombstone to clear.
pub fn clear_tombstone(store: &Db, subject: &str) {
    let key = tombstone_key(subject);
    let _ = store.kv.remove(Tree::PluginMeta, &key);
}

#[cfg(test)]
mod key_normalization_tests {
    use super::*;

    /// `tombstone_key` normalizes via `Subject::pure_id()`, which strips query
    /// params/fragments. This matters in practice: `apply_destroy_unchecked`
    /// (ws_apply.rs) used to mis-key Loro snapshot lookups by the raw subject
    /// and miss `?drive=`-suffixed forms — the same class of bug would silently
    /// split one subject's tombstone into two never-consulted-together keys if
    /// `record_tombstone`/`is_tombstoned` didn't normalize consistently.
    #[tokio::test]
    async fn drive_suffixed_and_bare_subject_share_a_tombstone() {
        let db = Db::init_temp("tombstone_key_norm_query").await.unwrap();
        let bare = "https://example.test/some-resource";
        let drive_suffixed = "https://example.test/some-resource?drive=https://example.test/";

        record_tombstone(&db, bare);

        assert!(
            is_tombstoned(&db, drive_suffixed),
            "a `?drive=`-suffixed and bare form of the same subject must normalize to the same tombstone key"
        );
    }

    /// Companion: a trailing-slash variant of the same subject must also hit
    /// the same key.
    #[tokio::test]
    async fn trailing_slash_and_bare_subject_share_a_tombstone() {
        let db = Db::init_temp("tombstone_key_norm_slash").await.unwrap();
        let bare = "https://example.test/some-resource";
        let trailing_slash = "https://example.test/some-resource/";

        record_tombstone(&db, bare);

        assert!(
            is_tombstoned(&db, trailing_slash),
            "a trailing-slash and bare form of the same subject must normalize to the same tombstone key"
        );
    }

    #[tokio::test]
    async fn unsigned_tombstone_has_no_envelope() {
        let db = Db::init_temp("tombstone_unsigned_no_envelope")
            .await
            .unwrap();
        let subject = "did:ad:example";
        record_tombstone(&db, subject);
        assert!(is_tombstoned(&db, subject));
        assert_eq!(destroy_envelope(&db, subject), None);
    }
}
