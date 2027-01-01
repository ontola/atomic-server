//! Signing in with a secret (`resume_app_session`): which drive the app then
//! works on, and whether it says that drive is here (`ok`) or must come from a
//! server or another device first (`needs_sync`). Each test runs on stores of
//! its own, with no server, so it never touches the default store the other
//! tests share.

use super::sync::{drives_to_fetch, resume_origin, resume_session_on, same_drive};
use crate::api::resources::AtomicStore;
use atomic_lib::genesis::GenesisCert;
use atomic_lib::Storelike;

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "atomic-bridge-resume-{name}-{}-{}",
        std::process::id(),
        super::state::now_ms()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn open(name: &str) -> AtomicStore {
    AtomicStore::open(
        temp_dir(name).to_string_lossy().into_owned(),
        None,
        None,
        None,
    )
    .await
    .unwrap()
}

/// The private drive that follows from a secret's key alone.
fn private_drive_of(secret: &str) -> String {
    let agent = atomic_lib::agents::Agent::from_secret(secret).unwrap();
    GenesisCert::private_drive_subject(agent.private_key.as_deref().unwrap()).unwrap()
}

/// The device that made the identity: signing in again finds its private
/// drive here, and says so.
#[tokio::test]
async fn the_private_drive_on_this_device_is_found() {
    let device = open("found").await;
    let made = device.setup("Alice".into()).await.unwrap();

    let here = resume_session_on(&device.db, "", &made.agent_secret, None, None)
        .await
        .unwrap();

    assert!(here, "the drive this device made must be found");
    assert_eq!(
        device.db.get_active_drive().as_deref(),
        Some(made.drive.as_str())
    );
    assert_eq!(private_drive_of(&made.agent_secret), made.drive);
}

/// A new device (the tablet): the secret is accepted, the private drive is
/// the one it works on, and it is not here yet, so the app asks to sync
/// rather than say "not found" or open another drive.
#[tokio::test]
async fn a_new_device_works_on_the_private_drive_and_needs_a_sync() {
    let phone = open("needs-sync-a").await;
    let made = phone.setup("Alice".into()).await.unwrap();
    let tablet = open("needs-sync-b").await;

    let here = resume_session_on(&tablet.db, "", &made.agent_secret, None, None)
        .await
        .unwrap();

    assert!(
        !here,
        "a drive that is not on this device must not be called ready"
    );
    assert_eq!(
        tablet.db.get_active_drive().as_deref(),
        Some(made.drive.as_str())
    );
    assert_eq!(
        tablet.db.get_default_agent().unwrap().subject.to_string(),
        made.agent_subject
    );
}

/// The secret as a mail app wrapped it, in quotes, reaches the same agent and
/// drive as the clean one.
#[tokio::test]
async fn a_wrapped_secret_signs_in_as_the_same_agent() {
    let phone = open("wrapped-a").await;
    let made = phone.setup("Alice".into()).await.unwrap();
    let tablet = open("wrapped-b").await;
    let wrapped = format!(
        "\"{}\"\n",
        made.agent_secret
            .as_bytes()
            .chunks(24)
            .map(|c| std::str::from_utf8(c).unwrap())
            .collect::<Vec<_>>()
            .join("\r\n")
    );

    let here = resume_session_on(&tablet.db, "", &wrapped, None, None)
        .await
        .unwrap();

    assert!(!here);
    assert_eq!(
        tablet.db.get_active_drive().as_deref(),
        Some(made.drive.as_str())
    );
    assert_eq!(
        tablet.db.get_default_agent().unwrap().subject.to_string(),
        made.agent_subject
    );
}

/// A remembered drive that is not on this device is not found: the app is
/// told it needs a sync, and works on that drive, not the private one.
#[tokio::test]
async fn a_drive_hint_that_is_not_here_needs_a_sync() {
    let device = open("hint").await;
    let made = device.setup("Alice".into()).await.unwrap();
    let elsewhere = open("hint-other").await;
    let other = elsewhere.setup("Bob".into()).await.unwrap();

    let here = resume_session_on(
        &device.db,
        "",
        &made.agent_secret,
        Some(other.drive.clone()),
        None,
    )
    .await
    .unwrap();

    assert!(!here, "a drive that is only on another device is not here");
    assert_eq!(
        device.db.get_active_drive().as_deref(),
        Some(other.drive.as_str())
    );

    // An empty hint is no hint: the private drive, which is here.
    let here = resume_session_on(&device.db, "", &made.agent_secret, Some(String::new()), None)
        .await
        .unwrap();
    assert!(here);
    assert_eq!(
        device.db.get_active_drive().as_deref(),
        Some(made.drive.as_str())
    );
}

/// Signing in as someone else on the same device leaves the previous
/// account's drive behind: the new account works on its own private drive.
#[tokio::test]
async fn another_secret_does_not_keep_the_previous_drive_active() {
    let device = open("switch").await;
    let first = device.setup("Alice".into()).await.unwrap();
    let elsewhere = open("switch-other").await;
    let second = elsewhere.setup("Bob".into()).await.unwrap();

    let here = resume_session_on(&device.db, "", &second.agent_secret, None, None)
        .await
        .unwrap();

    assert!(!here);
    let active = device.db.get_active_drive().unwrap();
    assert_ne!(active, first.drive);
    assert_eq!(active, second.drive);
}

/// A server on localhost is skipped (a device cannot reach the developer's
/// machine), and resume still answers at once.
#[tokio::test]
async fn a_localhost_server_is_skipped() {
    let device = open("localhost").await;
    let made = device.setup("Alice".into()).await.unwrap();

    let started = std::time::Instant::now();
    let here = resume_session_on(&device.db, "http://localhost:9", &made.agent_secret, None, None)
        .await
        .unwrap();

    assert!(here);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
}

/// The saved server is the last one connected. A drive with a server of its own
/// resumes there.
#[tokio::test]
async fn a_drive_resumes_on_its_own_server() {
    let device = open("own-server").await;
    let first = device.setup("Alice".into()).await.unwrap().drive;
    let second = device.db.create_drive("Second").await.unwrap();
    let saved = "https://saved.example";
    atomic_lib::sync::outbox::Outbox::confirm_server(
        &device.db,
        &first,
        "https://own.example",
        false,
    )
    .await
    .unwrap();

    device.db.set_active_drive(&first).unwrap();
    assert_eq!(resume_origin(&device.db, saved), "https://own.example");
    assert_eq!(resume_origin(&device.db, ""), "https://own.example");
    device.db.set_active_drive(&second).unwrap();
    assert_eq!(resume_origin(&device.db, saved), saved);
}

/// What is not a secret is refused, and changes nothing.
#[tokio::test]
async fn a_wrong_secret_is_refused() {
    let device = open("wrong").await;
    let made = device.setup("Alice".into()).await.unwrap();

    for wrong in [
        "",
        "not a secret",
        &made.agent_subject,
        &made.agent_secret[..30],
    ] {
        assert!(
            resume_session_on(&device.db, "", wrong, None, None)
                .await
                .is_err(),
            "{wrong:?} was accepted"
        );
    }
    assert_eq!(
        device.db.get_active_drive().as_deref(),
        Some(made.drive.as_str())
    );
}

/// The owner's tablet: the account sign-in opens the drive the browser had
/// open (`Ontola`), not the personal one, and the personal drive is not here.
/// The drive list then named only `Ontola`, because the personal drive is
/// the list of all the others. It must be fetched, and first.
#[tokio::test]
async fn signing_in_on_another_drive_fetches_the_personal_drive_first() {
    let phone = open("personal-first-a").await;
    let made = phone.setup("Alice".into()).await.unwrap();
    let team = open("personal-first-team").await;
    let ontola = team.setup("Team".into()).await.unwrap().drive;
    let tablet = open("personal-first-b").await;
    // The secret a browser hands back names no initial drive, so the agent
    // lists none either.
    let mut agent = atomic_lib::agents::Agent::from_secret(&made.agent_secret).unwrap();
    agent.initial_drive = None;
    let secret = agent.build_secret().unwrap();

    resume_session_on(&tablet.db, "", &secret, Some(ontola.clone()), None)
        .await
        .unwrap();

    let personal = private_drive_of(&secret);
    let listed: Vec<_> = tablet
        .db
        .list_drives()
        .await
        .unwrap()
        .into_iter()
        .map(|d| d.subject)
        .collect();
    assert!(
        !listed.contains(&personal),
        "without the personal drive here, the list does not name it"
    );
    let wanted = drives_to_fetch(&tablet.db, &ontola).await.unwrap();
    assert_eq!(wanted.first(), Some(&personal), "{wanted:?}");
    assert!(!wanted.iter().any(|d| same_drive(d, &ontola)));
}

/// A personal drive that is here, or that is the drive in use, is not
/// fetched again.
#[tokio::test]
async fn a_personal_drive_that_is_here_or_in_use_is_not_fetched() {
    let phone = open("personal-here").await;
    let made = phone.setup("Alice".into()).await.unwrap();
    let team = open("personal-here-team").await;
    let other = team.setup("Team".into()).await.unwrap().drive;

    // In use on a new device.
    let tablet = open("personal-in-use").await;
    resume_session_on(&tablet.db, "", &made.agent_secret, None, None)
        .await
        .unwrap();
    let in_use = drives_to_fetch(&tablet.db, &made.drive).await.unwrap();
    assert!(
        !in_use.iter().any(|d| same_drive(d, &made.drive)),
        "{in_use:?}"
    );

    // Here, while another drive is in use.
    resume_session_on(&phone.db, "", &made.agent_secret, Some(other.clone()), None)
        .await
        .unwrap();
    let here = drives_to_fetch(&phone.db, &other).await.unwrap();
    assert!(!here.iter().any(|d| same_drive(d, &made.drive)), "{here:?}");
}

/// A drive of which only a part arrived is asked for again, and so is the
/// private drive while the one here was made on this device.
#[tokio::test]
async fn a_drive_that_is_only_partly_here_is_fetched_again() {
    use atomic_lib::sync::first_transfer;
    let phone = open("partly-here").await;
    let made = phone.setup("Alice".into()).await.unwrap();
    let listed = phone.new_drive("Listed".into()).await.unwrap();
    let wanted = async |db: &atomic_lib::Db, drive: &str| {
        let drives = drives_to_fetch(db, "").await.unwrap();
        drives.iter().any(|d| same_drive(d, drive))
    };
    for drive in [&listed, &made.drive] {
        assert!(!wanted(&phone.db, drive).await);
        first_transfer::started(&phone.db, drive).unwrap();
        assert!(wanted(&phone.db, drive).await, "{drive}");
    }

    let tablet = open("made-here").await;
    resume_session_on(&tablet.db, "", &made.agent_secret, None, None)
        .await
        .unwrap();
    tablet.db.ensure_private_drive().await.unwrap();
    assert!(tablet.db.has_resource_locally(&made.drive));
    assert!(wanted(&tablet.db, &made.drive).await);
}

/// "Add account" in the app: signing in next to another account that stays on
/// this device. The new one gets no rights on its drives, and finds nothing of
/// it in the lists over the whole store.
#[tokio::test]
async fn an_added_account_cannot_reach_the_data_of_the_other() {
    use atomic_lib::{agents::ForAgent, hierarchy, urls};
    let device = open("accounts").await;
    let alice = device.setup("Alice".into()).await.unwrap();
    let mut changes = device.db.subscribe_events();
    let work = device.new_drive("Work".into()).await.unwrap();
    let note = device
        .db
        .create_resource(urls::FOLDER, &work, "Quokka plans", None)
        .await
        .unwrap();
    device.create_ai_chat("Quokka chat".into()).await.unwrap();
    let bob = atomic_lib::agents::Agent::new(Some("Bob")).unwrap();

    async fn seen(device: &AtomicStore) -> (String, String, usize, String) {
        (
            device
                .search(None, "Quokka".into(), 20, vec![])
                .await
                .unwrap(),
            device.list_ai_chats(20, 0).await.unwrap(),
            device.list_activity(20, true).await.unwrap().len(),
            device
                .embed_call("search".into(), "[\"Quokka\",{}]".into())
                .await
                .unwrap(),
        )
    }
    // As the app's listener does.
    while let Ok(event) = changes.try_recv() {
        device.recents.handle_event(&device.db, event).await;
    }
    // The index follows the store.
    for _ in 0..100 {
        if seen(&device).await.0.contains("Quokka plans") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let (hits, chats, activity, page_hits) = seen(&device).await;
    assert!(hits.contains("Quokka plans"), "{hits}");
    assert!(chats.contains("Quokka chat"), "{chats}");
    assert!(page_hits.contains(&note), "{page_hits}");
    assert!(activity > 0);

    let secret = bob.build_secret().unwrap();
    resume_session_on(&device.db, "", &secret, None, None)
        .await
        .unwrap();

    let who = ForAgent::AgentSubject(bob.subject.clone());
    // As the server checks it: not as the node, which may do anything.
    let store = device.db.with_own_agent(None);
    for drive in [&alice.drive, &work, &note] {
        let resource = store.get_resource(&drive.as_str().into()).await.unwrap();
        assert!(hierarchy::check_write(&store, &resource, &who)
            .await
            .is_err());
        assert!(hierarchy::check_read(&store, &resource, &who)
            .await
            .is_err());
    }
    let listed = device.db.list_drives().await.unwrap();
    assert!(!format!("{listed:?}").contains(&work), "{listed:?}");
    let (hits, chats, activity, page_hits) = seen(&device).await;
    assert_eq!((hits.as_str(), chats.as_str()), ("[]", "[]"));
    assert_eq!((activity, page_hits.as_str()), (0, "[]"));

    // Back again: everything is still there.
    resume_session_on(&device.db, "", &alice.agent_secret, Some(work.clone()), None)
        .await
        .unwrap();
    assert_eq!(device.db.get_active_drive(), Some(work));
    let (hits, chats, ..) = seen(&device).await;
    assert!(hits.contains("Quokka plans") && chats.contains("Quokka chat"));
}

/// A script or a page's call that began before a switch.
#[tokio::test]
async fn a_long_call_signs_as_who_began_it() {
    let device = open("switched-meanwhile").await;
    let alice = device.setup("Alice".into()).await.unwrap();
    let node = super::state::node_as_now(&device.db);

    let bob = atomic_lib::agents::Agent::new(Some("Bob")).unwrap();
    device.db.set_default_agent(bob.clone());

    let signer = |db: &atomic_lib::Db| db.get_default_agent().unwrap().subject.to_string();
    assert_eq!(signer(node.db()), alice.agent_subject);
    assert_eq!(signer(&device.db), bob.subject.to_string());
}
