use super::*;
use crate::{
    agents::Agent,
    chat_log::Entry,
    commit::{CommitBuilder, CommitOpts},
    loro::AtomicLoroDoc,
    Commit, Storelike, Value,
};
use std::sync::{Arc, Mutex};

/// A server with a drive that Anna, Bert and Carol read, and Dora does not.
pub(in crate::host) struct World {
    pub(in crate::host) store: Db,
    pub(in crate::host) drive: String,
    pub(in crate::host) anna: Agent,
    pub(in crate::host) bert: Agent,
    pub(in crate::host) carol: Agent,
    pub(in crate::host) dora: Agent,
    changes: Arc<Mutex<Vec<Change>>>,
    seen: Seen,
}

pub(in crate::host) fn list(agents: &[&Agent]) -> Value {
    Value::ResourceArray(
        agents
            .iter()
            .map(|a| a.subject.to_string().into())
            .collect(),
    )
}

fn entry(author: &Agent, text: &str) -> Entry {
    Entry::new(author.subject.to_string(), text, crate::utils::now())
}

impl World {
    pub(in crate::host) async fn new() -> Self {
        let mut store = Db::init_redb(None).await.unwrap();
        store.setup("Server").await.unwrap();
        let changes = Arc::new(Mutex::new(Vec::new()));
        let sink = changes.clone();
        store.set_handle_commit(Box::new(move |response| {
            sink.lock().unwrap().extend(Change::from_commit(response));
        }));
        let [anna, bert, carol, dora] =
            ["Anna", "Bert", "Carol", "Dora"].map(|name| Agent::new(Some(name)).unwrap());
        for a in [&anna, &bert, &carol, &dora] {
            store.add_resource(&a.to_resource().unwrap()).await.unwrap();
        }
        let mut world = World {
            store,
            drive: String::new(),
            anna,
            bert,
            carol,
            dora,
            changes,
            seen: Seen::default(),
        };
        let everyone = list(&[&world.anna, &world.bert, &world.carol]);
        let props = vec![(urls::WRITE, everyone)];
        world.drive = world.make(&world.anna, urls::DRIVE, None, props).await;
        world
    }

    async fn apply(&self, builder: CommitBuilder, signer: &Agent) -> String {
        let commit = Commit::create_did(builder, signer, &self.store)
            .await
            .unwrap();
        let subject = commit.subject.to_string();
        let opts = CommitOpts {
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };
        self.store.apply_commit(commit, &opts).await.unwrap();
        subject
    }

    pub(in crate::host) async fn make(
        &self,
        signer: &Agent,
        class: &str,
        parent: Option<&str>,
        props: Vec<(&str, Value)>,
    ) -> String {
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(urls::IS_A.into(), Value::ResourceArray(vec![class.into()]));
        if let Some(parent) = parent {
            builder.set(urls::PARENT.into(), Value::AtomicUrl(parent.into()));
        }
        for (property, value) in props {
            builder.set(property.into(), value);
        }
        self.apply(builder, signer).await
    }

    async fn page(&self, parent: &str, about: Option<&str>, first: &Entry) -> String {
        let doc = AtomicLoroDoc::new();
        doc.put_entry("a", first).unwrap();
        let is_a = Value::ResourceArray(vec![urls::CHAT_LOG.into()]);
        let parent = Value::AtomicUrl(parent.into());
        doc.set_property(urls::IS_A, &is_a).unwrap();
        doc.set_property(urls::PARENT, &parent).unwrap();
        if let Some(about) = about {
            doc.set_property(urls::ABOUT, &Value::AtomicUrl(about.into()))
                .unwrap();
        }
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(urls::PARENT.into(), parent);
        builder.set_loro_update(doc.export_snapshot());
        self.apply(builder, &self.anna).await
    }

    async fn put(&self, page: &str, key: &str, entry: &Entry, signer: &Agent) {
        let mut page = self.store.get_resource(&page.into()).await.unwrap();
        page.live_doc().unwrap().put_entry(key, entry).unwrap();
        page.save_as(signer, &self.store).await.unwrap();
    }

    pub(in crate::host) async fn set(
        &self,
        subject: &str,
        property: &str,
        value: Value,
        signer: &Agent,
    ) {
        let mut resource = self.store.get_resource(&subject.into()).await.unwrap();
        resource.set_unsafe(property.into(), value).unwrap();
        resource.save_as(signer, &self.store).await.unwrap();
    }

    /// Whose phone the commits since the last call wake, by first letter.
    async fn woken(&mut self) -> String {
        let changes = std::mem::take(&mut *self.changes.lock().unwrap());
        self.woken_by(&changes).await
    }

    async fn woken_by(&mut self, changes: &[Change]) -> String {
        let mut names = std::collections::BTreeSet::new();
        for change in changes {
            let now = crate::utils::now();
            for key in recipients(&self.store, change, &|_| true, &mut self.seen, now).await {
                for (name, agent) in [
                    ("a", &self.anna),
                    ("b", &self.bert),
                    ("c", &self.carol),
                    ("d", &self.dora),
                ] {
                    if agent_key(agent.subject.as_str()).as_ref() == Some(&key) {
                        names.insert(name);
                    }
                }
            }
        }
        names.into_iter().collect()
    }
}

#[tokio::test]
async fn a_line_in_a_chat_wakes_the_other_members() {
    let mut w = World::new().await;
    let drive = w.drive.clone();
    let room = w.make(&w.anna, urls::CHATROOM, Some(&drive), vec![]).await;
    assert_eq!(w.woken().await, "", "a new room is no news");

    let page = w.page(&room, None, &entry(&w.anna, "Hello")).await;
    assert_eq!(w.woken().await, "bc");
    w.put(&page, "b", &entry(&w.bert, "Hi"), &w.bert).await;
    assert_eq!(w.woken().await, "ac");

    // An edit, a system line and a removed line are not news.
    w.put(&page, "b", &entry(&w.bert, "Hi!"), &w.bert).await;
    let mut event = entry(&w.bert, "Viewing [Plan](did:ad:x)");
    event.kinds = Some(urls::FOLLOW_EVENT.into());
    w.put(&page, "c", &event, &w.bert).await;
    assert_eq!(w.woken().await, "");

    // Only who has a device is looked up.
    w.put(&page, "d", &entry(&w.bert, "Lunch?"), &w.bert).await;
    let changes = std::mem::take(&mut *w.changes.lock().unwrap());
    let anna = agent_key(w.anna.subject.as_str()).unwrap();
    let now = crate::utils::now();
    let has_device = |key: &str| key == anna;
    let found = recipients(&w.store, &changes[0], &has_device, &mut w.seen, now).await;
    assert_eq!(found, HashSet::from([anna.clone()]));
}

#[tokio::test]
async fn a_public_chat_wakes_its_members_only() {
    let mut w = World::new().await;
    let public = vec![(
        urls::READ,
        Value::ResourceArray(vec![urls::PUBLIC_AGENT.into()]),
    )];
    let drive = w.drive.clone();
    let room = w.make(&w.anna, urls::CHATROOM, Some(&drive), public).await;
    w.page(&room, None, &entry(&w.anna, "Hello")).await;
    assert_eq!(w.woken().await, "bc");
}

#[tokio::test]
async fn a_comment_wakes_who_it_is_for() {
    let mut w = World::new().await;
    let drive = w.drive.clone();
    let doc = w
        .make(&w.bert, urls::DOCUMENT_V2, Some(&drive), vec![])
        .await;
    let page = w.page(&drive, Some(&doc), &entry(&w.anna, "Nice")).await;
    assert_eq!(w.woken().await, "b", "who made the document");

    let mut reply = entry(&w.bert, "Thanks");
    reply.reply_to = Some("a".into());
    w.put(&page, "b", &reply, &w.bert).await;
    assert_eq!(w.woken().await, "a", "who is answered");

    let name = |a: &Agent| format!("[@ id=\"{}\" label=\"x\"]", a.subject);
    let text = format!("{} {} look", name(&w.carol), name(&w.dora));
    w.put(&page, "c", &entry(&w.bert, &text), &w.bert).await;
    assert_eq!(w.woken().await, "c", "Dora is named but may not read it");
}

#[tokio::test]
async fn a_sealed_message_wakes_the_other_member() {
    let mut w = World::new().await;
    let members = vec![(urls::READ, list(&[&w.anna, &w.bert]))];
    let talk = w.make(&w.anna, urls::CONVERSATION, None, members).await;
    assert_eq!(w.woken().await, "");
    let sealed = vec![(urls::SEALED, Value::String("ciphertext".into()))];
    let message = w
        .make(&w.anna, urls::SEALED_MESSAGE, Some(&talk), sealed)
        .await;
    assert_eq!(w.woken().await, "b");
    // The same message, now from a sync.
    let again = [Change::from_replica(message.as_str().into())];
    assert_eq!(w.woken_by(&again).await, "");
    w.seen = Seen::default();
    assert_eq!(w.woken_by(&again).await, "b");
}

#[tokio::test]
async fn a_task_wakes_only_who_it_is_newly_given_to() {
    let mut w = World::new().await;
    let drive = w.drive.clone();
    let given = vec![(ASSIGNEES, list(&[&w.anna, &w.bert]))];
    let task = w
        .make(&w.anna, urls::DOCUMENT_V2, Some(&drive), given)
        .await;
    assert_eq!(w.woken().await, "b", "not Anna, who gave it");

    w.set(&task, urls::NAME, Value::String("Shop".into()), &w.anna)
        .await;
    assert_eq!(w.woken().await, "");
    let more = list(&[&w.anna, &w.bert, &w.carol, &w.dora]);
    w.set(&task, ASSIGNEES, more, &w.anna).await;
    assert_eq!(w.woken().await, "c", "Dora may not read it");

    let again = [Change::from_replica(task.as_str().into())];
    assert_eq!(w.woken_by(&again).await, "");
}

#[tokio::test]
async fn a_synced_page_wakes_once_and_not_for_old_lines() {
    let mut w = World::new().await;
    let drive = w.drive.clone();
    let room = w.make(&w.anna, urls::CHATROOM, Some(&drive), vec![]).await;
    let mut old = entry(&w.bert, "Last week");
    old.created_at -= 7 * REPLICA_NEW_MS;
    let page = w.page(&room, None, &old).await;
    w.changes.lock().unwrap().clear();

    let synced = [Change::from_replica(page.as_str().into())];
    assert_eq!(w.woken_by(&synced).await, "");
    w.put(&page, "b", &entry(&w.anna, "Today"), &w.anna).await;
    w.changes.lock().unwrap().clear();
    assert_eq!(w.woken_by(&synced).await, "bc");
    assert_eq!(w.woken_by(&synced).await, "");
}

#[test]
fn what_was_seen_is_bounded() {
    let mut seen = Seen::default();
    for i in 0..MAX_SEEN + 10 {
        assert!(seen.add(&i.to_string()));
    }
    assert!(!seen.add(&(MAX_SEEN + 9).to_string()));
    assert_eq!(seen.known.len(), MAX_SEEN);
}

#[tokio::test]
async fn what_is_in_the_trash_wakes_nobody() {
    let mut w = World::new().await;
    let drive = w.drive.clone();
    let named = vec![(urls::NAME, Value::String("Plan".into()))];
    let room = w
        .make(&w.anna, urls::CHATROOM, Some(&drive), named.clone())
        .await;
    let doc = w
        .make(&w.bert, urls::DOCUMENT_V2, Some(&drive), named)
        .await;
    for thing in [&room, &doc] {
        assert!(crate::trash::trash(&w.store, thing, &drive).await.unwrap());
    }
    w.page(&room, None, &entry(&w.anna, "Hello")).await;
    w.page(&drive, Some(&doc), &entry(&w.anna, "Nice")).await;
    assert_eq!(w.woken().await, "");
}
