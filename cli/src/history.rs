//! `atomic-cli log` and `atomic-cli revert`: a resource's history, read from
//! the Loro state the server sends with every resource, the way the History
//! page reads it. Versions are bucketed by change message (the token every
//! commit carries); a version's id is the last operation of its bucket,
//! `<counter>@<peer>`. Signers come from the server's signed envelopes
//! (`GET /history-attribution`), where it kept them.
//!
//! `revert` never rewrites history: it writes new operations on top that make
//! the state equal to the old version (Loro `revert_to`, like the Vault
//! restore), signs them as the CLI's agent and posts them as an ordinary
//! commit, so the server checks write rights as for any edit. The rights
//! properties (`read`, `write`, `append`) are not reverted.

use std::collections::HashMap;

use atomic_lib::{errors::AtomicResult, history::VersionID, loro::AtomicLoroDoc, Storelike};
use serde_json::{json, Value};

use crate::{
    print::{emit, out, OutputFormat},
    remote::Remote,
    Context,
};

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
    let frontiers: Vec<loro::ID> = doc.doc().oplog_frontiers().iter().collect();
    let _ = doc
        .doc()
        .travel_change_ancestors(&frontiers, &mut |change| {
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

    let mut buckets: HashMap<String, Step> = HashMap::new();
    for step in steps {
        buckets.insert(step.message.clone().unwrap_or_default(), step);
    }
    let mut out: Vec<Version> = buckets
        .into_values()
        .map(|s| Version {
            id: format!("{}@{}", s.last, s.peer),
            timestamp_ms: atomic_lib::loro::normalize_change_timestamp_ms(s.timestamp),
            message: s.message,
            lamport: s.lamport,
        })
        .collect();
    out.sort_by(|a, b| b.lamport.cmp(&a.lamport).then(b.id.cmp(&a.id)));
    out
}

/// `12@3456` back into a version.
pub fn parse_version(id: &str) -> AtomicResult<VersionID> {
    let parsed = id
        .split_once('@')
        .and_then(|(counter, peer)| Some(loro::ID::new(peer.parse().ok()?, counter.parse().ok()?)));
    match parsed {
        Some(op) => Ok(VersionID::from_frontiers(&loro::Frontiers::from_id(op))),
        None => Err(format!(
            "'{id}' is not a version id. Version ids look like 12@3456; atomic-cli log <subject> lists them."
        )
        .into()),
    }
}

/// The resource's Loro state, from its JSON-AD.
fn doc_of(resource: &Value, subject: &str) -> AtomicResult<AtomicLoroDoc> {
    use base64::Engine;
    let encoded = resource
        .get(atomic_lib::urls::LORO_UPDATE)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("The server sent no history for {subject}."))?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|e| format!("The state of {subject} is not valid base64: {e}"))?;
    AtomicLoroDoc::from_snapshot(&bytes)
}

/// Signer per change token, from the envelopes the server kept. Empty when
/// it kept none or the agent may not read them.
async fn signers(remote: &Remote, subject: &str) -> HashMap<String, String> {
    let mut url = match url::Url::parse(&format!("{}/history-attribution", remote.server)) {
        Ok(url) => url,
        Err(_) => return HashMap::new(),
    };
    url.query_pairs_mut().append_pair("subject", subject);
    let Ok(report) = remote.get(url.as_str(), subject).await else {
        return HashMap::new();
    };
    let mut by_token = HashMap::new();
    for attribution in report["attributions"].as_array().into_iter().flatten() {
        let (Some(signer), true) = (
            attribution["signer"].as_str(),
            attribution["verified"].as_bool().unwrap_or(false),
        ) else {
            continue;
        };
        for token in attribution["tokens"].as_array().into_iter().flatten() {
            if let Some(token) = token.as_str() {
                by_token.insert(token.to_string(), signer.to_string());
            }
        }
    }
    by_token
}

pub async fn log(
    remote: &Remote,
    subject: &str,
    limit: usize,
    format: OutputFormat,
) -> AtomicResult<()> {
    let resource = remote.get_resource_json(subject).await?;
    let doc = doc_of(&resource, subject)?;
    let signers = signers(remote, subject).await;

    let rows: Vec<Value> = versions(&doc)
        .into_iter()
        .take(limit)
        .map(|version| {
            let signer = version.message.as_ref().and_then(|m| {
                signers.get(m).cloned().or_else(|| {
                    // The founding change names its creator, proven by the
                    // resource's genesis certificate.
                    atomic_lib::identifiers::is_agent_id(m).then(|| m.clone())
                })
            });
            json!({
                "version": version.id,
                "signer": signer,
                "time": iso_time(version.timestamp_ms),
            })
        })
        .collect();
    emit(&rows, format, false, |row| {
        format!(
            "{: <22} {} {}",
            row["version"].as_str().unwrap_or_default(),
            row["time"].as_str().unwrap_or_default(),
            row["signer"].as_str().unwrap_or("(signer unknown)"),
        )
    });
    Ok(())
}

pub async fn revert(
    context: &Context,
    remote: &Remote,
    subject: &str,
    version: &str,
) -> AtomicResult<()> {
    let target = parse_version(version)?;
    let mut resource = context
        .store
        .fetch_resource(subject, Some(&remote.agent))
        .await
        .map_err(|e| format!("Could not read {subject}: {e}"))?;
    // Who may read and write stays as it is now: a revert must not hand
    // access back to someone it was taken from, nor take it from anyone.
    let rights: Vec<(&str, Option<atomic_lib::Value>)> = RIGHTS
        .iter()
        .map(|p| (*p, resource.get(p).ok().cloned()))
        .collect();
    let live = resource.live_doc()?;
    let old = live.fork_at(&target).map_err(|_| {
        format!(
            "{subject} has no version {version}. List its versions with: atomic-cli log {subject}"
        )
    })?;
    keep_rights(&old, &rights)?;
    let wanted = old.doc().get_deep_value();
    if live.doc().get_deep_value() == wanted {
        eprintln!("{subject} is already at version {version}; nothing to do.");
        return Ok(());
    }
    live.doc()
        .revert_to(&target.to_frontiers()?)
        .map_err(|e| format!("Could not revert {subject} to {version}: {e}"))?;
    keep_rights(live, &rights)?;
    if live.doc().get_deep_value() != wanted {
        return Err(format!(
            "The state of {subject} at {version} could not be rebuilt exactly; nothing was saved."
        )
        .into());
    }
    let commit = resource
        .sign_pending(&remote.agent, &context.store)
        .await?
        .ok_or("Nothing changed; nothing was saved.")?;
    remote.post_commit(&commit, &context.store, subject).await?;
    let new_version = versions(resource.live_doc()?).first().map(|v| v.id.clone());
    out(&json!({"@id": subject, "revertedTo": version, "version": new_version}).to_string());
    Ok(())
}

/// The properties a revert leaves alone.
const RIGHTS: [&str; 3] = [
    atomic_lib::urls::READ,
    atomic_lib::urls::WRITE,
    atomic_lib::urls::APPEND,
];

/// Sets the rights properties in `doc` to `rights` (absent stays absent).
fn keep_rights(
    doc: &AtomicLoroDoc,
    rights: &[(&str, Option<atomic_lib::Value>)],
) -> AtomicResult<()> {
    for (property, value) in rights {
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
        let first = parse_version(&list[1].id).unwrap();
        let old = doc.fork_at(&first).unwrap();

        doc.doc().revert_to(&first.to_frontiers().unwrap()).unwrap();
        assert_eq!(doc.doc().get_deep_value(), old.doc().get_deep_value());
        assert!(parse_version("nope").is_err());
    }
}
