use super::*;
use crate::invite_token::grant_rights;
use crate::vault::{envelope, store::MemoryVaultStore, sync::SegmentKind};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};

const ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn heads(key_epoch: u32) -> Heads {
    Heads {
        drive_pseudonym: ID.into(),
        key_epoch,
        lanes: BTreeMap::new(),
        last_checkpoint: 0,
    }
}

async fn pair(
    db: &Db,
    drive: &Subject,
    owner: &Agent,
    bob: &Agent,
    req: Enrollment,
) -> AtomicResult<StoredKey> {
    let offer = Pairing::issue(db, drive, 2, &[req], ID).await?;
    let received: Pairing = serde_json::from_slice(&serde_json::to_vec(&offer)?)?;
    let reply = received
        .accept(bob, drive, owner.subject.as_str(), 2, "b".repeat(64))
        .await?;
    let post = offer.finish(db, drive, 2, vec![reply])?;
    assert_eq!(post.previous_epoch, 1);
    assert_eq!(post.writers, ["b".repeat(64)]);
    // Same decoder and credential as a personal backup. Neither device
    // needs to retain the pairing offer, a peer key or a NodeKey wrapper.
    let envelope = SecretEnvelope::from_json(&post.envelope)?;
    assert_eq!(envelope.wrappers.len(), 2);
    assert!(envelope
        .wrappers
        .iter()
        .all(|w| w.kind == WrapperKind::AgentSecret));
    let raw = |agent| envelope.unwrap_secret(&Unlock::AgentSecret(&vault_proof(agent)?));
    assert!(raw(owner)? == raw(bob)?);
    assert!(raw(&Agent::new(None)?).is_err());
    Ok(StoredKey {
        drive_pseudonym: ID.into(),
        key_epoch: 2,
        envelope: post.envelope,
    })
}

#[derive(Default)]
struct Meter {
    objects: MemoryVaultStore,
    lists: AtomicUsize,
    gets: AtomicUsize,
    puts: AtomicUsize,
    fail: AtomicBool,
}

impl VaultObjectStore for Meter {
    fn list(&self, prefix: &str) -> AtomicResult<Vec<String>> {
        self.lists.fetch_add(1, Relaxed);
        self.objects.list(prefix)
    }
    fn put(&self, key: &str, bytes: &[u8]) -> AtomicResult<()> {
        self.puts.fetch_add(1, Relaxed);
        if self.fail.swap(false, Relaxed) {
            return Err("Offline".into());
        }
        self.objects.put(key, bytes)
    }
    fn get(&self, key: &str) -> AtomicResult<Vec<u8>> {
        self.gets.fetch_add(1, Relaxed);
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
    let req = Enrollment::sign(&bob, &drive, &owner, 2).await?;
    assert!(
        Pairing::issue(&a, &Subject::from_raw(&home, None), 2, &[], ID)
            .await
            .is_err()
    );
    assert!(
        Pairing::issue(&a, &drive, 2, std::slice::from_ref(&req), ID)
            .await
            .is_err()
    );
    grant_rights(req.writer(), drive.as_str(), true, &a).await?;
    let grant = pair(&a, &drive, &alice, &bob, req).await?;
    let heads = heads(2);
    let received: StoredKey = serde_json::from_slice(&serde_json::to_vec(&grant)?)?;
    let mut left = Session::connect(&a, drive.clone(), &owner, 2, ID, &grant, [1; 32])?;
    let mut right = Session::connect(&b, drive.clone(), &owner, 2, ID, &received, [2; 32])?;
    let vault = Meter::default();
    let first = add(&a, &drive, "first feeding").await;
    assert!(right.flush(&vault, &heads).await.is_err());
    // A staged object that never reaches /confirm-upload must be retried.
    let staging = MemoryVaultStore::new();
    let interrupted = left.prepare(&staging, &heads).await?.unwrap();
    let name = interrupted.summary.object_key.clone();
    drop(interrupted);
    assert!(left.pending());
    let initial = left.flush(&vault, &heads).await?.unwrap();
    assert_eq!(initial.kind, SegmentKind::Checkpoint);
    assert_eq!(initial.object_key, name);
    assert!(!left.pending());
    assert!(right.flush(&vault, &heads).await?.is_none());
    assert!(b.get_resource_shallow(&first).is_ok());
    assert!(b.get_resource_shallow(&alice.subject).is_err());
    assert!(b
        .get_resource_shallow(&Subject::from_raw(&home, None))
        .is_err());
    assert!(Pairing::issue(&b, &drive, 3, &[], ID).await.is_err());

    let lists = vault.lists.load(Relaxed);
    for _ in 0..1440 {
        assert!(left.flush(&vault, &heads).await?.is_none());
        assert!(right.flush(&vault, &heads).await?.is_none());
    }
    assert_eq!(vault.lists.load(Relaxed), lists);
    // Bob's download, and the owner's own bytes for the upload request.
    assert_eq!(vault.gets.load(Relaxed), 2);
    assert_eq!(vault.puts.load(Relaxed), 1);

    let one = add(&a, &drive, "nap without network").await;
    let two = add(&b, &drive, "milk without network").await;
    left.signal();
    left.signal();
    right.signal();
    vault.fail.store(true, Relaxed);
    assert!(left.flush(&vault, &heads).await.is_err());
    let delta = left.flush(&vault, &heads).await?.unwrap();
    assert_eq!(delta.kind, SegmentKind::Pack);
    let other = right.flush(&vault, &heads).await?.unwrap();
    assert_eq!(other.kind, SegmentKind::Pack);
    assert!(b.get_resource_shallow(&one).is_ok());
    drop(left);
    let mut resumed = Session::connect(&a, drive.clone(), &owner, 2, ID, &grant, [1; 32])?;
    assert!(resumed.flush(&vault, &heads).await?.is_none());
    assert!(a.get_resource_shallow(&two).is_ok());
    assert_eq!(vault.gets.load(Relaxed), 6);
    assert_eq!(vault.objects.len(), 3);
    eprintln!(
        "sealed bytes: checkpoint {}, edits {} and {}",
        initial.sealed_bytes, delta.sealed_bytes, other.sealed_bytes
    );

    let next = Pairing::issue(&a, &drive, 3, &[], ID)
        .await?
        .finish(&a, &drive, 3, vec![])?;
    let next = StoredKey {
        drive_pseudonym: ID.into(),
        key_epoch: 3,
        envelope: next.envelope,
    };
    let mut heads = heads;
    heads.key_epoch = 3;
    heads.last_checkpoint = 1;
    heads.lanes.insert(hex::encode([1; 32]), 1);
    right.signal();
    assert!(right.flush(&vault, &heads).await.is_err());
    // The host filters /objects by key_epoch before staging a new pass.
    let vault = Meter::default();
    assert!(Session::connect(&b, drive.clone(), &owner, 3, ID, &next, [2; 32]).is_err());
    assert!(Session::connect(&b, drive.clone(), &owner, 3, ID, &grant, [2; 32]).is_err());
    let mut rotated = Session::connect(&a, drive.clone(), &owner, 3, ID, &next, [1; 32])?;
    add(&a, &drive, "new private event").await;
    let fresh = rotated.flush(&vault, &heads).await?.unwrap();
    assert_eq!(fresh.kind, SegmentKind::Checkpoint);
    assert_eq!(grant.drive_pseudonym, next.drive_pseudonym);
    assert_eq!(parse_checkpoint_key(&fresh.object_key), Some(2));
    let bytes = vault.objects.get(&fresh.object_key)?;
    assert!(envelope::open(&rotated.key, &bytes).is_ok());
    // Changing only the epoch label on the old key must not restore access.
    let old = DriveVaultKey::from_bytes(*right.key.expose_secret(), 3);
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
    let mut req = Enrollment::sign(&bob, &drive, &owner, 2).await?;
    grant_rights(req.writer(), drive.as_str(), false, &a).await?;
    assert!(
        Pairing::issue(&a, &drive, 2, std::slice::from_ref(&req), ID)
            .await
            .is_err()
    );
    grant_rights(req.writer(), drive.as_str(), true, &a).await?;
    grant_rights(req.writer(), other.as_str(), true, &a).await?;
    assert!(
        Pairing::issue(&a, &other, 2, std::slice::from_ref(&req), ID)
            .await
            .is_err()
    );
    assert!(
        Pairing::issue(&a, &drive, 3, std::slice::from_ref(&req), ID)
            .await
            .is_err()
    );
    let grant = Pairing::issue(&a, &drive, 2, std::slice::from_ref(&req), ID).await?;
    for (actor, target, creator) in [
        (&stranger, &drive, owner.as_str()),
        (&bob, &other, owner.as_str()),
        (&bob, &drive, stranger.subject.as_str()),
    ] {
        assert!(grant
            .accept(actor, target, creator, 2, "b".repeat(64))
            .await
            .is_err());
    }
    let mut receipt = grant
        .accept(&bob, &drive, &owner, 2, "b".repeat(64))
        .await?;
    receipt.writer_id = "a".repeat(64);
    assert!(grant.finish(&a, &drive, 2, vec![receipt]).is_err());
    req.member.hybrid_key = member(&stranger)?.hybrid_key;
    assert!(Pairing::issue(&a, &drive, 2, &[req], ID).await.is_err());
    Ok(())
}

/// Whoever has a key that Bob replaced is not let in as Bob.
#[tokio::test]
async fn a_replaced_key_enrolls_nobody() -> AtomicResult<()> {
    let a = Db::init_temp("shared_replaced").await?;
    let (alice, _) = a.setup("alice").await?;
    let bob = crate::agent_log::make::Owner::new();
    let owner = alice.subject.to_string();
    let drive = Subject::from_raw(&a.create_drive("family").await?, None);
    let old = Enrollment::sign(&bob.agent(0), &drive, &owner, 2).await?;
    grant_rights(old.writer(), drive.as_str(), true, &a).await?;
    let issue = || Pairing::issue(&a, &drive, 2, std::slice::from_ref(&old), ID);
    issue().await?;
    a.set_accept_agent_logs(true);
    a.merge_agent_log(&bob.log(1), true)?;
    assert!(issue().await.is_err());
    let new = Enrollment::sign(&bob.agent(1), &drive, &owner, 2).await?;
    let offer = Pairing::issue(&a, &drive, 2, &[new], ID).await?;

    // Nor is an offer taken that is signed with a key that Alice replaced.
    let b = Db::init_temp("shared_replaced_writer").await?;
    b.set_accept_agent_logs(true);
    let bob = bob.agent(1);
    let accept = || offer.accept_in(&b, &bob, &drive, &owner, 2, "b".repeat(64));
    accept().await?;
    let alice = crate::agent_log::make::Owner::of(alice);
    b.merge_agent_log(&alice.log(1), true)?;
    let refused = accept().await.err().unwrap();
    assert!(refused.to_string().contains("signature"), "{refused}");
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
    let req = Enrollment::sign(&bob, &drive, &owner, 2).await?;
    grant_rights(req.writer(), drive.as_str(), true, &a).await?;
    let grant = pair(&a, &drive, &alice, &bob, req).await?;
    let heads = heads(2);
    let path = std::env::temp_dir().join(format!(
        "atomic-family-{}",
        hex::encode(rand::random::<[u8; 16]>())
    ));
    let vault = || FilesystemVaultStore::new(&path);
    let page = Subject::from_raw(
        &a.create_resource(urls::CHAT_LOG, drive.as_str(), "day", None)
            .await?,
        None,
    );
    let connect = |db, lane| Session::connect(db, drive.clone(), &owner, 2, ID, &grant, [lane; 32]);
    connect(&a, 1)?.flush(&vault(), &heads).await?;
    connect(&b, 2)?.flush(&vault(), &heads).await?;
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
        let sent = connect(db, lane)?.flush(&vault(), &heads).await?.unwrap();
        assert_eq!(sent.kind, SegmentKind::Pack);
        eprintln!("single day entry: {} sealed bytes", sent.sealed_bytes);
    }
    for (db, lane) in [(&a, 1), (&b, 2)] {
        assert!(connect(db, lane)?.flush(&vault(), &heads).await?.is_none());
        let mut resource = db.get_resource(&page).await?;
        for (k, entry) in &keys {
            let got = resource.live_doc()?.get_entry(k).unwrap();
            assert_eq!(Entry::from_loro(&got).as_ref(), Some(entry));
        }
    }
    std::fs::remove_dir_all(path).unwrap();
    Ok(())
}
