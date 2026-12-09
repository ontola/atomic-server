//! Shared delivery of edits to a paired parent's ChatLog pages. Each device
//! stores its subscription, pending signed commits and cursor in its own Db.
use super::shared::{Grant, PackSignature, Role};
use crate::{
    commit::CommitResponse,
    db::trees::{Method, Operation, Transaction, Tree},
    errors::AtomicResult,
    sync::{engine, ws_apply},
    urls, Commit, Db, Resource, Storelike,
};
use serde::{Deserialize, Serialize};

// Serializes the local read/modify/write transitions across native callers.
static LOCAL_STATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
fn state_lock() -> AtomicResult<std::sync::MutexGuard<'static, ()>> {
    LOCAL_STATE
        .lock()
        .map_err(|_| "shared log state lock poisoned".into())
}

fn slot(kind: &str, fields: &[&str]) -> Vec<u8> {
    format!(
        "shared-vault-v1/{kind}/{}",
        blake3::hash(&serde_json::to_vec(fields).expect("strings serialize"))
    )
    .into_bytes()
}
fn get<T: serde::de::DeserializeOwned>(db: &Db, k: &[u8]) -> AtomicResult<Option<T>> {
    db.kv
        .get(Tree::PluginMeta, k)?
        .map(|bytes| rmp_serde::from_slice(&bytes).map_err(|e| e.to_string().into()))
        .transpose()
}
fn encode<T: Serialize>(v: &T) -> AtomicResult<Vec<u8>> {
    rmp_serde::to_vec_named(v).map_err(|e| e.to_string().into())
}

#[derive(Serialize, Deserialize)]
struct Binding {
    drive: String,
    parent: String,
    owner: String,
    grant: Grant,
}

fn checked(db: &Db, drive: &str, parent: &str) -> AtomicResult<String> {
    let root = db.get_resource_shallow(&drive.into())?;
    let owner = root
        .genesis_signer()
        .ok_or("cannot authenticate shared drive creator")?;
    let baby = db.get_resource_shallow(&parent.into())?;
    if baby.get(urls::PARENT)?.to_string() != drive {
        return Err("log parent belongs to a different drive".into());
    }
    Ok(owner)
}

/// Enable only after pairing has established the drive and the log parent.
pub fn enable(db: &Db, drive: &str, parent: &str, grant: Grant) -> AtomicResult<()> {
    let _state = state_lock()?;
    install(db, drive, parent, grant)
}

fn install(db: &Db, drive: &str, parent: &str, grant: Grant) -> AtomicResult<()> {
    let owner = checked(db, drive, parent)?;
    let agent = db.get_default_agent()?;
    grant.open(&agent, drive, &owner, grant.epoch)?;
    let key = slot("subscription", &[parent]);
    let floor = slot("epoch", &[drive, parent]);
    if let Some((previous, id)) = get::<(u32, String)>(db, &floor)? {
        if grant.epoch < previous || (grant.epoch == previous && grant.id() != id) {
            return Err("shared grant rolled back or changed within epoch".into());
        }
    }
    let watermark = encode(&(grant.epoch, grant.id()))?;
    let subscription = encode(&Binding {
        drive: drive.into(),
        parent: parent.into(),
        owner,
        grant,
    })?;
    db.kv.apply_batch(&[
        Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: floor,
            val: Some(watermark),
        },
        Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key,
            val: Some(subscription),
        },
    ])?;
    db.flush()
}
/// A named page created for this membership can carry its genesis without
/// disclosing entries from an earlier roster that used the same calendar day.
pub fn page_name(db: &Db, parent: &str, name: &str) -> AtomicResult<String> {
    let Some(b) = get::<Binding>(db, &slot("subscription", &[parent]))? else {
        return Ok(name.to_owned());
    };
    Ok(format!("{name}{}", page_suffix(&b.grant)))
}
fn page_suffix(grant: &Grant) -> String {
    format!(" [{}]", blake3::hash(grant.id().as_bytes()).to_hex())
}
pub fn disable(db: &Db, parent: &str) -> AtomicResult<()> {
    let _state = state_lock()?;
    db.kv
        .remove(Tree::PluginMeta, &slot("subscription", &[parent]))?;
    db.flush()
}
fn binding(db: &Db, parent: &str) -> AtomicResult<Binding> {
    get(db, &slot("subscription", &[parent]))?.ok_or_else(|| "shared log disabled".into())
}
fn queue_prefix(binding: &Binding, agent: &str) -> Vec<u8> {
    slot("queue", &[&binding.parent, binding.grant.id(), agent])
}

/// Only a new page born in this grant can bring a full genesis snapshot. Later
/// edits to that page can follow. Pre-existing pages stay on direct sync.
pub(crate) fn capture(
    db: &Db,
    r: &CommitResponse,
    tx: &mut Transaction,
    json: &str,
) -> AtomicResult<()> {
    if ws_apply::is_importing() || r.source_id.is_some() {
        return Ok(());
    }
    let Some(page) = r
        .resource_new
        .as_ref()
        .filter(|p| p.has_class(urls::CHAT_LOG))
    else {
        return Ok(());
    };
    let Ok(parent) = page.get(urls::PARENT) else {
        return Ok(());
    };
    let parent = parent.to_string();
    let Some(b) = get::<Binding>(db, &slot("subscription", &[&parent]))? else {
        return Ok(());
    };
    if !page
        .get(urls::NAME)
        .is_ok_and(|n| n.to_string().ends_with(&page_suffix(&b.grant)))
    {
        return Ok(());
    }
    let author = r.commit.signer.to_string();
    if b.grant.roles.get(&author) != Some(&Role::Writer)
        || db.get_default_agent()?.subject != r.commit.signer
    {
        return Ok(());
    }
    let origin = slot("page", &[b.grant.id(), r.commit.subject.as_str()]);
    if r.creates_resource() {
        tx.push(Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: origin,
            val: Some(vec![1]),
        });
    } else if !db.kv.contains_key(Tree::PluginMeta, &origin)? {
        return Ok(());
    }
    let signature = r
        .commit
        .signature
        .as_deref()
        .ok_or("missing signed log update")?;
    let mut k = queue_prefix(&b, &author);
    k.extend_from_slice(&r.commit.created_at.to_be_bytes());
    k.extend_from_slice(signature.as_bytes());
    tx.push(Operation {
        tree: Tree::PluginMeta,
        method: Method::Insert,
        key: k,
        val: Some(json.as_bytes().to_vec()),
    });
    Ok(())
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Upload {
    pub signature: PackSignature,
    pub bytes: Vec<u8>,
    local_key: Vec<u8>,
}

/// Persist the exact ciphertext before sending. Retry reuses the same digest.
pub fn pending(db: &Db, parent: &str) -> AtomicResult<Option<Upload>> {
    let _state = state_lock()?;
    let b = binding(db, parent)?;
    let agent = db.get_default_agent()?;
    let prefix = queue_prefix(&b, agent.subject.as_str());
    let Some((k, json)) = db
        .kv
        .scan_prefix(Tree::PluginMeta, &prefix)
        .next()
        .transpose()?
    else {
        return Ok(None);
    };
    let parked = slot("sealed", &[&blake3::hash(&k).to_hex()]);
    if let Some(upload) = get(db, &parked)? {
        return Ok(Some(upload));
    }
    let key = b.grant.open(&agent, &b.drive, &b.owner, b.grant.epoch)?;
    let (signature, bytes) = PackSignature::seal(&agent, &b.grant, &key, &json)?;
    let upload = Upload {
        signature,
        bytes,
        local_key: k,
    };
    db.kv.insert(Tree::PluginMeta, &parked, &encode(&upload)?)?;
    db.flush()?;
    Ok(Some(upload))
}
pub fn acknowledge(db: &Db, upload: &Upload) -> AtomicResult<()> {
    let _state = state_lock()?;
    let parked = slot("sealed", &[&blake3::hash(&upload.local_key).to_hex()]);
    let Some(stored) = get::<Upload>(db, &parked)? else {
        return Ok(());
    };
    if stored.signature.digest != upload.signature.digest {
        return Err("upload receipt mismatch".into());
    }
    db.kv.apply_batch(&[
        Operation {
            tree: Tree::PluginMeta,
            method: Method::Delete,
            key: parked,
            val: None,
        },
        Operation {
            tree: Tree::PluginMeta,
            method: Method::Delete,
            key: upload.local_key.clone(),
            val: None,
        },
    ])?;
    db.flush()
}
fn progress(b: &Binding) -> Vec<u8> {
    slot("cursor", &[&b.parent, b.grant.id()])
}
pub fn cursor(db: &Db, parent: &str) -> AtomicResult<u64> {
    Ok(get(db, &progress(&binding(db, parent)?))?.unwrap_or(0))
}
pub async fn replay(
    db: &Db,
    parent: &str,
    seq: u64,
    signature: &PackSignature,
    bytes: &[u8],
) -> AtomicResult<()> {
    let b = binding(db, parent)?;
    let prev: u64 = get(db, &progress(&b))?.unwrap_or(0);
    if seq <= prev {
        return Ok(());
    }
    if prev.checked_add(1) != Some(seq) {
        return Err("shared log gap".into());
    }
    let owner = checked(db, &b.drive, parent)?;
    let root = db.get_resource_shallow(&b.drive.as_str().into())?;
    crate::hierarchy::check_rights(
        db,
        &root,
        &crate::agents::ForAgent::AgentSubject(db.get_default_agent()?.subject),
        crate::hierarchy::Right::Read,
    )
    .await?;
    let agent = db.get_default_agent()?;
    let key = b.grant.open(&agent, &b.drive, &owner, b.grant.epoch)?;
    let plain = signature.open(&b.grant, &key, bytes)?;
    let json = std::str::from_utf8(&plain).map_err(|_| "invalid log commit")?;
    let commit = Commit::from_json_ad(json)?;
    if commit.signer.as_str() != signature.author
        || commit.destroy == Some(true)
        || !crate::identifiers::is_resource_id(commit.subject.as_str())
    {
        return Err("unexpected shared log commit".into());
    }
    commit.validate_signature(db).await?;
    let signer = crate::agents::ForAgent::AgentSubject(commit.signer.clone());
    crate::hierarchy::check_rights(db, &root, &signer, crate::hierarchy::Right::Write).await?;
    let mut page = if db.has_stored_resource(&commit.subject) {
        let existing = db.get_resource(&commit.subject).await?;
        if !existing.has_class(urls::CHAT_LOG) || existing.get(urls::PARENT)?.to_string() != parent
        {
            return Err("shared commit targets another resource".into());
        }
        existing
    } else if commit.is_genesis == Some(true) {
        Resource::new(commit.subject.to_string())
    } else {
        return Err("missing shared log genesis".into());
    };
    let doc = page.build_state_doc()?;
    let before = doc.oplog_vv();
    if doc.import_update_status(
        commit
            .loro_update
            .as_deref()
            .ok_or("missing signed log delta")?,
    )? {
        return Err("missing dependencies for shared log".into());
    }
    let already_applied = before == doc.oplog_vv();
    page.apply_state_doc(doc)?;
    if !page.has_class(urls::CHAT_LOG)
        || page.get(urls::PARENT)?.to_string() != parent
        || !page
            .get(urls::NAME)?
            .to_string()
            .ends_with(&page_suffix(&b.grant))
    {
        return Err("shared log page outside paired family".into());
    }
    if !already_applied {
        ws_apply::import_scope(
            Some("shared-vault".into()),
            engine::ingest_commit(db, json, &engine::CommitIngestOpts::peer()),
        )
        .await?;
    }
    // Crash before the cursor write re-verifies and sees the same Loro ops.
    db.kv.apply_batch(&[
        Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: progress(&b),
            val: Some(encode(&seq)?),
        },
        Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: slot("page", &[b.grant.id(), commit.subject.as_str()]),
            val: Some(vec![1]),
        },
    ])?;
    db.flush()
}

/// The roster digest is also used to detect silent replacement within an epoch.
pub fn active_epoch(db: &Db, parent: &str) -> AtomicResult<u32> {
    Ok(binding(db, parent)?.grant.epoch)
}

#[cfg(not(target_arch = "wasm32"))]
pub mod client {
    use super::super::shared::{Recipient, Role};
    use super::*;
    use crate::agents::ForAgent;
    use crate::hierarchy::{check_rights, Right};
    use reqwest::{Client, Url};
    use std::collections::BTreeMap;

    #[derive(Deserialize)]
    struct Ticket {
        object_id: String,
        sequence: Option<u64>,
        url: Option<String>,
        headers: Vec<(String, String)>,
    }
    #[derive(Deserialize)]
    struct Download {
        entry: Entry,
        url: String,
    }
    #[derive(Deserialize)]
    struct Entry {
        signature: PackSignature,
        sequence: u64,
    }

    fn err(e: impl std::fmt::Display) -> crate::errors::AtomicError {
        e.to_string().into()
    }
    fn endpoint(raw: &str) -> AtomicResult<Url> {
        let url = Url::parse(raw).map_err(|_| "invalid shared vault URL")?;
        let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("shared vault requires HTTPS or loopback".into());
        }
        Ok(url)
    }
    pub struct Relay {
        http: Client,
        base: Url,
        session: String,
    }
    impl Relay {
        /// `base` ends in /api/cloud-vault/<owner-pseudonym>/shared/.
        pub fn new(base: &str, session: String) -> AtomicResult<Self> {
            let base = endpoint(base)?;
            if session.is_empty()
                || !base.path().ends_with("/shared/")
                || base.query().is_some()
                || base.fragment().is_some()
            {
                return Err("invalid shared vault configuration".into());
            }
            let http = crate::client::helpers::http_client_builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(std::time::Duration::from_secs(20))
                .build()
                .map_err(err)?;
            Ok(Self {
                http,
                base,
                session,
            })
        }
        fn request(
            &self,
            method: reqwest::Method,
            path: &str,
        ) -> AtomicResult<reqwest::RequestBuilder> {
            let url = self.base.join(path).map_err(err)?;
            Ok(self.http.request(method, url).bearer_auth(&self.session))
        }
        async fn grant(&self) -> AtomicResult<Grant> {
            self.request(reqwest::Method::GET, "grant")?
                .send()
                .await
                .map_err(err)?
                .error_for_status()
                .map_err(err)?
                .json()
                .await
                .map_err(err)
        }
        pub async fn subscribe(&self, db: &Db, drive: &str, parent: &str) -> AtomicResult<()> {
            enable(db, drive, parent, self.grant().await?)
        }
        pub async fn rotate(
            &self,
            db: &Db,
            drive: &str,
            previous: u32,
            members: &BTreeMap<String, (Role, Recipient)>,
        ) -> AtomicResult<()> {
            let root = db.get_resource_shallow(&drive.into())?;
            let owner = db.get_default_agent()?;
            if root.genesis_signer().as_deref() != Some(owner.subject.as_str()) {
                return Err("only the family drive creator can grant relay access".into());
            }
            for (id, (role, _)) in members {
                let agent = ForAgent::AgentSubject(id.as_str().into());
                check_rights(db, &root, &agent, Right::Read).await?;
                if *role == Role::Writer {
                    check_rights(db, &root, &agent, Right::Write).await?;
                }
            }
            let grant = Grant::rotate(&owner, drive, previous, members)?;
            self.request(reqwest::Method::PUT,"grant")?.json(&serde_json::json!({"grant":grant,"genesis_cert":root.get(urls::GENESIS)?.to_string()})).send().await.map_err(err)?.error_for_status().map_err(err)?;
            Ok(())
        }
        /// Run serially per local database. Local writes and direct pairing
        /// never await this call. Each invocation bounds both directions.
        pub async fn sync(&self, db: &Db, drive: &str, parent: &str) -> AtomicResult<()> {
            static SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
            let _sync = SYNC.lock().await;
            let old = binding(db, parent)?;
            if old.drive != drive {
                return Err("shared log drive mismatch".into());
            }
            let current = self.grant().await?;
            {
                let _state = state_lock()?;
                if binding(db, parent)?.grant.id() != old.grant.id() {
                    return Err("subscription changed during sync".into());
                }
                if current.id() != old.grant.id() {
                    install(db, drive, parent, current)?;
                }
            }
            let epoch = active_epoch(db, parent)?;
            for _ in 0..32 {
                let Some(pack) = pending(db, parent)? else {
                    break;
                };
                let req = serde_json::json!({"epoch":epoch,"signature":pack.signature,"bytes":pack.bytes.len()});
                let ticket: Ticket = self
                    .request(reqwest::Method::POST, "uploads")?
                    .json(&req)
                    .send()
                    .await
                    .map_err(err)?
                    .error_for_status()
                    .map_err(err)?
                    .json()
                    .await
                    .map_err(err)?;
                if ticket.sequence.is_none() {
                    let mut put = self.http.put(endpoint(
                        ticket.url.as_deref().ok_or("missing upload URL")?,
                    )?);
                    for (name, value) in ticket.headers {
                        put = put.header(name, value)
                    }
                    put.body(pack.bytes.clone())
                        .send()
                        .await
                        .map_err(|_| "shared object upload failed")?
                        .error_for_status()
                        .map_err(|_| "shared object upload refused")?;
                    if ticket.object_id.len() != 36
                        || !ticket
                            .object_id
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit() || b == b'-')
                    {
                        return Err("invalid upload ticket".into());
                    }
                    self.request(
                        reqwest::Method::POST,
                        &format!("uploads/{}", ticket.object_id),
                    )?
                    .send()
                    .await
                    .map_err(err)?
                    .error_for_status()
                    .map_err(err)?;
                }
                acknowledge(db, &pack)?;
            }
            for _ in 0..32 {
                let after = cursor(db, parent)?;
                let item: Option<Download> = self
                    .request(
                        reqwest::Method::GET,
                        &format!("next?epoch={epoch}&after={after}"),
                    )?
                    .send()
                    .await
                    .map_err(err)?
                    .error_for_status()
                    .map_err(err)?
                    .json()
                    .await
                    .map_err(err)?;
                let Some(item) = item else { break };
                let mut response = self
                    .http
                    .get(endpoint(&item.url)?)
                    .send()
                    .await
                    .map_err(|_| "shared object download failed")?
                    .error_for_status()
                    .map_err(|_| "shared object download refused")?;
                let mut bytes = Vec::new();
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|_| "shared object download interrupted")?
                {
                    if bytes.len().saturating_add(chunk.len()) > 64 * 1024 * 1024 {
                        return Err("shared object exceeds limit".into());
                    }
                    bytes.extend_from_slice(&chunk);
                }
                replay(
                    db,
                    parent,
                    item.entry.sequence,
                    &item.entry.signature,
                    &bytes,
                )
                .await?;
            }
            Ok(())
        }
    }
}
