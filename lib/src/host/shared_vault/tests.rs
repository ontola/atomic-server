use super::*;
use crate::invite_token::grant_rights;
use crate::vault::{envelope, store::MemoryVaultStore, sync::SegmentKind};
use std::cell::Cell;

#[derive(Default)]
struct Meter {
    objects: MemoryVaultStore,
    lists: Cell<usize>,
    gets: Cell<usize>,
    puts: Cell<usize>,
    fail: Cell<bool>,
}

impl VaultObjectStore for Meter {
    fn list(&self, prefix: &str) -> AtomicResult<Vec<String>> {
        self.lists.set(self.lists.get() + 1);
        self.objects.list(prefix)
    }
    fn put(&self, key: &str, bytes: &[u8]) -> AtomicResult<()> {
        self.puts.set(self.puts.get() + 1);
        if self.fail.replace(false) {
            return Err("Offline".into());
        }
        self.objects.put(key, bytes)
    }
    fn get(&self, key: &str) -> AtomicResult<Vec<u8>> {
        self.gets.set(self.gets.get() + 1);
        self.objects.get(key)
    }
}

async fn add(db: &Db, drive: &Subject, text: &str) -> Subject {
    let id = db
        .create_resource(
            "https://atomicdata.dev/classes/Folder",
            drive.as_str(),
            text,
            None,
        )
        .await
        .unwrap();
    Subject::from_raw(&id, None)
}

#[tokio::test]
async fn separate_accounts_offline_writes_idle_and_rotation() -> AtomicResult<()> {
    let a = Db::init_temp("shared_owner").await?;
    let b = Db::init_temp("shared_writer").await?;
    let (alice, home) = a.setup("alice").await?;
    let (bob, _) = b.setup("bob").await?;
    let owner = alice.subject.to_string();
    let drive = Subject::from_raw(&a.create_drive("family").await?, None);
    let req = Enrollment::sign(&bob, &drive, &owner, 1).await?;
    assert!(Grant::issue(&a, &Subject::from_raw(&home, None), 1, &[])
        .await
        .is_err());
    assert!(Grant::issue(&a, &drive, 1, std::slice::from_ref(&req))
        .await
        .is_err());
    grant_rights(req.writer(), drive.as_str(), true, &a).await?;
    let grant = Grant::issue(&a, &drive, 1, &[req]).await?;
    let received: Grant = serde_json::from_slice(&serde_json::to_vec(&grant)?)?;
    let mut left = Session::connect(&a, drive.clone(), &owner, 1, &grant, [1; 32])?;
    let mut right = Session::connect(&b, drive.clone(), &owner, 1, &received, [2; 32])?;
    let vault = Meter::default();
    let first = add(&a, &drive, "first feeding").await;
    assert!(right.flush(&vault).await.is_err());
    let initial = left.flush(&vault).await?.unwrap();
    assert_eq!(initial.kind, SegmentKind::Checkpoint);
    assert!(right.flush(&vault).await?.is_none());
    assert!(b.get_resource_shallow(&first).is_ok());
    assert!(b.get_resource_shallow(&alice.subject).is_err());
    assert!(b
        .get_resource_shallow(&Subject::from_raw(&home, None))
        .is_err());
    assert!(Grant::issue(&b, &drive, 2, &[]).await.is_err());

    let lists = vault.lists.get();
    for _ in 0..1440 {
        assert!(left.flush(&vault).await?.is_none());
        assert!(right.flush(&vault).await?.is_none());
    }
    assert_eq!(vault.lists.get(), lists);
    assert_eq!(vault.gets.get(), 1);
    assert_eq!(vault.puts.get(), 1);

    let one = add(&a, &drive, "nap without network").await;
    let two = add(&b, &drive, "milk without network").await;
    left.signal();
    left.signal();
    right.signal();
    vault.fail.set(true);
    assert!(left.flush(&vault).await.is_err());
    let delta = left.flush(&vault).await?.unwrap();
    assert_eq!(delta.kind, SegmentKind::Pack);
    let other = right.flush(&vault).await?.unwrap();
    assert_eq!(other.kind, SegmentKind::Pack);
    assert!(b.get_resource_shallow(&one).is_ok());
    drop(left);
    let mut resumed = Session::connect(&a, drive.clone(), &owner, 1, &grant, [1; 32])?;
    assert!(resumed.flush(&vault).await?.is_none());
    assert!(a.get_resource_shallow(&two).is_ok());
    assert_eq!(vault.gets.get(), 3);
    assert_eq!(vault.objects.len(), 3);
    eprintln!(
        "sealed bytes: checkpoint {}, edits {} and {}",
        initial.sealed_bytes, delta.sealed_bytes, other.sealed_bytes
    );

    let next = Grant::issue(&a, &drive, 2, &[]).await?;
    assert!(Session::connect(&b, drive.clone(), &owner, 2, &next, [2; 32]).is_err());
    assert!(Session::connect(&b, drive.clone(), &owner, 2, &grant, [2; 32]).is_err());
    let mut rotated = Session::connect(&a, drive.clone(), &owner, 2, &next, [1; 32])?;
    add(&a, &drive, "new private event").await;
    let fresh = rotated.flush(&vault).await?.unwrap();
    assert_eq!(fresh.kind, SegmentKind::Checkpoint);
    assert_ne!(grant.namespace, next.namespace);
    let bytes = vault.objects.get(&fresh.object_key)?;
    assert!(envelope::open(&rotated.key, &bytes).is_ok());
    // Changing only the epoch label on the old key must not restore access.
    let old = DriveVaultKey::from_bytes(*right.key.expose_secret(), 2);
    assert!(envelope::open(&old, &bytes).is_err());
    Ok(())
}

#[tokio::test]
async fn requires_signed_membership_for_this_drive_owner_and_epoch() -> AtomicResult<()> {
    let a = Db::init_temp("shared_binding").await?;
    let (alice, _) = a.setup("alice").await?;
    let bob = Agent::new(Some("bob"))?;
    let stranger = Agent::new(Some("mallory"))?;
    let owner = alice.subject.to_string();
    let drive = Subject::from_raw(&a.create_drive("family").await?, None);
    let other = Subject::from_raw(&a.create_drive("work").await?, None);
    let mut req = Enrollment::sign(&bob, &drive, &owner, 1).await?;
    grant_rights(req.writer(), drive.as_str(), false, &a).await?;
    assert!(Grant::issue(&a, &drive, 1, std::slice::from_ref(&req))
        .await
        .is_err());
    grant_rights(req.writer(), drive.as_str(), true, &a).await?;
    grant_rights(req.writer(), other.as_str(), true, &a).await?;
    assert!(Grant::issue(&a, &other, 1, std::slice::from_ref(&req))
        .await
        .is_err());
    assert!(Grant::issue(&a, &drive, 2, std::slice::from_ref(&req))
        .await
        .is_err());
    let mut grant = Grant::issue(&a, &drive, 1, std::slice::from_ref(&req)).await?;
    assert!(grant.open(&stranger, &drive, &owner, 1).is_err());
    assert!(grant.open(&bob, &other, &owner, 1).is_err());
    assert!(grant
        .open(&bob, &drive, stranger.subject.as_str(), 1)
        .is_err());
    grant.namespace.push('0');
    assert!(grant.open(&bob, &drive, &owner, 1).is_err());
    req.member.hybrid_key = member(&stranger)?.hybrid_key;
    assert!(Grant::issue(&a, &drive, 1, &[req]).await.is_err());
    Ok(())
}

/// Both parents append offline to the same day page. Each pass uses a fresh
/// filesystem handle, as if neither writer stays online between passes.
#[tokio::test]
async fn offline_entries_on_one_day_page_survive_a_missed_notification() -> AtomicResult<()> {
    use crate::chat_log::{new_entry_key, Entry};
    use crate::vault::store::FilesystemVaultStore;
    let a = Db::init_temp("day_a").await?;
    let b = Db::init_temp("day_b").await?;
    let (alice, _) = a.setup("alice").await?;
    let (bob, _) = b.setup("bob").await?;
    let owner = alice.subject.to_string();
    let drive = Subject::from_raw(&a.create_drive("family").await?, None);
    let req = Enrollment::sign(&bob, &drive, &owner, 1).await?;
    grant_rights(req.writer(), drive.as_str(), true, &a).await?;
    let grant = Grant::issue(&a, &drive, 1, &[req]).await?;
    let path = std::env::temp_dir().join(format!("atomic-family-{}", grant.namespace));
    let vault = || FilesystemVaultStore::new(&path);
    let page = Subject::from_raw(
        &a.create_resource(urls::CHAT_LOG, drive.as_str(), "day", None)
            .await?,
        None,
    );
    let connect = |db, lane| Session::connect(db, drive.clone(), &owner, 1, &grant, [lane; 32]);
    connect(&a, 1)?.flush(&vault()).await?;
    connect(&b, 2)?.flush(&vault()).await?;
    let mut keys = Vec::new();
    for (db, text) in [(&a, "feeding"), (&b, "sleep")] {
        let now = crate::utils::now();
        let k = new_entry_key(now);
        let mut entry = Entry::new(db.get_default_agent()?.subject.to_string(), text, now);
        entry.extra.insert("startMs".into(), now.into());
        let mut resource = db.get_resource(&page).await?;
        let doc = resource.live_doc()?;
        doc.put_entry(&k, &entry)?;
        doc.commit();
        resource.save_locally(db).await?;
        keys.push((k, entry));
    }
    for (db, lane) in [(&a, 1), (&b, 2)] {
        let sent = connect(db, lane)?.flush(&vault()).await?.unwrap();
        assert_eq!(sent.kind, SegmentKind::Pack);
        eprintln!("single day entry: {} sealed bytes", sent.sealed_bytes);
    }
    for (db, lane) in [(&a, 1), (&b, 2)] {
        assert!(connect(db, lane)?.flush(&vault()).await?.is_none());
        let mut resource = db.get_resource(&page).await?;
        for (k, entry) in &keys {
            let got = resource.live_doc()?.get_entry(k).unwrap();
            assert_eq!(Entry::from_loro(&got).as_ref(), Some(entry));
        }
    }
    std::fs::remove_dir_all(path).unwrap();
    Ok(())
}
