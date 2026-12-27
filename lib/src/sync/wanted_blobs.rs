//! The bytes of files that this node lacks and asks other devices for.
//!
//! A File says which blobs hold its bytes ([`Resource::chunk_hashes`], or the
//! whole). Whoever receives the File without those bytes asks the sender for
//! each by its hash (`BLOB_REQUEST`). A file in chunks can have thousands of
//! them, so only a few are asked at a time: each one that arrives asks for the
//! next, on the connection it came over.
//!
//! What never arrives stays known per drive, so that a later sync asks for it
//! again, also when both sides have the same history by then.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::ops::Bound;
use std::time::Duration;
use web_time::Instant;

use crate::{agents::ForAgent, sync::protocol, Db, Resource, Storelike, Subject};

type Hash = [u8; 32];

/// How long a request counts after it was made, or after the last bytes for
/// its drive arrived, whichever is later. Without an end, a device that
/// vanishes leaves an entry per blob behind.
const REQUEST_TTL: Duration = Duration::from_secs(300);
/// How often requests that no longer count are cleared away.
const PRUNE_EVERY: Duration = Duration::from_secs(30);
/// Chunks of one file that are under way at a time.
const CHUNKS_AT_ONCE: usize = 4;
/// From this many requests under way, another file starts with one chunk.
const BUSY: usize = 32;
/// Blobs looked up in the store together. They can be in remote storage.
const LOOKUPS_AT_ONCE: usize = 32;
/// Files that one sync asks for again. The next sync goes on from there.
const FILES_PER_SYNC: usize = 32;
/// How long one sync looks for files without bytes in a drive that was not
/// looked through yet. The next sync goes on from there.
const LOOK_FOR: Duration = Duration::from_millis(100);

/// See the module documentation. Kept in memory: after a restart, the first
/// sync of a drive looks through its files once.
#[derive(Default)]
pub(crate) struct WantedBlobs {
    asked: HashMap<Hash, Asked>,
    /// By the hash of the whole file: the chunks that were not asked for yet.
    queues: HashMap<Hash, Queue>,
    /// When bytes for a drive last arrived.
    heard: HashMap<String, Instant>,
    /// Files in chunks that were asked for while nothing arrived.
    in_vain: HashSet<Hash>,
    drives: HashMap<String, DriveFiles>,
    pruned: Option<Instant>,
}

struct Queue {
    chunks: VecDeque<Hash>,
    used: Instant,
}

impl From<VecDeque<Hash>> for Queue {
    fn from(chunks: VecDeque<Hash>) -> Self {
        Self {
            chunks,
            used: Instant::now(),
        }
    }
}

struct Asked {
    drive: String,
    at: Instant,
    /// The files in chunks that go on when this one is here.
    files: Vec<Hash>,
}

/// What is known about the files of one drive.
#[derive(Default)]
struct DriveFiles {
    listed: bool,
    /// Files that were not looked at yet.
    unseen: Vec<String>,
    /// Files without all of their bytes here.
    missing: BTreeSet<String>,
    /// The last one that was asked for again.
    asked_to: Option<String>,
}

impl WantedBlobs {
    fn counts(&self, asked: &Asked) -> bool {
        let last = self
            .heard
            .get(&asked.drive)
            .map_or(asked.at, |heard| asked.at.max(*heard));
        last.elapsed() < REQUEST_TTL
    }

    fn note(&mut self, hash: Hash, drive: &str, file: Option<Hash>) {
        self.prune();
        let entry = self.asked.entry(hash).or_insert_with(|| Asked {
            drive: String::new(),
            at: Instant::now(),
            files: Vec::new(),
        });
        entry.drive = drive.to_string();
        entry.at = Instant::now();
        if let Some(file) = file.filter(|file| !entry.files.contains(file)) {
            entry.files.push(file);
        }
    }

    fn take(&mut self, hash: &Hash) -> Option<Asked> {
        let asked = self.asked.remove(hash)?;
        self.counts(&asked).then_some(asked)
    }

    /// Not at every request: a large file makes thousands.
    fn prune(&mut self) {
        if self.pruned.is_some_and(|at| at.elapsed() < PRUNE_EVERY) {
            return;
        }
        self.pruned = Some(Instant::now());
        let mut asked = std::mem::take(&mut self.asked);
        asked.retain(|_, entry| self.counts(entry));
        let files: HashSet<&Hash> = asked.values().flat_map(|entry| &entry.files).collect();
        self.queues.retain(|file, queue| {
            !queue.chunks.is_empty() && (files.contains(file) || queue.used.elapsed() < REQUEST_TTL)
        });
        self.asked = asked;
        self.heard.retain(|_, at| at.elapsed() < REQUEST_TTL);
    }

    /// The next files of `drive` to ask for again, after those of last time.
    fn next_missing(&mut self, drive: &str) -> Vec<String> {
        let Some(files) = self.drives.get_mut(drive) else {
            return Vec::new();
        };
        let after = files
            .asked_to
            .take()
            .map_or(Bound::Unbounded, Bound::Excluded);
        let mut next: Vec<String> = files
            .missing
            .range((after.clone(), Bound::Unbounded))
            .take(FILES_PER_SYNC)
            .cloned()
            .collect();
        if let Bound::Excluded(after) = after {
            let left = FILES_PER_SYNC - next.len();
            next.extend(files.missing.range(..=after).take(left).cloned());
        }
        files.asked_to = next.last().cloned();
        next
    }
}

impl Db {
    fn wanted<T>(&self, f: impl FnOnce(&mut WantedBlobs) -> T) -> T {
        f(&mut self
            .wanted_blobs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()))
    }

    /// Record that a device is asked for `hash`, for `drive` (which was already
    /// admitted at that point). The `BLOB_RESPONSE` is only stored when there
    /// is such a record, and when that drive is still admitted
    /// (planning/unified-sync.md F4).
    pub fn note_pending_blob_request(&self, hash: [u8; 32], drive: String) {
        self.wanted(|wanted| wanted.note(hash, &drive, None));
    }

    /// Consume the record of [`Self::note_pending_blob_request`]: the drive.
    /// `None` when this node never asked for `hash`, or too long ago. Then the
    /// caller must refuse the bytes.
    pub fn take_pending_blob_request(&self, hash: &[u8; 32]) -> Option<String> {
        self.wanted(|wanted| wanted.take(hash))
            .map(|asked| asked.drive)
    }

    /// Whether bytes for `drive` are asked for that did not arrive yet, and
    /// since when it is quiet: the last request or the last bytes.
    #[cfg(feature = "iroh")]
    pub(crate) fn waits_for_blobs_since(&self, drive: &str) -> Option<Instant> {
        let key = drive_key(self, drive);
        let is_it = |other: &str| other == drive || drive_key(self, other) == key;
        self.wanted(|wanted| {
            let last = wanted
                .asked
                .values()
                .filter(|asked| is_it(&asked.drive) && wanted.counts(asked))
                .map(|asked| asked.at)
                .max()?;
            let heard = wanted.heard.iter().filter(|(drive, _)| is_it(drive));
            Some(heard.fold(last, |last, (_, at)| last.max(*at)))
        })
    }

    async fn lacks(&self, hash: &Hash) -> bool {
        !self.has_blob(hash).await.unwrap_or(false)
    }

    /// The first `count` chunks of `file` that are not here and were not asked
    /// for yet, noted as asked.
    async fn next_chunks(&self, file: Hash, drive: &str, count: usize) -> Vec<Hash> {
        let mut next = Vec::new();
        while next.len() < count {
            let batch: Vec<Hash> = self.wanted(|wanted| {
                let Some(queue) = wanted.queues.get_mut(&file) else {
                    return Vec::new();
                };
                queue.used = Instant::now();
                let count = queue.chunks.len().min(LOOKUPS_AT_ONCE);
                queue.chunks.drain(..count).collect()
            });
            if batch.is_empty() {
                break;
            }
            let lacks = futures::future::join_all(batch.iter().map(|hash| self.lacks(hash))).await;
            let mut missing = batch
                .into_iter()
                .zip(lacks)
                .filter_map(|(hash, lacks)| lacks.then_some(hash));
            next.extend(missing.by_ref().take(count - next.len()));
            let later: Vec<Hash> = missing.collect();
            self.wanted(|wanted| {
                // An empty queue may have been cleared away meanwhile.
                let queue = wanted
                    .queues
                    .entry(file)
                    .or_insert_with(|| VecDeque::new().into());
                for hash in later.into_iter().rev() {
                    queue.chunks.push_front(hash);
                }
            });
        }
        self.wanted(|wanted| {
            for hash in &next {
                wanted.note(*hash, drive, Some(file));
            }
        });
        next
    }
}

/// Whether some of the bytes of the File `resource` are not here.
pub(crate) async fn lacks_bytes(store: &Db, resource: &Resource) -> bool {
    let Some(whole) = resource.blob_hash() else {
        return false;
    };
    if !store.lacks(&whole).await {
        return false;
    }
    let chunks = resource.chunk_hashes();
    for batch in chunks.chunks(LOOKUPS_AT_ONCE) {
        let lacks = futures::future::join_all(batch.iter().map(|hash| store.lacks(hash))).await;
        if lacks.contains(&true) {
            return true;
        }
    }
    chunks.is_empty()
}

/// The `BLOB_REQUEST`s for the bytes of the File `resource` that are not here,
/// each noted as asked for `drive`. Of a file in chunks only the first few:
/// [`blob_arrived`] asks for the rest.
///
/// A device can hold a file in chunks as one blob (a backup may bring it back
/// like that). A refusal does not say which blob it is about, so the whole is
/// asked for when an earlier request for the chunks brought nothing.
pub(crate) async fn request_file(store: &Db, resource: &Resource, drive: &str) -> Vec<Vec<u8>> {
    let Some(whole) = resource.blob_hash() else {
        return Vec::new();
    };
    if !store.lacks(&whole).await {
        return Vec::new();
    }

    let chunks = resource.chunk_hashes();
    let hashes = if chunks.is_empty() {
        store.wanted(|wanted| wanted.note(whole, drive, None));
        vec![whole]
    } else {
        let mut seen = HashSet::new();
        let count = store.wanted(|wanted| {
            let queue: VecDeque<Hash> = chunks.into_iter().filter(|h| seen.insert(*h)).collect();
            wanted.queues.insert(whole, queue.into());
            if wanted.asked.len() < BUSY {
                CHUNKS_AT_ONCE
            } else {
                1
            }
        });
        let mut hashes = store.next_chunks(whole, drive, count).await;
        if hashes.is_empty() {
            return Vec::new();
        }
        store.wanted(|wanted| {
            if !wanted.in_vain.insert(whole) {
                wanted.note(whole, drive, None);
                hashes.push(whole);
            }
        });
        hashes
    };

    let subject = resource.get_subject().pure_id();
    let key = drive_key(store, drive);
    store.wanted(|wanted| {
        let drive = wanted.drives.entry(key).or_default();
        drive.missing.insert(subject);
    });
    hashes.iter().map(protocol::encode_blob_request).collect()
}

/// What became of a `BLOB_RESPONSE`.
pub(crate) enum Arrived {
    /// Stored. These requests go back over the same connection.
    Stored(Vec<Vec<u8>>),
    /// It is here already: another connection was first.
    Known,
    NotAsked,
    /// The bytes do not have this hash.
    Corrupt,
    NotAdmitted(String),
    Failed(crate::errors::AtomicError),
}

/// Take the bytes another device sent. Only when this node asked for them, and
/// the drive they are for is (still) admitted.
pub(crate) async fn blob_arrived(store: &Db, hash: &Hash, bytes: &[u8]) -> Arrived {
    let Some(Asked { drive, files, .. }) = store.wanted(|wanted| wanted.take(hash)) else {
        return if store.lacks(hash).await {
            Arrived::NotAsked
        } else {
            Arrived::Known
        };
    };
    // Blobs are content-addressed: the bytes must hash to the key they are
    // stored under, or any session that answers a request poisons what every
    // later reader of that hash gets.
    if blake3::hash(bytes).as_bytes() != hash {
        return Arrived::Corrupt;
    }
    if !store.sync_policy().admit_drive_write(&drive) {
        return Arrived::NotAdmitted(drive);
    }
    if let Err(error) = store.put_blob(hash, bytes).await {
        return Arrived::Failed(error);
    }

    store.wanted(|wanted| {
        wanted.heard.insert(drive.clone(), Instant::now());
        // The whole is here: its chunks are not needed.
        wanted.queues.remove(hash);
        for file in &files {
            wanted.in_vain.remove(file);
        }
    });
    let mut requests = Vec::new();
    for file in files {
        for next in store.next_chunks(file, &drive, 1).await {
            requests.push(protocol::encode_blob_request(&next));
        }
    }
    Arrived::Stored(requests)
}

/// Ask again for bytes of `drive` that are still missing here. For a sync that
/// finds both sides at the same history: nothing else would ask then.
///
/// Reads the whole drive only the first time. `readable_by`: ask only for files
/// that this agent may read, because a request names the hash. `None` when the
/// other side is known to hold every resource of the drive.
pub(crate) async fn request_missing_files(
    store: &Db,
    drive: &str,
    readable_by: Option<&ForAgent>,
) -> Vec<Vec<u8>> {
    // Its answer would be refused.
    if matches!(readable_by, Some(ForAgent::Public)) {
        return Vec::new();
    }
    let key = drive_key(store, drive);
    look_for_missing(store, &key).await;

    let mut requests = Vec::new();
    for subject in store.wanted(|wanted| wanted.next_missing(&key)) {
        let resource = store.get_resource_shallow(&subject.as_str().into());
        if let (Ok(resource), Some(agent)) = (&resource, readable_by) {
            if crate::hierarchy::check_read(store, resource, agent)
                .await
                .is_err()
            {
                continue;
            }
        }
        let asked = match &resource {
            Ok(resource) => request_file(store, resource, drive).await,
            Err(_) => Vec::new(),
        };
        if asked.is_empty() {
            // Complete by now, or deleted.
            store.wanted(|wanted| {
                if let Some(files) = wanted.drives.get_mut(&key) {
                    files.missing.remove(&subject);
                }
            });
        }
        requests.extend(asked);
    }
    requests
}

fn drive_key(store: &Db, drive: &str) -> String {
    Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id()
}

async fn look_for_missing(store: &Db, drive: &str) {
    let listed = store.wanted(|wanted| wanted.drives.get(drive).is_some_and(|d| d.listed));
    if !listed {
        let subjects = super::engine::collect_drive_subjects(store, &drive.into()).await;
        let files: Vec<String> = subjects
            .into_iter()
            .filter(|subject| {
                store
                    .get_resource_shallow(&subject.as_str().into())
                    .is_ok_and(|resource| resource.blob_hash().is_some())
            })
            .collect();
        store.wanted(|wanted| {
            let drive = wanted.drives.entry(drive.to_string()).or_default();
            drive.listed = true;
            drive.unseen = files;
        });
    }

    let started = Instant::now();
    loop {
        let batch: Vec<String> = store.wanted(|wanted| {
            let unseen = wanted.drives.get_mut(drive).map(|d| &mut d.unseen);
            unseen.map_or_else(Vec::new, |unseen| {
                unseen.split_off(unseen.len().saturating_sub(LOOKUPS_AT_ONCE))
            })
        });
        if batch.is_empty() {
            return;
        }
        let looked = batch.into_iter().map(|subject| async move {
            let resource = store.get_resource_shallow(&subject.as_str().into()).ok()?;
            lacks_bytes(store, &resource).await.then_some(subject)
        });
        let missing = futures::future::join_all(looked).await;
        store.wanted(|wanted| {
            if let Some(files) = wanted.drives.get_mut(drive) {
                files.missing.extend(missing.into_iter().flatten());
            }
        });
        if started.elapsed() > LOOK_FOR {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{identifiers::blob_subject, urls, Value};

    fn hash(n: u16) -> Hash {
        *blake3::hash(&bytes(n)).as_bytes()
    }

    fn bytes(n: u16) -> Vec<u8> {
        n.to_be_bytes().to_vec()
    }

    /// A File in the chunks `parts`, of which nothing is here.
    async fn file(db: &Db, drive: &str, parts: std::ops::Range<u16>) -> Resource {
        let whole: Vec<u8> = parts.clone().flat_map(bytes).collect();
        let blob = |hash: &Hash| blob_subject(&hex::encode(hash));
        let refs = parts.map(|n| blob(&hash(n)).into()).collect();
        let props = vec![
            (
                urls::BLOB,
                Value::AtomicUrl(blob(blake3::hash(&whole).as_bytes()).into()),
            ),
            (urls::CHUNKS, Value::ResourceArray(refs)),
        ];
        let subject = db
            .create_resource(urls::FILE, drive, "large", Some(props))
            .await
            .unwrap();
        db.get_resource(&subject.as_str().into()).await.unwrap()
    }

    async fn store(name: &str) -> (Db, String) {
        let db = Db::init_temp(name).await.unwrap();
        let (_, drive) = db.setup("Alice").await.unwrap();
        (db, drive)
    }

    fn hashes(requests: &[Vec<u8>]) -> Vec<Hash> {
        requests
            .iter()
            .map(|frame| protocol::decode_blob_request(&frame[1..]).unwrap())
            .collect()
    }

    #[tokio::test]
    async fn a_large_file_is_asked_for_a_few_chunks_at_a_time() {
        let (db, drive) = store("wanted_window").await;
        let resource = file(&db, &drive, 0..200).await;
        // Two are here already, from an earlier version of the file.
        for n in [1, 5] {
            db.put_blob(&hash(n), &bytes(n)).await.unwrap();
        }

        let asked = hashes(&request_file(&db, &resource, &drive).await);
        assert_eq!(asked, [0, 2, 3, 4].map(hash));
        let mut under_way: VecDeque<Hash> = asked.into();
        let mut arrived = 0;
        while let Some(next) = under_way.pop_front() {
            assert!(under_way.len() < CHUNKS_AT_ONCE);
            let n = (0..200).find(|n| hash(*n) == next).unwrap();
            match blob_arrived(&db, &next, &bytes(n)).await {
                Arrived::Stored(requests) => under_way.extend(hashes(&requests)),
                _ => panic!("chunk {n} was asked for"),
            }
            arrived += 1;
        }
        assert_eq!(arrived, 198, "each missing chunk once");
        assert!(!lacks_bytes(&db, &resource).await);
        assert!(request_file(&db, &resource, &drive).await.is_empty());
    }

    #[tokio::test]
    async fn the_whole_is_asked_for_when_the_chunks_brought_nothing() {
        let (db, drive) = store("wanted_whole").await;
        let resource = file(&db, &drive, 0..3).await;
        let whole = resource.blob_hash().unwrap();

        let first = hashes(&request_file(&db, &resource, &drive).await);
        assert_eq!(first, [0, 1, 2].map(hash));
        let second = hashes(&request_file(&db, &resource, &drive).await);
        assert_eq!(second, [hash(0), hash(1), hash(2), whole]);

        // A chunk arrived: this device does have the chunks.
        blob_arrived(&db, &hash(0), &bytes(0)).await;
        let third = hashes(&request_file(&db, &resource, &drive).await);
        assert_eq!(third, [1, 2].map(hash));
        let bytes: Vec<u8> = (0..3).flat_map(bytes).collect();
        assert!(matches!(
            blob_arrived(&db, &whole, &bytes).await,
            Arrived::Stored(_)
        ));
        assert!(!lacks_bytes(&db, &resource).await);
    }

    #[tokio::test]
    async fn only_bytes_that_were_asked_for_and_match_are_stored() {
        let (db, drive) = store("wanted_refusals").await;
        let resource = file(&db, &drive, 0..9).await;
        request_file(&db, &resource, &drive).await;
        assert!(matches!(
            blob_arrived(&db, &hash(8), &bytes(8)).await,
            Arrived::NotAsked
        ));
        assert!(matches!(
            blob_arrived(&db, &hash(0), b"other bytes").await,
            Arrived::Corrupt
        ));
        assert!(!db.has_blob(&hash(0)).await.unwrap());
        // Two devices were asked, and both answer.
        blob_arrived(&db, &hash(1), &bytes(1)).await;
        assert!(matches!(
            blob_arrived(&db, &hash(1), &bytes(1)).await,
            Arrived::Known
        ));
    }

    /// Also after a restart, when nothing remembers what was asked.
    #[tokio::test]
    async fn a_level_sync_finds_files_without_bytes_and_goes_through_them_in_turn() {
        let (db, drive) = store("wanted_repair").await;
        let count = FILES_PER_SYNC as u16 + 8;
        for n in 0..count {
            file(&db, &drive, n * 2..n * 2 + 2).await;
        }
        let here = file(&db, &drive, 1000..1001).await;
        db.put_blob(&hash(1000), &bytes(1000)).await.unwrap();

        let mut asked = HashSet::new();
        for _ in 0..2 {
            let requests = request_missing_files(&db, &drive, None).await;
            asked.extend(hashes(&requests));
        }
        for n in 0..count {
            assert!(asked.contains(&hash(n * 2)), "file {n}");
        }
        assert!(!asked.contains(&here.blob_hash().unwrap()));

        let stranger = db.create_agent(Some("Mallory")).await.unwrap();
        let stranger = ForAgent::from(&stranger);
        for agent in [ForAgent::Public, stranger] {
            let requests = request_missing_files(&db, &drive, Some(&agent)).await;
            assert!(requests.is_empty(), "a request names the hash of a file");
        }
    }

    /// A device that vanishes must not leave its requests behind, and those of
    /// a long transfer must not lapse while it goes on.
    #[tokio::test]
    async fn requests_lapse_once_nothing_arrives_anymore() {
        let long_ago = Instant::now()
            .checked_sub(REQUEST_TTL + Duration::from_secs(1))
            .expect("test host must have been up longer than the TTL");
        let mut wanted = WantedBlobs::default();
        wanted.note(hash(1), "quiet", Some(hash(9)));
        wanted.note(hash(2), "busy", None);
        wanted.queues.insert(
            hash(9),
            Queue {
                chunks: VecDeque::from([hash(3)]),
                used: long_ago,
            },
        );
        wanted.asked.values_mut().for_each(|a| a.at = long_ago);
        wanted.heard.insert("busy".into(), Instant::now());

        wanted.pruned = None;
        wanted.note(hash(4), "new", None);
        assert!(!wanted.asked.contains_key(&hash(1)));
        assert!(wanted.queues.is_empty());
        assert_eq!(wanted.take(&hash(2)).unwrap().drive, "busy");
        assert_eq!(wanted.take(&hash(4)).unwrap().drive, "new");
    }

    #[cfg(feature = "iroh")]
    #[tokio::test]
    async fn a_drive_is_waited_for_whatever_way_it_is_written() {
        let db = Db::init_redb(None).await.unwrap();
        db.note_pending_blob_request(hash(1), "did:ad:somedrive".into());
        for drive in ["did:ad:somedrive", "atomic:somedrive"] {
            assert!(db.waits_for_blobs_since(drive).is_some(), "{drive}");
        }
        assert!(db.waits_for_blobs_since("atomic:other").is_none());
    }
}
