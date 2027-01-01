//! `log` and `revert`: a resource's history, read from
//! the Loro state the server sends with every resource, the way the History
//! page reads it. Versions are bucketed by change message (the token every
//! commit carries; a change without one is a version of its own, unless it is
//! a seed or seed repair, see [`crate::loro::is_hidden_from_history`]); a
//! version's id is the last operation of its bucket, `<counter>@<peer>`.
//! `log` says what each version changed and leaves out the ones that changed
//! nothing. Signers come from the server's signed envelopes
//! (`GET /history-attribution`), where it kept them.
//!
//! `revert` never rewrites history: it writes new operations on top that make
//! the state equal to the old version (Loro `revert_to`, like the Vault
//! restore), signs them as the CLI's agent and posts them as an ordinary
//! commit, so the server checks write rights as for any edit. The rights
//! properties (`read`, `write`, `append`) and a routine's check-ins are not
//! reverted.

use serde_json::{json, Value};

use super::{emit, halt, note, Backend, Cx, Format};
use crate::{errors::AtomicResult, history::VersionID, loro::AtomicLoroDoc, Storelike};

/// One change in the oplog, the unit versions are made of.
struct Step {
    peer: u64,
    /// Counter of the change's last op.
    last: i32,
    lamport: u32,
    timestamp: i64,
    message: Option<String>,
}

/// A version: the latest change of a bucket.
pub struct Version {
    pub id: String,
    pub timestamp_ms: i64,
    pub message: Option<String>,
    lamport: u32,
}

/// Versions of a doc, newest first.
pub fn versions(doc: &AtomicLoroDoc) -> Vec<Version> {
    let mut steps = Vec::new();
    let frontiers: Vec<::loro::ID> = doc.doc().oplog_frontiers().iter().collect();
    let _ = doc
        .doc()
        .travel_change_ancestors(&frontiers, &mut |change| {
            // A seed or seed repair (#3408, #3416) is no version: the state
            // right after it lacks most of the resource, so `revert` to it
            // would remove that. What it holds shows in the next version.
            if crate::loro::is_hidden_from_history(&change) {
                return std::ops::ControlFlow::Continue(());
            }
            steps.push(Step {
                peer: change.id.peer,
                last: change.id.counter + change.len.saturating_sub(1) as i32,
                lamport: change.lamport + change.len.saturating_sub(1) as u32,
                timestamp: change.timestamp,
                message: change.message.as_ref().map(|m| m.to_string()),
            });
            std::ops::ControlFlow::Continue(())
        });
    // Causal order; concurrent changes tie on lamport and are ordered by peer.
    steps.sort_by_key(|s| (s.lamport, s.peer, s.last));

    let mut buckets: std::collections::HashMap<String, Step> = std::collections::HashMap::new();
    for step in steps {
        // A change without a message is a version of its own. Sharing one
        // bucket hid all but the newest of them.
        let key = match &step.message {
            Some(message) => format!("m:{message}"),
            None => format!("c:{}@{}", step.last, step.peer),
        };
        buckets.insert(key, step);
    }
    let mut out: Vec<Version> = buckets
        .into_values()
        .map(|s| Version {
            id: format!("{}@{}", s.last, s.peer),
            timestamp_ms: crate::loro::normalize_change_timestamp_ms(s.timestamp),
            message: s.message,
            lamport: s.lamport,
        })
        .collect();
    out.sort_by(|a, b| b.lamport.cmp(&a.lamport).then(b.id.cmp(&a.id)));
    out
}

/// `12@3456` back into a version.
pub fn parse_version(id: &str, p: &str) -> AtomicResult<VersionID> {
    let parsed = id.split_once('@').and_then(|(counter, peer)| {
        Some(::loro::ID::new(peer.parse().ok()?, counter.parse().ok()?))
    });
    match parsed {
        Some(op) => Ok(VersionID::from_frontiers(&::loro::Frontiers::from_id(op))),
        None => Err(format!(
            "'{id}' is not a version id. Version ids look like 12@3456; {p}log <subject> lists them."
        )
        .into()),
    }
}

/// The resource's Loro state, from its JSON-AD.
fn doc_of(resource: &Value, subject: &str) -> AtomicResult<AtomicLoroDoc> {
    use base64::Engine;
    let encoded = resource
        .get(crate::urls::LORO_UPDATE)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("The server sent no history for {subject}."))?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|e| format!("The state of {subject} is not valid base64: {e}"))?;
    AtomicLoroDoc::from_snapshot(&bytes)
}

/// What a resource held at one version: its properties by URL, and its
/// document body as Markdown.
struct State {
    properties: serde_json::Map<String, Value>,
    text: String,
}

impl State {
    fn empty() -> Self {
        Self {
            properties: serde_json::Map::new(),
            text: String::new(),
        }
    }

    fn of(doc: &AtomicLoroDoc) -> Self {
        use ::loro::ToJson;
        let properties = match doc
            .doc()
            .get_map("properties")
            .get_deep_value()
            .to_json_value()
        {
            Value::Object(map) => map,
            _ => serde_json::Map::new(),
        };
        Self {
            properties,
            text: crate::document_text::read_document_text(doc.doc()),
        }
    }
}

/// The longest value `log` shows; `cat --at VERSION` has the whole one.
const SHOWN: usize = 300;

fn shortened(value: &Value) -> Value {
    match value {
        Value::String(text) if text.chars().count() > SHOWN => {
            json!(format!(
                "{}...",
                text.chars().take(SHOWN).collect::<String>()
            ))
        }
        other => other.clone(),
    }
}

/// `{property: {from, to}}` for what differs between two states. A property
/// that was not there has no `from`; one that is gone has no `to`. The
/// document body is `text`.
async fn changed<B: Backend>(cx: Cx<'_, B>, before: &State, after: &State) -> Value {
    let mut out = serde_json::Map::new();
    let mut urls: Vec<&String> = before
        .properties
        .keys()
        .chain(after.properties.keys())
        .collect();
    urls.sort();
    urls.dedup();
    for url in urls {
        let (from, to) = (before.properties.get(url), after.properties.get(url));
        if from == to {
            continue;
        }
        let name = match cx.b.store().get_property(url).await {
            Ok(property) if !out.contains_key(&property.shortname) => property.shortname,
            _ => url.clone(),
        };
        let mut change = serde_json::Map::new();
        if let Some(from) = from {
            change.insert("from".into(), shortened(from));
        }
        if let Some(to) = to {
            change.insert("to".into(), shortened(to));
        }
        out.insert(name, Value::Object(change));
    }
    if before.text != after.text {
        out.insert(
            "text".into(),
            json!({"from": shortened(&json!(before.text)), "to": shortened(&json!(after.text))}),
        );
    }
    Value::Object(out)
}

/// The most versions `log` compares, however many it is asked to print.
const MAX_COMPARED: usize = 500;

pub async fn log<B: Backend>(
    cx: Cx<'_, B>,
    subject: &str,
    limit: usize,
    format: Format,
) -> AtomicResult<()> {
    let resource = cx.b.get_json(subject).await?;
    let doc = doc_of(&resource, subject)?;
    let signers = cx.b.signers(subject).await;

    let all = versions(&doc);
    let state_at = |version: &Version| -> State {
        parse_version(&version.id, "")
            .and_then(|at| doc.fork_at(&at))
            .map(|old| State::of(&old))
            .unwrap_or_else(|_| State::empty())
    };
    let mut rows: Vec<Value> = Vec::new();
    // Newest first; each version is compared with the one before it.
    let mut newer: Option<(usize, State)> = None;
    for index in 0..all.len().min(MAX_COMPARED) {
        halt(cx)?;
        if rows.len() >= limit {
            break;
        }
        let state = match newer.take() {
            Some((at, state)) if at == index => state,
            _ => state_at(&all[index]),
        };
        let before = match all.get(index + 1) {
            Some(older) => state_at(older),
            None => State::empty(),
        };
        let what = changed(cx, &before, &state).await;
        newer = Some((index + 1, before));
        // A change that left the resource as it was (a merge, a tag written
        // twice) is not a version anyone asks about.
        if what.as_object().is_some_and(|w| w.is_empty()) {
            continue;
        }
        let version = &all[index];
        let signer = version.message.as_ref().and_then(|m| {
            signers.get(m).cloned().or_else(|| {
                // The founding change names its creator, proven by the
                // resource's genesis certificate.
                crate::identifiers::is_agent_id(m).then(|| m.clone())
            })
        });
        rows.push(json!({
            "version": version.id,
            "signer": signer,
            "time": iso_time(version.timestamp_ms),
            "changed": what,
        }));
    }
    emit(cx.io, &rows, format, false, |row| {
        format!(
            "{: <22} {} {}  changed: {}",
            row["version"].as_str().unwrap_or_default(),
            row["time"].as_str().unwrap_or_default(),
            row["signer"].as_str().unwrap_or("(signer unknown)"),
            row["changed"]
                .as_object()
                .map(|c| c.keys().cloned().collect::<Vec<_>>().join(", "))
                .unwrap_or_default(),
        )
    });
    Ok(())
}

/// A resource's JSON-AD as it was at `version`: its properties then, and its
/// Loro state then (so the document body can be read from it).
pub fn json_at(resource: &Value, subject: &str, version: &str, p: &str) -> AtomicResult<Value> {
    use base64::Engine;
    let doc = doc_of(resource, subject)?;
    let old = doc.fork_at(&parse_version(version, p)?).map_err(|_| {
        format!("{subject} has no version {version}. List its versions with: {p}log {subject}")
    })?;
    let state = State::of(&old);
    if state.properties.is_empty() {
        return Err(format!(
            "{subject} has no version {version}. List its versions with: {p}log {subject}"
        )
        .into());
    }
    let mut json = state.properties;
    json.insert("@id".into(), json!(subject));
    json.insert(
        crate::urls::LORO_UPDATE.into(),
        json!(base64::engine::general_purpose::STANDARD.encode(old.export_snapshot())),
    );
    Ok(Value::Object(json))
}

pub async fn revert<B: Backend>(cx: Cx<'_, B>, subject: &str, version: &str) -> AtomicResult<()> {
    let p = cx.b.prefix();
    let target = parse_version(version, p)?;
    let agent = cx.b.agent()?;
    let mut resource =
        cx.b.fetch(subject)
            .await
            .map_err(|e| format!("Could not read {subject}: {e}"))?;
    // Who may read and write stays as it is now: a revert must not hand
    // access back to someone it was taken from, nor take it from anyone. Nor
    // does it erase what people checked off since.
    let mut kept: Vec<(&str, Option<crate::Value>)> = KEPT
        .iter()
        .chain(&ROUTINE_KEPT)
        .map(|p| (*p, resource.get(p).ok().cloned()))
        .collect();
    let live = resource.live_doc()?;
    let old = live.fork_at(&target).map_err(|_| {
        format!("{subject} has no version {version}. List its versions with: {p}log {subject}")
    })?;
    // While a task repeats, its status follows from the check-ins.
    let properties = old.doc().get_map("properties");
    if properties.get(crate::urls::TASK_REPEAT).is_none() {
        kept.retain(|(property, _)| !ROUTINE_KEPT.contains(property));
    }
    keep_current(&old, &kept)?;
    let wanted = old.doc().get_deep_value();
    if live.doc().get_deep_value() == wanted {
        note!(
            cx,
            "{subject} is already at version {version}; nothing to do."
        );
        return Ok(());
    }
    live.doc()
        .revert_to(&target.to_frontiers()?)
        .map_err(|e| format!("Could not revert {subject} to {version}: {e}"))?;
    keep_current(live, &kept)?;
    if live.doc().get_deep_value() != wanted {
        return Err(format!(
            "The state of {subject} at {version} could not be rebuilt exactly; nothing was saved."
        )
        .into());
    }
    let commit = resource
        .sign_pending(agent, cx.b.store())
        .await?
        .ok_or("Nothing changed; nothing was saved.")?;
    cx.b.post_commit(&commit, subject).await?;
    let new_version = versions(resource.live_doc()?).first().map(|v| v.id.clone());
    cx.io
        .line(&json!({"@id": subject, "revertedTo": version, "version": new_version}).to_string());
    Ok(())
}

/// The properties a revert leaves alone.
const KEPT: [&str; 5] = [
    crate::urls::READ,
    crate::urls::WRITE,
    crate::urls::APPEND,
    crate::urls::ROUTINE_LOG,
    crate::urls::TASK_INVITED,
];

/// Left alone too when the task repeats in that version.
const ROUTINE_KEPT: [&str; 2] = [crate::urls::TASK_STATUS, crate::urls::TASK_COMPLETED_AT];

/// Sets the properties in `doc` to their `kept` values (absent stays absent).
fn keep_current(doc: &AtomicLoroDoc, kept: &[(&str, Option<crate::Value>)]) -> AtomicResult<()> {
    for (property, value) in kept {
        match value {
            Some(value) => doc.set_property(property, value)?,
            None => doc.remove_property(property)?,
        }
    }
    Ok(())
}

/// Unix milliseconds as `2026-12-06T11:20:03Z`.
pub fn iso_time(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::loro::{ContainerTrait, ToJson};

    #[test]
    fn formats_time() {
        assert_eq!(iso_time(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_time(1_780_000_000_000), "2026-05-28T20:26:40Z");
        assert_eq!(iso_time(951_782_400_000), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn versions_bucket_by_message_and_revert_restores_state() {
        let doc = AtomicLoroDoc::new();
        let props = doc.doc().get_map("properties");
        props.insert("name", "first").unwrap();
        doc.commit_with_message("c-1");
        props.insert("name", "second").unwrap();
        props.insert("description", "more").unwrap();
        doc.commit_with_message("c-2");

        let list = versions(&doc);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].message.as_deref(), Some("c-2"));
        let first = parse_version(&list[1].id, "").unwrap();
        let old = doc.fork_at(&first).unwrap();

        doc.doc().revert_to(&first.to_frontiers().unwrap()).unwrap();
        assert_eq!(doc.doc().get_deep_value(), old.doc().get_deep_value());
        assert!(parse_version("nope", "").is_err());
    }

    /// A change without a message (a document body written before the
    /// commit was tagged, a node's own bookkeeping) is a version of its own.
    /// They used to share one bucket, so only the newest of them was listed.
    #[test]
    fn changes_without_a_message_are_versions_too() {
        let doc = AtomicLoroDoc::new();
        doc.doc()
            .get_map("properties")
            .insert("name", "first")
            .unwrap();
        doc.commit_with_message("c-1");
        // Each later edit loads the state anew, as a server does per request.
        let edit = |doc: AtomicLoroDoc, name: &str| {
            let next = AtomicLoroDoc::from_snapshot(&doc.export_snapshot()).unwrap();
            next.doc()
                .get_map("properties")
                .insert("name", name)
                .unwrap();
            next.doc().commit();
            next
        };
        let doc = edit(doc, "second");
        let doc = edit(doc, "third");

        let list = versions(&doc);
        assert_eq!(list.len(), 3, "one version per edit");
        let second = parse_version(&list[1].id, "").unwrap();
        let name =
            |doc: &AtomicLoroDoc| format!("{:?}", doc.doc().get_map("properties").get_deep_value());
        assert!(name(&doc.fork_at(&second).unwrap()).contains("second"));
    }

    /// The made resource, its name at version `id`.
    fn name_at(doc: &AtomicLoroDoc, id: &str) -> Option<String> {
        let old = doc.fork_at(&parse_version(id, "").unwrap()).unwrap();
        old.doc()
            .get_map("properties")
            .get(crate::urls::NAME)
            .and_then(|v| v.into_value().ok())
            .and_then(|v| v.into_string().ok())
            .map(|s| s.to_string())
    }

    /// A home made in one change at Lamport 0, and then the private drive's
    /// seed (#3408) next to it, whose lists end at Lamport 1. The seed is no
    /// version: `log` listed each of its changes as one from 1970 in which
    /// the name went away, and `revert` to it removed the name.
    #[cfg(feature = "db")]
    #[test]
    fn a_seed_is_no_version() {
        let doc = AtomicLoroDoc::new();
        doc.use_fresh_peer().unwrap();
        doc.doc()
            .get_map("properties")
            .insert(crate::urls::NAME, "Alice")
            .unwrap();
        doc.commit_with_message("c-1");
        doc.import_update(&crate::home_seed::home_seed("did:ad:agent:alice").unwrap())
            .unwrap();

        let list = versions(&doc);
        assert_eq!(
            list.iter()
                .map(|v| v.message.as_deref())
                .collect::<Vec<_>>(),
            [Some("c-1")]
        );

        doc.doc()
            .get_map("properties")
            .insert(crate::urls::NAME, "Alice B.")
            .unwrap();
        doc.commit_with_message("c-2");
        let list = versions(&doc);
        assert_eq!(
            list.iter()
                .map(|v| name_at(&doc, &v.id))
                .collect::<Vec<_>>(),
            [Some("Alice B.".into()), Some("Alice".into())]
        );
    }

    /// The web app puts an entry of a hidden seeded list back on the visible
    /// one with a change of its own (`putBack` in `browser/lib/src/home-seed.ts`),
    /// written here as it writes it. That change is no version either: the
    /// state right after it holds only the list it depends on. What it put
    /// back shows in the next version.
    #[test]
    fn a_seed_repair_is_no_version() {
        let doc = AtomicLoroDoc::new();
        doc.use_fresh_peer().unwrap();
        let props = doc.doc().get_map("properties");
        let drives = props
            .insert_container(crate::urls::DRIVES, ::loro::LoroList::new())
            .unwrap();
        drives.push("atomic:home").unwrap();
        props.insert(crate::urls::NAME, "Alice").unwrap();
        doc.commit_with_message("c-1");

        let made = drives.id();
        let ::loro::ContainerID::Normal { peer, counter, .. } = made.clone() else {
            panic!("{made:?}");
        };
        let change = doc
            .doc()
            .get_change(::loro::ID::new(peer, counter))
            .unwrap();
        let repair = json!({
            "schema_version": 1,
            "start_version": {},
            "peers": null,
            "changes": [{
                "id": format!("0@{}", (0xffff_fffe_u64 << 32) + 12_345),
                "timestamp": 0,
                "deps": [format!("{counter}@{peer}")],
                "lamport": change.lamport + (counter - change.id.counter) as u32 + 1,
                "msg": null,
                "ops": [
                    {
                        "container": made.to_string(),
                        "counter": 0,
                        "content": {"type": "insert", "pos": 0, "value": ["atomic:work"]},
                    },
                    {
                        "container": "cid:root-homeSeedMoved:Map",
                        "counter": 1,
                        "content": {
                            "type": "insert",
                            "key": format!("{} atomic:work", crate::urls::DRIVES),
                            "value": true,
                        },
                    },
                ],
            }],
        });
        doc.doc()
            .import_json_updates(repair.to_string().as_str())
            .unwrap();
        let repaired = doc
            .doc()
            .get_change(::loro::ID::new((0xffff_fffe_u64 << 32) + 12_345, 0))
            .unwrap();
        assert!(crate::loro::is_seed_repair_change(&repaired));
        assert!(!crate::loro::is_seed_change(&repaired));
        assert!(!crate::loro::is_seed_repair_change(&change));

        props.insert(crate::urls::NAME, "Alice B.").unwrap();
        doc.commit_with_message("c-2");

        let list = versions(&doc);
        assert_eq!(
            list.iter()
                .map(|v| name_at(&doc, &v.id))
                .collect::<Vec<_>>(),
            [Some("Alice B.".into()), Some("Alice".into())]
        );
        let newest = doc
            .fork_at(&parse_version(&list[0].id, "").unwrap())
            .unwrap();
        let listed = newest
            .doc()
            .get_map("properties")
            .get_deep_value()
            .to_json_value()[crate::urls::DRIVES]
            .clone();
        assert!(
            listed.as_array().unwrap().contains(&json!("atomic:work")),
            "{listed}"
        );
    }
}
