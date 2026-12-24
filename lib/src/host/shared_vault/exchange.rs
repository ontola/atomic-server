//! The pairing conversation between the owner's device and the devices of
//! the other writers, over an app stream ([`crate::sync::app_stream`]).
//!
//! The owner dials every device; a device answers when its app listens on
//! [`CHANNEL`]. Nothing of this passes through the account service or the
//! bucket, except the finished envelope.

use super::client::{self, Hello, Invitation, Transport};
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
/// intention. Of several devices of one agent the first takes part.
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
            Ok(Message::Own) => {}
            Ok(_) => problem = Some("Unexpected answer from the other device".into()),
            Err(e) => problem = Some(e),
        }
    }
    if writers.is_empty() {
        return Err(problem.unwrap_or_else(|| "No other device answered".into()));
    }
    if !replace {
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
    client::remember_writers(db, drive, agents.clone())?;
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
        return match hear(pipe).await? {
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
    use crate::host::shared_vault::client::tests::family;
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

    #[tokio::test]
    async fn a_device_of_the_owner_joins_but_does_not_push_out_a_writer() -> AtomicResult<()> {
        let f = family("vault_exchange_own").await?;
        let owner = f.a.get_default_agent()?;
        let tablet = Db::init_temp("vault_exchange_tablet").await?;
        tablet.set_default_agent(owner.clone());
        let root = f.a.get_resource(&f.drive).await?;
        tablet.add_resource_opts(&root, false, true, true).await?;
        f.pair().await?;
        client::remember_writers(&f.a, &f.drive, vec![f.bob.subject.to_string()])?;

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
        Ok(())
    }
}
