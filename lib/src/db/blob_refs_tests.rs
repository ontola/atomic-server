use super::*;
use crate::db::{
    blob_backend::{BlobBackend, RedbBlobBackend},
    blob_gc::BlobGcOptions,
};
use async_trait::async_trait;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};

/// Hash of a blob of `size` bytes; another `n` gives other bytes.
async fn stored(db: &Db, n: u8, size: usize) -> String {
    let bytes = vec![n; size];
    let hash = blake3::hash(&bytes);
    db.put_blob(hash.as_bytes(), &bytes).await.unwrap();
    hash.to_hex().to_string()
}

fn list(references: &[&str]) -> Value {
    Value::ResourceArray(references.iter().map(|r| SubResource::from(*r)).collect())
}

fn blob(hash: &str) -> String {
    format!("atomic:blob:{hash}")
}

/// A File, written as a row without the checks of a commit.
async fn file(db: &Db, parent: &str, props: Vec<(&str, Value)>) -> String {
    let subject = db
        .create_resource(urls::FILE, parent, "file", None)
        .await
        .unwrap();
    let mut file = db.get_resource(&subject.as_str().into()).await.unwrap();
    for (property, value) in props {
        file.set_unsafe(property.into(), value).unwrap();
    }
    db.add_resource_opts(&file, false, true, true)
        .await
        .unwrap();
    subject
}

/// The blob bytes of a drive. The breakdown has to say the same.
async fn usage(db: &Db, drive: &str) -> u64 {
    let drives = [drive.to_string()];
    let total = db.per_drive_usage(&drives).await.unwrap().remove(0);
    let rows = db.drive_usage_breakdown(drive).await.unwrap();
    assert_eq!(
        rows.iter().map(|row| row.blob_bytes).sum::<u64>(),
        total.blob_bytes
    );
    assert_eq!(rows.len() as u64, total.resource_count);
    assert_eq!(
        rows.iter().map(|row| row.loro_bytes).sum::<u64>(),
        total.loro_bytes
    );
    total.blob_bytes
}

async fn setup() -> (Db, String) {
    let db = Db::init_redb(None).await.unwrap();
    let (_, drive) = db.setup("Alice").await.unwrap();
    (db, drive)
}

#[tokio::test]
async fn every_blob_of_a_drive_counts_once() {
    let (db, drive) = setup().await;
    let other = db.create_drive("Other").await.unwrap();
    let whole = blob(&stored(&db, 1, 1_000).await);
    let one = blob(&stored(&db, 2, 200).await);
    let two = blob(&stored(&db, 3, 30).await);
    let absent = blob(&"ab".repeat(32));

    // Chunks next to a whole, one of them named twice.
    let props = vec![
        (urls::BLOB, Value::AtomicUrl(whole.as_str().into())),
        (urls::CHUNKS, list(&[&one, &two, &one])),
    ];
    file(&db, &drive, props).await;
    assert_eq!(usage(&db, &drive).await, 1_230);

    // Only chunks. One is shared, and one that is not here is unknown.
    let three = blob(&stored(&db, 4, 4).await);
    let props = vec![(urls::CHUNKS, list(&[&one, &absent, &three]))];
    file(&db, &drive, props).await;
    assert_eq!(usage(&db, &drive).await, 1_234);

    // Entries that are no blob do not hide the ones that are.
    let five = blob(&stored(&db, 5, 50_000).await);
    let nested = SubResource::Nested(PropVals::new());
    let Value::ResourceArray(mut entries) =
        list(&["atomic:blob:nonsense", "https://example.com/x", &five])
    else {
        unreachable!()
    };
    entries.insert(0, nested);
    let props = vec![(urls::CHUNKS, Value::ResourceArray(entries))];
    file(&db, &drive, props).await;
    assert_eq!(usage(&db, &drive).await, 51_234);

    // Each drive counts what it names, also when another one has it too.
    file(&db, &other, vec![(urls::CHUNKS, list(&[&one]))]).await;
    assert_eq!(usage(&db, &other).await, 200);
    let both = [drive.clone(), other.clone()];
    for row in db.per_drive_usage(&both).await.unwrap() {
        let expected = if row.drive_subject == drive {
            51_234
        } else {
            200
        };
        assert_eq!(row.blob_bytes, expected);
    }
}

#[tokio::test]
async fn whatever_a_resource_can_be_found_by_counts() {
    let (db, _) = setup().await;
    let mut found = 0;
    for (n, property) in BLOB_PROPERTIES.into_iter().enumerate() {
        type Form = fn(&str) -> Value;
        let forms: [Form; 13] = [
            |hash| Value::AtomicUrl(blob(hash).into()),
            |hash| Value::AtomicUrl(format!("did:ad:blob:{hash}").into()),
            |hash| Value::AtomicUrl(blob(&hash.to_uppercase()).into()),
            |hash| Value::AtomicUrl(format!("{}?drive=x", blob(hash)).into()),
            |hash| Value::String(blob(hash)),
            |hash| Value::String(format!(r#"["{}"]"#, blob(hash))),
            |hash| Value::Markdown(blob(hash)),
            |hash| Value::Uri(blob(hash)),
            |hash| Value::Slug(blob(hash)),
            |hash| Value::Json(blob(hash).into()),
            |hash| Value::NestedResource(blob(hash).as_str().into()),
            |hash| list(&[&format!("did:ad:blob:{hash}")]),
            |hash| list(&[&blob(&hash.to_uppercase())]),
        ];
        for (m, form) in forms.into_iter().enumerate() {
            let drive = db.create_drive("One form").await.unwrap();
            let hash = stored(&db, (n * 20 + m) as u8, 77).await;
            file(&db, &drive, vec![(property, form(&hash))]).await;
            let mut names = 0;
            for spelling in [hash.clone(), hash.to_uppercase()] {
                names += db.resources_naming_blob(&spelling).await.unwrap().len();
            }
            if names > 0 {
                found += 1;
                assert_eq!(usage(&db, &drive).await, 77, "{property} {m}");
            }
        }
    }
    assert!(found >= 16, "{found} forms are found");
}

/// A commit may name a drive while its parent is not here, or it has none.
#[tokio::test]
async fn a_file_that_only_names_its_drive_counts_there() {
    let (db, drive) = setup().await;
    let other = db.create_drive("Other").await.unwrap();
    let hash = stored(&db, 1, 100).await;
    let props = |parent: &str| {
        vec![
            (urls::PARENT, Value::AtomicUrl(parent.into())),
            (urls::DRIVE_PROP, Value::AtomicUrl(drive.as_str().into())),
            (urls::CHUNKS, list(&[&blob(&hash)])),
        ]
    };
    // Moved to another drive, with the stamp still behind.
    file(&db, &drive, props(&other)).await;
    assert_eq!(usage(&db, &drive).await, 0);
    assert_eq!(usage(&db, &other).await, 100);

    let lost = file(&db, &drive, props("did:ad:nothere")).await;
    assert_eq!(usage(&db, &drive).await, 100);
    // What is under it is no closer to the drive.
    let hash = stored(&db, 2, 20).await;
    let mut under = props(&lost);
    under[2].1 = list(&[&blob(&hash)]);
    file(&db, &drive, under).await;
    assert_eq!(usage(&db, &drive).await, 120);
}

/// The local tree, with every size request counted.
struct Counting {
    inner: RedbBlobBackend,
    asked: AtomicUsize,
    under_way: AtomicUsize,
    most: AtomicUsize,
    refuses: Mutex<bool>,
}

#[async_trait]
impl BlobBackend for Counting {
    async fn get(&self, key: &[u8]) -> AtomicResult<Option<Vec<u8>>> {
        self.inner.get(key).await
    }
    async fn put(&self, key: &[u8], bytes: &[u8]) -> AtomicResult<()> {
        self.inner.put(key, bytes).await
    }
    async fn size(&self, key: &[u8]) -> AtomicResult<Option<u64>> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let now = self.under_way.fetch_add(1, Ordering::SeqCst) + 1;
        self.most.fetch_max(now, Ordering::SeqCst);
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        self.under_way.fetch_sub(1, Ordering::SeqCst);
        if *self.refuses.lock().unwrap() {
            return Err("403 Forbidden".into());
        }
        self.inner.size(key).await
    }
    async fn list(&self) -> AtomicResult<Vec<crate::db::blob_backend::BlobInfo>> {
        self.inner.list().await
    }
    async fn delete(&self, key: &[u8]) -> AtomicResult<()> {
        self.inner.delete(key).await
    }
    async fn modified_ms(&self, key: &[u8]) -> AtomicResult<Option<i64>> {
        self.inner.modified_ms(key).await
    }
}

#[tokio::test]
async fn a_size_is_asked_for_once_until_the_blob_is_deleted() {
    let (mut db, drive) = setup().await;
    let backend = Arc::new(Counting {
        inner: RedbBlobBackend::new(db.kv.clone()),
        asked: Default::default(),
        under_way: Default::default(),
        most: Default::default(),
        refuses: Mutex::new(true),
    });
    db.blob_backend = Some(backend.clone());
    let asked = || backend.asked.swap(0, Ordering::SeqCst);
    let mut chunks = Vec::new();
    for n in 0..60 {
        chunks.push(blob(&stored(&db, n, 10).await));
    }
    let late = blake3::hash(&[99; 10]).to_hex().to_string();
    chunks.push(blob(&late));
    let references: Vec<&str> = chunks.iter().map(String::as_str).collect();
    let subject = file(&db, &drive, vec![(urls::CHUNKS, list(&references))]).await;
    let drives = [drive.clone()];
    let bytes = || async { db.per_drive_usage(&drives).await.unwrap()[0].blob_bytes };

    // An error is not remembered.
    assert_eq!((bytes().await, asked()), (0, 61));
    *backend.refuses.lock().unwrap() = false;
    assert_eq!((bytes().await, asked()), (600, 61));
    assert_eq!(backend.most.load(Ordering::SeqCst), LOOKUPS_AT_ONCE);
    // Nor is that a blob is not here.
    assert_eq!((bytes().await, asked()), (600, 1));
    assert_eq!(stored(&db, 99, 10).await, late);
    assert_eq!((bytes().await, asked()), (610, 1));
    assert_eq!((bytes().await, asked()), (610, 0));

    // Garbage collection takes the bytes and what is known of them.
    db.remove_resource(&subject.as_str().into()).await.unwrap();
    let options = BlobGcOptions::new(std::time::Duration::ZERO);
    assert_eq!(db.gc_blobs(&options).await.unwrap().deleted, 61);
    file(&db, &drive, vec![(urls::CHUNKS, list(&references))]).await;
    asked();
    assert_eq!((bytes().await, asked()), (0, 61));
}

#[test]
fn a_bounded_number_of_sizes_is_kept() {
    let mut sizes = BlobSizes::default();
    let hash = |n: usize| *blake3::hash(&n.to_le_bytes()).as_bytes();
    for n in 0..3 * GENERATION {
        sizes.insert(hash(n), n as u64);
        // In use, so it stays.
        assert_eq!(sizes.get(&hash(0)), Some(0));
    }
    assert!(sizes.new.len() + sizes.old.len() <= 2 * GENERATION);
    assert_eq!(sizes.get(&hash(1)), None);
    assert_eq!(sizes.get(&hash(3 * GENERATION - 1)), Some(299_999));
    sizes.forget(&hash(0));
    assert_eq!(sizes.get(&hash(0)), None);
}
