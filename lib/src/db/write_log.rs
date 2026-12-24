//! A log of which subjects were written, and the cache the sync probe builds on it.
//!
//! A hash-first `SYNC` probe over a drive that did not change used to walk the
//! whole drive just to say "same hash". [`WriteLog`] sits at the KV choke point
//! ([`super::compressed_kv::CompressedKv`]) and records every write to a
//! resource row or snapshot as `(generation, subject)` in a bounded ring.
//! [`ProbeCache`] keeps the last hash per (drive, agent, wire, version) with the
//! generation it was computed at, and re-validates it against the writes since.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use web_time::Instant;

use super::trees::Tree;
use crate::sync::engine::WalkedSubject;
use crate::{Storelike, Subject};

const RING_CAP: usize = 4096;
const CACHE_CAP: usize = 128;
/// How many entries keep their walk (a big drive's is megabytes).
const WALK_CAP: usize = 8;

#[derive(Default)]
struct LogState {
    generation: u64,
    ring: VecDeque<(u64, String)>,
    /// Writes at or below this generation are no longer in the ring.
    floor: u64,
}

/// Monotonic write counter plus the last [`RING_CAP`] written subjects.
#[derive(Default)]
pub struct WriteLog {
    state: Mutex<LogState>,
}

/// The subject a `Tree::Resources` / `Tree::LoroSnapshots` key names, if a
/// write to it can change a drive's inventory. Commit rows never do.
pub(super) fn logged_subject(tree: Tree, key: &[u8]) -> Option<String> {
    if !matches!(tree, Tree::Resources | Tree::LoroSnapshots) {
        return None;
    }
    let key = std::str::from_utf8(key).ok()?;
    if key.starts_with(crate::identifiers::ATOMIC_COMMIT_PREFIX)
        || key.starts_with(crate::identifiers::DID_AD_COMMIT_PREFIX)
    {
        return None;
    }
    Some(key.to_string())
}

impl WriteLog {
    pub fn generation(&self) -> u64 {
        self.state.lock().map(|s| s.generation).unwrap_or(0)
    }

    /// Log writes that have already succeeded.
    pub fn record(&self, subjects: impl IntoIterator<Item = String>) {
        let Ok(mut s) = self.state.lock() else { return };
        for subject in subjects {
            s.generation += 1;
            let generation = s.generation;
            s.ring.push_back((generation, subject));
            if s.ring.len() > RING_CAP {
                if let Some((dropped, _)) = s.ring.pop_front() {
                    s.floor = dropped;
                }
            }
        }
    }

    /// A whole tree changed at once: nothing cached before this is trusted.
    pub fn invalidate_all(&self) {
        let Ok(mut s) = self.state.lock() else { return };
        s.generation += 1;
        s.floor = s.generation;
        s.ring.clear();
    }

    /// The subjects written after `cursor` (each once, as `pure_id`s) and the
    /// current generation. `false` when the ring no longer reaches back to
    /// `cursor`: the list is then what it still holds.
    fn written_since(&self, cursor: u64) -> (u64, Vec<String>, bool) {
        let Ok(s) = self.state.lock() else {
            return (cursor, Vec::new(), false);
        };
        let mut seen = HashSet::new();
        let written = s
            .ring
            .iter()
            .filter(|(g, subject)| *g > cursor && seen.insert(subject.as_str()))
            .map(|(_, subject)| subject.clone())
            .collect();
        (s.generation, written, cursor >= s.floor)
    }

    /// Subjects written after `generation`, or `None` if the ring no longer
    /// reaches back that far.
    fn since(&self, generation: u64) -> Option<(u64, Vec<String>)> {
        let s = self.state.lock().ok()?;
        if generation < s.floor {
            return None;
        }
        let written = s
            .ring
            .iter()
            .filter(|(g, _)| *g > generation)
            .map(|(_, subject)| subject.clone())
            .collect();
        Some((s.generation, written))
    }
}

/// How long a generation read at an empty channel is held back before
/// [`LagCursor`] trusts it. A write is logged before its event is sent, and a
/// batch sends its events one by one after one write, so an empty channel does
/// not mean that every logged write has been announced.
const LAG_SETTLE: Duration = Duration::from_secs(5);

/// What a [`crate::DbEvent`] listener has heard of, as a position in the
/// [`WriteLog`]. The event channel drops the oldest events of a listener that
/// is behind (`Lagged`); the log then says which subjects to announce as
/// their current state.
pub struct LagCursor {
    /// Every write up to here was announced and heard, or returned by
    /// [`Self::missed`].
    cursor: u64,
    /// The generation at an earlier empty channel, and when that was. Becomes
    /// `cursor` at the first empty channel after [`LAG_SETTLE`].
    settling: (u64, Instant),
}

impl LagCursor {
    /// Make it together with the subscription, not when the listener first runs.
    pub fn new(store: &super::Db) -> Self {
        let cursor = store.write_log().generation();
        Self {
            cursor,
            settling: (cursor, Instant::now()),
        }
    }

    /// Call when the listener has handled every event in its channel. Without
    /// it the first lag resends everything written since the subscription.
    pub fn caught_up(&mut self, store: &super::Db) {
        self.caught_up_at(store.write_log(), Instant::now());
    }

    fn caught_up_at(&mut self, log: &WriteLog, now: Instant) {
        let (generation, at) = self.settling;
        if now.duration_since(at) < LAG_SETTLE {
            return;
        }
        self.cursor = generation;
        self.settling = (log.generation(), now);
    }

    /// Call on `Lagged(skipped)`: the subjects whose events may have been
    /// dropped. Subjects that were announced after all can be among them. A
    /// removal is not recognizable as one: the subject no longer has state.
    pub fn missed(&mut self, store: &super::Db, skipped: u64, listener: &str) -> Vec<Subject> {
        let (now, written, complete) = store.write_log().written_since(self.cursor);
        self.cursor = now;
        self.settling = (now, Instant::now());
        tracing::warn!(
            skipped,
            resending = written.len(),
            complete,
            "{listener} fell behind the store's events; resending what was written"
        );
        let origin = store.get_base_domain();
        written
            .iter()
            .map(|subject| Subject::from_raw(subject, origin.as_deref()))
            .collect()
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub struct ProbeKey {
    pub drive: String,
    pub agent: String,
    pub wire: crate::sync::engine::WireScheme,
    pub hash_version: u8,
}

struct ProbeEntry {
    generation: u64,
    hash: String,
    /// Every subject the walk found under the drive (readable or not).
    subjects: HashSet<String>,
    /// Subjects outside the drive that the read decision consulted: the
    /// drive root's ancestors and the `drive` stamps of its resources.
    externals: HashSet<String>,
    /// The walk's result, kept for the reconcile that follows a probe miss.
    /// Only the newest [`WALK_CAP`] entries hold one.
    walked: Option<Arc<Vec<WalkedSubject>>>,
}

#[derive(Default)]
struct Entries {
    map: HashMap<ProbeKey, ProbeEntry>,
    order: VecDeque<ProbeKey>,
}

#[derive(Default)]
pub struct ProbeCache {
    entries: Mutex<Entries>,
    hits: AtomicU64,
}

impl ProbeCache {
    /// How many probes were served without recomputing.
    pub fn hits(&self) -> u64 {
        self.hits.load(Ordering::Relaxed)
    }

    #[cfg(test)]
    pub fn clear(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            *entries = Entries::default();
        }
    }

    /// The cached hash if no write since it was computed can have changed it.
    pub fn lookup(
        &self,
        log: &WriteLog,
        key: &ProbeKey,
        parent_of: impl Fn(&str) -> Option<String>,
    ) -> Option<(String, usize)> {
        self.valid(log, key, parent_of, |e| {
            Some((e.hash.clone(), e.subjects.len()))
        })
    }

    /// The walk behind the cached hash, on the same terms as [`Self::lookup`].
    pub fn walked(
        &self,
        log: &WriteLog,
        key: &ProbeKey,
        parent_of: impl Fn(&str) -> Option<String>,
    ) -> Option<Arc<Vec<WalkedSubject>>> {
        self.valid(log, key, parent_of, |e| e.walked.clone())
    }

    /// `read` of the entry if no write since it was computed can have changed
    /// it. A logged subject invalidates when it was in the drive (edited,
    /// moved out, destroyed, rights changed), was consulted for rights, or now
    /// has a parent inside the drive (new child, or a subtree moved in).
    fn valid<T>(
        &self,
        log: &WriteLog,
        key: &ProbeKey,
        parent_of: impl Fn(&str) -> Option<String>,
        read: impl FnOnce(&ProbeEntry) -> Option<T>,
    ) -> Option<T> {
        let mut entries = self.entries.lock().ok()?;
        let entry = entries.map.get_mut(key)?;
        let (now, written) = log.since(entry.generation)?;
        for subject in &written {
            if entry.subjects.contains(subject) || entry.externals.contains(subject) {
                return None;
            }
            if parent_of(subject).is_some_and(|p| entry.subjects.contains(&p)) {
                return None;
            }
        }
        entry.generation = now;
        let found = read(entry)?;
        self.hits.fetch_add(1, Ordering::Relaxed);
        Some(found)
    }

    /// Remember `hash`, computed from reads made after `generation` was read.
    pub fn store(
        &self,
        key: ProbeKey,
        generation: u64,
        hash: String,
        subjects: HashSet<String>,
        externals: HashSet<String>,
        walked: Arc<Vec<WalkedSubject>>,
    ) {
        let Ok(mut entries) = self.entries.lock() else {
            return;
        };
        if entries.map.remove(&key).is_some() {
            entries.order.retain(|k| k != &key);
        }
        while entries.map.len() >= CACHE_CAP {
            match entries.order.pop_front() {
                Some(oldest) => {
                    entries.map.remove(&oldest);
                }
                None => break,
            }
        }
        entries.order.push_back(key.clone());
        entries.map.insert(
            key,
            ProbeEntry {
                generation,
                hash,
                subjects,
                externals,
                walked: Some(walked),
            },
        );
        let stale = entries.order.len().saturating_sub(WALK_CAP);
        let Entries { map, order } = &mut *entries;
        for old in order.iter().take(stale) {
            if let Some(entry) = map.get_mut(old) {
                entry.walked = None;
            }
        }
    }
}

/// The probe-hash cache (`db::write_log`): a repeat probe of an unchanged
/// drive is served from the cache, and every kind of write that could change
/// the answer invalidates it.
#[cfg(test)]
mod tests {
    use crate::db::trees::{Method, Operation, Tree};
    use crate::sync::engine::{drive_sync_hash_for_wire_version, WireScheme};
    use crate::{agents::ForAgent, urls, Db, Storelike, Value};

    /// A listener that keeps up moves its cursor along, but not past a write
    /// whose event may still be on its way.
    #[tokio::test]
    async fn a_listener_that_keeps_up_does_not_resend_old_writes() {
        use super::{LagCursor, LAG_SETTLE};
        let db = Db::init_temp("lag_cursor").await.unwrap();
        let log = db.write_log();
        let write = |id: &str| log.record([format!("atomic:{id}")]);
        let missed = |lag: &mut LagCursor| -> Vec<String> {
            lag.missed(&db, 1, "test")
                .iter()
                .map(|s| s.pure_id())
                .collect()
        };
        let start = web_time::Instant::now();
        let mut lag = LagCursor::new(&db);

        write("old");
        lag.caught_up_at(log, start + LAG_SETTLE * 2);
        // Logged, its event not sent yet, while the channel is empty.
        write("unannounced");
        lag.caught_up_at(log, start + LAG_SETTLE * 2);
        lag.caught_up_at(log, start + LAG_SETTLE * 3);
        write("new");
        lag.caught_up_at(log, start + LAG_SETTLE * 3);

        assert_eq!(missed(&mut lag), ["atomic:unannounced", "atomic:new"]);
        assert!(
            missed(&mut lag).is_empty(),
            "each lag starts where the last ended"
        );
    }

    async fn probe(db: &Db, drive: &str, agent: &ForAgent) -> Result<String, String> {
        drive_sync_hash_for_wire_version(db, drive, agent, WireScheme::CANONICAL, 2).await
    }

    /// A probe through a brand-new `ProbeCache` state: the ground truth.
    async fn fresh(db: &Db, drive: &str) -> String {
        db.probe_cache().clear();
        probe(db, drive, &ForAgent::Sudo).await.unwrap()
    }

    async fn child(db: &Db, parent: &str, name: &str) -> String {
        let props = vec![
            (urls::DESCRIPTION, Value::Markdown("x".into())),
            (urls::SHORTNAME, Value::Slug(name.into())),
        ];
        db.create_resource(urls::CLASS, parent, name, Some(props))
            .await
            .unwrap()
    }

    async fn edit(db: &Db, subject: &str, text: &str) {
        let mut r = db.get_resource(&subject.into()).await.unwrap();
        r.set(urls::DESCRIPTION.into(), Value::Markdown(text.into()), db)
            .await
            .unwrap();
        r.save_locally(db).await.unwrap();
    }

    async fn reparent(db: &Db, subject: &str, parent: &str) {
        let mut r = db.get_resource(&subject.into()).await.unwrap();
        r.set(urls::PARENT.into(), Value::AtomicUrl(parent.into()), db)
            .await
            .unwrap();
        r.save_locally(db).await.unwrap();
    }

    async fn stored_drive(db: &Db, subject: &str) -> String {
        let resource = db.get_resource(&subject.into()).await.unwrap();
        resource.get(urls::DRIVE_PROP).unwrap().to_string()
    }

    /// Probe with the cache warm, assert the hash equals a cold computation.
    async fn warm(db: &Db, drive: &str) -> String {
        let hash = probe(db, drive, &ForAgent::Sudo).await.unwrap();
        assert_eq!(hash, fresh(db, drive).await);
        probe(db, drive, &ForAgent::Sudo).await.unwrap()
    }

    #[tokio::test]
    async fn unchanged_drive_is_served_from_cache() {
        let db = Db::init_temp("probe_cache_hit").await.unwrap();
        let (_a, drive) = db.setup("Alice").await.unwrap();
        child(&db, &drive, "one").await;
        let first = probe(&db, &drive, &ForAgent::Sudo).await.unwrap();
        let hits = db.probe_cache().hits();
        assert_eq!(probe(&db, &drive, &ForAgent::Sudo).await.unwrap(), first);
        assert_eq!(db.probe_cache().hits(), hits + 1);
        assert_eq!(fresh(&db, &drive).await, first);
    }

    #[tokio::test]
    async fn editing_a_resource_invalidates() {
        let db = Db::init_temp("probe_cache_edit").await.unwrap();
        let (_a, drive) = db.setup("Alice").await.unwrap();
        let doc = child(&db, &drive, "one").await;
        let before = warm(&db, &drive).await;
        edit(&db, &doc, "changed").await;
        let after = probe(&db, &drive, &ForAgent::Sudo).await.unwrap();
        assert_ne!(before, after);
        assert_eq!(after, fresh(&db, &drive).await);
    }

    #[tokio::test]
    async fn a_new_child_invalidates() {
        let db = Db::init_temp("probe_cache_child").await.unwrap();
        let (_a, drive) = db.setup("Alice").await.unwrap();
        let folder = child(&db, &drive, "folder").await;
        let before = warm(&db, &drive).await;
        child(&db, &folder, "nested").await;
        let after = probe(&db, &drive, &ForAgent::Sudo).await.unwrap();
        assert_ne!(before, after);
        assert_eq!(after, fresh(&db, &drive).await);
    }

    #[tokio::test]
    async fn moving_out_and_in_invalidates() {
        let db = Db::init_temp("probe_cache_move").await.unwrap();
        let (_a, drive) = db.setup("Alice").await.unwrap();
        let other = db.create_drive("Other").await.unwrap();
        let doc = child(&db, &drive, "mover").await;
        let before = warm(&db, &drive).await;
        reparent(&db, &doc, &other).await;
        let out = probe(&db, &drive, &ForAgent::Sudo).await.unwrap();
        assert_ne!(before, out);
        assert_eq!(out, fresh(&db, &drive).await);

        // And back in: the moved resource's parent is now in the drive.
        let before_in = warm(&db, &drive).await;
        reparent(&db, &doc, &drive).await;
        let back = probe(&db, &drive, &ForAgent::Sudo).await.unwrap();
        assert_ne!(before_in, back);
        assert_eq!(back, fresh(&db, &drive).await);
    }

    #[tokio::test]
    async fn a_write_in_another_drive_keeps_the_entry() {
        let db = Db::init_temp("probe_cache_other").await.unwrap();
        let (_a, drive) = db.setup("Alice").await.unwrap();
        let other = db.create_drive("Other").await.unwrap();
        child(&db, &drive, "mine").await;
        let theirs = child(&db, &other, "theirs").await;
        let before = warm(&db, &drive).await;
        let hits = db.probe_cache().hits();
        edit(&db, &theirs, "elsewhere").await;
        child(&db, &other, "more").await;
        assert_eq!(probe(&db, &drive, &ForAgent::Sudo).await.unwrap(), before);
        assert_eq!(db.probe_cache().hits(), hits + 1, "served from cache");
        assert_eq!(fresh(&db, &drive).await, before);
    }

    #[tokio::test]
    async fn ring_overflow_forces_a_recompute() {
        let db = Db::init_temp("probe_cache_overflow").await.unwrap();
        let (_a, drive) = db.setup("Alice").await.unwrap();
        warm(&db, &drive).await;
        let hits = db.probe_cache().hits();
        // Unrelated writes, more than the ring holds.
        db.write_log()
            .record((0..5000).map(|i| format!("did:ad:unrelated{i}")));
        probe(&db, &drive, &ForAgent::Sudo).await.unwrap();
        assert_eq!(db.probe_cache().hits(), hits, "recomputed, not served");
        // The recompute re-stored it, so the next one is a hit again.
        probe(&db, &drive, &ForAgent::Sudo).await.unwrap();
        assert_eq!(db.probe_cache().hits(), hits + 1);
    }

    #[tokio::test]
    async fn clearing_a_tree_forces_a_recompute() {
        let db = Db::init_temp("probe_cache_clear").await.unwrap();
        let (_a, drive) = db.setup("Alice").await.unwrap();
        warm(&db, &drive).await;
        let hits = db.probe_cache().hits();
        db.kv.clear_tree(Tree::LoroSnapshots).unwrap();
        let _ = probe(&db, &drive, &ForAgent::Sudo).await;
        assert_eq!(db.probe_cache().hits(), hits);
    }

    #[tokio::test]
    async fn a_batch_counts_only_after_commit() {
        let db = Db::init_temp("probe_cache_batch").await.unwrap();
        let (_a, drive) = db.setup("Alice").await.unwrap();
        warm(&db, &drive).await;
        let generation = db.write_log().generation();
        db.kv.begin_batch();
        db.kv
            .insert(Tree::Resources, drive.as_bytes(), b"{}")
            .unwrap();
        db.kv
            .apply_batch(&[Operation {
                tree: Tree::LoroSnapshots,
                method: Method::Delete,
                key: drive.as_bytes().to_vec(),
                val: None,
            }])
            .unwrap();
        assert_eq!(db.write_log().generation(), generation, "buffered");
        db.kv.commit_batch().unwrap();
        assert!(db.write_log().generation() > generation, "logged on commit");
        let hits = db.probe_cache().hits();
        let _ = probe(&db, &drive, &ForAgent::Sudo).await;
        assert_eq!(db.probe_cache().hits(), hits, "the drive was written");
    }

    #[tokio::test]
    async fn agents_get_separate_entries() {
        let db = Db::init_temp("probe_cache_agents").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        child(&db, &drive, "secret").await;
        let owner = ForAgent::AgentSubject(alice.subject.clone());
        let as_owner = probe(&db, &drive, &owner).await.unwrap();
        assert_eq!(probe(&db, &drive, &owner).await.unwrap(), as_owner);
        // A cached owner entry must not answer for Public or a stranger.
        assert!(probe(&db, &drive, &ForAgent::Public).await.is_err());
        let mallory = db.create_agent(Some("Mallory")).await.unwrap();
        let stranger = ForAgent::AgentSubject(mallory.subject.clone());
        assert!(probe(&db, &drive, &stranger).await.is_err());
        assert_eq!(probe(&db, &drive, &owner).await.unwrap(), as_owner);
    }
    use crate::sync::engine::handle_sync_vv_reconcile;
    use crate::sync::protocol::{decode_sync_diff, tag};
    use std::collections::HashMap;

    type Vvs = HashMap<String, HashMap<String, i32>>;

    /// A full `SYNC` after a probe that missed, as the hash-first client sends it.
    async fn reconcile(db: &Db, drive: &str, agent: &ForAgent, client: &Vvs) -> Vec<Vec<u8>> {
        handle_sync_vv_reconcile(
            drive,
            "stale-client-hash",
            2,
            || client.clone(),
            None,
            db,
            agent,
            WireScheme::CANONICAL,
            false,
        )
        .await
    }

    /// The reconcile as a cold server would answer it.
    async fn cold(db: &Db, drive: &str, agent: &ForAgent, client: &Vvs) -> Vec<Vec<u8>> {
        db.probe_cache().clear();
        reconcile(db, drive, agent, client).await
    }

    async fn server_vvs(db: &Db, drive: &str) -> Vvs {
        let drive = crate::Subject::from_raw(drive, db.get_base_domain().as_deref());
        let subjects = crate::sync::engine::collect_drive_subjects(db, &drive).await;
        crate::sync::engine::build_drive_vvs(db, &subjects)
    }

    fn diff(frames: &[Vec<u8>]) -> crate::sync::protocol::DecodedSyncDiff {
        assert_eq!(frames[0][0], tag::SYNC_DIFF);
        decode_sync_diff(&frames[0][1..]).unwrap()
    }

    /// What the cache must not change: the frames, down to the byte.
    #[tokio::test]
    async fn a_reconcile_after_a_probe_answers_as_a_cold_one() {
        let db = Db::init_temp("walk_cache_same").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let owner = ForAgent::AgentSubject(alice.subject.clone());
        let ahead = child(&db, &drive, "ahead").await;
        let behind = child(&db, &drive, "behind").await;
        let unknown = child(&db, &drive, "unknown-to-client").await;
        let gone = child(&db, &drive, "gone").await;
        let blob = child(&db, &drive, "file").await;
        let mut file = db.get_resource(&blob.as_str().into()).await.unwrap();
        let missing = crate::identifiers::blob_subject(&"ab".repeat(32));
        file.set(urls::BLOB.into(), Value::AtomicUrl(missing.into()), &db)
            .await
            .unwrap();
        file.save_locally(&db).await.unwrap();

        // The client holds everything except `unknown`, is empty-handed on
        // `ahead`, holds a subject the server never had, and still has `gone`.
        let mut client = server_vvs(&db, &drive).await;
        let pure = |s: &str| crate::Subject::from_raw(s, db.get_base_domain().as_deref()).pure_id();
        let gone_vv = client[&pure(&gone)].clone();
        client.remove(&pure(&unknown));
        client.insert(pure(&ahead), HashMap::new());
        client.insert(pure(&behind), HashMap::from([("1".to_string(), 99)]));
        client.insert(
            "did:ad:only-on-the-client".into(),
            HashMap::from([("7".into(), 1)]),
        );
        db.remove_resource(&crate::Subject::from_raw(&gone, None))
            .await
            .unwrap();
        client.insert(pure(&gone), gone_vv);

        for agent in [&owner, &ForAgent::Sudo] {
            db.probe_cache().clear();
            probe(&db, &drive, agent).await.unwrap();
            let hits = db.probe_cache().hits();
            let cached = reconcile(&db, &drive, agent, &client).await;
            assert_eq!(db.probe_cache().hits(), hits + 1, "walk reused");
            let uncached = cold(&db, &drive, agent, &client).await;
            assert_eq!(cached, uncached);
            let d = diff(&cached);
            assert!(d.push.contains(&pure(&ahead)) && d.push.contains(&pure(&unknown)));
            assert!(d.pull.contains(&pure(&behind)) && d.pull.contains(&pure(&blob)));
            assert_eq!(d.remove, vec![pure(&gone)]);
        }
    }

    /// A resource that is no longer below the old drive but is still stamped
    /// with it (it sits below something that moved, or an older build moved it)
    /// belongs to the drive it is in now. `import_sync_push` skips a copy
    /// pushed through the old drive, so the client is not asked for one.
    #[tokio::test]
    async fn a_moved_resource_with_its_old_drive_stamp_is_not_asked_for() {
        let db = Db::init_temp("walk_cache_old_stamp").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let owner = ForAgent::AgentSubject(alice.subject.clone());
        let folder = child(&db, &drive, "folder").await;
        let other = db.create_drive("Other").await.unwrap();
        let client = server_vvs(&db, &drive).await;

        // Stored without a commit, so nothing derives the new drive.
        let mut moved = db.get_resource(&folder.as_str().into()).await.unwrap();
        moved
            .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(other.into()))
            .unwrap();
        db.add_resource_opts(&moved, false, true, true)
            .await
            .unwrap();
        assert_eq!(stored_drive(&db, &folder).await, drive);

        let frames = reconcile(&db, &drive, &owner, &client).await;
        assert!(diff(&frames).pull.is_empty());
    }

    /// The classic stale-cache bug: a write between the probe and the full
    /// `SYNC` must show in the answer, whatever kind of write it is.
    #[tokio::test]
    async fn a_write_between_the_probe_and_the_sync_is_not_missed() {
        let db = Db::init_temp("walk_cache_stale").await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        let owner = ForAgent::AgentSubject(alice.subject.clone());
        let folder = child(&db, &drive, "folder").await;
        let doc = child(&db, &drive, "doc").await;
        let other = db.create_drive("Other").await.unwrap();
        let pure = |s: &str| crate::Subject::from_raw(s, db.get_base_domain().as_deref()).pure_id();
        let client = server_vvs(&db, &drive).await;

        // Nothing written: the cached walk is used, and says "in sync".
        probe(&db, &drive, &owner).await.unwrap();
        let hits = db.probe_cache().hits();
        let same = reconcile(&db, &drive, &owner, &client).await;
        assert_eq!(db.probe_cache().hits(), hits + 1);
        assert!(diff(&same).push.is_empty() && diff(&same).pull.is_empty());

        // An edit of a subject in the drive.
        probe(&db, &drive, &owner).await.unwrap();
        edit(&db, &doc, "edited after the probe").await;
        let hits = db.probe_cache().hits();
        let frames = reconcile(&db, &drive, &owner, &client).await;
        assert_eq!(db.probe_cache().hits(), hits, "the entry was dropped");
        assert_eq!(diff(&frames).push, vec![pure(&doc)]);
        assert_eq!(frames, cold(&db, &drive, &owner, &client).await);

        // A new child, deep in the tree.
        probe(&db, &drive, &owner).await.unwrap();
        let fresh = child(&db, &folder, "fresh").await;
        let frames = reconcile(&db, &drive, &owner, &client).await;
        assert!(diff(&frames).push.contains(&pure(&fresh)));
        assert_eq!(frames, cold(&db, &drive, &owner, &client).await);

        // A destroy of a subject the client still holds.
        let held = server_vvs(&db, &drive).await;
        probe(&db, &drive, &owner).await.unwrap();
        db.remove_resource(&crate::Subject::from_raw(&doc, None))
            .await
            .unwrap();
        let frames = reconcile(&db, &drive, &owner, &held).await;
        assert_eq!(diff(&frames).remove, vec![pure(&doc)]);
        assert_eq!(frames, cold(&db, &drive, &owner, &held).await);

        // A move out of the drive. The folder is now stamped with the other
        // drive, so the client is neither sent it nor asked for it.
        probe(&db, &drive, &owner).await.unwrap();
        reparent(&db, &folder, &other).await;
        assert_eq!(stored_drive(&db, &folder).await, other);
        let hits = db.probe_cache().hits();
        let frames = reconcile(&db, &drive, &owner, &held).await;
        assert_eq!(db.probe_cache().hits(), hits, "the entry was dropped");
        assert_eq!(frames, cold(&db, &drive, &owner, &held).await);
        let d = diff(&frames);
        assert!(!d.pull.contains(&pure(&folder)) && !d.push.contains(&pure(&folder)));

        // A write in another drive leaves the walk usable.
        probe(&db, &drive, &owner).await.unwrap();
        let theirs = child(&db, &other, "theirs").await;
        edit(&db, &theirs, "elsewhere").await;
        let hits = db.probe_cache().hits();
        let frames = reconcile(&db, &drive, &owner, &held).await;
        assert_eq!(db.probe_cache().hits(), hits + 1);
        assert_eq!(frames, cold(&db, &drive, &owner, &held).await);
    }
}
