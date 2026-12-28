use super::*;
use crate::{
    agents::Agent,
    db::app_agent::{AppAgent, AppAgentKey},
    host::wake::tests::{list, World},
    Value,
};
use std::sync::{Arc, Mutex};

/// A server where Anna, Bert and Carol are in a drive, and Dora is not.
struct Server {
    w: World,
    grants: Arc<Mutex<Vec<Grant>>>,
}

impl Server {
    async fn new() -> Self {
        let mut w = World::new().await;
        let grants = Arc::new(Mutex::new(Vec::new()));
        let sink = grants.clone();
        w.store.set_handle_commit(Box::new(move |response| {
            sink.lock().unwrap().extend(Grant::from_commit(response));
        }));
        Self { w, grants }
    }

    /// Keeps what was given since the last call; whose apps are woken for it,
    /// by first letter.
    async fn told(&self) -> String {
        self.told_at(crate::utils::now()).await
    }

    async fn told_at(&self, now: i64) -> String {
        let grants = std::mem::take(&mut *self.grants.lock().unwrap());
        let mut keys = Vec::new();
        for grant in grants {
            let grant = Grant { at: now, ..grant };
            keys.extend(record(&self.w.store, &grant).await.unwrap());
        }
        let is_told = |a: &Agent| keys.contains(&agent_key(a.subject.as_str()).unwrap());
        let w = &self.w;
        [
            ("a", &w.anna),
            ("b", &w.bert),
            ("c", &w.carol),
            ("d", &w.dora),
        ]
        .iter()
        .filter(|(_, agent)| is_told(agent))
        .map(|(name, _)| *name)
        .collect()
    }

    /// A page of Anna's in the drive.
    async fn page(&self) -> String {
        let name = vec![(urls::NAME, Value::String("Groceries".into()))];
        let drive = self.w.drive.clone();
        let make = self.w.make(&self.w.anna, urls::FOLDER, Some(&drive), name);
        make.await
    }

    async fn share(&self, target: &str, right: &str, with: &[&Agent]) {
        self.w.set(target, right, list(with), &self.w.anna).await;
    }

    /// What `agent` is told: `[(subject, name)]`.
    async fn asks(&self, agent: &Agent, now: i64) -> Vec<(String, String)> {
        let shares = shared_with(&self.w.store, &agent.subject, now).await.shares;
        shares
            .into_iter()
            .map(|s| (s.row.subject, s.name))
            .collect()
    }
}

#[tokio::test]
async fn a_page_or_drive_is_told_to_who_was_added() {
    let s = Server::new().await;
    let w = &s.w;
    let page = s.page().await;
    assert_eq!(s.told().await, "", "who made it");
    s.share(&page, urls::READ, &[&w.dora]).await;
    assert_eq!(s.told().await, "d");
    let now = crate::utils::now();
    let groceries = (page.clone(), "Groceries".to_string());
    assert_eq!(s.asks(&w.dora, now).await, [groceries]);
    assert_eq!(s.asks(&w.bert, now).await, [], "of someone else");

    // The drive itself, with who was in it already.
    let everyone = [&w.anna, &w.bert, &w.carol, &w.dora];
    s.share(&w.drive, urls::WRITE, &everyone).await;
    assert_eq!(s.told().await, "d");
    let share = shared_with(&w.store, &w.dora.subject, now).await;
    assert_eq!(share.shares.len(), 2);
    assert_eq!(share.shares[1].row.by, w.anna.subject.to_string());
    assert!(share.shares[1].row.commit.contains(":commit:"));
}

#[tokio::test]
async fn who_had_access_or_did_it_themselves_is_not_told() {
    let s = Server::new().await;
    let w = &s.w;
    let page = s.page().await;
    s.share(&page, urls::READ, &[&w.anna, &w.bert]).await;
    assert_eq!(s.told().await, "", "Anna did it, Bert is in the drive");

    s.share(&page, urls::READ, &[&w.dora]).await;
    s.told().await;
    s.share(&page, urls::WRITE, &[&w.dora]).await;
    assert_eq!(s.told().await, "", "she read it already");

    // Dora made this one, and gets back the right that she lost.
    let both = vec![(urls::WRITE, list(&[&w.anna, &w.dora]))];
    let hers = w.make(&w.dora, urls::DRIVE, None, both).await;
    assert_eq!(s.told().await, "a");
    s.share(&hers, urls::WRITE, &[&w.anna]).await;
    s.share(&hers, urls::WRITE, &[&w.anna, &w.dora]).await;
    assert_eq!(s.told().await, "");
}

#[tokio::test]
async fn a_public_page_a_conversation_and_an_app_are_no_news() {
    let s = Server::new().await;
    let w = &s.w;
    let page = s.page().await;
    let public = Value::ResourceArray(vec![urls::PUBLIC_AGENT.into()]);
    w.set(&page, urls::READ, public, &w.anna).await;
    assert_eq!(s.told().await, "");
    // Anyone may read it, and still it was shared with Dora.
    s.share(&page, urls::WRITE, &[&w.dora]).await;
    assert_eq!(s.told().await, "d");

    let members = vec![(urls::READ, list(&[&w.anna, &w.dora]))];
    w.make(&w.anna, urls::CONVERSATION, None, members).await;
    assert_eq!(s.told().await, "");
}

#[tokio::test]
async fn what_the_server_signed_is_an_accepted_invite() {
    let s = Server::new().await;
    let w = &s.w;
    let page = s.page().await;
    s.told().await;
    // A hosted server's own agent has no private drive.
    w.store.set_default_agent(w.anna.clone());
    s.share(&page, urls::READ, &[&w.dora]).await;
    assert_eq!(s.told().await, "");
}

#[tokio::test]
async fn an_app_is_not_told() {
    let s = Server::new().await;
    let w = &s.w;
    let page = s.page().await;
    let app = Agent::new(Some("App")).unwrap();
    let held = AppAgent::new(app.subject.to_string(), app.build_secret().unwrap(), 0);
    let key = AppAgentKey::new(&w.drive, "app");
    w.store.set_app_agent(&key, &held).unwrap();
    let to = Value::ResourceArray(vec![app.subject.to_string().into()]);
    w.set(&page, urls::READ, to, &w.anna).await;
    let grant = s.grants.lock().unwrap().pop().unwrap();
    assert!(record(&w.store, &grant).await.unwrap().is_empty());
}

#[tokio::test]
async fn who_lost_access_learns_nothing() {
    let s = Server::new().await;
    let w = &s.w;
    let page = s.page().await;
    s.share(&page, urls::READ, &[&w.dora]).await;
    s.told().await;
    s.share(&page, urls::READ, &[]).await;
    let now = crate::utils::now();
    assert_eq!(s.asks(&w.dora, now).await, []);

    // Added and removed before anyone looked.
    let other = s.page().await;
    s.share(&other, urls::READ, &[&w.dora]).await;
    s.share(&other, urls::READ, &[]).await;
    assert_eq!(s.told().await, "");
}

#[tokio::test]
async fn one_thing_is_told_once_a_day_and_not_forever() {
    let s = Server::new().await;
    let w = &s.w;
    let page = s.page().await;
    let now = crate::utils::now();
    let again = || async {
        s.share(&page, urls::READ, &[]).await;
        s.share(&page, urls::READ, &[&w.dora]).await;
    };
    again().await;
    assert_eq!(s.told_at(now).await, "d");
    again().await;
    assert_eq!(s.told_at(now + 1000).await, "");
    again().await;
    assert_eq!(s.told_at(now + DAY_MS).await, "d");
    let day_later = now + DAY_MS;
    assert_eq!(s.asks(&w.dora, day_later).await.len(), 1);
    assert_eq!(s.asks(&w.dora, day_later + KEEP_MS).await, []);
}

#[tokio::test]
async fn a_stranger_cannot_alert_someone_all_day() {
    let s = Server::new().await;
    let w = &s.w;
    let mut told = 0;
    for _ in 0..PER_DAY + 3 {
        let page = s.page().await;
        s.share(&page, urls::READ, &[&w.dora]).await;
        told += s.told().await.len();
    }
    assert_eq!(told, PER_DAY);
    let page = s.page().await;
    s.share(&page, urls::READ, &[&w.dora]).await;
    let tomorrow = crate::utils::now() + DAY_MS;
    assert_eq!(s.told_at(tomorrow).await, "d");
}

#[tokio::test]
async fn a_share_with_a_crowd_tells_nobody() {
    let s = Server::new().await;
    let crowd =
        |count: usize| -> Vec<Agent> { (0..count).map(|_| Agent::new(None).unwrap()).collect() };
    for (count, kept) in [(PER_COMMIT, 1), (PER_COMMIT + 1, 0)] {
        let page = s.page().await;
        s.grants.lock().unwrap().clear();
        let agents = crowd(count);
        let with: Vec<&Agent> = agents.iter().collect();
        s.share(&page, urls::READ, &with).await;
        assert_eq!(s.grants.lock().unwrap().len(), kept, "{count}");
    }
}

#[tokio::test]
async fn a_list_with_only_old_shares_is_dropped() {
    let s = Server::new().await;
    let w = &s.w;
    let lists = || {
        let kept = w.store.kv.scan_prefix(Tree::PluginMeta, PREFIX.as_bytes());
        kept.count()
    };
    let page = s.page().await;
    let now = crate::utils::now();
    s.share(&page, urls::READ, &[&w.dora]).await;
    assert_eq!(s.told_at(now).await, "d");
    forget_old(&w.store, now + KEEP_MS - 1).unwrap();
    assert_eq!(lists(), 1);
    forget_old(&w.store, now + KEEP_MS).unwrap();
    assert_eq!(lists(), 0);
}
