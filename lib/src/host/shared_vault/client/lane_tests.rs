//! Lanes, copied and restored databases, lost answers, and closing the vault
//! to a writer without a new key.

use super::tests::*;
use super::*;
use crate::host::shared_vault::exchange::tests::pair_all;
use crate::invite_token::grant_rights;
use crate::vault::sync::{write_lane_state, LaneState};

const STEPS: [&str; 3] = ["upload-urls", "PUT", "confirm-upload"];

fn lane(db: &Db) -> String {
    OwnLane::read(db, VAULT).unwrap().lane
}

/// Decide whether the next pass of this device is a checkpoint.
fn pace(db: &Db, change: impl Fn(&mut LaneState)) {
    let mut state = read_lane_state(db, VAULT, &lane(db));
    change(&mut state);
    write_lane_state(db, VAULT, &lane(db), &state);
}

impl Family {
    /// The owner's or the writer's phone.
    fn side(&self, owner: bool) -> (&Db, &Account) {
        match owner {
            true => (&self.a, &self.phone_a),
            false => (&self.b, &self.phone_b),
        }
    }
    /// A device that starts out with the drive and nothing else.
    async fn tablet(&self) -> AtomicResult<Db> {
        let tablet = Db::init_redb(Some("https://localhost".into())).await?;
        tablet.populate().await?;
        tablet.set_default_agent(self.a.get_default_agent()?);
        let root = self.a.get_resource(&self.drive).await?;
        tablet.add_resource_opts(&root, false, true, true).await?;
        Ok(tablet)
    }
    /// Each device passes twice, and then they all hold exactly `texts`.
    async fn all_have(&self, others: &[(&Db, &Account)], texts: &[&str]) -> AtomicResult<()> {
        let mut devices = vec![(&self.a, &self.phone_a), (&self.b, &self.phone_b)];
        devices.extend(others);
        for _ in 0..2 {
            for (db, phone) in &devices {
                sync(db, *phone, &self.drive, true).await?;
            }
        }
        let mut texts = texts.to_vec();
        texts.sort();
        for (n, (db, _)) in devices.iter().enumerate() {
            assert_eq!(self.entries(db).await?, texts, "device {n}");
        }
        Ok(())
    }
}

/// Two phones that share a log, with the first entries stored.
async fn started(name: &str) -> AtomicResult<Family> {
    let f = family(name).await?;
    f.cloud().prunes = true;
    f.pair().await?;
    f.log(&f.a, "start").await?;
    f.log(&f.b, "hello").await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    f.sync_a(false).await?;
    Ok(f)
}

/// Two copies of one install and the other phone each write in turn. Every
/// pass may publish a checkpoint, after which the service prunes.
async fn a_copy_writes_along(name: &str, of_owner: bool) -> AtomicResult<()> {
    let f = started(name).await?;
    let (original, phone) = f.side(of_owner);
    let copy = copy(original).await?;
    let mut all = vec!["hello".to_string(), "start".to_string()];
    for round in 0..12 {
        for (db, who) in [(&f.a, "a"), (&copy, "copy"), (&f.b, "b")] {
            let text = format!("{round:02} {who}");
            f.log(db, &text).await?;
            all.push(text);
        }
        // Some passes of the copies run one after another without a pass of
        // the third phone in between.
        sync(&copy, phone, &f.drive, true).await?;
        f.sync_a(true).await?;
        if round % 3 == 0 {
            f.sync_b(true).await?;
        }
    }
    assert_ne!(lane(original), lane(&copy));
    assert!(f.cloud().checkpoints.len() > 1, "nothing was pruned");
    let all: Vec<&str> = all.iter().map(String::as_str).collect();
    f.all_have(&[(&copy, phone)], &all).await?;
    // A device that comes in now reads what is left in the vault.
    let tablet = f.tablet().await?;
    pair_all(&f, &[(&tablet, &f.phone_a)]).await?;
    f.all_have(&[(&tablet, &f.phone_a)], &all).await
}

#[tokio::test]
async fn a_copy_of_the_owners_phone_loses_no_edit() -> AtomicResult<()> {
    a_copy_writes_along("vault_lane_copy_owner", true).await
}

#[tokio::test]
async fn a_copy_of_a_writers_phone_loses_no_edit() -> AtomicResult<()> {
    a_copy_writes_along("vault_lane_copy_writer", false).await
}

/// The database is put back from an earlier copy: it reads what it wrote
/// itself since, and goes on in another lane.
#[tokio::test]
async fn a_restored_database_reads_what_it_wrote_since() -> AtomicResult<()> {
    for owner in [true, false] {
        let mut f = started(&format!("vault_lane_restored_{owner}")).await?;
        let backup = copy(f.side(owner).0).await?;
        let mut all = vec!["hello".to_string(), "start".to_string()];
        for n in 0..6 {
            let text = format!("since {n}");
            f.log(f.side(owner).0, &text).await?;
            all.push(text);
            f.sync_a(true).await?;
            f.sync_b(true).await?;
        }
        let before = lane(&backup);
        match owner {
            true => f.a = backup,
            false => f.b = backup,
        }
        f.log(f.side(owner).0, "restored").await?;
        all.push("restored".into());
        let all: Vec<&str> = all.iter().map(String::as_str).collect();
        f.all_have(&[], &all).await?;
        assert_ne!(lane(f.side(owner).0), before);
    }
    Ok(())
}

/// Whatever request of an upload fails, or is done without an answer, the next
/// pass sends the same bytes under the same number.
#[tokio::test]
async fn an_unfinished_segment_is_finished_in_its_lane() -> AtomicResult<()> {
    for owner in [true, false] {
        let f = started(&format!("vault_lane_answers_{owner}")).await?;
        let (db, phone) = f.side(owner);
        // Checkpoints have their own test.
        pace(db, |state| state.last_checkpoint_bytes = u64::MAX);
        let before = lane(db);
        let mut texts = vec!["hello".to_string(), "start".to_string()];
        for step in STEPS {
            for lost in [true, false] {
                let text = format!("{step} {lost}");
                f.log(db, &text).await?;
                texts.push(text);
                match lost {
                    true => f.cloud().lose = Some(step),
                    false => f.cloud().fail = Some(step),
                }
                f.cloud().bodies.clear();
                assert!(sync(db, phone, &f.drive, true).await.is_err());
                let first = std::mem::take(&mut f.cloud().bodies);
                // Also when the host has nothing new to report.
                assert!(sync(db, phone, &f.drive, false).await?.uploaded);
                let asked = |bodies: Vec<(String, Json)>| {
                    let mut bodies = bodies.into_iter();
                    bodies.find(|(path, _)| path.ends_with("upload-urls"))
                };
                let again = std::mem::take(&mut f.cloud().bodies);
                assert_eq!(asked(again), asked(first), "{step}");
            }
        }
        assert_eq!(lane(db), before);
        assert!(Outbox::read(db, VAULT)?.is_none());
        let texts: Vec<&str> = texts.iter().map(String::as_str).collect();
        f.all_have(&[], &texts).await?;
    }
    Ok(())
}

#[tokio::test]
async fn a_checkpoint_without_an_answer_loses_no_edit() -> AtomicResult<()> {
    let f = family("vault_lane_checkpoint").await?;
    f.cloud().prunes = true;
    f.pair().await?;
    let mut texts = Vec::new();
    for step in ["upload-urls", "PUT", "confirm-upload", "checkpoint"] {
        for lost in [true, false] {
            // The first pass under a new key is a checkpoint.
            f.pair().await?;
            let text = format!("{step} {lost}");
            f.log(&f.a, &text).await?;
            texts.push(text);
            match lost {
                true => f.cloud().lose = Some(step),
                false => f.cloud().fail = Some(step),
            }
            assert!(f.sync_a(true).await.is_err(), "{step} {lost}");
            let all: Vec<&str> = texts.iter().map(String::as_str).collect();
            f.all_have(&[], &all).await?;
        }
    }
    Ok(())
}

/// Stopped before the first request, with the segment on disk.
#[tokio::test]
async fn a_segment_is_kept_before_it_is_named() -> AtomicResult<()> {
    let f = started("vault_lane_killed").await?;
    f.log(&f.b, "unsent").await?;
    f.cloud().fail = Some("upload-urls");
    assert!(f.sync_b(true).await.is_err());
    let left = Outbox::read(&f.b, VAULT)?.unwrap();
    // Nothing was recorded as stored.
    assert!(!f.cloud().objects.contains_key(&left.object_key));
    let own = OwnLane::read(&f.b, VAULT).unwrap();
    let next = (own.lane, own.segment + 1);
    assert_eq!(parse_segment_key(&left.object_key), Some(next));

    // Stopped after the segment was recorded, before the outbox was cleared.
    f.sync_b(false).await?;
    left.write(&f.b, VAULT)?;
    let before = lane(&f.b);
    f.sync_b(false).await?;
    assert!(Outbox::read(&f.b, VAULT)?.is_none());
    assert_eq!(lane(&f.b), before);
    f.all_have(&[], &["hello", "start", "unsent"]).await
}

/// The copy has the unfinished upload too. It is the same edit, so both may
/// finish it; after that their lanes part.
#[tokio::test]
async fn a_copy_with_an_unfinished_segment_loses_no_edit() -> AtomicResult<()> {
    for owner in [true, false] {
        for step in ["PUT", "confirm-upload"] {
            let f = started(&format!("vault_lane_copied_outbox_{owner}_{step}")).await?;
            let (db, phone) = f.side(owner);
            f.log(db, "both").await?;
            f.cloud().lose = Some(step);
            assert!(sync(db, phone, &f.drive, true).await.is_err());
            assert!(Outbox::read(db, VAULT)?.is_some());
            let copy = copy(db).await?;
            f.log(db, "original").await?;
            f.log(&copy, "copy").await?;
            sync(db, phone, &f.drive, true).await?;
            sync(&copy, phone, &f.drive, true).await?;
            assert_ne!(lane(db), lane(&copy));
            f.all_have(
                &[(&copy, phone)],
                &["hello", "start", "both", "original", "copy"],
            )
            .await?;
        }
    }
    Ok(())
}

/// A copy holds the next number of the lane and has not stored it: nothing in
/// the heads says so.
#[tokio::test]
async fn a_number_a_copy_reserved_means_another_lane() -> AtomicResult<()> {
    for owner in [true, false] {
        let f = started(&format!("vault_lane_reserved_{owner}")).await?;
        let (db, phone) = f.side(owner);
        let copy = copy(db).await?;
        f.log(&copy, "copy").await?;
        f.cloud().fail = Some("PUT");
        assert!(sync(&copy, phone, &f.drive, true).await.is_err());
        f.log(db, "original").await?;
        let before = lane(db);
        assert!(sync(db, phone, &f.drive, true).await?.uploaded);
        assert_ne!(lane(db), before);
        assert_eq!(lane(&copy), before);
        f.all_have(&[(&copy, phone)], &["hello", "start", "original", "copy"])
            .await?;
        assert_eq!(lane(&copy), before, "it finished its own number");

        // The other way round: the reservation ran out, and the number went to
        // the copy. What was sealed under it goes in a fresh lane.
        let copy = self::copy(db).await?;
        f.log(db, "late").await?;
        f.cloud().fail = Some("PUT");
        assert!(sync(db, phone, &f.drive, true).await.is_err());
        f.cloud().clock += 1;
        f.log(&copy, "early").await?;
        sync(&copy, phone, &f.drive, true).await?;
        let before = lane(db);
        assert!(sync(db, phone, &f.drive, false).await?.uploaded);
        assert_ne!(lane(db), before);
        let all = ["hello", "start", "original", "copy", "late", "early"];
        // The first copy is behind by a lane; it catches up as well.
        f.all_have(&[(&copy, phone)], &all).await?;
    }
    Ok(())
}

/// A database is put back with an upload that was finished since, covered by a
/// checkpoint and pruned. The service would take that number again, and nobody
/// would read it.
#[tokio::test]
async fn a_pruned_number_is_not_used_again() -> AtomicResult<()> {
    let f = started("vault_lane_pruned").await?;
    f.log(&f.b, "finished").await?;
    f.cloud().fail = Some("PUT");
    assert!(f.sync_b(true).await.is_err());
    let restored = copy(&f.b).await?;
    let key = Outbox::read(&restored, VAULT)?.unwrap().object_key;
    f.sync_b(true).await?;
    // The next pass of the owner is a checkpoint.
    f.sync_a(false).await?;
    pace(&f.a, |state| state.segments_since_checkpoint = u32::MAX);
    f.log(&f.a, "checkpoint").await?;
    f.sync_a(true).await?;
    assert!(!f.cloud().objects.contains_key(&key), "not pruned");

    f.log(&restored, "restored").await?;
    sync(&restored, &f.phone_b, &f.drive, true).await?;
    assert!(f.cloud().objects.get(&key).is_none_or(|o| !o.confirmed));
    let all = ["hello", "start", "finished", "checkpoint", "restored"];
    f.all_have(&[(&restored, &f.phone_b)], &all).await
}

/// A new key comes while a segment is unfinished, stored or not.
#[tokio::test]
async fn a_rotation_with_an_unfinished_segment_loses_no_edit() -> AtomicResult<()> {
    for owner in [true, false] {
        for (step, lost) in [("PUT", false), ("confirm-upload", true)] {
            let f = started(&format!("vault_lane_rotated_{owner}_{step}")).await?;
            let (db, phone) = f.side(owner);
            f.log(db, "before").await?;
            match lost {
                true => f.cloud().lose = Some(step),
                false => f.cloud().fail = Some(step),
            }
            assert!(sync(db, phone, &f.drive, true).await.is_err());
            f.pair().await?;
            f.log(db, "after").await?;
            f.all_have(&[], &["hello", "start", "before", "after"])
                .await?;
            assert!(Outbox::read(db, VAULT)?.is_none());
            // And nothing is left that makes a quiet pass more than one request.
            f.phone_a.requests();
            f.sync_a(false).await?;
            f.sync_b(false).await?;
            assert_eq!(f.phone_a.requests(), ["GET state"; 2], "{owner} {step}");
        }
    }
    Ok(())
}

/// The copy was made before the rotation, so it holds the earlier pins.
#[tokio::test]
async fn a_copy_from_before_a_rotation_is_refused_until_it_pairs() -> AtomicResult<()> {
    let mut f = started("vault_lane_copy_rotated").await?;
    let copy = copy(&f.b).await?;
    f.pair().await?;
    f.sync_a(true).await?;
    f.log(&f.b, "original").await?;
    f.sync_b(true).await?;
    f.log(&copy, "copy").await?;
    let refused = sync(&copy, &f.phone_b, &f.drive, true).await;
    assert!(refused.is_err());
    f.b = copy;
    f.pair().await?;
    f.all_have(&[], &["hello", "start", "original", "copy"])
        .await
}

/// Another account signs in on the device of a writer, and its lane has objects
/// of the first one: it goes on in a fresh lane.
#[tokio::test]
async fn a_lane_of_another_account_is_left() -> AtomicResult<()> {
    for unfinished in [false, true] {
        let mut f = started(&format!("vault_lane_account_{unfinished}")).await?;
        // With nothing left in it, the lane would be anybody's.
        f.cloud().prunes = false;
        let before = lane(&f.b);
        f.log(&f.b, "one").await?;
        if unfinished {
            f.cloud().fail = Some("PUT");
            assert!(f.sync_b(true).await.is_err());
            assert!(Outbox::read(&f.b, VAULT)?.is_some());
        }
        f.phone_b.writer_id = "e".repeat(64);
        f.pair().await?;
        f.sync_a(true).await?;
        f.phone_b.requests();
        assert!(f.sync_b(true).await?.uploaded);
        assert_ne!(lane(&f.b), before);
        let requests = f.phone_b.requests();
        let asked = requests.iter().filter(|r| r.ends_with("upload-urls"));
        assert!(asked.count() <= 2, "{requests:?}");
        f.all_have(&[], &["hello", "start", "one"]).await?;
    }
    Ok(())
}

/// The same under the same key, where the unfinished upload is sent first.
#[tokio::test]
async fn an_unfinished_segment_in_a_lane_of_another_account_is_sealed_again() -> AtomicResult<()> {
    let f = started("vault_lane_account_outbox").await?;
    let before = lane(&f.b);
    f.log(&f.b, "one").await?;
    f.cloud().fail = Some("PUT");
    assert!(f.sync_b(true).await.is_err());
    let left = Outbox::read(&f.b, VAULT)?.unwrap();
    // Every object of the lane turns out to be somebody else's.
    let ours = |key: &String| parse_segment_key(key).is_some_and(|(lane, _)| lane == before);
    f.cloud().objects.remove(&left.object_key);
    for (_, object) in f.cloud().objects.iter_mut().filter(|(key, _)| ours(key)) {
        object.by = "e".repeat(64);
    }
    f.phone_b.requests();
    assert!(f.sync_b(false).await?.uploaded);
    assert_ne!(lane(&f.b), before);
    let requests = f.phone_b.requests();
    let asked = requests.iter().filter(|r| r.ends_with("upload-urls"));
    assert_eq!(asked.count(), 2, "{requests:?}");
    f.all_have(&[], &["hello", "start", "one"]).await
}

/// The way out for an owner whose vault is full of lanes: turn it off, which
/// empties it, turn it on and pair again. The devices fill it.
#[tokio::test]
async fn an_emptied_vault_is_filled_again() -> AtomicResult<()> {
    let f = started("vault_lane_emptied").await?;
    f.log(&f.b, "waits").await?;
    {
        let mut cloud = f.cloud();
        cloud.objects.clear();
        cloud.checkpoints.clear();
        cloud.roster.clear();
    }
    assert!(f.sync_b(true).await.is_err());
    let before = [lane(&f.a), lane(&f.b)];
    f.pair().await?;
    f.all_have(&[], &["hello", "start", "waits"]).await?;
    assert!(f
        .cloud()
        .objects
        .keys()
        .all(|key| { parse_segment_key(key).is_none_or(|(lane, _)| !before.contains(&lane)) }));
    let tablet = f.tablet().await?;
    pair_all(&f, &[(&tablet, &f.phone_a)]).await?;
    f.all_have(&[(&tablet, &f.phone_a)], &["hello", "start", "waits"])
        .await
}

/// An upload was dropped, or a key renewed, and then a request failed. The host
/// calls again without a change to report: the edit goes along all the same.
#[tokio::test]
async fn an_edit_whose_pass_failed_needs_no_second_report() -> AtomicResult<()> {
    for owner in [true, false] {
        // Offline at the first request, after which nothing says there is news.
        let f = started(&format!("vault_lane_unsent_{owner}")).await?;
        let (db, phone) = f.side(owner);
        let quiet = async || sync(db, phone, &f.drive, false).await;
        f.log(db, "offline").await?;
        f.cloud().fail = Some("state");
        assert!(sync(db, phone, &f.drive, true).await.is_err());
        assert!(quiet().await?.uploaded);
        assert_eq!(quiet().await?, SyncReport::default());

        // The unfinished number went to a copy.
        let copy = copy(db).await?;
        f.log(db, "dropped").await?;
        f.cloud().fail = Some("PUT");
        assert!(sync(db, phone, &f.drive, true).await.is_err());
        f.cloud().clock += 1;
        f.log(&copy, "copy").await?;
        sync(&copy, phone, &f.drive, true).await?;
        f.cloud().fail = Some("objects");
        assert!(quiet().await.is_err());
        assert!(Outbox::read(db, VAULT)?.is_none(), "it was not dropped");
        assert!(quiet().await?.uploaded);

        // A new key: the vault waits for the owner's first checkpoint.
        f.pair().await?;
        if owner {
            f.cloud().fail = Some("upload-urls");
            assert!(quiet().await.is_err());
            assert!(quiet().await?.uploaded);
        }
        let all = ["hello", "start", "offline", "dropped", "copy"];
        f.all_have(&[], &all).await?;
    }
    Ok(())
}

/// The answer to a confirmation was lost and the account is full since. What is
/// stored counts as stored, and the news of others comes in.
#[tokio::test]
async fn a_stored_segment_does_not_stop_a_pass_of_a_full_account() -> AtomicResult<()> {
    let f = started("vault_lane_full_stored").await?;
    f.log(&f.b, "stored").await?;
    f.cloud().lose = Some("confirm-upload");
    assert!(f.sync_b(true).await.is_err());
    f.log(&f.a, "news").await?;
    f.sync_a(true).await?;
    f.cloud().full = true;
    f.sync_b(false).await?;
    assert_eq!(f.entries(&f.b).await?, ["hello", "news", "start", "stored"]);
    Ok(())
}

/// What cannot be stored, because the account is full, does not keep out what
/// others wrote.
#[tokio::test]
async fn a_refused_segment_does_not_stop_the_pull() -> AtomicResult<()> {
    let f = started("vault_lane_full").await?;
    f.log(&f.b, "waits").await?;
    f.cloud().full = true;
    assert!(f.sync_b(true).await.is_err());
    f.cloud().full = false;
    f.log(&f.a, "news").await?;
    f.sync_a(true).await?;
    f.cloud().full = true;
    assert!(f.sync_b(true).await.is_err());
    assert_eq!(f.entries(&f.b).await?, ["hello", "news", "start", "waits"]);
    f.cloud().full = false;
    f.all_have(&[], &["hello", "news", "start", "waits"]).await
}

/// Runs a whole pass of the owner's phone while a copy of it is in a pass:
/// once, after the answer to the request whose path ends with this.
struct Between<'a>(&'a Family, &'static str, std::sync::atomic::AtomicBool);

#[async_trait]
impl Transport for Between<'_> {
    async fn api(&self, method: &str, path: &str, body: Option<Json>) -> AtomicResult<Json> {
        let answer = self.0.phone_a.api(method, path, body).await?;
        if path.ends_with(self.1) && !self.2.swap(true, std::sync::atomic::Ordering::SeqCst) {
            self.0.sync_a(true).await?;
        }
        Ok(answer)
    }
    async fn put(&self, url: &str, h: &[(String, String)], body: Vec<u8>) -> AtomicResult<()> {
        self.0.phone_a.put(url, h, body).await
    }
    async fn get(&self, url: &str, h: &[(String, String)]) -> AtomicResult<Vec<u8>> {
        self.0.phone_a.get(url, h).await
    }
}

/// The copy wrote the shared lane between the two requests that say what is in
/// the vault. Then only the listing has that segment.
#[tokio::test]
async fn a_lane_a_copy_writes_during_a_pass_is_left() -> AtomicResult<()> {
    let f = started("vault_lane_during").await?;
    let copy = copy(&f.a).await?;
    pace(&f.a, |state| state.last_checkpoint_bytes = u64::MAX);
    pace(&copy, |state| state.last_checkpoint_bytes = u64::MAX);
    f.log(&f.a, "original").await?;
    f.log(&copy, "copy").await?;
    let http = Between(&f, "/state", Default::default());
    sync(&copy, &http, &f.drive, true).await?;
    assert_ne!(lane(&f.a), lane(&copy));
    // A checkpoint of the copy may cover the lane now, because it read it.
    pace(&copy, |state| state.segments_since_checkpoint = u32::MAX);
    f.log(&copy, "checkpoint").await?;
    sync(&copy, &f.phone_a, &f.drive, true).await?;
    let all = ["hello", "start", "original", "copy", "checkpoint"];
    f.all_have(&[(&copy, &f.phone_a)], &all).await
}

/// Two devices of the owner publish a checkpoint at once. The later one does
/// not have what is only in the other, so a pull reads both.
#[tokio::test]
async fn two_checkpoints_at_once_lose_no_edit() -> AtomicResult<()> {
    let f = started("vault_lane_checkpoints").await?;
    let copy = copy(&f.a).await?;
    // Not while the other one is downloading.
    f.cloud().prunes = false;
    for epoch in [false, true] {
        if epoch {
            // Once more, with the older one readable for the last time.
            f.pair().await?;
            enroll_own(
                &copy,
                &Hello {
                    drive: f.drive.to_string(),
                    owner: f.a.get_default_agent()?.subject.to_string(),
                    pseudonym: VAULT.into(),
                    epoch: f.cloud().epoch,
                },
            )?;
        }
        for db in [&f.a, &copy] {
            pace(db, |state| state.segments_since_checkpoint = u32::MAX);
        }
        f.log(&f.a, &format!("a {epoch}")).await?;
        f.log(&copy, &format!("copy {epoch}")).await?;
        let published = f.cloud().checkpoints.len();
        let http = Between(&f, "/objects", Default::default());
        sync(&copy, &http, &f.drive, true).await?;
        assert_eq!(f.cloud().checkpoints.len(), published + 2);
    }
    let all = [
        "hello",
        "start",
        "a false",
        "copy false",
        "a true",
        "copy true",
    ];
    for _ in 0..3 {
        f.sync_b(false).await?;
    }
    f.cloud().prunes = true;
    let mut sorted = all.to_vec();
    sorted.sort();
    assert_eq!(f.entries(&f.b).await?, sorted);
    f.all_have(&[(&copy, &f.phone_a)], &all).await
}

/// The backup of a drive and its shared vault have one lane.
#[tokio::test]
async fn a_drive_that_was_backed_up_can_be_shared() -> AtomicResult<()> {
    use crate::host::vault_backup::{new_key_envelope, DriveVault, VaultHeads};
    let f = family("vault_lane_personal").await?;
    f.log(&f.a, "backed up").await?;
    let key = new_key_envelope(&f.a)?;
    let vault = DriveVault::open(&f.a, f.drive.as_str(), VAULT, &key, 1)?;
    vault.seal(&VaultHeads::default(), 1).await?.unwrap();
    vault.commit()?;
    let personal = lane(&f.a);
    f.cloud().checkpoints.insert(1, Default::default());
    f.pair().await?;
    f.all_have(&[], &["backed up"]).await?;
    assert_eq!(lane(&f.a), personal);
    let (_, contains) = f.cloud().checkpoints[&2].clone();
    assert_eq!(contains, [1]);
    let state = read_lane_state(&f.a, VAULT, &personal);
    let agent = |id: &String| Subject::from_raw(id, None).is_agent_did();
    assert!(!state.cursors.keys().any(agent));
    Ok(())
}

/// One request goes wrong while both phones and a copy write and the key is
/// renewed. Afterwards everyone has everything. This takes a sample of the
/// requests and faults; `STEP` 1 tries every fault at every request.
#[tokio::test]
async fn no_single_failure_loses_an_edit() -> AtomicResult<()> {
    const STEP: usize = 16;
    let faults = [Fault::Refused, Fault::Lost, Fault::Killed];
    let mut n = 0;
    while survives(n / faults.len(), faults[n % faults.len()]).await? {
        n += STEP;
    }
    assert!(n > 100, "the script is too short");
    Ok(())
}

/// Whether the script came to the request after `at` others.
async fn survives(at: usize, fault: Fault) -> AtomicResult<bool> {
    let f = started(&format!("vault_lane_fault_{at}_{fault:?}")).await?;
    let copy = copy(&f.a).await?;
    let mut texts = vec!["hello".to_string(), "start".to_string()];
    f.cloud().fault = Some((at, fault));
    for round in ["one", "two"] {
        if round == "two" {
            let own = [(&copy, &f.phone_a)];
            tokio::select! {
                _ = pair_all(&f, &own) => {}
                _ = f.phone_a.killed.notified() => {}
                _ = f.phone_b.killed.notified() => {}
            }
        }
        for (n, (db, phone)) in [
            (&f.a, &f.phone_a),
            (&copy, &f.phone_a),
            (&f.b, &f.phone_b),
            (&f.a, &f.phone_a),
        ]
        .into_iter()
        .enumerate()
        {
            let text = format!("{round} {n}");
            f.log(db, &text).await?;
            texts.push(text);
            tokio::select! {
                _ = sync(db, phone, &f.drive, true) => {}
                _ = phone.killed.notified() => {}
            }
        }
    }
    let reached = f.cloud().fault.take().is_none();
    pair_all(&f, &[(&copy, &f.phone_a)]).await?;
    let texts: Vec<&str> = texts.iter().map(String::as_str).collect();
    f.all_have(&[(&copy, &f.phone_a)], &texts)
        .await
        .map_err(|e| format!("request {at} {fault:?}: {e}"))?;
    // A device without a history here gets it all from the vault.
    let tablet = f.tablet().await?;
    pair_all(&f, &[(&copy, &f.phone_a), (&tablet, &f.phone_a)]).await?;
    f.all_have(&[(&copy, &f.phone_a), (&tablet, &f.phone_a)], &texts)
        .await?;
    Ok(reached)
}

// ── Closing the vault to a writer ───────────────────────────────────────────

#[tokio::test]
async fn a_removed_writer_is_out_at_the_owners_next_pass() -> AtomicResult<()> {
    let f = started("vault_cut").await?;
    let bob = f.bob.subject.to_string();
    f.log(&f.b, "stored before").await?;
    f.sync_b(true).await?;
    // Reserved and uploaded, not confirmed.
    f.log(&f.b, "too late").await?;
    f.cloud().fail = Some("confirm-upload");
    assert!(f.sync_b(true).await.is_err());
    let left = Outbox::read(&f.b, VAULT)?.unwrap();

    f.revoke(&f.a).await?;
    // It fails: then the pass does nothing else.
    f.phone_a.requests();
    f.cloud().fail = Some("remove");
    assert!(f.sync_a(false).await.is_err());
    assert_eq!(f.phone_a.requests(), ["GET state", "POST remove"]);
    f.cloud().bodies.clear();
    let report = f.sync_a(false).await?;
    assert_eq!(report.former_writers, std::slice::from_ref(&bob));
    let requests = f.phone_a.requests();
    assert_eq!(requests[..2], ["GET state", "POST remove"]);
    assert_eq!(requests.iter().filter(|r| r.ends_with("remove")).count(), 1);
    let (path, body) = f.cloud().bodies[0].clone();
    assert_eq!(path, format!("{VAULT}/writers/remove"));
    assert_eq!(
        body,
        json!({ "writer_ids": [f.phone_b.writer_id], "key_epoch": 2 })
    );
    assert_eq!(
        f.entries(&f.a).await?,
        ["hello", "start", "stored before"],
        "what was confirmed stays, the rest is not taken in"
    );
    // The same key is still in use.
    assert_eq!(f.cloud().epoch, 2);

    // Neither with this app nor with the requests it would send.
    assert!(f.sync_b(true).await.is_err());
    let ask = async |method: &str, what: &str, body: Option<Json>| {
        let path = format!("{VAULT}/{what}");
        f.phone_b.api(method, &path, body).await
    };
    let request = upload_request(&left.object_key, 2, &left.sealed);
    let id = format!("{}#{}", left.object_key, content_hash(&left.sealed));
    let confirm = json!({"confirmations": [{
        "object_id": id, "size_bytes": left.sealed.len(),
        "content_hash": content_hash(&left.sealed),
    }]});
    for (method, what, body) in [
        ("GET", "state", None),
        ("GET", "key", None),
        ("GET", "objects", None),
        ("POST", "upload-urls", Some(request)),
        ("POST", "confirm-upload", Some(confirm)),
    ] {
        let e = ask(method, what, body).await.unwrap_err();
        assert!(e.to_string().contains("not found"), "{what}: {e}");
    }

    // The owner goes on, and an idle pass is one request again.
    f.log(&f.a, "alone").await?;
    f.sync_a(true).await?;
    f.phone_a.requests();
    for _ in 0..2 {
        let report = f.sync_a(false).await?;
        assert_eq!(report.former_writers, std::slice::from_ref(&bob));
    }
    assert_eq!(f.phone_a.requests(), ["GET state"; 2]);
    assert!(!f.entries(&f.a).await?.contains(&"too late".to_string()));

    // The right comes back. That alone opens nothing; pairing again does, and
    // what waited on the phone comes along.
    grant_rights(&bob, f.drive.as_str(), true, &f.a).await?;
    assert!(f.sync_a(true).await?.former_writers.is_empty());
    assert!(f.sync_b(true).await.is_err());
    f.pair().await?;
    f.all_have(
        &[],
        &["hello", "start", "stored before", "alone", "too late"],
    )
    .await?;
    // And the next time it closes again.
    f.revoke(&f.a).await?;
    f.sync_a(true).await?;
    assert!(f.sync_b(true).await.is_err());
    Ok(())
}

/// The answer to a pairing was lost, so both sets are kept. Someone who was
/// out before can be in now.
#[tokio::test]
async fn a_writer_of_an_unanswered_pairing_can_be_cut_again() -> AtomicResult<()> {
    let f = started("vault_cut_unanswered").await?;
    f.revoke(&f.a).await?;
    f.sync_a(true).await?;
    let bob = f.bob.subject.to_string();
    grant_rights(&bob, f.drive.as_str(), true, &f.a).await?;
    f.cloud().lose = Some("rekey");
    assert!(f.pair().await.is_err());
    f.all_have(&[], &["hello", "start"]).await?;
    f.revoke(&f.a).await?;
    f.sync_a(false).await?;
    assert!(f.cloud().roster.is_empty());
    assert!(f.sync_b(false).await.is_err());
    Ok(())
}

/// The owner's tablet took part in the pairing, so it can close the vault as
/// well, and the phone does when it reads that the right is gone.
#[tokio::test]
async fn any_device_of_the_owner_can_cut() -> AtomicResult<()> {
    let bob_is_out = async |f: &Family| {
        assert!(f.cloud().roster.is_empty());
        assert!(f.sync_b(true).await.is_err());
    };
    let f = started("vault_cut_tablet").await?;
    let bob = f.bob.subject.to_string();
    let tablet = f.tablet().await?;
    pair_all(&f, &[(&tablet, &f.phone_a)]).await?;
    f.sync_a(true).await?;
    let on_tablet = async || sync(&tablet, &f.phone_a, &f.drive, true).await;
    assert!(on_tablet().await?.former_writers.is_empty());
    assert_eq!(link(&tablet, &f.drive)?.unwrap().writers, [bob.as_str()]);
    f.revoke(&tablet).await?;
    assert_eq!(on_tablet().await?.former_writers, [bob.as_str()]);
    bob_is_out(&f).await;

    // The phone reads that, and cuts within that same pass.
    f.sync_a(false).await?;
    grant_rights(&bob, f.drive.as_str(), true, &f.a).await?;
    pair_all(&f, &[(&tablet, &f.phone_a)]).await?;
    f.sync_a(true).await?;
    on_tablet().await?;
    f.revoke(&tablet).await?;
    // The tablet stores it and is switched off before it can cut.
    update(&tablet, &f.drive, |l| l.accounts.clear())?;
    on_tablet().await?;
    assert_eq!(f.cloud().roster.len(), 1);
    assert_eq!(f.sync_a(false).await?.former_writers, [bob.as_str()]);
    bob_is_out(&f).await;
    Ok(())
}

/// Bob gets the right back on the phone and pairs again. The tablet, which did
/// not hear of that right yet, is in the pairing too and leaves him in.
#[tokio::test]
async fn a_device_that_is_behind_does_not_cut_a_paired_writer() -> AtomicResult<()> {
    let f = started("vault_cut_behind").await?;
    let tablet = f.tablet().await?;
    pair_all(&f, &[(&tablet, &f.phone_a)]).await?;
    f.sync_a(true).await?;
    f.revoke(&f.a).await?;
    f.sync_a(true).await?;
    let on_tablet = async || sync(&tablet, &f.phone_a, &f.drive, true).await;
    assert_eq!(on_tablet().await?.former_writers.len(), 1);
    let bob = f.bob.subject.to_string();
    grant_rights(&bob, f.drive.as_str(), true, &f.a).await?;
    pair_all(&f, &[(&tablet, &f.phone_a)]).await?;
    assert!(on_tablet().await?.former_writers.is_empty());
    assert_eq!(f.cloud().roster.len(), 1);
    f.all_have(&[(&tablet, &f.phone_a)], &["hello", "start"])
        .await
}

/// Bob is let in again while the tablet is off. The tablet still has the rights
/// and the list from before, and must not take him off.
#[tokio::test]
async fn a_device_that_missed_a_pairing_does_not_cut() -> AtomicResult<()> {
    let f = started("vault_cut_missed").await?;
    let tablet = f.tablet().await?;
    pair_all(&f, &[(&tablet, &f.phone_a)]).await?;
    f.revoke(&tablet).await?;
    f.pair().await?;
    f.phone_a.requests();
    let missed = sync(&tablet, &f.phone_a, &f.drive, true).await;
    let missed = missed.unwrap_err().to_string();
    assert!(missed.contains("Pair this device again"), "{missed}");
    assert_eq!(f.phone_a.requests(), ["GET state"]);

    // It takes part in the next one, but the list does not arrive.
    let hello = Hello {
        drive: f.drive.to_string(),
        owner: f.a.get_default_agent()?.subject.to_string(),
        pseudonym: VAULT.into(),
        epoch: f.cloud().epoch,
    };
    enroll_own(&tablet, &hello)?;
    f.sync_a(true).await?;
    sync(&tablet, &f.phone_a, &f.drive, true).await?;
    assert_eq!(f.cloud().roster.len(), 1);
    assert!(!f.phone_a.requests().contains(&"POST remove".to_string()));

    // A pairing between the look at the epoch and the removal.
    let ids = [f.phone_b.writer_id.clone()];
    let old = json!({ "writer_ids": ids, "key_epoch": hello.epoch - 1 });
    let path = format!("{VAULT}/writers/remove");
    assert!(f.phone_a.api("POST", &path, Some(old)).await.is_err());
    Ok(())
}
