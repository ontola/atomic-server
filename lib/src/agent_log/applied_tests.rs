//! What replacing a key means in the places that check signatures. Alice has a
//! drive, seals her key and replaces it; the thief has the first key.

use super::{
    make::{v3_cert, Owner},
    *,
};
use crate::{
    agents::{Agent, ForAgent},
    authentication::{get_agent_from_auth_values_and_check, AuthValues},
    client::commit_to_wire_json,
    commit::{Commit, CommitBuilder, CommitOpts},
    db::Db,
    genesis::GenesisCert,
    sync::{
        agent_logs::SessionLogs,
        browser_peer::BrowserPeerSession,
        engine::{ingest_commit_json, CommitIngestOpts},
        protocol::{self, error_code, tag},
        ws_apply::passed_on,
    },
    urls, Value,
};

struct World {
    db: Db,
    drive: String,
    alice: Owner,
}

impl World {
    /// Alice has replaced her key `n` times.
    async fn new(name: &str, n: usize) -> Self {
        let db = Db::init_temp(name).await.unwrap();
        let (alice, drive) = db.setup("Alice").await.unwrap();
        db.set_accept_agent_logs(true);
        let world = Self {
            db,
            drive,
            alice: Owner::of(alice),
        };
        if n > 0 {
            world.replace(n);
        }
        world
    }

    fn replace(&self, n: usize) {
        assert!(self.db.merge_agent_log(&self.alice.log(n), true).unwrap());
    }

    async fn page(&self) -> String {
        let made = self
            .db
            .create_resource(urls::FOLDER, &self.drive, "Page", None);
        made.await.unwrap()
    }

    /// A commit on `subject` by `agent`, as it goes over the wire.
    async fn signed(&self, subject: &str, agent: &Agent, name: Option<&str>) -> String {
        let mut resource = self.db.get_resource(&subject.into()).await.unwrap();
        let commit = match name {
            Some(name) => {
                let name = Value::String(name.into());
                resource.set_unsafe(urls::NAME.into(), name).unwrap();
                let signed = resource.sign_pending(agent, &self.db).await;
                signed.unwrap().unwrap()
            }
            None => resource
                .sign_destroy_pending(agent, &self.db)
                .await
                .unwrap(),
        };
        commit_to_wire_json(&commit, &self.db).await.unwrap()
    }

    async fn submit(&self, commit: &str) -> crate::errors::AtomicResult<()> {
        let opts = CommitIngestOpts::peer();
        ingest_commit_json(&self.db, commit, &opts)
            .await
            .map(|_| ())
    }
}

fn header(agent: &Agent, subject: &str) -> AuthValues {
    let frame = protocol::encode_auth(agent, subject).unwrap();
    serde_json::from_slice(&frame[1..]).unwrap()
}

#[tokio::test]
async fn a_replaced_key_writes_nothing() {
    let w = World::new("keylog_commit", 0).await;
    let page = w.page().await;
    let early = w.signed(&page, &w.alice.agent(0), Some("early")).await;
    w.submit(&early).await.unwrap();

    let late = w.signed(&page, &w.alice.agent(0), Some("late")).await;
    w.replace(1);
    let refused = w.submit(&late).await.unwrap_err();
    assert_eq!(refused.code, error_code::INVALID_SIGNATURE, "{refused}");
    assert!(refused.to_string().contains("replaced"), "{refused}");

    let new = w.signed(&page, &w.alice.agent(1), Some("new")).await;
    w.submit(&new).await.unwrap();
    let page = w.db.get_resource(&page.into()).await.unwrap();
    assert_eq!(page.get(urls::NAME).unwrap().to_string(), "new");
}

#[tokio::test]
async fn history_keeps_who_signed_it_and_tells_that_the_key_was_replaced() {
    let w = World::new("keylog_history", 0).await;
    let page = w.page().await;
    for name in ["one", "two"] {
        let commit = w.signed(&page, &w.alice.agent(0), Some(name)).await;
        w.submit(&commit).await.unwrap();
    }
    let kept = crate::envelopes::envelopes(&w.db, &page);
    assert!(!kept.is_empty());
    let ages = async || {
        let report = crate::envelopes::attribute_history(&w.db, &page).await;
        let entries = report.unwrap().attributions;
        let ages = entries.iter().map(|a| (a.verified, a.key_replaced));
        ages.collect::<Vec<_>>()
    };
    assert!(ages().await.iter().all(|age| *age == (true, false)));
    w.replace(2);
    assert!(ages().await.iter().all(|age| *age == (true, true)));

    // Another device gets the log and the history.
    let other = Db::init_temp("keylog_history_other").await.unwrap();
    other.set_accept_agent_logs(true);
    other.merge_agent_log(&w.alice.log(2), true).unwrap();
    for envelope in &kept {
        crate::envelopes::import_envelope(&other, &page, &envelope.json)
            .await
            .unwrap();
    }
    // A key that Alice never had does not count.
    let stranger = Agent::from_private_key_and_subject(
        Agent::new(None).unwrap().private_key.as_ref().unwrap(),
        w.alice.day_one.subject.as_str(),
    )
    .unwrap();
    let forged = w.signed(&page, &stranger, Some("forged")).await;
    assert!(crate::envelopes::import_envelope(&other, &page, &forged)
        .await
        .is_err());
}

#[tokio::test]
async fn a_replaced_key_signs_nobody_in() {
    let w = World::new("keylog_auth", 0).await;
    let url = "https://example.com/page";
    let sign_in = |auth: AuthValues| get_agent_from_auth_values_and_check(Some(auth), &w.db);
    // The id can also be written in an older way.
    let key = &w.alice.day_one.public_key;
    let spellings = [
        w.alice.day_one.subject.to_string(),
        format!("did:ad:agent:{key}"),
        format!("https://old.example/agents/{key}"),
    ];
    let old = |spelling: &String| {
        let mut auth = header(&w.alice.agent(0), url);
        auth.agent_subject = spelling.clone();
        auth
    };
    for spelling in &spellings {
        sign_in(old(spelling)).await.unwrap();
    }
    w.replace(1);
    for spelling in &spellings {
        sign_in(old(spelling)).await.unwrap_err();
    }
    let who = sign_in(header(&w.alice.agent(1), url)).await.unwrap();
    assert_eq!(who, ForAgent::AgentSubject(w.alice.day_one.subject.clone()));
}

#[tokio::test]
async fn a_replaced_key_invites_nobody() {
    use crate::invite_token::InviteToken;
    let w = World::new("keylog_invite", 0).await;
    let invite = |n: usize| {
        let until = crate::utils::now() + 60_000;
        InviteToken::new(w.drive.clone(), true, until, &w.alice.agent(n), None).unwrap()
    };
    let old = invite(0);
    old.verify(&w.db).await.unwrap();
    w.replace(1);
    old.verify(&w.db).await.unwrap_err();
    invite(1).verify(&w.db).await.unwrap();
}

/// A deletion that was signed before the key was replaced can arrive later.
/// Who brings it has to be able to delete this themselves.
#[tokio::test]
async fn an_old_deletion_counts_only_when_passed_on() {
    let w = World::new("keylog_delete", 0).await;
    let page = w.page().await;
    let deletion = w.signed(&page, &w.alice.agent(0), None).await;
    let rename = w.signed(&page, &w.alice.agent(0), Some("x")).await;
    w.replace(1);

    w.submit(&deletion).await.unwrap_err();
    let stranger = ForAgent::from(&Agent::new(None).unwrap());
    for by in [stranger, ForAgent::Public] {
        passed_on(by, w.submit(&deletion)).await.unwrap_err();
    }
    let alice = || ForAgent::AgentSubject(w.alice.day_one.subject.clone());
    passed_on(alice(), w.submit(&rename)).await.unwrap_err();
    assert!(w.db.has_resource_locally(&page));
    passed_on(alice(), w.submit(&deletion)).await.unwrap();
    assert!(!w.db.has_resource_locally(&page));
}

/// A v3 genesis certificate by rotation `n` of `owner`, signed as the genesis
/// commit that a later version makes.
async fn genesis(w: &World, named: &Owner, n: usize) -> crate::errors::AtomicResult<()> {
    let signer = w.alice.agent(n);
    let bytes = v3_cert(&signer, &named.id());
    let secret = signer.private_key.as_ref().unwrap();
    let id = crate::agents::sign_message(&bytes, secret).unwrap();
    let (cert, creator) = GenesisCert::decode_with_agent(&bytes)?;
    cert.verify_signed_bytes(&bytes, &id)?;
    assert_eq!(creator, named.id());
    assert!(
        GenesisCert::decode(&bytes).is_err(),
        "not without its agent"
    );
    match cert.is_by(&w.db, &creator)? {
        true => Ok(()),
        false => Err("not a key of this agent".into()),
    }
}

#[tokio::test]
async fn a_certificate_names_the_agent_next_to_the_key() {
    let w = World::new("keylog_genesis", 1).await;
    genesis(&w, &w.alice, 1).await.unwrap();
    // A key that she does not have yet, and somebody else's id.
    genesis(&w, &w.alice, 2).await.unwrap_err();
    genesis(&w, &Owner::new(), 1).await.unwrap_err();
    w.replace(2);
    genesis(&w, &w.alice, 1).await.unwrap();

    // What she made with the key in her id stays hers.
    let drive = w.db.get_resource(&w.drive.as_str().into()).await.unwrap();
    let maker = drive.genesis_signer_in(&w.db).unwrap();
    assert_eq!(agent_id(&maker), Some(w.alice.id()));
    let commit = crate::envelopes::envelopes(&w.db, &w.drive);
    let commit = Commit::from_json_ad(&commit.first().unwrap().json).unwrap();
    let age = commit.validate_kept_signature(&w.db).await.unwrap();
    assert_eq!(age, KeyAge::Replaced);
}

/// Whoever holds a later key is not a new agent with that key as its id, and
/// cannot make things as the agent they are with another.
#[tokio::test]
async fn a_certificate_without_the_agent_is_by_the_key_in_the_id() {
    let w = World::new("keylog_genesis_v2", 1).await;
    let signer = w.alice.agent(1);
    let made = Commit::create_did(CommitBuilder::new("placeholder".into()), &signer, &w.db);
    let commit = made.await.unwrap();
    let opts = CommitOpts {
        validate_signature: true,
        ..CommitOpts::no_validations_no_index()
    };
    assert!(w.db.apply_commit(commit, &opts).await.is_err());
}

#[tokio::test]
async fn reopening_the_store_forgets_nothing() {
    let dir = std::env::temp_dir().join(format!("keylog-reopen-{}", rand::random::<u64>()));
    std::fs::create_dir_all(&dir).unwrap();
    let uploads = dir.join("uploads");
    let open = || Db::init_redb_file(&dir, None, &uploads);
    let alice = Owner::new();
    let first = open().await.unwrap();
    first.set_accept_agent_logs(true);
    first.merge_agent_log(&alice.log(1), true).unwrap();
    drop(first);
    // And now it is off.
    let again = loop {
        match open().await {
            Ok(db) => break db,
            // A task of the first one still has it for a moment.
            Err(e) if e.to_string().contains("already open") => tokio::task::yield_now().await,
            Err(e) => panic!("{e}"),
        }
    };
    let sign_in = |n| {
        let auth = header(&alice.agent(n), "https://example.com");
        get_agent_from_auth_values_and_check(Some(auth), &again)
    };
    sign_in(0).await.unwrap_err();
    sign_in(1).await.unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A session of the browser peer, before `AUTH`.
fn session(w: &World) -> (BrowserPeerSession, String) {
    let challenge = "a".repeat(64);
    let session = BrowserPeerSession::new(w.drive.clone(), None, challenge.clone()).unwrap();
    (session, format!("{}#{challenge}", w.drive))
}

#[tokio::test]
async fn the_owner_brings_the_log_before_signing_in() {
    let w = World::new("keylog_offer", 0).await;
    let (mut peer, proof) = session(&w);
    let auth = protocol::encode_auth(&w.alice.agent(2), &proof).unwrap();
    assert!(
        peer.handle(&w.db, &auth).await.is_err(),
        "nobody knows this key"
    );

    // A log alone proves nothing: it is public.
    let (mut peer, proof) = session(&w);
    let log = protocol::encode_agent_log("", &w.alice.log(2));
    peer.handle(&w.db, &log).await.unwrap();
    let stranger = Agent::new(None).unwrap();
    let auth = protocol::encode_auth(&stranger, &proof).unwrap();
    let _ = peer.handle(&w.db, &auth).await;
    assert_eq!(w.db.agent_log(&w.alice.id()).unwrap(), None);

    // Nor does signing in with the key that the log replaces.
    let (mut peer, proof) = session(&w);
    peer.handle(&w.db, &log).await.unwrap();
    let auth = protocol::encode_auth(&w.alice.agent(0), &proof).unwrap();
    let _ = peer.handle(&w.db, &auth).await;
    assert_eq!(w.db.agent_log(&w.alice.id()).unwrap(), None);

    let (mut peer, proof) = session(&w);
    peer.handle(&w.db, &log).await.unwrap();
    let auth = protocol::encode_auth(&w.alice.agent(2), &proof).unwrap();
    let out = peer.handle(&w.db, &auth).await.unwrap();
    let caps = protocol::decode_auth_ok(&out.frames[0][1..]);
    assert!(caps.iter().any(|cap| cap == protocol::CAP_AGENT_LOG));
    assert_eq!(w.db.agent_log(&w.alice.id()).unwrap(), Some(w.alice.log(2)));
}

#[tokio::test]
async fn an_open_session_ends_when_its_key_is_replaced() {
    let w = World::new("keylog_open_session", 0).await;
    let (mut thief, proof) = session(&w);
    let auth = protocol::encode_auth(&w.alice.agent(0), &proof).unwrap();
    thief.handle(&w.db, &auth).await.unwrap();
    assert!(thief.can_send(&w.db, &w.drive).await);
    w.replace(1);
    assert!(!thief.can_send(&w.db, &w.drive).await);
    let get = protocol::encode_get(1, &w.drive);
    assert!(thief.handle(&w.db, &get).await.is_err());
}

#[tokio::test]
async fn somebody_else_brings_a_first_log_only_with_a_drive_they_may_write() {
    let w = World::new("keylog_first", 0).await;
    let bob = Owner::new();
    let (mut peer, proof) = session(&w);
    let auth = protocol::encode_auth(&w.alice.agent(0), &proof).unwrap();
    peer.handle(&w.db, &auth).await.unwrap();

    let bring = |drive: &str| protocol::encode_agent_log(drive, &bob.log(1));
    peer.handle(&w.db, &bring("")).await.unwrap();
    peer.handle(&w.db, &bring("atomic:not-here-and-not-hers"))
        .await
        .unwrap();
    let held = || w.db.agent_log(&bob.id()).unwrap();
    // An open node takes any new drive, and the logs that go with it.
    if held().is_none() {
        peer.handle(&w.db, &bring(&w.drive)).await.unwrap();
    }
    assert_eq!(held(), Some(bob.log(1)));
}

/// Until it is switched on nothing is offered, taken or told.
#[tokio::test]
async fn off_by_default() {
    let w = World::new("keylog_off", 0).await;
    w.db.set_accept_agent_logs(false);
    let (mut peer, proof) = session(&w);
    let log = protocol::encode_agent_log("", &w.alice.log(1));
    assert!(peer.handle(&w.db, &log).await.unwrap().frames.is_empty());
    let auth = protocol::encode_auth(&w.alice.agent(0), &proof).unwrap();
    let out = peer.handle(&w.db, &auth).await.unwrap();
    assert_eq!(out.frames[0][0], tag::AUTH_OK);
    let caps = protocol::decode_auth_ok(&out.frames[0][1..]);
    assert!(!caps.iter().any(|cap| cap == protocol::CAP_AGENT_LOG));
    let own = protocol::encode_agent_log(&w.drive, &w.alice.log(1));
    peer.handle(&w.db, &own).await.unwrap();
    assert_eq!(w.db.agent_log(&w.alice.id()).unwrap(), None);
    let page = w.page().await;
    let commit = w.signed(&page, &w.alice.agent(0), Some("as before")).await;
    w.submit(&commit).await.unwrap();
}

/// Takes no new drives from anybody.
struct Closed;
impl crate::sync::policy::SyncPolicy for Closed {
    fn drive_is_allowed(&self, _: &str) -> bool {
        true
    }
    fn drive_within_quota(&self, _: &str) -> bool {
        true
    }
    fn may_enroll_drive(&self, _: &str, _: &ForAgent) -> bool {
        false
    }
}

impl World {
    async fn closed(name: &str) -> Self {
        let w = Self::new(name, 0).await;
        w.db.set_sync_policy(std::sync::Arc::new(Closed));
        w
    }

    /// Give `to` the right to read `subject`.
    async fn share(&self, subject: &str, to: &Agent) {
        let mut resource = self.db.get_resource(&subject.into()).await.unwrap();
        let readers = Value::ResourceArray(vec![to.subject.to_string().into()]);
        resource.set_unsafe(urls::READ.into(), readers).unwrap();
        resource.save_locally(&self.db).await.unwrap();
    }

    /// Whether the store takes the log of `owner` from `from`, with this drive.
    async fn takes(&self, logs: &mut SessionLogs, from: &Agent, drive: &str, o: &Owner) -> bool {
        let frame = protocol::encode_agent_log(drive, &o.log(1));
        let from = ForAgent::from(from);
        assert!(logs.receive(&self.db, &frame[1..], &from, false).await);
        self.db.agent_log(&o.id()).unwrap().is_some()
    }
}

/// Anyone can make agents, sign in with them and make a log for each.
#[tokio::test]
async fn a_stranger_cannot_fill_a_store() {
    let w = World::closed("keylog_fill").await;
    let mut logs = SessionLogs::default();
    let bob = Owner::new();
    for drive in ["", "atomic:made-up", w.drive.as_str()] {
        assert!(!w.takes(&mut logs, &bob.agent(1), drive, &bob).await);
        assert!(
            !w.takes(&mut logs, &bob.agent(1), drive, &Owner::new())
                .await
        );
    }
    // Nor before signing in.
    let (mut peer, proof) = session(&w);
    let log = protocol::encode_agent_log("", &bob.log(1));
    peer.handle(&w.db, &log).await.unwrap();
    let auth = protocol::encode_auth(&bob.agent(1), &proof).unwrap();
    assert!(peer.handle(&w.db, &auth).await.is_err());
    assert_eq!(w.db.agent_log(&bob.id()).unwrap(), None);

    // Alice gave Bob a page, so this store knows him.
    w.share(&w.page().await, &bob.day_one).await;
    assert!(w.takes(&mut logs, &bob.agent(1), "", &bob).await);
}

#[tokio::test]
async fn a_session_brings_a_limited_number_of_first_logs() {
    let w = World::new("keylog_cap", 0).await;
    let mut logs = SessionLogs::default();
    let mut kept = 0;
    for _ in 0..70 {
        let other = Owner::new();
        kept += usize::from(
            w.takes(&mut logs, &w.alice.agent(0), &w.drive, &other)
                .await,
        );
    }
    assert_eq!(kept, 64);
}

/// One log before `AUTH`, also when this store takes none.
#[tokio::test]
async fn more_than_one_log_before_signing_in_ends_the_session() {
    let w = World::new("keylog_before_auth", 0).await;
    let frame = |n| protocol::encode_agent_log("", &w.alice.log(n));
    for on in [true, false] {
        w.db.set_accept_agent_logs(on);
        let (mut peer, _) = session(&w);
        peer.handle(&w.db, &frame(1)).await.unwrap();
        assert!(peer.handle(&w.db, &frame(1)).await.is_err());

        let large = vec![0; protocol::MAX_AGENT_LOG_FRAME];
        let mut logs = SessionLogs::default();
        assert!(!logs.receive(&w.db, &large, &ForAgent::Public, false).await);
    }
}

/// The logs of a drive tell who uses it.
#[tokio::test]
async fn a_guest_on_one_page_is_not_told_who_uses_the_drive() {
    let w = World::new("keylog_guest", 0).await;
    let page = w.page().await;
    w.replace(1);
    let guest = Agent::new(None).unwrap();
    w.share(&page, &guest).await;
    let sync = crate::sync::engine::encode_catch_up(&w.drive, &Default::default());
    let told = async |who: &Agent| {
        let (mut peer, proof) = session(&w);
        let hello = protocol::encode_auth_ok_with_caps(&[protocol::CAP_AGENT_LOG]);
        let auth = protocol::encode_auth(who, &proof).unwrap();
        peer.handle(&w.db, &auth).await.ok()?;
        peer.handle(&w.db, &hello).await.unwrap();
        let out = peer.handle(&w.db, &sync).await.unwrap();
        Some(out.frames.iter().any(|frame| frame[0] == tag::AGENT_LOG))
    };
    assert_eq!(told(&w.alice.agent(1)).await, Some(true));
    assert_ne!(told(&guest).await, Some(true));

    // Only who signed what is sent, whatever drive it is in.
    let mut logs = SessionLogs::default();
    logs.set_capabilities(&[protocol::CAP_AGENT_LOG]);
    assert_eq!(logs.with_logs(&w.db, &w.drive, vec![sync]).len(), 1);
    let commit = w.signed(&page, &w.alice.agent(1), Some("x")).await;
    let commit = protocol::encode_commit(1, &commit);
    assert_eq!(logs.with_logs(&w.db, &w.drive, vec![commit]).len(), 2);
}

/// What is held still counts, but nothing goes out.
#[tokio::test]
async fn switched_off_sends_nothing() {
    let w = World::new("keylog_off_sends", 1).await;
    let own = w.alice.day_one.subject.to_string();
    let sends = || {
        let mut logs = SessionLogs::default();
        logs.set_capabilities(&[protocol::CAP_AGENT_LOG]);
        let before = logs.before_auth(&w.db, &own).is_some();
        let after = SessionLogs::default().before_auth(&w.db, &own).is_some();
        (before, after, !logs.of_drive(&w.db, &w.drive).is_empty())
    };
    assert_eq!(sends(), (true, true, false), "the drive names only her");
    w.db.set_accept_agent_logs(false);
    assert_eq!(sends(), (false, false, false));
}
