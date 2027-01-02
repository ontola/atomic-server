//! The pairing conversation between the owner's device and the devices of
//! the other writers, over an app stream ([`crate::sync::app_stream`]).
//!
//! The owner dials every device; a device answers when its app listens on
//! [`CHANNEL`]. Nothing of this passes through the account service or the
//! bucket, except the finished envelope.

use super::client::{self, Hello, Invitation, Roster, Transport};
use super::{same_agent, Acceptance, Enrollment, Pairing};
use crate::db::Db;
use crate::errors::AtomicResult;
use crate::storelike::Storelike;
use crate::Subject;
use async_trait::async_trait;
use futures::future::join_all;
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// The app-stream channel a pairing runs on.
pub const CHANNEL: &str = "atomic/shared-vault/1";

/// How long one side waits for the other's next message.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(45);

/// Messages to one other device, in order.
#[async_trait]
pub trait Pipe: Send + Sync {
    async fn send(&self, message: Vec<u8>) -> AtomicResult<()>;
    async fn recv(&self) -> AtomicResult<Option<Vec<u8>>>;
}

#[cfg(feature = "iroh")]
#[async_trait]
impl Pipe for crate::sync::app_stream::AppConnection {
    async fn send(&self, message: Vec<u8>) -> AtomicResult<()> {
        self.send_message(&message).await
    }
    async fn recv(&self) -> AtomicResult<Option<Vec<u8>>> {
        self.recv_message().await
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Message {
    Hello(Hello),
    Enroll(Enrollment),
    /// Another device of the owner: it needs no key of its own.
    Own,
    Grant(Pairing),
    Accept(Acceptance),
    /// To another device of the owner, once the new key is in place.
    Roster(Roster),
    Done,
    /// The reason the other side stopped, for the person.
    Failed(String),
}

async fn say(pipe: &dyn Pipe, message: &Message) -> AtomicResult<()> {
    pipe.send(serde_json::to_vec(message)?).await
}

async fn hear(pipe: &dyn Pipe) -> AtomicResult<Message> {
    let bytes = tokio::time::timeout(ANSWER_TIMEOUT, pipe.recv())
        .await
        .map_err(|_| "The other device did not answer")??
        .ok_or("The other device stopped the pairing")?;
    match serde_json::from_slice(&bytes)? {
        Message::Failed(reason) => Err(reason.into()),
        message => Ok(message),
    }
}

/// The owner's side: share the vault of `drive` with the devices behind
/// `pipes`. Returns the agents that take part now.
///
/// The writers are replaced as a whole, so this fails when one that takes
/// part already is not among the devices, unless `replace` says that is the
/// intention. With `replace` nobody else has to answer: without `pipes`, or
/// with only other devices of the owner, the owner goes on alone. A device
/// that was dialled and fails then stops the pairing, as its writer would
/// lose access unintended. Of several devices of one agent the first takes
/// part.
pub async fn invite(
    db: &Db,
    http: &dyn Transport,
    drive: &Subject,
    pipes: &[&dyn Pipe],
    replace: bool,
) -> AtomicResult<Vec<String>> {
    let result = invite_inner(db, http, drive, pipes, replace).await;
    let last = match &result {
        Ok(_) => Message::Done,
        Err(e) => Message::Failed(e.to_string()),
    };
    // A device that misses this finds out at its next pass.
    join_all(pipes.iter().map(|pipe| say(*pipe, &last))).await;
    result
}

async fn invite_inner(
    db: &Db,
    http: &dyn Transport,
    drive: &Subject,
    pipes: &[&dyn Pipe],
    replace: bool,
) -> AtomicResult<Vec<String>> {
    let invitation = Invitation::open(db, http, drive).await?;
    let hello = Message::Hello(invitation.hello(db)?);
    let answers = join_all(pipes.iter().map(|pipe| {
        let hello = &hello;
        async move {
            say(*pipe, hello).await?;
            hear(*pipe).await
        }
    }))
    .await;
    let mut writers: Vec<Enrollment> = Vec::new();
    let mut from: Vec<&dyn Pipe> = Vec::new();
    let mut own: Vec<&dyn Pipe> = Vec::new();
    let mut problem = None;
    for (pipe, answer) in pipes.iter().zip(answers) {
        match answer {
            Ok(Message::Enroll(request)) => {
                if !writers
                    .iter()
                    .any(|w| same_agent(w.writer(), request.writer()))
                {
                    writers.push(request);
                    from.push(*pipe);
                }
            }
            Ok(Message::Own) => own.push(*pipe),
            Ok(_) => problem = Some("Unexpected answer from the other device".into()),
            Err(e) => problem = Some(e),
        }
    }
    if replace {
        if let Some(problem) = problem {
            return Err(problem);
        }
    } else {
        if writers.is_empty() {
            return Err(problem.unwrap_or_else(|| "No other device answered".into()));
        }
        let earlier = client::link(db, drive)?
            .map(|l| l.writers)
            .unwrap_or_default();
        if earlier
            .iter()
            .any(|e| !writers.iter().any(|w| same_agent(w.writer(), e)))
        {
            return Err("Not everyone who takes part already is online now".into());
        }
    }
    let agents: Vec<String> = writers.iter().map(|w| w.writer().to_string()).collect();
    let offer = invitation.offer(db, &writers).await?;
    let grant = Message::Grant(serde_json::from_slice(&serde_json::to_vec(
        offer.pairing(),
    )?)?);
    let replies = join_all(from.iter().map(|pipe| {
        let grant = &grant;
        async move {
            say(*pipe, grant).await?;
            match hear(*pipe).await? {
                Message::Accept(reply) => Ok(reply),
                _ => Err("Unexpected answer from the other device".into()),
            }
        }
    }))
    .await
    .into_iter()
    .collect::<AtomicResult<Vec<_>>>()?;
    offer.finish(db, http, replies).await?;
    // The new key is in place, so nothing of this fails the pairing. A device
    // that misses it syncs all the same. It cannot tell who takes part, so it
    // leaves former writers to this one.
    if let (false, Ok(roster)) = (own.is_empty(), Roster::read(db, drive)) {
        let roster = Message::Roster(roster);
        join_all(own.iter().map(|pipe| say(*pipe, &roster))).await;
    }
    Ok(agents)
}

/// A writer's side: answer the device that dialled. `peer_agent` is the agent
/// it proved to be. Returns the drive whose vault this device takes part in.
pub async fn answer(
    db: &Db,
    http: &dyn Transport,
    peer_agent: &str,
    pipe: &dyn Pipe,
) -> AtomicResult<String> {
    let result = answer_inner(db, http, peer_agent, pipe).await;
    if let Err(e) = &result {
        let _ = say(pipe, &Message::Failed(e.to_string())).await;
    }
    result
}

async fn answer_inner(
    db: &Db,
    http: &dyn Transport,
    peer_agent: &str,
    pipe: &dyn Pipe,
) -> AtomicResult<String> {
    let Message::Hello(hello) = hear(pipe).await? else {
        return Err("Unexpected start of the pairing".into());
    };
    if !same_agent(peer_agent, &hello.owner) {
        return Err("Only the owner of the drive can share its vault".into());
    }
    let me = db.get_default_agent()?.subject.to_string();
    if same_agent(&me, &hello.owner) {
        client::enroll_own(db, &hello)?;
        say(pipe, &Message::Own).await?;
        let mut message = hear(pipe).await?;
        if let Message::Roster(roster) = message {
            let drive = Subject::from_raw(&hello.drive, None);
            roster.keep(db, &drive).await?;
            message = hear(pipe).await?;
        }
        return match message {
            Message::Done => Ok(hello.drive),
            _ => Err("Unexpected end of the pairing".into()),
        };
    }
    say(pipe, &Message::Enroll(client::enroll(db, &hello).await?)).await?;
    let pairing = match hear(pipe).await? {
        Message::Grant(pairing) => pairing,
        // The owner took another device of this agent.
        Message::Done => return Err("Another device of yours takes part already".into()),
        _ => return Err("Unexpected answer in the pairing".into()),
    };
    let reply = client::accept(db, http, &hello, &pairing).await?;
    say(pipe, &Message::Accept(reply)).await?;
    match hear(pipe).await? {
        Message::Done => Ok(hello.drive),
        _ => Err("Unexpected end of the pairing".into()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::host::shared_vault::client::{
        tests::{copy, family, Account, Family},
        Auth, HttpTransport,
    };
    use crate::host::shared_vault::{Session, StoredKey};
    use crate::invite_token::grant_rights;
    use tokio::sync::{mpsc, Mutex};

    struct Wire(
        mpsc::UnboundedSender<Vec<u8>>,
        Mutex<mpsc::UnboundedReceiver<Vec<u8>>>,
    );

    fn wires() -> (Wire, Wire) {
        let (a, from_a) = mpsc::unbounded_channel();
        let (b, from_b) = mpsc::unbounded_channel();
        (Wire(a, Mutex::new(from_b)), Wire(b, Mutex::new(from_a)))
    }

    #[async_trait]
    impl Pipe for Wire {
        async fn send(&self, message: Vec<u8>) -> AtomicResult<()> {
            self.0.send(message).map_err(|_| "closed".into())
        }
        async fn recv(&self) -> AtomicResult<Option<Vec<u8>>> {
            Ok(self.1.lock().await.recv().await)
        }
    }

    /// The owner's phone pairs Bob's, with other devices of the owner there.
    pub(crate) async fn pair_all(f: &Family, own: &[(&Db, &Account)]) -> AtomicResult<()> {
        let owner = f.a.get_default_agent()?.subject.to_string();
        let (to_b, b) = wires();
        let ends: Vec<_> = own.iter().map(|_| wires()).collect();
        let mut pipes: Vec<&dyn Pipe> = vec![&to_b];
        pipes.extend(ends.iter().map(|(near, _)| near as &dyn Pipe));
        let theirs = own
            .iter()
            .zip(&ends)
            .map(|((db, http), (_, far))| answer(db, *http, &owner, far));
        let (asked, answered, others) = tokio::join!(
            invite(&f.a, &f.phone_a, &f.drive, &pipes, false),
            answer(&f.b, &f.phone_b, &owner, &b),
            join_all(theirs)
        );
        asked?;
        answered?;
        others.into_iter().try_for_each(|other| other.map(|_| ()))
    }

    #[tokio::test]
    async fn one_dial_pairs_the_other_phone() -> AtomicResult<()> {
        let f = family("vault_exchange").await?;
        let owner = f.a.get_default_agent()?.subject.to_string();
        let (left, right) = wires();
        let pipes: &[&dyn Pipe] = &[&left];
        let (asked, answered) = tokio::join!(
            invite(&f.a, &f.phone_a, &f.drive, pipes, false),
            answer(&f.b, &f.phone_b, &owner, &right)
        );
        assert_eq!(asked?, [f.bob.subject.to_string()]);
        assert_eq!(answered?, f.drive.to_string());
        f.log(&f.a, "feeding").await?;
        f.sync_a(true).await?;
        f.sync_b(true).await?;
        assert_eq!(f.entries(&f.b).await?, ["feeding"]);

        // Another agent cannot pass itself off as the owner.
        let (left, right) = wires();
        let mallory = f.bob.subject.to_string();
        let pipes: &[&dyn Pipe] = &[&left];
        let (asked, answered) = tokio::join!(
            invite(&f.a, &f.phone_a, &f.drive, pipes, false),
            answer(&f.b, &f.phone_b, &mallory, &right)
        );
        assert!(asked.is_err() && answered.is_err());
        // The working key is still in place.
        f.log(&f.b, "sleep").await?;
        f.sync_b(true).await?;
        f.sync_a(false).await?;
        assert_eq!(f.entries(&f.a).await?, ["feeding", "sleep"]);
        Ok(())
    }

    /// An account at a development account service whose identity is `agent`,
    /// the way an app makes one: sign the challenge, open the mailed link,
    /// then sign in with the agent.
    #[allow(clippy::disallowed_methods)] // a local service, named by whoever runs this
    async fn account(origin: &str, email: &str, agent: &crate::agents::Agent) -> HttpTransport {
        crate::client::install_default_crypto_provider();
        let http = reqwest::Client::builder().build().unwrap();
        let post = |path: &str, body: serde_json::Value| {
            http.post(format!("{origin}/api/{path}"))
                .header("Origin", origin)
                .json(&body)
                .send()
        };
        let proof = async || {
            let subject = agent.subject.to_string();
            let c = post(
                "auth/agent/challenge",
                serde_json::json!({ "agent_subject": subject }),
            )
            .await
            .unwrap()
            .json::<serde_json::Value>()
            .await
            .unwrap();
            let timestamp = crate::utils::now();
            let message = format!("{} {timestamp}", c["challenge"].as_str().unwrap());
            let key = agent.private_key.as_ref().unwrap();
            let signature = crate::agents::sign_message(message.as_bytes(), key).unwrap();
            // The standard alphabet, as the Dart apps send it.
            use base64::Engine;
            let signature = base64::engine::general_purpose::STANDARD
                .encode(crate::agents::decode_base64(&signature).unwrap());
            serde_json::json!({
                "nonce": c["nonce"], "timestamp": timestamp, "signature": signature,
            })
        };
        let made = post(
            "signup",
            serde_json::json!({ "email": email, "agent": proof().await }),
        )
        .await
        .unwrap();
        let made = made.error_for_status().unwrap();
        let made: serde_json::Value = made.json().await.unwrap();
        let link = url::Url::parse(made["magic_link"].as_str().unwrap()).unwrap();
        let token = link.query_pairs().find(|(k, _)| k == "token").unwrap().1;
        post("login", serde_json::json!({ "token": token }))
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let signed_in = post("auth/agent?if_linked=true", proof().await)
            .await
            .unwrap();
        assert_eq!(signed_in.status(), 204, "{email} has no session");
        let cookie = signed_in.headers()["set-cookie"].to_str().unwrap();
        let cookie = cookie.split(';').next().unwrap();
        let cookie = cookie.strip_prefix("session_token=").unwrap();
        HttpTransport::new(origin, Auth::Cookie(cookie.into())).unwrap()
    }

    /// The two phones of [`family`], each with an account at the service named
    /// by `ATOMIC_VAULT_E2E_ORIGIN`.
    async fn real_family(name: &str) -> (Family, HttpTransport, HttpTransport) {
        let origin = std::env::var("ATOMIC_VAULT_E2E_ORIGIN").unwrap();
        let f = family(name).await.unwrap();
        let alice = f.a.get_default_agent().unwrap();
        let run = format!("{name}-{}", crate::utils::now()).replace('_', "-");
        let phone_a = account(&origin, &format!("alice-{run}@example.com"), &alice).await;
        let phone_b = account(&origin, &format!("bob-{run}@example.com"), &f.bob).await;
        (f, phone_a, phone_b)
    }

    async fn real_pair(
        f: &Family,
        phone_a: &HttpTransport,
        phone_b: &HttpTransport,
    ) -> AtomicResult<()> {
        let (left, right) = wires();
        let owner = f.a.get_default_agent()?.subject.to_string();
        let pipes: &[&dyn Pipe] = &[&left];
        let (asked, answered) = tokio::join!(
            invite(&f.a, phone_a, &f.drive, pipes, false),
            answer(&f.b, phone_b, &owner, &right)
        );
        assert_eq!(asked?, [f.bob.subject.to_string()]);
        assert_eq!(answered?, f.drive.to_string());
        Ok(())
    }

    /// Against a running account service with development magic links and an
    /// S3 bucket: `ATOMIC_VAULT_E2E_ORIGIN=http://localhost:49237 cargo test
    /// -p atomic_lib --features db-redb,iroh --lib real_service -- --ignored`.
    #[tokio::test]
    #[ignore = "needs a local account service"]
    async fn two_phones_share_through_a_real_service() -> AtomicResult<()> {
        let (f, phone_a, phone_b) = real_family("vault_e2e").await;
        real_pair(&f, &phone_a, &phone_b).await?;

        f.log(&f.a, "feeding").await?;
        let first = client::sync(&f.a, &phone_a, &f.drive, true).await?;
        assert!(first.uploaded, "{first:?}");
        let got = client::sync(&f.b, &phone_b, &f.drive, true).await?;
        assert_eq!(got.downloaded, 1, "{got:?}");
        assert_eq!(f.entries(&f.b).await?, ["feeding"]);

        // Both write while the other is away.
        f.log(&f.a, "diaper").await?;
        f.log(&f.b, "sleep").await?;
        let one_entry = client::sync(&f.b, &phone_b, &f.drive, true).await?;
        client::sync(&f.a, &phone_a, &f.drive, true).await?;
        client::sync(&f.b, &phone_b, &f.drive, false).await?;
        for db in [&f.a, &f.b] {
            assert_eq!(f.entries(db).await?, ["diaper", "feeding", "sleep"]);
        }
        let idle = client::sync(&f.a, &phone_a, &f.drive, false).await?;
        assert_eq!((idle.downloaded, idle.uploaded, idle.bytes), (0, false, 0));
        println!("first {first:?}\none entry {one_entry:?}");

        // A new pairing rotates the key; earlier entries stay readable.
        // The owner goes first under a new key, also without news.
        real_pair(&f, &phone_a, &phone_b).await?;
        f.log(&f.b, "bath").await?;
        assert!(client::sync(&f.b, &phone_b, &f.drive, true).await.is_err());
        assert!(client::sync(&f.a, &phone_a, &f.drive, true).await?.uploaded);
        client::sync(&f.b, &phone_b, &f.drive, true).await?;
        client::sync(&f.a, &phone_a, &f.drive, true).await?;
        assert_eq!(
            f.entries(&f.a).await?,
            ["bath", "diaper", "feeding", "sleep"]
        );
        Ok(())
    }

    #[tokio::test]
    #[ignore = "needs a local account service"]
    async fn a_writer_is_cut_off_at_a_real_service() -> AtomicResult<()> {
        let (f, phone_a, phone_b) = real_family("vault_e2e_cut").await;
        real_pair(&f, &phone_a, &phone_b).await?;
        let sync_a = async || client::sync(&f.a, &phone_a, &f.drive, true).await;
        let sync_b = async || client::sync(&f.b, &phone_b, &f.drive, true).await;
        sync_a().await?;
        f.log(&f.b, "stored").await?;
        sync_b().await?;
        f.log(&f.b, "too late").await?;

        f.revoke(&f.a).await?;
        let bob = f.bob.subject.to_string();
        assert_eq!(sync_a().await?.former_writers, std::slice::from_ref(&bob));
        assert!(sync_b().await.is_err());
        let vault = client::link(&f.a, &f.drive)?.unwrap().pseudonym;
        for what in ["state", "key", "objects"] {
            let path = format!("{vault}/{what}");
            assert!(phone_b.api("GET", &path, None).await.is_err(), "{what}");
        }
        f.log(&f.a, "alone").await?;
        sync_a().await?;
        assert_eq!(f.entries(&f.a).await?, ["alone", "stored"]);

        // The right comes back and they pair again.
        grant_rights(&bob, f.drive.as_str(), true, &f.a).await?;
        real_pair(&f, &phone_a, &phone_b).await?;
        for _ in 0..2 {
            sync_a().await?;
            sync_b().await?;
        }
        for db in [&f.a, &f.b] {
            assert_eq!(f.entries(db).await?, ["alone", "stored", "too late"]);
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "needs a local account service"]
    async fn copied_databases_share_through_a_real_service() -> AtomicResult<()> {
        let (f, phone_a, phone_b) = real_family("vault_e2e_copy").await;
        real_pair(&f, &phone_a, &phone_b).await?;
        client::sync(&f.a, &phone_a, &f.drive, true).await?;
        f.log(&f.b, "start").await?;
        client::sync(&f.b, &phone_b, &f.drive, true).await?;
        client::sync(&f.a, &phone_a, &f.drive, true).await?;
        let (copy_a, copy_b) = (copy(&f.a).await?, copy(&f.b).await?);
        let devices = [
            (&f.a, &phone_a),
            (&copy_a, &phone_a),
            (&f.b, &phone_b),
            (&copy_b, &phone_b),
        ];
        let mut all = vec!["start".to_string()];
        for round in 0..3 {
            for (n, (db, phone)) in devices.iter().enumerate() {
                let text = format!("{round} {n}");
                f.log(db, &text).await?;
                all.push(text);
                client::sync(db, *phone, &f.drive, true).await?;
            }
        }
        for _ in 0..2 {
            for (db, phone) in devices {
                client::sync(db, phone, &f.drive, true).await?;
            }
        }
        all.sort();
        for (n, (db, _)) in devices.iter().enumerate() {
            assert_eq!(f.entries(db).await?, all, "device {n}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn the_owner_removes_the_last_other_writer() -> AtomicResult<()> {
        let f = family("vault_exchange_alone").await?;
        f.pair().await?;
        f.log(&f.a, "feeding").await?;
        f.sync_a(true).await?;
        f.sync_b(true).await?;

        // Leaving Bob out has to be asked for.
        assert!(invite(&f.a, &f.phone_a, &f.drive, &[], false)
            .await
            .is_err());
        let left = invite(&f.a, &f.phone_a, &f.drive, &[], true).await?;
        assert!(left.is_empty());
        assert!(client::link(&f.a, &f.drive)?.unwrap().writers.is_empty());

        f.log(&f.a, "diaper").await?;
        assert!(f.sync_a(true).await?.uploaded);
        assert_eq!(f.entries(&f.a).await?, ["diaper", "feeding"]);
        assert!(f.sync_b(true).await.is_err());
        assert_eq!(f.entries(&f.b).await?, ["feeding"]);
        // Not only the service refuses: the new key does not open for Bob.
        let link = client::link(&f.a, &f.drive)?.unwrap();
        let path = format!("{}/key", link.pseudonym);
        let key: StoredKey = serde_json::from_value(f.phone_a.api("GET", &path, None).await?)?;
        assert!(f.phone_b.api("GET", &path, None).await.is_err());
        let connect = |db| {
            let drive = f.drive.clone();
            let epoch = key.key_epoch;
            Session::connect(
                db,
                drive,
                &link.owner,
                epoch,
                &link.pseudonym,
                &key,
                [2; 32],
            )
            .map(|_| ())
        };
        assert!(connect(&f.a).is_ok() && connect(&f.b).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn a_dialled_device_that_fails_is_not_left_out() -> AtomicResult<()> {
        let f = family("vault_exchange_failed").await?;
        f.pair().await?;
        f.sync_a(true).await?;
        let owner = f.a.get_default_agent()?.subject.to_string();
        let (broken, other_end) = wires();
        drop(other_end);
        let pipes: &[&dyn Pipe] = &[&broken];
        assert!(invite(&f.a, &f.phone_a, &f.drive, pipes, true)
            .await
            .is_err());
        // Nor when another one does answer.
        let (to_b, b) = wires();
        let pipes: &[&dyn Pipe] = &[&broken, &to_b];
        let (asked, answered) = tokio::join!(
            invite(&f.a, &f.phone_a, &f.drive, pipes, true),
            answer(&f.b, &f.phone_b, &owner, &b)
        );
        assert!(asked.is_err() && answered.is_err());
        f.log(&f.a, "feeding").await?;
        f.sync_a(true).await?;
        f.sync_b(true).await?;
        assert_eq!(f.entries(&f.b).await?, ["feeding"]);
        Ok(())
    }

    #[tokio::test]
    async fn a_device_of_the_owner_joins_but_does_not_push_out_a_writer() -> AtomicResult<()> {
        let f = family("vault_exchange_own").await?;
        let owner = f.a.get_default_agent()?;
        let tablet = Db::init_temp("vault_exchange_tablet").await?;
        tablet.set_default_agent(owner.clone());
        let root = f.a.get_resource(&f.drive).await?;
        tablet.add_resource_opts(&root, false, true, true).await?;
        f.pair().await?;

        let me = owner.subject.to_string();
        let (to_b, b) = wires();
        let (to_tablet, t) = wires();
        let pipes: &[&dyn Pipe] = &[&to_b, &to_tablet];
        let (asked, _, own) = tokio::join!(
            invite(&f.a, &f.phone_a, &f.drive, pipes, false),
            answer(&f.b, &f.phone_b, &me, &b),
            answer(&tablet, &f.phone_a, &me, &t)
        );
        assert_eq!(asked?.len(), 1);
        own?;
        f.log(&f.a, "feeding").await?;
        f.sync_a(true).await?;
        client::sync(&tablet, &f.phone_a, &f.drive, true).await?;
        assert_eq!(f.entries(&tablet).await?, ["feeding"]);

        // Only the tablet answers: Bob would lose access, so nothing changes.
        let (to_tablet, t) = wires();
        let pipes: &[&dyn Pipe] = &[&to_tablet];
        let (asked, _) = tokio::join!(
            invite(&f.a, &f.phone_a, &f.drive, pipes, false),
            answer(&tablet, &f.phone_a, &me, &t)
        );
        assert!(asked.is_err());
        f.sync_b(true).await?;
        assert_eq!(f.entries(&f.b).await?, ["feeding"]);

        // Unless that is the intention.
        let (to_tablet, t) = wires();
        let pipes: &[&dyn Pipe] = &[&to_tablet];
        let (asked, own) = tokio::join!(
            invite(&f.a, &f.phone_a, &f.drive, pipes, true),
            answer(&tablet, &f.phone_a, &me, &t)
        );
        assert!(asked?.is_empty());
        own?;
        f.log(&f.a, "sleep").await?;
        f.sync_a(true).await?;
        client::sync(&tablet, &f.phone_a, &f.drive, true).await?;
        assert_eq!(f.entries(&tablet).await?, ["feeding", "sleep"]);
        assert!(f.sync_b(true).await.is_err());
        Ok(())
    }
}
