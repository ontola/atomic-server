//! One durable, ordered event stream per drive.
//!
//! Every applied commit appends one row in the same batch that stores it, so a
//! crash never leaves a change without its event or an event without its
//! change. Rows live in `Tree::PluginMeta` under
//! `drive-event/v1/<drive>/<seq, 20 digits>`; the sequence only grows, so a
//! cursor is "the last `seq` I handled" and survives a restart. A consumer's
//! filters and checkpoint are stored beside it (`event-sub/v1`, `event-ck/v1`),
//! keyed by drive and consumer.
//!
//! The stream carries no rights. It says what changed; whoever reads it checks
//! what the reader may see (`atomic-server`'s `events` interface does).

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use super::trees::{Method, Operation, Transaction, Tree};
use crate::{errors::AtomicResult, Db, Resource, Storelike, Subject};

const EVENT_PREFIX: &str = "drive-event/v1/";
/// Events older than this are dropped when a new one is appended, whether or
/// not every consumer acknowledged them (the drop is logged with the consumer
/// whose checkpoint is behind it). A consumer that is offline longer than this
/// misses the events in between and has to resync from the resources.
const RETENTION_MS: i64 = 7 * 24 * 3600 * 1000;

/// What happened to one resource.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DriveEvent {
    pub seq: u64,
    /// As the rest of the API names it. Compare with [`pure`] on both sides.
    pub subject: String,
    pub destroyed: bool,
    /// The classes the resource had (before the commit, for a destroy).
    pub classes: Vec<String>,
    /// The resource's parent. The chain above it is resolved when the event is
    /// read ([`Db::event_ancestors`]), so the row stays small.
    pub parent: Option<String>,
    /// The properties the commit changed.
    pub props: BTreeSet<String>,
    pub at_ms: i64,
    /// The watched queries this commit moved the resource into (`true`) or out
    /// of, by hex query id. Only queries a plugin trigger watches are listed.
    /// Triggers read their enter and leave edges from here.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub edges: Vec<(String, bool)>,
    /// Who signed the commit. None when the change arrived as a replica
    /// (peer sync), which carries no signer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signer: Option<String>,
    /// The resource's Loro version vectors right before and right after the
    /// commit (base64 of `VersionVector::encode`), so a consumer can read
    /// both states from the resource's history ([`DriveEvent::states`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub versions: Option<(String, String)>,
    /// A document commit that wrote an `@` resource node into the body (a
    /// possible new mention). The notifier reads a document's body only
    /// after such a commit, not after every keystroke.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub resource_nodes: bool,
}

impl DriveEvent {
    /// The resource as it was right before and right after this event's
    /// commit, read from its stored Loro history. None when the event carries
    /// no versions (a replica, a destroy) or the history no longer reaches
    /// back (a shallow snapshot).
    pub fn states(&self, store: &Db) -> Option<(Resource, Resource)> {
        use base64::Engine;
        let (before, after) = self.versions.as_ref()?;
        let subject = Subject::from(self.subject.clone());
        let doc =
            crate::loro::AtomicLoroDoc::from_snapshot(&store.get_loro_snapshot(&subject)?).ok()?;
        let at = |encoded: &str| -> Option<Resource> {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .ok()?;
            let vv = loro::VersionVector::decode(&bytes).ok()?;
            let frontiers = doc.doc().vv_to_frontiers(&vv);
            let past = doc
                .fork_at(&crate::loro::VersionID::from_frontiers(&frontiers))
                .ok()?;
            let mut out = Resource::new(self.subject.clone());
            out.apply_state_doc(past).ok()?;
            Some(out)
        };
        Some((at(before)?, at(after)?))
    }
}

/// Whether this change gave a drive's rights a second agent. The notifier
/// watches shared drives (mentions, assignments) but only starts on its next
/// round; logging from the moment of sharing means a mention right after an
/// invite is not lost in between.
fn is_newly_shared_drive(
    resource: &Resource,
    classes: &[String],
    props: &BTreeSet<String>,
) -> bool {
    if !classes.iter().any(|c| c == crate::urls::DRIVE)
        || !(props.contains(crate::urls::READ) || props.contains(crate::urls::WRITE))
    {
        return false;
    }
    let mut agents = BTreeSet::new();
    for prop in [crate::urls::READ, crate::urls::WRITE] {
        if let Ok(list) = resource.get(prop).and_then(|v| v.to_subjects(None)) {
            agents.extend(list.into_iter().filter(|a| a != crate::urls::PUBLIC_AGENT));
        }
    }
    agents.len() > 1
}

/// Which events a consumer wants. Every field that is set must match.
/// `ancestors` are the event's [`Db::event_ancestors`]; None when the walk
/// failed, which never matches a subtree filter above the resource itself.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventFilter {
    pub class: Option<String>,
    /// The resource itself or anything below it.
    pub subtree: Option<String>,
    pub property: Option<String>,
}

impl EventFilter {
    pub fn matches(&self, event: &DriveEvent, ancestors: Option<&[String]>) -> bool {
        self.class
            .as_ref()
            .is_none_or(|c| event.classes.contains(c))
            && self.subtree.as_ref().is_none_or(|s| {
                let s = pure(s);
                pure(&event.subject) == s || ancestors.is_some_and(|a| a.contains(&s))
            })
            && self
                .property
                .as_ref()
                .is_none_or(|p| event.destroyed || event.props.contains(p))
    }
}

/// The subject as the log compares it (no query, no drive hint).
pub fn pure(subject: &str) -> String {
    Subject::from(subject.to_string()).pure_id()
}

/// The first key after every key that starts with `prefix`.
fn prefix_end(prefix: &[u8]) -> Vec<u8> {
    let mut end = prefix.to_vec();
    end.push(0xff);
    end
}

fn event_key(drive: &str, seq: u64) -> Vec<u8> {
    format!("{EVENT_PREFIX}{}/{seq:020}", pure(drive)).into_bytes()
}

/// Where a drive's last sequence number is kept, so appending never has to read
/// the log to find where it ended.
fn last_seq_key(drive: &str) -> Vec<u8> {
    format!("event-seq/v1/{}", pure(drive)).into_bytes()
}

fn consumer_key(kind: &str, drive: &str, consumer: &str) -> Vec<u8> {
    format!("{kind}/v1/{}/{consumer}", pure(drive)).into_bytes()
}

/// The event for an applied commit, before it has a sequence number.
pub(crate) struct PendingEvent {
    drive: String,
    event: DriveEvent,
    /// The rows a feed entry adds to feed logs, in the same batch.
    pub(crate) feed: Vec<super::feed_log::FeedChange>,
    /// False when the event only carries feed rows: the drive has no app
    /// that reads events, so nothing goes to its event log.
    drive_event: bool,
}

impl PendingEvent {
    /// None when the drive has no app that reads events.
    pub(crate) async fn new(
        store: &Db,
        resource: &Resource,
        destroyed: bool,
        props: BTreeSet<String>,
    ) -> Option<Self> {
        Self::new_for_drive(store, resource, destroyed, props, None).await
    }

    /// `drive_hint` comes from a sync frame that already passed its
    /// drive-level admission checks. It is used only for the event routing of
    /// an unstamped child whose parent is staged in the same transaction.
    pub(crate) async fn new_for_drive(
        store: &Db,
        resource: &Resource,
        destroyed: bool,
        props: BTreeSet<String>,
        drive_hint: Option<&str>,
    ) -> Option<Self> {
        let classes: Vec<String> = resource
            .get(crate::urls::IS_A)
            .ok()
            .and_then(|v| v.to_subjects(None).ok())
            .unwrap_or_default();
        // No drive logs yet (the common case, and every first-run `populate`):
        // nothing to find, and walking parents here would only read.
        let installation = classes.iter().any(|c| c == crate::urls::INSTALLATION);
        let shared = is_newly_shared_drive(resource, &classes, &props);
        // A feed entry always gets its rows, whether or not the drive has
        // apps; that needs only this batch, not the drive's event log.
        let feed = store.feed_changes(resource, destroyed).await;
        let feed_only = || {
            Some(Self {
                drive: String::new(),
                event: DriveEvent {
                    seq: 0,
                    subject: resource.get_subject().to_string(),
                    destroyed,
                    classes: classes.clone(),
                    parent: None,
                    props: props.clone(),
                    at_ms: crate::utils::now(),
                    edges: Vec::new(),
                    signer: None,
                    versions: None,
                    resource_nodes: false,
                },
                feed: feed.clone(),
                drive_event: false,
            })
        };
        if !installation && !shared && !store.any_drive_events() {
            return if feed.is_empty() { None } else { feed_only() };
        }
        let parent = resource
            .get(crate::urls::PARENT)
            .ok()
            .map(|v| pure(&v.to_string()));
        // A resource written without rights checks carries no `drive`; the top
        // of its parent chain is the drive then.
        let drive = match resource.get_drive() {
            Some(drive) => drive.pure_id(),
            None if shared => pure(&resource.get_subject().to_string()),
            None => match drive_hint {
                Some(drive) => pure(drive),
                None => match store
                    .event_ancestors(parent.as_deref())
                    .await
                    .and_then(|mut a| a.pop())
                {
                    Some(drive) => drive,
                    None => return if feed.is_empty() { None } else { feed_only() },
                },
            },
        };
        if installation || shared {
            store.enable_drive_events(&drive).ok()?;
        } else if !store.drive_events_enabled(&drive) {
            return if feed.is_empty() { None } else { feed_only() };
        }
        Some(Self {
            drive,
            event: DriveEvent {
                seq: 0,
                subject: resource.get_subject().to_string(),
                destroyed,
                classes,
                parent,
                props,
                at_ms: crate::utils::now(),
                edges: Vec::new(),
                signer: None,
                versions: None,
                resource_nodes: false,
            },
            feed,
            drive_event: true,
        })
    }

    /// Whether this event goes to its drive's event log.
    pub(crate) fn logs_drive_event(&self) -> bool {
        self.drive_event
    }

    /// The subject the event is about, as [`pure`] names it.
    pub(crate) fn subject_id(&self) -> String {
        pure(&self.event.subject)
    }

    /// What only a commit knows: its signer, and the versions before and
    /// after it.
    pub(crate) fn with_commit(mut self, response: &crate::commit::CommitResponse) -> Self {
        use base64::Engine;
        let b64 = |vv: &loro::VersionVector| {
            base64::engine::general_purpose::STANDARD.encode(vv.encode())
        };
        self.event.signer = Some(response.commit.signer.to_string());
        let after = response
            .resource_new
            .as_ref()
            .and_then(|r| r.loaded_oplog_vv());
        if let (Some(before), Some(after)) = (&response.vv_before, after) {
            self.event.versions = Some((b64(before), b64(&after)));
        }
        if self
            .event
            .classes
            .iter()
            .any(|c| c == crate::urls::DOCUMENT_V2)
        {
            if let (Some(before), Some(doc)) = (
                &response.vv_before,
                response
                    .resource_new
                    .as_ref()
                    .and_then(|r| r.loaded_state_doc()),
            ) {
                self.event.resource_nodes =
                    crate::document_text::writes_resource_node(doc.doc(), before);
            }
        }
        self
    }

    pub(crate) fn with_edges(mut self, edges: Vec<(String, bool)>) -> Self {
        self.event.edges = edges;
        self
    }
}

impl Db {
    /// The parents above `parent`, nearest first, up to the drive. None if a
    /// link cannot be read.
    pub async fn event_ancestors(&self, parent: Option<&str>) -> Option<Vec<String>> {
        let mut chain: Vec<String> = Vec::new();
        let mut next = parent.map(pure);
        while let Some(p) = next {
            if chain.len() >= 64 || chain.contains(&p) {
                break;
            }
            let up = match self.get_resource(&Subject::from(p.clone())).await {
                Ok(r) => r
                    .get(crate::urls::PARENT)
                    .ok()
                    .map(|v| pure(&v.to_string())),
                Err(_) if chain.is_empty() => None,
                Err(_) => return None,
            };
            chain.push(p);
            next = up;
        }
        Some(chain)
    }

    /// Whether any drive logs its commits.
    pub(crate) fn any_drive_events(&self) -> bool {
        if self.drive_events_on.read().is_ok_and(|s| !s.is_empty()) {
            return true;
        }
        let prefix = b"event-on/v1/";
        self.kv
            .range_page(Tree::PluginMeta, prefix.to_vec(), prefix_end(prefix), 1)
            .is_ok_and(|rows| !rows.is_empty())
    }

    /// Whether commits on this drive are logged: only drives with an app.
    pub fn drive_events_enabled(&self, drive: &str) -> bool {
        let drive = pure(drive);
        if self
            .drive_events_on
            .read()
            .is_ok_and(|s| s.contains(&drive))
        {
            return true;
        }
        let on = self
            .kv
            .get(Tree::PluginMeta, &consumer_key("event-on", &drive, ""))
            .ok()
            .flatten()
            .is_some();
        if on {
            if let Ok(mut s) = self.drive_events_on.write() {
                s.insert(drive);
            }
        }
        on
    }

    /// Starts logging this drive (an Installation was written, or an app read).
    pub fn enable_drive_events(&self, drive: &str) -> AtomicResult<()> {
        if self.drive_events_enabled(drive) {
            return Ok(());
        }
        self.kv
            .insert(Tree::PluginMeta, &consumer_key("event-on", drive, ""), b"1")?;
        if let Ok(mut s) = self.drive_events_on.write() {
            s.insert(pure(drive));
        }
        Ok(())
    }

    /// Gives `pending` the next sequence number of its drive and queues its
    /// row. The caller holds `drive_event_seq` (the guard) until the batch has
    /// landed, so rows become visible in sequence order.
    pub(crate) fn queue_drive_event(
        &self,
        pending: PendingEvent,
        last: &mut std::collections::HashMap<String, u64>,
        transaction: &mut Transaction,
    ) -> AtomicResult<()> {
        let PendingEvent {
            drive, mut event, ..
        } = pending;
        let seq = match last.get(&drive) {
            Some(seq) => *seq,
            None => self.last_event_seq(&drive),
        } + 1;
        last.insert(drive.clone(), seq);
        event.seq = seq;
        transaction.push(Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: event_key(&drive, seq),
            val: Some(serde_json::to_vec(&event)?),
        });
        transaction.push(Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: last_seq_key(&drive),
            val: Some(seq.to_string().into_bytes()),
        });
        // Old rows go with a later write, so no sweeper has to run: every 64th
        // event looks at the oldest 64 rows and drops the ones past retention.
        if seq % 64 == 0 {
            let cutoff = event.at_ms - RETENTION_MS;
            for old in self.drive_events(&drive, 0, 64) {
                if old.at_ms >= cutoff {
                    break;
                }
                // An event nobody handled yet is lost with it. Say whose.
                for (consumer, checkpoint) in self.event_consumers_behind(&drive, old.seq) {
                    tracing::warn!(
                        drive = %drive,
                        consumer = %consumer,
                        checkpoint,
                        dropped = old.seq,
                        "dropping a drive event older than the retention that this consumer has not acknowledged"
                    );
                }
                transaction.push(Operation {
                    tree: Tree::PluginMeta,
                    method: Method::Delete,
                    key: event_key(&drive, old.seq),
                    val: None,
                });
            }
        }
        Ok(())
    }

    /// The highest sequence number of `drive`'s log (0 when empty). Read from
    /// where appending keeps it; a log from before that was kept is walked once
    /// and the answer is stored with the next append.
    pub fn last_event_seq(&self, drive: &str) -> u64 {
        if let Some(seq) = self
            .kv
            .get(Tree::PluginMeta, &last_seq_key(drive))
            .ok()
            .flatten()
            .and_then(|b| String::from_utf8(b).ok()?.parse().ok())
        {
            return seq;
        }
        let mut after = 0;
        loop {
            match self.drive_events(drive, after, 1000).last() {
                Some(event) => after = event.seq,
                None => return after,
            }
        }
    }

    /// The consumers of `drive` whose checkpoint is below `seq`: they have not
    /// handled that event yet.
    pub(crate) fn event_consumers_behind(&self, drive: &str, seq: u64) -> Vec<(String, u64)> {
        let prefix = format!("event-ck/v1/{}/", pure(drive));
        self.kv
            .range_page(
                Tree::PluginMeta,
                prefix.clone().into_bytes(),
                prefix_end(prefix.as_bytes()),
                256,
            )
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(key, value)| {
                let consumer = String::from_utf8(key)
                    .ok()?
                    .strip_prefix(&prefix)?
                    .to_string();
                let checkpoint: u64 = String::from_utf8(value).ok()?.parse().ok()?;
                (checkpoint < seq).then_some((consumer, checkpoint))
            })
            .collect()
    }

    /// Up to `max` events of `drive` with a sequence number above `after`.
    /// Seeks to `after`, so the cost is the page, not the log.
    pub fn drive_events(&self, drive: &str, after: u64, max: usize) -> Vec<DriveEvent> {
        let prefix = format!("{EVENT_PREFIX}{}/", pure(drive));
        let Some(first) = after.checked_add(1) else {
            return Vec::new();
        };
        self.kv
            .range_page(
                Tree::PluginMeta,
                event_key(drive, first),
                prefix_end(prefix.as_bytes()),
                max,
            )
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(_, v)| serde_json::from_slice::<DriveEvent>(&v).ok())
            .filter(|e| e.seq > after)
            .collect()
    }

    /// The filters a consumer subscribed with. None: it never subscribed.
    pub fn event_filters(&self, drive: &str, consumer: &str) -> Option<Vec<EventFilter>> {
        let bytes = self
            .kv
            .get(
                Tree::PluginMeta,
                &consumer_key("event-sub", drive, consumer),
            )
            .ok()??;
        serde_json::from_slice(&bytes).ok()
    }

    pub fn set_event_filters(
        &self,
        drive: &str,
        consumer: &str,
        filters: &[EventFilter],
    ) -> AtomicResult<()> {
        self.kv.insert(
            Tree::PluginMeta,
            &consumer_key("event-sub", drive, consumer),
            &serde_json::to_vec(filters)?,
        )?;
        self.enable_drive_events(drive)?;
        self.flush()
    }

    /// Everything up to this sequence number is handled.
    pub fn event_checkpoint(&self, drive: &str, consumer: &str) -> u64 {
        self.kv
            .get(Tree::PluginMeta, &consumer_key("event-ck", drive, consumer))
            .ok()
            .flatten()
            .and_then(|b| String::from_utf8(b).ok()?.parse().ok())
            .unwrap_or(0)
    }

    /// Moves the checkpoint forward; it never moves back.
    pub fn ack_events(&self, drive: &str, consumer: &str, up_to: u64) -> AtomicResult<()> {
        if up_to <= self.event_checkpoint(drive, consumer) {
            return Ok(());
        }
        self.kv.insert(
            Tree::PluginMeta,
            &consumer_key("event-ck", drive, consumer),
            up_to.to_string().as_bytes(),
        )?;
        self.flush()
    }

    /// Forgets a consumer's filters and checkpoint (it was uninstalled).
    pub fn forget_event_consumer(&self, drive: &str, consumer: &str) -> AtomicResult<()> {
        for kind in ["event-sub", "event-ck"] {
            self.kv
                .remove(Tree::PluginMeta, &consumer_key(kind, drive, consumer))?;
        }
        Ok(())
    }
}
