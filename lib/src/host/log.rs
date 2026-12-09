//! A log under any resource: entries on `ChatLog` pages, the storage chat
//! messages use (`planning/chat-log.md`), for apps that keep many small
//! records, such as a baby tracker's feeds or a sensor's readings. An entry
//! costs tens of bytes instead of the kilobytes of a resource of its own: it
//! lives in the page's Loro `entries` map and gets no propvals, index rows or
//! search postings.
//!
//! An entry's id is `<page>#<key>`. Its fields are a flat JSON object; `a`
//! (author agent) and `c` (createdAt ms) are filled in when missing, `t` (the
//! text a chat view shows) defaults to "". Other reserved chat fields (`r`,
//! `e`, `k`) keep their chat meaning. Nested values are stored as JSON strings.
//!
//! Pages are found by name when the app gives one (a baby tracker uses one page
//! per day, `2026-12-06`), else entries go on the newest page with room, as in
//! a chat.

use super::{chats, own_commit_opts, LocalWritePusher};
use crate::{
    chat_log::{self, Entry},
    commit::CommitBuilder,
    errors::AtomicResult,
    loro::AtomicLoroDoc,
    runtime::AtomicNode,
    urls, Commit, Db, Storelike, Value,
};
use loro::LoroValue;
use serde_json::Value as Json;
use std::collections::BTreeMap;

/// How many of the newest pages are looked through for a page with a given
/// name before a new one is made.
const NAMED_PAGE_LOOKBACK: usize = 8;

/// Splits `<page>#<key>`.
fn split_id(id: &str) -> AtomicResult<(&str, &str)> {
    id.rsplit_once('#')
        .filter(|(p, k)| !p.is_empty() && !k.is_empty())
        .ok_or_else(|| format!("Not a log entry id (<page>#<key>): {id}").into())
}

fn json_to_loro(v: &Json) -> LoroValue {
    match v {
        Json::Null => LoroValue::Null,
        Json::Bool(b) => (*b).into(),
        Json::Number(n) => match n.as_i64() {
            Some(i) => i.into(),
            None => n.as_f64().unwrap_or(0.0).into(),
        },
        Json::String(s) => s.as_str().into(),
        other => other.to_string().as_str().into(),
    }
}

/// An [`Entry`] from flat JSON fields, with `author` and `now` where `a` and
/// `c` are missing.
fn entry_from_json(fields: &Json, author: &str, now: i64) -> AtomicResult<Entry> {
    let Json::Object(map) = fields else {
        return Err("A log entry is a JSON object".into());
    };
    let mut entry = Entry::new(
        map.get(chat_log::FIELD_AUTHOR)
            .and_then(Json::as_str)
            .unwrap_or(author),
        map.get(chat_log::FIELD_TEXT)
            .and_then(Json::as_str)
            .unwrap_or(""),
        map.get(chat_log::FIELD_CREATED_AT)
            .and_then(Json::as_i64)
            .unwrap_or(now),
    );
    let mut extra = BTreeMap::new();
    for (k, v) in map {
        match k.as_str() {
            chat_log::FIELD_AUTHOR | chat_log::FIELD_TEXT | chat_log::FIELD_CREATED_AT | "id" => {}
            chat_log::FIELD_REPLY_TO => entry.reply_to = v.as_str().map(str::to_string),
            chat_log::FIELD_EDITED_AT => entry.edited_at = v.as_i64(),
            chat_log::FIELD_KINDS => entry.kinds = Some(json_to_loro(v)),
            _ => {
                if !v.is_null() {
                    extra.insert(k.clone(), json_to_loro(v));
                }
            }
        }
    }
    entry.extra = extra;
    Ok(entry)
}

/// A page under `parent` named `name` among the newest pages, if there is one.
async fn named_page(store: &Db, parent: &str, name: &str) -> AtomicResult<Option<String>> {
    for page in chats::older_pages(store, parent, None, NAMED_PAGE_LOOKBACK).await? {
        let r = store.get_resource_shallow(&page.subject.as_str().into())?;
        if r.get(urls::NAME).ok().map(|v| v.to_string()).as_deref() == Some(name) {
            return Ok(Some(page.subject));
        }
    }
    Ok(None)
}

/// A new page under `parent` holding `entries` under `keys`.
async fn new_page(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    parent: &str,
    name: Option<&str>,
    entries: &[(String, Entry)],
) -> AtomicResult<String> {
    let store = node.db();
    let agent = store.get_default_agent()?;
    let doc = AtomicLoroDoc::new();
    for (key, entry) in entries {
        doc.put_entry(key, entry)?;
    }
    let is_a = Value::ResourceArray(vec![urls::CHAT_LOG.to_string().into()]);
    let parent_value = Value::AtomicUrl(parent.into());
    doc.set_property(urls::IS_A, &is_a)?;
    doc.set_property(urls::PARENT, &parent_value)?;
    let mut builder = CommitBuilder::new("placeholder".into());
    builder.set(urls::PARENT.into(), parent_value);
    if let Some(name) = name {
        let name = Value::String(name.to_string());
        doc.set_property(urls::NAME, &name)?;
        builder.set(urls::NAME.into(), name);
    }
    builder.set_loro_update(doc.export_snapshot());
    let commit = Commit::create_did(builder, &agent, store).await?;
    let page = commit.subject.to_string();
    let response = node.apply_local_commit(commit, &own_commit_opts()).await?;
    pusher.push(&response).await;
    Ok(page)
}

/// Add an entry with `fields` to the log of `parent` and return its id.
///
/// `page_name`: the page to put it on (made when the newest pages have none
/// by that name), else the newest page with room. `key`: the entry key, for a
/// migration that must give the same key on every device; else a fresh
/// time-sorted one.
pub async fn append_log_entry(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    parent: &str,
    fields: &Json,
    page_name: Option<&str>,
    key: Option<&str>,
) -> AtomicResult<String> {
    #[cfg(feature = "shared-vault-log")]
    // Explicit entry keys are for deterministic imports. Keep imported
    // history on the original page even when the live log has a grant.
    let scoped_page = if key.is_none() {
        page_name.map(|name| crate::vault::shared_log::page_name(node.db(), parent, name)).transpose()?
    } else {
        page_name.map(str::to_owned)
    };
    #[cfg(feature = "shared-vault-log")]
    let page_name = scoped_page.as_deref();
    let author = node.db().get_default_agent()?.subject.to_string();
    let entry = entry_from_json(fields, &author, crate::utils::now())?;
    if page_name.is_none() && key.is_none() {
        return chats::append_entry(node, pusher, parent, &entry).await;
    }
    let key = key
        .map(str::to_string)
        .unwrap_or_else(|| chat_log::new_entry_key(entry.created_at));
    let existing = match page_name {
        Some(name) => named_page(node.db(), parent, name).await?,
        None => newest_page_with_room(node.db(), parent).await?,
    };
    if let Some(page) = existing {
        let mut r = node.db().get_resource(&page.as_str().into()).await?;
        let doc = r.live_doc()?;
        doc.put_entry(&key, &entry)?;
        doc.commit();
        let response = node.save_locally(&mut r).await?;
        pusher.push(&response).await;
        return Ok(format!("{page}#{key}"));
    }
    let page = new_page(node, pusher, parent, page_name, &[(key.clone(), entry)]).await?;
    Ok(format!("{page}#{key}"))
}

/// The newest page under `parent` if it has room, as `append_entry` picks it.
async fn newest_page_with_room(store: &Db, parent: &str) -> AtomicResult<Option<String>> {
    let Some(page) = chats::older_pages(store, parent, None, 1)
        .await?
        .into_iter()
        .next()
    else {
        return Ok(None);
    };
    let mut r = store.get_resource(&page.subject.as_str().into()).await?;
    let room = r.live_doc()?.doc().get_map(chat_log::ENTRIES).len() < chat_log::CHAT_LOG_CAPACITY;
    Ok(room.then_some(page.subject))
}

/// Replace the entry `id` with `fields`. Its author and createdAt stay unless
/// `fields` gives them. Also puts back an entry that was removed (undo).
pub async fn put_log_entry(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    id: &str,
    fields: &Json,
) -> AtomicResult<()> {
    let (page, key) = split_id(id)?;
    let mut r = node.db().get_resource(&page.into()).await?;
    let doc = r.live_doc()?;
    let old = doc.get_entry(key);
    let author = old
        .as_ref()
        .and_then(chat_log::entry_author)
        .map(str::to_string)
        .unwrap_or(node.db().get_default_agent()?.subject.to_string());
    let created = old
        .as_ref()
        .and_then(chat_log::entry_created_at)
        .unwrap_or_else(crate::utils::now);
    let entry = entry_from_json(fields, &author, created)?;
    doc.put_entry(key, &entry)?;
    doc.commit();
    let response = node.save_locally(&mut r).await?;
    pusher.push(&response).await;
    Ok(())
}

/// Remove the entry `id`. Removing one that is not there does nothing.
pub async fn remove_log_entry(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    id: &str,
) -> AtomicResult<()> {
    let (page, key) = split_id(id)?;
    let mut r = node.db().get_resource(&page.into()).await?;
    let doc = r.live_doc()?;
    if doc.get_entry(key).is_none() {
        return Ok(());
    }
    doc.remove_entry(key)?;
    doc.commit();
    let response = node.save_locally(&mut r).await?;
    pusher.push(&response).await;
    Ok(())
}

/// The newest `limit` entries of the log of `parent`, oldest first, each as
/// its fields plus `id`. Decodes only the pages the window covers.
pub async fn recent_log_entries(store: &Db, parent: &str, limit: usize) -> AtomicResult<Vec<Json>> {
    let window = chats::read_log_before(store, parent, None, limit).await?;
    Ok(window
        .entries
        .iter()
        .filter_map(|(cursor, entry)| {
            chats::entry_json(&cursor.page.subject, &cursor.key, entry).map(|(_, j)| j)
        })
        .collect())
}

#[cfg(test)]
mod tests;
