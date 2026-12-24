//! Publication feeds: an append-only, numbered log of the records a `Feed`
//! publishes, for consumers that synchronise by cursor (the `sync-feed`
//! pattern: snapshot once, then poll the feed from the last cursor).
//!
//! A [`urls::FEED`] resource is the feed; each of its [`urls::FEED_ENTRY`]
//! children holds the current record of one published item in
//! [`urls::FEED_RECORD`] (JSON, as the publisher writes it: `op`, the item's
//! key and type, `data`, ...). Whenever an entry is written or destroyed, the
//! same batch that stores the change appends a row to the feed's log:
//!
//! - the record, plus `sequenceNumber` (per feed, only grows), `storedAt` and,
//!   for an `upsert`, `contentHash` (`sha256:` over the record);
//! - nothing when the record is the same as the last one of that entry, so a
//!   re-index at the source does not flood every consumer;
//! - for `op: "redact"`, the earlier rows of that entry are removed from the
//!   log and listed in `geredigeerdeSequenceNumbers`: the only gaps allowed;
//! - destroying an entry appends a `delete` with the entry's last key.
//!
//! Rows live in `Tree::PluginMeta` under `feed-log/v1/<feed>/<seq>`; the last
//! state of every entry under `feed-state/v1/<feed>/<entry>`, which is the
//! snapshot. The log keeps everything: a feed's consumers may come back after
//! a long time.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as Json};
use sha2::{Digest, Sha256};

use super::drive_events::pure;
use super::trees::{Method, Operation, Transaction, Tree};
use crate::{errors::AtomicResult, urls, Db, Resource};

const LOG_PREFIX: &str = "feed-log/v1/";
const STATE_PREFIX: &str = "feed-state/v1/";
const HEAD_PREFIX: &str = "feed-head/v1/";

/// Fields the server sets; a publisher's own values for them are ignored.
const SERVER_FIELDS: &[&str] = &[
    "sequenceNumber",
    "storedAt",
    "contentHash",
    "geredigeerdeSequenceNumbers",
];

/// A write to an entry, before it has a sequence number.
#[derive(Debug, Clone)]
pub(crate) struct FeedChange {
    feed: String,
    entry: String,
    /// The entry's record; None when the entry was destroyed.
    record: Option<Map<String, Json>>,
}

impl FeedChange {
    /// The change `resource` makes to its feed, if it is a feed entry.
    pub(crate) fn of(resource: &Resource, destroyed: bool) -> Option<Self> {
        let classes = resource.get(urls::IS_A).ok()?.to_subjects(None).ok()?;
        if !classes.iter().any(|c| c == urls::FEED_ENTRY) {
            return None;
        }
        let feed = pure(&resource.get(urls::PARENT).ok()?.to_string());
        let record = if destroyed {
            None
        } else {
            Some(record_of(resource)?)
        };
        Some(Self {
            feed,
            entry: pure(&resource.get_subject().to_string()),
            record,
        })
    }
}

/// The record an entry holds: a JSON object, stored as JSON or as its text.
fn record_of(resource: &Resource) -> Option<Map<String, Json>> {
    let value = resource.get(urls::FEED_RECORD).ok()?;
    let json = match value {
        crate::Value::Json(json) => json.clone(),
        other => serde_json::from_str(&other.to_string()).ok()?,
    };
    match json {
        Json::Object(mut map) => {
            for field in SERVER_FIELDS {
                map.remove(*field);
            }
            map.entry("op").or_insert_with(|| Json::from("upsert"));
            Some(map)
        }
        _ => None,
    }
}

/// What the log remembers of an entry: its last row and the rows it has.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct EntryState {
    hash: String,
    row: Map<String, Json>,
    seqs: Vec<u64>,
}

fn log_key(feed: &str, seq: u64) -> Vec<u8> {
    format!("{LOG_PREFIX}{feed}/{seq:020}").into_bytes()
}

fn state_key(feed: &str, entry: &str) -> Vec<u8> {
    format!("{STATE_PREFIX}{feed}/{entry}").into_bytes()
}

fn head_key(feed: &str) -> Vec<u8> {
    format!("{HEAD_PREFIX}{feed}").into_bytes()
}

fn prefix_end(prefix: &[u8]) -> Vec<u8> {
    let mut end = prefix.to_vec();
    end.push(0xff);
    end
}

/// The same JSON always gives the same text: object keys sorted, at every
/// depth, whatever order the publisher wrote them in.
fn canonical(json: &Json) -> String {
    match json {
        Json::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let fields: Vec<String> = keys
                .into_iter()
                .map(|k| format!("{}:{}", Json::from(k.as_str()), canonical(&map[k])))
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        Json::Array(items) => format!(
            "[{}]",
            items.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        other => other.to_string(),
    }
}

fn content_hash(record: &Map<String, Json>) -> String {
    let digest = Sha256::digest(canonical(&Json::Object(record.clone())).as_bytes());
    format!("sha256:{}", hex::encode(digest))
}

fn op_of(row: &Map<String, Json>) -> &str {
    row.get("op").and_then(Json::as_str).unwrap_or("upsert")
}

/// The fields that name an item, kept on a delete of a destroyed entry.
fn key_fields(row: &Map<String, Json>) -> Map<String, Json> {
    row.iter()
        .filter(|(k, _)| matches!(k.as_str(), "resourceType" | "resource" | "resourceUrl"))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

fn now_rfc3339() -> String {
    crate::export::rfc3339_from_millis(crate::utils::now()).unwrap_or_default()
}

/// A page of a feed.
#[derive(Debug, Clone, PartialEq)]
pub struct FeedPage {
    pub records: Vec<Json>,
    /// The sequence number of the last record on the page, or the cursor the
    /// page was asked from when it is empty.
    pub cursor: u64,
    /// The highest sequence number in the feed.
    pub head: u64,
    pub has_more: bool,
}

/// A page of a feed's current state.
#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotPage {
    pub records: Vec<Json>,
    /// The entry to continue after, or None on the last page.
    pub cursor: Option<String>,
}

impl Db {
    fn entry_state(&self, feed: &str, entry: &str) -> Option<EntryState> {
        let bytes = self
            .kv
            .get(Tree::PluginMeta, &state_key(feed, entry))
            .ok()
            .flatten()?;
        serde_json::from_slice(&bytes).ok()
    }

    /// The highest sequence number of a feed's log (0 when empty).
    pub fn feed_head(&self, feed: &str) -> u64 {
        self.kv
            .get(Tree::PluginMeta, &head_key(&pure(feed)))
            .ok()
            .flatten()
            .and_then(|b| String::from_utf8(b).ok()?.parse().ok())
            .unwrap_or(0)
    }

    /// Appends the row `change` makes, in `transaction`. `last` holds the
    /// sequence numbers handed out in this batch (the caller holds its lock
    /// until the batch has landed, so rows become visible in order).
    pub(crate) fn queue_feed_change(
        &self,
        change: FeedChange,
        last: &mut std::collections::HashMap<String, u64>,
        transaction: &mut Transaction,
    ) -> AtomicResult<()> {
        let FeedChange {
            feed,
            entry,
            record,
        } = change;
        let previous = self.entry_state(&feed, &entry);
        let mut row = match record {
            Some(record) => record,
            None => match &previous {
                // A destroyed entry that was still published: take it back.
                Some(prev) if op_of(&prev.row) == "upsert" => {
                    let mut row = key_fields(&prev.row);
                    row.insert("op".into(), Json::from("delete"));
                    row
                }
                _ => return Ok(()),
            },
        };
        let hash = content_hash(&row);
        if previous.as_ref().is_some_and(|p| p.hash == hash) {
            return Ok(());
        }
        let seq_key = format!("feed:{feed}");
        let seq = match last.get(&seq_key) {
            Some(seq) => *seq,
            None => self.feed_head(&feed),
        } + 1;
        last.insert(seq_key, seq);

        let op = op_of(&row).to_string();
        let mut seqs = previous.map(|p| p.seqs).unwrap_or_default();
        if op != "upsert" {
            row.remove("data");
        }
        if op == "redact" {
            for old in &seqs {
                transaction.push(Operation {
                    tree: Tree::PluginMeta,
                    method: Method::Delete,
                    key: log_key(&feed, *old),
                    val: None,
                });
            }
            row.insert(
                "geredigeerdeSequenceNumbers".into(),
                Json::from(std::mem::take(&mut seqs)),
            );
        }
        row.insert("sequenceNumber".into(), Json::from(seq));
        row.insert("storedAt".into(), Json::from(now_rfc3339()));
        if op == "upsert" {
            row.insert("contentHash".into(), Json::from(hash.clone()));
        }
        seqs.push(seq);

        transaction.push(Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: log_key(&feed, seq),
            val: Some(serde_json::to_vec(&row)?),
        });
        transaction.push(Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: state_key(&feed, &entry),
            val: Some(serde_json::to_vec(&EntryState { hash, row, seqs })?),
        });
        transaction.push(Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: head_key(&feed),
            val: Some(seq.to_string().into_bytes()),
        });
        Ok(())
    }

    /// Up to `limit` records of `feed` after sequence number `after`, oldest
    /// first.
    pub fn feed_page(&self, feed: &str, after: u64, limit: usize) -> FeedPage {
        let feed = pure(feed);
        let head = self.feed_head(&feed);
        let prefix = format!("{LOG_PREFIX}{feed}/");
        let records: Vec<Json> = match after.checked_add(1) {
            Some(first) => self
                .kv
                .range_page(
                    Tree::PluginMeta,
                    log_key(&feed, first),
                    prefix_end(prefix.as_bytes()),
                    limit,
                )
                .unwrap_or_default()
                .into_iter()
                .filter_map(|(_, v)| serde_json::from_slice(&v).ok())
                .collect(),
            None => Vec::new(),
        };
        let cursor = records
            .last()
            .and_then(|r| r.get("sequenceNumber")?.as_u64())
            .unwrap_or(after);
        FeedPage {
            has_more: cursor < head,
            records,
            cursor,
            head,
        }
    }

    /// The current record of every published item of `feed` (deleted ones
    /// left out), up to `limit`, after entry `after`.
    pub fn feed_snapshot(&self, feed: &str, after: Option<&str>, limit: usize) -> SnapshotPage {
        let feed = pure(feed);
        let prefix = format!("{STATE_PREFIX}{feed}/");
        let mut start = match after {
            Some(entry) => state_key(&feed, entry),
            None => prefix.clone().into_bytes(),
        };
        if after.is_some() {
            start.push(0);
        }
        let mut records = Vec::new();
        let mut cursor = None;
        loop {
            let rows = self
                .kv
                .range_page(
                    Tree::PluginMeta,
                    start.clone(),
                    prefix_end(prefix.as_bytes()),
                    limit.max(1),
                )
                .unwrap_or_default();
            let full = rows.len() >= limit.max(1);
            for (key, value) in &rows {
                start = key.clone();
                start.push(0);
                let Ok(state) = serde_json::from_slice::<EntryState>(value) else {
                    continue;
                };
                if op_of(&state.row) != "upsert" {
                    continue;
                }
                records.push(Json::Object(state.row));
                if records.len() >= limit {
                    cursor = String::from_utf8(key.clone())
                        .ok()
                        .and_then(|k| k.strip_prefix(&prefix).map(str::to_string));
                    break;
                }
            }
            if cursor.is_some() || !full {
                break;
            }
        }
        SnapshotPage { records, cursor }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Storelike, Value};

    fn entry(_store: &Db, feed: &str, subject: &str, record: Json) -> Resource {
        let mut r = Resource::new(subject.into());
        r.set_unsafe(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::FEED_ENTRY.into()]),
        )
        .unwrap();
        r.set_unsafe(urls::PARENT.into(), Value::AtomicUrl(feed.into()))
            .unwrap();
        r.set_unsafe(urls::FEED_RECORD.into(), Value::Json(record))
            .unwrap();
        r
    }

    async fn write(store: &Db, resource: &Resource, destroyed: bool) {
        let change = FeedChange::of(resource, destroyed).expect("a feed entry");
        let mut last = Default::default();
        let mut tx = Transaction::new();
        store.queue_feed_change(change, &mut last, &mut tx).unwrap();
        store.kv.apply_batch(&tx).unwrap();
    }

    fn upsert(key: &str, name: &str) -> Json {
        serde_json::json!({
            "op": "upsert",
            "resourceType": "Item",
            "resource": { "key": key },
            "data": { "name": name },
        })
    }

    #[tokio::test]
    async fn numbers_records_and_skips_unchanged_ones() {
        let store = Db::init_temp("feed_log_numbers").await.unwrap();
        let feed = "did:ad:feed";
        let a = entry(&store, feed, "did:ad:a", upsert("a", "One"));
        write(&store, &a, false).await;
        // The same record again, its keys in another order: no new row.
        let again = entry(
            &store,
            feed,
            "did:ad:a",
            serde_json::json!({
                "data": { "name": "One" },
                "resource": { "key": "a" },
                "resourceType": "Item",
                "op": "upsert",
                "sequenceNumber": 99,
            }),
        );
        write(&store, &again, false).await;
        let b = entry(&store, feed, "did:ad:b", upsert("b", "Two"));
        write(&store, &b, false).await;
        let a2 = entry(&store, feed, "did:ad:a", upsert("a", "One, changed"));
        write(&store, &a2, false).await;

        let page = store.feed_page(feed, 0, 10);
        assert_eq!(page.head, 3);
        assert!(!page.has_more);
        let seqs: Vec<u64> = page
            .records
            .iter()
            .map(|r| r["sequenceNumber"].as_u64().unwrap())
            .collect();
        assert_eq!(seqs, vec![1, 2, 3]);
        assert!(page.records[0]["contentHash"]
            .as_str()
            .unwrap()
            .starts_with("sha256:"));

        let first = store.feed_page(feed, 0, 2);
        assert_eq!(first.cursor, 2);
        assert!(first.has_more);
        let rest = store.feed_page(feed, first.cursor, 2);
        assert_eq!(rest.records.len(), 1);
        assert!(!rest.has_more);

        let snapshot = store.feed_snapshot(feed, None, 10);
        assert_eq!(snapshot.records.len(), 2);
        assert_eq!(snapshot.cursor, None);
        let one = store.feed_snapshot(feed, None, 1);
        assert_eq!(one.records.len(), 1);
        let next = store.feed_snapshot(feed, one.cursor.as_deref(), 1);
        assert_eq!(next.records.len(), 1);
        assert_ne!(one.records[0], next.records[0]);
    }

    #[tokio::test]
    async fn delete_and_destroy_take_an_item_back() {
        let store = Db::init_temp("feed_log_delete").await.unwrap();
        let feed = "did:ad:feed";
        let a = entry(&store, feed, "did:ad:a", upsert("a", "One"));
        write(&store, &a, false).await;
        let b = entry(&store, feed, "did:ad:b", upsert("b", "Two"));
        write(&store, &b, false).await;
        let gone = entry(
            &store,
            feed,
            "did:ad:a",
            serde_json::json!({ "op": "delete", "resourceType": "Item", "resource": { "key": "a" }, "data": { "name": "One" }, "verwijderreden": "ingetrokken" }),
        );
        write(&store, &gone, false).await;
        write(&store, &b, true).await;
        // Destroying an entry that is already deleted adds nothing.
        write(&store, &gone, true).await;

        let page = store.feed_page(feed, 0, 10);
        assert_eq!(page.head, 4);
        assert_eq!(page.records[2]["op"], "delete");
        assert!(page.records[2].get("data").is_none());
        assert!(page.records[2].get("contentHash").is_none());
        assert_eq!(page.records[3]["op"], "delete");
        assert_eq!(page.records[3]["resource"]["key"], "b");
        assert!(store.feed_snapshot(feed, None, 10).records.is_empty());
    }

    #[tokio::test]
    async fn redact_removes_the_earlier_rows() {
        let store = Db::init_temp("feed_log_redact").await.unwrap();
        let feed = "did:ad:feed";
        write(
            &store,
            &entry(&store, feed, "did:ad:a", upsert("a", "BSN")),
            false,
        )
        .await;
        write(
            &store,
            &entry(&store, feed, "did:ad:b", upsert("b", "Two")),
            false,
        )
        .await;
        write(
            &store,
            &entry(&store, feed, "did:ad:a", upsert("a", "BSN 2")),
            false,
        )
        .await;
        let redact = serde_json::json!({ "op": "redact", "resourceType": "Item", "resource": { "key": "a" }, "verwijderreden": "persoonsgegevens" });
        write(&store, &entry(&store, feed, "did:ad:a", redact), false).await;

        let page = store.feed_page(feed, 0, 10);
        let seqs: Vec<u64> = page
            .records
            .iter()
            .map(|r| r["sequenceNumber"].as_u64().unwrap())
            .collect();
        assert_eq!(seqs, vec![2, 4]);
        assert_eq!(
            page.records[1]["geredigeerdeSequenceNumbers"],
            serde_json::json!([1, 3])
        );
        assert!(!page.to_string_lossy().contains("BSN"));
        assert_eq!(store.feed_snapshot(feed, None, 10).records.len(), 1);
    }

    /// Storing an entry the ordinary way writes its row in the same batch.
    #[tokio::test]
    async fn storing_an_entry_appends_to_its_feed() {
        let store = Db::init_temp("feed_log_store").await.unwrap();
        let feed = "did:ad:feedstored";
        let mut a = entry(&store, feed, "did:ad:storeda", upsert("a", "One"));
        store.add_resource(&a).await.unwrap();
        a.set_unsafe(urls::FEED_RECORD.into(), Value::Json(upsert("a", "Two")))
            .unwrap();
        store.add_resource(&a).await.unwrap();
        let page = store.feed_page(feed, 0, 10);
        assert_eq!(page.head, 2, "{:?}", page.records);
        assert_eq!(page.records[1]["data"]["name"], "Two");
    }

    impl FeedPage {
        fn to_string_lossy(&self) -> String {
            serde_json::to_string(&self.records).unwrap()
        }
    }
}
