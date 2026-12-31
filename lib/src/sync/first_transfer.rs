//! Which drives have only partly arrived. A drive that this device did not have
//! comes in chunks, and after the first one it looks like any drive that is
//! here. Kept in the store, so that a transfer that was cut off is finished
//! later, also after a restart.

use crate::{agents::ForAgent, db::trees::Tree, errors::AtomicResult, Db, Storelike, Subject};
use std::collections::HashMap;

fn key(store: &Db, drive: &str) -> Vec<u8> {
    let drive = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
    format!("first_transfer:{drive}").into_bytes()
}

/// The first line of the marker: a transfer is under way or was cut off.
const CUT_OFF: &str = "1";
/// As [`CUT_OFF`], for a drive of which the resource was here before that.
const CUT_OFF_AFTER_ROOT: &str = "1 root";
/// The first line of the marker: only the drive's own resource came, along
/// with a page of it. Nobody has begun to send the rest.
const ROOT_ONLY: &str = "root";

/// The first chunk of `drive` arrived, and more follow.
pub fn started(store: &Db, drive: &str) -> AtomicResult<()> {
    let key = key(store, drive);
    let marker = match marker(store, &key) {
        Some(marker) => match marker.strip_prefix(ROOT_ONLY) {
            Some(given_to) => format!("{CUT_OFF_AFTER_ROOT}{given_to}"),
            None => return Ok(()),
        },
        None => CUT_OFF.to_string(),
    };
    store.kv.insert(Tree::PluginMeta, &key, marker.as_bytes())
}

/// The resource of `drive` came along with something in it. Without this mark
/// the drive would count as here, and the rest would not be looked for.
pub fn root_only(store: &Db, drive: &str) -> AtomicResult<()> {
    if is_unfinished(store, drive) {
        return Ok(());
    }
    store
        .kv
        .insert(Tree::PluginMeta, &key(store, drive), ROOT_ONLY.as_bytes())
}

/// Whether the rest of `drive` was on its way: worth another try soon.
pub fn is_cut_off(store: &Db, drive: &str) -> bool {
    marker(store, &key(store, drive)).is_some_and(|m| !m.starts_with(ROOT_ONLY))
}

/// Whether the resource of `drive` was here before the rest of it began to
/// arrive, so that it says who may supply that.
pub fn root_came_first(store: &Db, drive: &str) -> bool {
    marker(store, &key(store, drive)).is_some_and(|marker| {
        let first = marker.lines().next();
        first == Some(ROOT_ONLY) || first == Some(CUT_OFF_AFTER_ROOT)
    })
}

fn marker(store: &Db, key: &[u8]) -> Option<String> {
    let marker = store.kv.get(Tree::PluginMeta, key).ok().flatten()?;
    Some(String::from_utf8_lossy(&marker).into_owned())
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
/// `other`. The marker has a first line of its own, and then one line for each of them.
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

fn person_key(store: &Db, name: &str) -> AtomicResult<String> {
    let person = store.get_default_agent()?.subject.pure_id();
    Ok(format!("first_transfer_{name}:{person}"))
}

fn declined_servers_key(store: &Db) -> AtomicResult<Vec<u8>> {
    Ok(person_key(store, "declined_servers")?.into_bytes())
}

/// The servers (origins) that the signed-in person does not want to use. Kept in
/// the store, for the reason that [`only_from_own`] is.
pub fn set_declined_servers(store: &Db, origins: &[String]) -> AtomicResult<()> {
    let key = declined_servers_key(store)?;
    if origins.is_empty() {
        store.kv.remove(Tree::PluginMeta, &key).map(|_| ())
    } else {
        let origins = origins.join("\n");
        store.kv.insert(Tree::PluginMeta, &key, origins.as_bytes())
    }
}

fn record_key(store: &Db, drive: &str) -> AtomicResult<Vec<u8>> {
    let drive = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
    Ok(format!("{} {drive}", person_key(store, "record")?).into_bytes())
}

/// The public record of `drive`, which is not here, names these servers. It
/// names their devices as well, without saying whose those are. So as long as
/// the person declined one of the servers, only their own devices may supply
/// the drive, as with [`only_from_own`].
pub fn named_by_record(store: &Db, drive: &str, origins: &[String]) -> AtomicResult<()> {
    let key = record_key(store, drive)?;
    if origins.is_empty() || !is_missing(store, drive) {
        return store.kv.remove(Tree::PluginMeta, &key).map(|_| ());
    }
    // All of them: the answer about a server can come after this look.
    let origins = origins.join("\n");
    store.kv.insert(Tree::PluginMeta, &key, origins.as_bytes())
}

fn is_missing(store: &Db, drive: &str) -> bool {
    let subject = Subject::from_raw(drive, store.get_base_domain().as_deref());
    !store.has_stored_resource(&subject) || is_unfinished(store, drive)
}

fn lines(store: &Db, key: AtomicResult<Vec<u8>>) -> Vec<String> {
    let Some(value) = key.ok().and_then(|key| marker(store, &key)) else {
        return Vec::new();
    };
    value.lines().map(str::to_string).collect()
}

fn names_declined_server(store: &Db, drive: &str) -> bool {
    let named = lines(store, record_key(store, drive));
    !named.is_empty() && {
        let declined = lines(store, declined_servers_key(store));
        named.iter().any(|origin| declined.contains(origin))
    }
}

fn only_from_own_key(store: &Db, drive: &str) -> AtomicResult<Vec<u8>> {
    let drive = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
    Ok(format!("{} {drive}", person_key(store, "only_own")?).into_bytes())
}

/// Whether the signed-in person lets only their own devices, and the ones they
/// chose for it, supply `drive` while it is not here. Kept in the store: the
/// app looks for devices by itself after a restart too.
pub fn only_from_own(store: &Db, drive: &str, only: bool) -> AtomicResult<()> {
    let key = only_from_own_key(store, drive)?;
    if only {
        store.kv.insert(Tree::PluginMeta, &key, b"1")
    } else {
        store.kv.remove(Tree::PluginMeta, &key).map(|_| ())
    }
}

/// Whether [`only_from_own`] and [`set_declined_servers`] let `agent` supply
/// `drive`, which is not here.
/// A device that the person chose may do so anyway: ask only for the others.
pub(crate) fn may_bring(store: &Db, drive: &str, agent: &ForAgent) -> bool {
    let own = match agent {
        ForAgent::Sudo => true,
        ForAgent::AgentSubject(agent) => store
            .get_default_agent()
            .is_ok_and(|own| own.subject.pure_id() == agent.pure_id()),
        ForAgent::Public => false,
    };
    let only_own = || {
        only_from_own_key(store, drive)
            .is_ok_and(|key| matches!(store.kv.get(Tree::PluginMeta, &key), Ok(Some(_))))
    };
    own || !(only_own() || names_declined_server(store, drive))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_declined_server_counts_for_every_drive_whose_record_names_it() {
        let db = Db::init_temp("first_transfer_declined").await.unwrap();
        let (me, _) = db.setup("Me").await.unwrap();
        let other = ForAgent::from(&crate::agents::Agent::new(Some("Server")).unwrap());
        let origins = |names: &[&str]| -> Vec<String> {
            names
                .iter()
                .map(|n| format!("https://{n}.example"))
                .collect()
        };
        let (shared, private) = ("atomic:shared", "atomic:not-named");
        named_by_record(&db, shared, &origins(&["else", "home"])).unwrap();
        named_by_record(&db, private, &origins(&["else"])).unwrap();
        assert!(may_bring(&db, shared, &other));

        // The answer can come after the look at the record.
        set_declined_servers(&db, &origins(&["home"])).unwrap();
        assert!(!may_bring(&db, shared, &other));
        assert!(may_bring(&db, "did:ad:shared", &ForAgent::from(&me)));
        assert!(may_bring(&db, private, &other));

        // Another person on this device said nothing about it.
        let someone = crate::agents::Agent::new(Some("Someone")).unwrap();
        db.set_default_agent(someone);
        assert!(may_bring(&db, shared, &other));
        db.set_default_agent(me);
        assert!(!may_bring(&db, shared, &other));

        // Agreed to it after all, without another look at the record.
        set_declined_servers(&db, &[]).unwrap();
        assert!(may_bring(&db, shared, &other));
    }

    #[tokio::test]
    async fn a_drive_of_which_only_the_root_came_is_unfinished_but_not_cut_off() {
        let db = Db::init_temp("first_transfer_root_only").await.unwrap();
        let drive = "atomic:far-drive";
        root_only(&db, drive).unwrap();
        assert!(is_unfinished(&db, drive));
        assert!(!is_cut_off(&db, drive));
        assert!(root_came_first(&db, drive));

        // A device without the drive was given what is here. Then the rest
        // begins to arrive, which does not forget that.
        completed(&db, drive, "other", false).unwrap();
        started(&db, drive).unwrap();
        assert!(is_cut_off(&db, drive));
        assert!(root_came_first(&db, drive));
        completed(&db, drive, "other", true).unwrap();
        assert!(is_unfinished(&db, drive));

        // A page that arrives meanwhile changes nothing.
        root_only(&db, drive).unwrap();
        assert!(is_cut_off(&db, drive));
        completed(&db, drive, "", true).unwrap();
        assert!(!is_unfinished(&db, drive));

        started(&db, drive).unwrap();
        assert!(is_cut_off(&db, drive) && !root_came_first(&db, drive));
    }
}
