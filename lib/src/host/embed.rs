//! What the embedded web renderer asks the store: the calls of the web app's
//! `NativeClientDb` (`browser/lib/src/client-db.native.ts`), answered from the
//! node's store. One request is a method name and its arguments as JSON; the
//! answer is JSON, with bytes as base64. See `planning/flutter-resource-webview.md`.
//!
//! Writes: the agent's secret stays here. The page can have two kinds of thing
//! signed: a commit that names this agent as its signer (`sign`), and the
//! genesis certificate that mints a new resource's DID (`signBytes`, only for
//! bytes that decode as a certificate of this agent). It hands a signed commit
//! back (`applyCommit`, the page's commit transport), which is applied like any
//! local edit, queued in the outbox and handed to the host's
//! [`LocalWritePusher`]. There is no raw signing, so a script inside the page
//! cannot get a signature over anything else.
//!
//! Apps: an app's own writes are signed by the app's agent, whose key the page
//! hands over once (`setAppAgent`) and never gets back. The page asks for the
//! write (`appWrite`, see [`super::app_write`]); `sign` still refuses every
//! commit that is not the device agent's own.
//!
//! Reads: the page's store does not connect to a server, so an agent it shows
//! (a chat's author, "created by", a member list) that this device does not
//! hold would be "not found". Those are answered from the host's
//! [`AgentProfiles`] instead: the profile the connected server has, in memory
//! only, never written to the store (this device did not sign or verify it).
//!
//! A page that is not here: when the page shows that it cannot open a resource
//! it asks for it (`fetchMissing`), and only then a server is asked. The other
//! reads never wait on the network.
//!
//! Recents: the page says which resource it settled on (`opened`, with the
//! drive the app shows it in), so one reached inside the page (a folder's
//! child, a link, one just created) is in the app's Recents too.

use super::{profiles::AgentProfiles, recents::RecentsIndex, LocalWritePusher, Lookup};
use crate::{
    agents::ForAgent,
    db::app_agent::{AppAgent, AppAgentKey},
    invite_token::InviteToken,
    runtime::AtomicNode,
    storelike::Query,
    Db, Resource, Storelike, Subject,
};
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::sync::Arc;

fn err(e: crate::errors::AtomicError) -> String {
    e.to_string()
}

fn b64(bytes: &[u8]) -> String {
    crate::agents::encode_base64(bytes)
}

/// The origin subjects are addressed by in the page: a DID needs none, but a
/// resource served by URL does.
fn origin(store: &Db) -> String {
    store
        .get_base_domain()
        .unwrap_or_else(|| "http://localhost".to_string())
}

fn str_arg(args: &[Json], i: usize) -> Result<&str, String> {
    args.get(i)
        .and_then(Json::as_str)
        .ok_or_else(|| format!("argument {i} must be a string"))
}

fn strings(args: &[Json], i: usize) -> Vec<String> {
    args.get(i)
        .and_then(Json::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn subject_of(store: &Db, raw: &str) -> Subject {
    Subject::from_raw(raw, store.get_base_domain().as_deref())
}

/// A resource from the local store as JSON-AD under the subject it was asked
/// by, plus its Loro snapshot. Reads the stored row first, like the browser's
/// database does: decoding the whole CRDT history only to serialise it again
/// is the slow way. A miss never contacts another server.
async fn read_local(store: &Db, raw: &str) -> Json {
    let subject = subject_of(store, raw);
    let origin = origin(store);
    let resource: Option<Resource> = match store.get_resource_shallow(&subject) {
        Ok(r) => Some(r),
        Err(_) => store.get_held_resource(&subject).await.ok(),
    };
    let json_ad = resource.and_then(|r| r.to_json_ad(Some(&origin)).ok());
    let snapshot = json_ad
        .as_ref()
        .and_then(|_| store.get_loro_snapshot(&subject))
        .map(|b| b64(&b));
    json!({ "jsonAd": json_ad, "snapshot": snapshot })
}

/// Like [`read_local`], and an agent that is not in the local store is
/// answered with the profile from `profiles` (no snapshot: it is not a
/// resource of this device). Missing agents of one batch are looked up
/// together.
async fn read_many(store: &Db, profiles: &AgentProfiles, raws: &[String]) -> Vec<Json> {
    let mut rows: Vec<Json> = Vec::with_capacity(raws.len());
    for raw in raws {
        rows.push(read_local(store, raw).await);
    }
    // An agent the store only knows by its key is a stub without a name (the
    // store derives one for any agent subject): it needs the profile too.
    let nameless = |row: &Json| {
        row["jsonAd"]
            .as_str()
            .is_none_or(|ad| !ad.contains("\"https://atomicdata.dev/properties/name\""))
    };
    // This includes this device's own agent when it has no name here: the
    // server has the profile the user gave it.
    let missing: Vec<usize> = (0..raws.len())
        .filter(|&i| nameless(&rows[i]) && subject_of(store, &raws[i]).is_agent_did())
        .collect();
    let found = futures::future::join_all(missing.iter().map(|&i| profiles.get(&raws[i]))).await;
    for (i, profile) in missing.into_iter().zip(found) {
        if let Some(json_ad) = profile {
            rows[i]["jsonAd"] = json!(json_ad);
            // Not a resource of this device: no snapshot to go with it.
            rows[i]["snapshot"] = Json::Null;
        }
    }
    rows
}

/// Looks for `raw` on the server of `drive`, the drive it is in as far as the
/// page knows. Without a drive, or for one whose server this device does not
/// know, on the server it is connected to. A web address is asked of its own
/// server, through the address guard. `None` for what is not looked up this
/// way: an agent (see [`read_many`]), and a drive the page knows to be one,
/// which comes with its content through sync.
async fn fetch_missing(
    store: &Db,
    profiles: &AgentProfiles,
    raw: &str,
    drive: Option<&str>,
) -> Result<Option<Lookup>, String> {
    let subject = subject_of(store, raw);
    let drive = drive.map(|d| subject_of(store, d));
    let is_drive = drive
        .as_ref()
        .is_some_and(|d| d.pure_id() == subject.pure_id());
    if is_drive || subject.is_agent_did() || matches!(subject, Subject::Internal { .. }) {
        return Ok(None);
    }
    if store.has_stored_resource(&subject) {
        return Ok(Some(Lookup::Found));
    }
    if !subject.is_did() {
        return Ok(Some(match store.get_resource(&subject).await {
            Ok(_) => Lookup::Found,
            Err(e) => match e.error_type {
                crate::errors::AtomicErrorType::UpstreamUnreachable => Lookup::Unreachable,
                crate::errors::AtomicErrorType::UnauthorizedError => Lookup::Refused,
                _ => Lookup::NotFound,
            },
        }));
    }
    // Deleted here: it must not come back by itself.
    if crate::sync::tombstones::is_tombstoned(store, raw) {
        return Ok(Some(Lookup::Deleted));
    }
    let mut server = None;
    let mut no_server = false;
    if let Some(drive) = drive {
        server = crate::sync::outbox::Outbox::drive_server(store, drive.as_str()).map_err(err)?;
        no_server = server.is_none() && store.has_stored_resource(&drive);
    }
    let answer = profiles
        .fetch_missing(subject.as_str(), server.as_deref())
        .await;
    // A drive that came from another device can be on a server without this
    // device having noted which, so the connected one is asked first.
    Ok(Some(match answer {
        Lookup::NotFound | Lookup::Unreachable if no_server => Lookup::NoServer,
        answer => answer,
    }))
}

async fn query(store: &Db, opts: &Json) -> Result<Json, String> {
    let text = |k: &str| opts.get(k).and_then(Json::as_str).map(str::to_string);
    let base = store.get_base_domain();
    let property = text("property");
    let value = match text("value") {
        Some(raw) => Some(
            crate::collections::delocalize_filter_value(store, property.as_deref(), &raw).await,
        ),
        None => None,
    };

    let mut filters = Vec::new();
    for f in opts
        .get("filters")
        .and_then(Json::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        let p = f.get("property").and_then(Json::as_str).map(str::to_string);
        let v = match f.get("value").and_then(Json::as_str) {
            Some(raw) => {
                Some(crate::collections::delocalize_filter_value(store, p.as_deref(), raw).await)
            }
            None => None,
        };
        filters.push(crate::storelike::PropVal {
            property: p,
            value: v,
            operator: crate::storelike::filter_operator_from_str(
                f.get("operator").and_then(Json::as_str),
            ),
        });
    }

    let aggregation = opts
        .get("aggregation")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))
        .transpose()?;
    let expression_filters = opts
        .get("expressionFilters")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))
        .transpose()?
        .unwrap_or_default();
    let flag = |k: &str| opts.get(k).and_then(Json::as_bool).unwrap_or(false);
    let number = |k: &str| opts.get(k).and_then(Json::as_u64).map(|n| n as usize);

    let q = Query {
        property,
        value,
        filters,
        expression_filters,
        aggregation,
        sort_by: text("sortBy"),
        sort_desc: flag("sortDesc"),
        limit: number("limit"),
        offset: number("offset").unwrap_or(0),
        start_val: None,
        end_val: None,
        include_external: false,
        include_nested: flag("includeResources"),
        exclude_trashed: !flag("includeTrashed"),
        for_agent: ForAgent::Sudo,
        drive: text("drive").map(|d| Subject::from_raw(&d, base.as_deref())),
        count_limit: None,
    };
    let result = store.query(&q).await.map_err(err)?;
    let origin = origin(store);
    let resources: Vec<String> = result
        .resources
        .iter()
        .filter_map(|r| r.to_json_ad(Some(&origin)).ok())
        .collect();
    Ok(json!({
        "subjects": result.subjects.iter().map(|s| s.resolve(&origin)).collect::<Vec<_>>(),
        "resources": resources,
        "count": result.count,
        "aggregates": result.aggregates,
    }))
}

/// The subject a short ref (`#<8+ chars>`, with or without the `#`) stands
/// for: the stored resource whose subject body starts with it.
fn expand_ref(store: &Db, reference: &str) -> Option<String> {
    let body = reference.strip_prefix('#').unwrap_or(reference);
    if body.len() < 8
        || !body
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return None;
    }
    ["atomic:", "did:ad:"]
        .iter()
        .find_map(|scheme| store.subject_with_prefix(&format!("{scheme}{body}")))
}

fn search(store: &Db, args: &[Json]) -> Result<Json, String> {
    let q = str_arg(args, 0)?;
    let opts = args.get(1).cloned().unwrap_or(Json::Null);
    let parents = match opts.get("parents") {
        Some(Json::String(s)) => Some(vec![s.clone()]),
        Some(Json::Array(a)) => Some(
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect(),
        ),
        _ => None,
    };
    // `{property: value}`, a list of values meaning all of them.
    let mut filter_pairs = Vec::new();
    for (property, value) in opts
        .get("filters")
        .and_then(Json::as_object)
        .into_iter()
        .flatten()
    {
        let one = |v: &Json| match v {
            Json::String(s) => Some(s.clone()),
            Json::Number(n) => Some(n.to_string()),
            _ => None,
        };
        let values: Vec<String> = match value {
            Json::Array(all) => all.iter().filter_map(one).collect(),
            v => one(v).into_iter().collect(),
        };
        filter_pairs.extend(values.into_iter().map(|v| (property.clone(), v)));
    }
    let search_opts = crate::client::search::SearchOpts {
        filter_pairs: (!filter_pairs.is_empty()).then_some(filter_pairs),
        limit: opts.get("limit").and_then(Json::as_u64).map(|n| n as u32),
        parents,
        include_trashed: opts
            .get("includeTrashed")
            .and_then(Json::as_bool)
            .unwrap_or(false),
        ..Default::default()
    };
    let (hits, timings) = crate::search::query_timed(store, q, &search_opts).map_err(err)?;
    let subjects: Vec<String> = hits.into_iter().map(|h| h.subject.to_string()).collect();
    // Only on request: the page may be older than this host and expect a list.
    if opts.get("withStatus").and_then(Json::as_bool) == Some(true) {
        return Ok(json!({ "subjects": subjects, "incomplete": timings.incomplete }));
    }
    Ok(json!(subjects))
}

/// Version vectors of the given subjects (`pure_id` strings, the keys of the
/// snapshot tree); subjects without a snapshot are left out.
fn version_vectors(store: &Db, subjects: Vec<String>) -> Json {
    use crate::db::trees::Tree;
    use crate::loro::AtomicLoroDoc;
    let mut out: HashMap<String, HashMap<String, i32>> = HashMap::new();
    for subject in subjects {
        if let Ok(Some(bytes)) = store.kv.get(Tree::LoroSnapshots, subject.as_bytes()) {
            if let Ok(vv) = AtomicLoroDoc::vv_map_from_snapshot(&bytes) {
                out.insert(subject, vv);
            }
        }
    }
    json!(out)
}

/// The device's own agent, as the one who may use an app: its rights on the
/// app are the person's rights. On the phone this agent is the store's own
/// (`get_default_agent`), which `check_rights` treats as root, so the bound
/// that matters there is the app agent's own rights; the check is kept for a
/// host whose person is not the store's agent.
fn person(store: &Db) -> Result<ForAgent, String> {
    Ok(ForAgent::AgentSubject(
        store.get_default_agent().map_err(err)?.subject,
    ))
}

/// What may be said about an app's key: whose it is, never the key.
fn app_agent_answer(store: &Db, key: &AppAgentKey) -> Result<Json, String> {
    let info = store.get_app_agent_info(key).map_err(err)?;
    serde_json::to_value(info).map_err(|e| e.to_string())
}

/// Gives `app` on `drive` the key it signs its writes with. Needs write rights
/// on the app: giving it an identity changes what it can do. The key is
/// checked now, so a malformed one fails here and not at the app's first write.
async fn set_app_agent(store: &Db, drive: &str, app: &str, secret: &str) -> Result<Json, String> {
    let resource = store
        .get_resource(&app.into())
        .await
        .map_err(|e| format!("{app} could not be read: {e}"))?;
    crate::hierarchy::check_write(store, &resource, &person(store)?)
        .await
        .map_err(err)?;

    // The error of a secret that does not parse is not echoed with the secret.
    let parsed = crate::agents::Agent::from_secret(secret)
        .map_err(|e| format!("That is not an agent secret: {e}"))?;

    let key = AppAgentKey::new(drive, app);
    store
        .set_app_agent(
            &key,
            &AppAgent::new(
                parsed.subject.to_string(),
                secret.to_string(),
                crate::utils::now(),
            ),
        )
        .map_err(err)?;
    app_agent_answer(store, &key)
}

/// Whether `app` has a key on this device, and whose. Needs read rights on the app.
async fn app_agent_info(store: &Db, drive: &str, app: &str) -> Result<Json, String> {
    let resource = store
        .get_resource(&app.into())
        .await
        .map_err(|e| format!("{app} could not be read: {e}"))?;
    crate::hierarchy::check_read(store, &resource, &person(store)?)
        .await
        .map_err(err)?;
    app_agent_answer(store, &AppAgentKey::new(drive, app))
}

/// Signs `payload` if it is a commit by this device's agent, and nothing else.
fn sign_commit(store: &Db, payload: &str) -> Result<String, String> {
    let agent = store.get_default_agent().map_err(err)?;
    let commit: Json = serde_json::from_str(payload).map_err(|_| "only commits are signed")?;
    let is_commit = commit[crate::urls::IS_A]
        .as_array()
        .is_some_and(|classes| classes.iter().any(|c| c == crate::urls::COMMIT));
    let signer = commit[crate::urls::SIGNER].as_str();
    if !is_commit || signer != Some(agent.subject.to_string().as_str()) {
        return Err("only a commit by this device's agent is signed".into());
    }
    let key = agent
        .private_key
        .ok_or("this device holds no secret for its agent")?;
    crate::agents::sign_message(payload.as_bytes(), &key).map_err(err)
}

/// Signs a genesis certificate (base64 bytes) that names this device's agent
/// as its signer: how the page mints the DID of a resource it creates
/// (`Store.mintCertDid`, `Agent.privateDriveSubject`). The exact bytes are
/// signed, as the page encoded them; anything that is not such a certificate
/// is refused.
fn sign_genesis_cert(store: &Db, payload_b64: &str) -> Result<String, String> {
    let agent = store.get_default_agent().map_err(err)?;
    let bytes = crate::agents::decode_base64(payload_b64).map_err(err)?;
    let cert = crate::genesis::GenesisCert::decode(&bytes)
        .map_err(|_| "only a genesis certificate is signed as bytes")?;
    let own_key = crate::agents::decode_base64(&agent.public_key).map_err(err)?;
    if cert.signer_pubkey.as_slice() != own_key.as_slice() {
        return Err("only a genesis certificate of this device's agent is signed".into());
    }
    let key = agent
        .private_key
        .ok_or("this device holds no secret for its agent")?;
    crate::agents::sign_message(&bytes, &key).map_err(err)
}

/// A snapshot written together with outbox rows is the page's offline path
/// (`Resource.saveOffline`): an edit kept for the page's own database, which
/// here does not exist. It only happens when the page has no commit transport,
/// and then the edit is lost: say so in the log.
fn warn_unkept_local_edit(method: &str, outbox: Option<&Json>) {
    let subjects: Vec<&str> = outbox
        .and_then(|o| o.get("puts"))
        .and_then(Json::as_array)
        .map(|puts| {
            puts.iter()
                .filter_map(|p| p.get("subject").and_then(Json::as_str))
                .collect()
        })
        .unwrap_or_default();
    if !subjects.is_empty() {
        tracing::warn!(
            "[embed] {method} carries an offline edit of {subjects:?}, which is not kept: \
             the page saves through applyCommit, so it is running without a commit transport"
        );
    }
}

/// How long an invite made in the page works: 30 days, as on the web.
const INVITE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

async fn create_invite_token(store: &Db, args: &[Json]) -> Result<String, String> {
    let max_usages = args.get(3).filter(|v| !v.is_null());
    let max_usages = max_usages
        .map(|v| {
            v.as_i64()
                .filter(|n| *n >= 1)
                .ok_or("the usage limit of an invite is a whole number of at least 1")
        })
        .transpose()?;
    let agent = store.get_default_agent().map_err(err)?;
    let target = str_arg(args, 0)?;
    let write = args.get(1).and_then(Json::as_bool).unwrap_or(false);
    let expires_at = crate::utils::now() + INVITE_MS;
    // No server: the link meets this device itself.
    if args.get(2) == Some(&Json::Null) {
        if max_usages.is_some() {
            return Err("an invite without a server cannot have a usage limit".into());
        }
        // Only a whole drive is synced between devices, and an invite from
        // someone who may not edit it is refused when it is used.
        let drive = store.get_resource(&target.into()).await.map_err(err)?;
        if !drive.has_class(crate::urls::DRIVE) {
            return Err("only a whole drive can be shared without a server".into());
        }
        // Without this node's own agent, who may edit anything on its device:
        // what the drive itself grants is what counts.
        crate::hierarchy::check_write(&store.with_own_agent(None), &drive, &(&agent).into())
            .await
            .map_err(err)?;
        return InviteToken::new_for_peers(target, write, expires_at, &agent)
            .and_then(|token| token.encode())
            .map_err(err);
    }
    InviteToken::new_for_server(
        target.to_string(),
        write,
        expires_at,
        &agent,
        max_usages,
        Some(str_arg(args, 2)?),
    )
    .and_then(|token| token.encode())
    .map_err(err)
}

/// The page hands over a commit as its `Client.postCommit` body: signed, but
/// without an `@id` (a commit's id is derived from its signature, and the
/// signed bytes never carry it). The local store reads a commit as a resource,
/// so it gets the id a server would give it.
fn with_commit_id(commit_json: &str) -> Result<String, String> {
    let mut commit: Json = serde_json::from_str(commit_json).map_err(|e| e.to_string())?;
    let object = commit.as_object_mut().ok_or("a commit is a JSON object")?;
    if !object.contains_key("@id") {
        let signature = object
            .get(crate::urls::SIGNATURE)
            .and_then(Json::as_str)
            .ok_or("only a signed commit is applied")?;
        let id = crate::identifiers::commit_subject(signature);
        object.insert("@id".into(), json!(id));
    }
    Ok(commit.to_string())
}

/// The store side of the embedded renderer: answers the page's calls from
/// `node`, and hands every commit the page applies to `pusher`.
pub struct EmbedHost {
    node: AtomicNode,
    pusher: Arc<dyn LocalWritePusher>,
    profiles: AgentProfiles,
    recents: Option<Arc<RecentsIndex>>,
}

/// Notes `raw` as opened in `drive`, when it is a resource of this store that
/// belongs in Recents: not an agent (a profile) and not the drive itself.
/// Answers whether it was noted.
fn note_shown(store: &Db, recents: &RecentsIndex, raw: &str, drive: &str) -> bool {
    if raw.is_empty() || drive.is_empty() {
        return false;
    }
    let subject = subject_of(store, raw);
    if subject.is_agent_did() || subject.pure_id() == Subject::from(drive).pure_id() {
        return false;
    }
    if store.get_resource_shallow(&subject).is_err() {
        return false;
    }
    recents.note_opened(drive, &subject.to_string(), crate::utils::now());
    true
}

/// Sends writes on without holding up the page, which only waits until they are
/// applied and queued.
struct InBackground(Arc<dyn LocalWritePusher>);

#[async_trait::async_trait]
impl LocalWritePusher for InBackground {
    async fn push(&self, response: &crate::commit::CommitResponse) {
        let (pusher, response) = (self.0.clone(), response.clone());
        tokio::spawn(async move { pusher.push(&response).await });
    }
}

impl EmbedHost {
    pub fn new(
        node: AtomicNode,
        pusher: Arc<dyn LocalWritePusher>,
        profiles: AgentProfiles,
    ) -> Self {
        Self {
            node,
            pusher,
            profiles,
            recents: None,
        }
    }

    /// Where `opened` notes the resources the page shows.
    pub fn with_recents(mut self, recents: Arc<RecentsIndex>) -> Self {
        self.recents = Some(recents);
        self
    }

    /// One call from the page: `method` and its arguments (a JSON array),
    /// answered as JSON. Needs a tokio runtime (`applyCommit` pushes in the
    /// background).
    pub async fn call(&self, method: &str, args_json: &str) -> Result<String, String> {
        let args: Vec<Json> = serde_json::from_str(args_json).map_err(|e| e.to_string())?;
        let store = self.node.db();
        let answer: Json = match method {
            "init" => json!(true),
            "agent" => match store.get_default_agent() {
                Ok(agent) => json!(agent.subject.to_string()),
                Err(_) => Json::Null,
            },
            "getResource" => {
                let raw = vec![str_arg(&args, 0)?.to_string()];
                read_many(store, &self.profiles, &raw).await[0]["jsonAd"].clone()
            }
            "getResourcesWithSnapshots" => {
                json!(read_many(store, &self.profiles, &strings(&args, 0)).await)
            }
            // `fetchMissing(subject, drive?)`: a [`Lookup`], or null.
            "fetchMissing" => {
                let drive = args.get(1).and_then(Json::as_str).filter(|d| !d.is_empty());
                json!(fetch_missing(store, &self.profiles, str_arg(&args, 0)?, drive).await?)
            }
            "getLoroSnapshot" => json!(store
                .get_loro_snapshot(&subject_of(store, str_arg(&args, 0)?))
                .map(|b| b64(&b))),
            "query" => query(store, args.first().unwrap_or(&Json::Null)).await?,
            "search" => search(store, &args)?,
            // An AI's short ref (`#RbGIlHy6`): the start of a subject's body.
            "expandRef" => json!(expand_ref(store, str_arg(&args, 0)?)),
            "allSubjects" => json!(store
                .all_resources(true)
                .map(|r| r.get_subject().to_string())
                .collect::<Vec<_>>()),
            "getDriveSubjects" => json!(crate::sync::engine::collect_drive_subjects(
                store,
                &subject_of(store, str_arg(&args, 0)?)
            )
            .await
            .into_iter()
            .collect::<Vec<_>>()),
            // "Where space goes" for this device's copy of a drive, in the
            // rows of the server's `/drive-usage/breakdown`.
            "driveUsageBreakdown" => {
                let drive = subject_of(store, str_arg(&args, 0)?).to_string();
                let rows = store
                    .drive_usage_breakdown(&drive)
                    .await
                    .map_err(|e| e.to_string())?;
                json!(rows
                    .iter()
                    .map(|r| json!({
                        "subject": r.subject,
                        "name": r.name,
                        "parent": r.parent,
                        "isA": r.is_a,
                        "loroBytes": r.loro_bytes,
                        "blobBytes": r.blob_bytes,
                    }))
                    .collect::<Vec<_>>())
            }
            "getVersionVectorsForDrive" => {
                let subjects: Vec<String> = crate::sync::engine::collect_drive_subjects(
                    store,
                    &subject_of(store, str_arg(&args, 0)?),
                )
                .await
                .into_iter()
                .collect();
                version_vectors(store, subjects)
            }
            "getVersionVectorsForSubjects" => version_vectors(store, strings(&args, 0)),
            // Nothing in the page syncs with a server, so nothing diffs versions.
            "getAllVersionVectors" => json!({}),
            "historyAttribution" => Json::Null,
            // The page's blob cache is this device's blob store: a file's
            // bytes this device has (its own uploads, synced blobs) show from
            // here instead of over the network on every open.
            "getBlob" => {
                let hash = crate::agents::decode_base64(str_arg(&args, 0)?).map_err(err)?;
                match store.get_blob(&hash).await.map_err(err)? {
                    Some(bytes) => json!(b64(&bytes)),
                    None => Json::Null,
                }
            }
            // Bytes the page hashed itself (an upload). Kept only under their
            // own BLAKE3 hash: the store is content-addressed.
            "putBlob" => {
                let hash = crate::agents::decode_base64(str_arg(&args, 0)?).map_err(err)?;
                let bytes = crate::agents::decode_base64(str_arg(&args, 1)?).map_err(err)?;
                if blake3::hash(&bytes).as_bytes().as_slice() != hash.as_slice() {
                    return Err("putBlob: the bytes do not match their hash".into());
                }
                store.put_blob(&hash, &bytes).await.map_err(err)?;
                Json::Null
            }
            "flush" => Json::Null,
            // `opened(subject, drive)`: the page settled on this resource.
            "opened" => match &self.recents {
                Some(recents) => json!(note_shown(
                    store,
                    recents,
                    str_arg(&args, 0)?,
                    args.get(1).and_then(Json::as_str).unwrap_or_default(),
                )),
                None => json!(false),
            },
            "outboxEntries" => json!([]),
            // The page's outbox bookkeeping: what it has yet to hand over. Its
            // edits reach `applyCommit` within the page's life, so none is kept.
            "outboxWrite" => Json::Null,
            // The page's local cache writes back what it just read, or what a
            // commit it gave `applyCommit` already wrote here: the real store
            // has it, so there is nothing to keep. An edit never travels this way.
            "putResourceWithSnapshot" | "putLoroSnapshot" => {
                warn_unkept_local_edit(method, args.get(3));
                Json::Null
            }
            "putResource" | "putResources" | "applyPeerCommit" | "removeResource" => Json::Null,
            "publicKey" => match store.get_default_agent() {
                Ok(agent) => json!(agent.public_key),
                Err(_) => Json::Null,
            },
            "sign" => json!(sign_commit(store, str_arg(&args, 0)?)?),
            "signBytes" => json!(sign_genesis_cert(store, str_arg(&args, 0)?)?),
            // `[target, write, server origin, max usages?]`: an invite this
            // agent signs for a server that hosts the target. That server
            // checks that the agent may share it.
            "createInviteToken" => json!(create_invite_token(store, &args).await?),
            "applyCommit" => {
                let commit = with_commit_id(str_arg(&args, 0)?)?;
                let response = self.node.apply_local_json(&commit).await.map_err(err)?;
                // Applied and queued: that is what the page waits for (its
                // save, and leaving the page, wait on this answer). Sending it
                // on to the server and peers can take a network round trip, so
                // it goes on without the page.
                InBackground(self.pusher.clone()).push(&response).await;
                Json::Null
            }
            // `addTask(drive, title, id, schedule, new table)`: a new task for
            // this agent, with a task table when the drive has none. One call, because the
            // page needs many seconds on a phone to make a table step by step,
            // and what is not saved is lost when the app closes. Answers the
            // new row, or null when the page has to add it: a table of the
            // drive has a class that this device does not hold, and the page
            // can ask the server for it.
            "addTask" => {
                let now = crate::utils::now();
                let task = super::tasks::NewTask {
                    said: str_arg(&args, 1)?,
                    id: str_arg(&args, 2)?,
                    at: now,
                    drive: str_arg(&args, 0)?,
                    schedule: super::tasks::schedule_values(args.get(3).unwrap_or(&Json::Null))
                        .map_err(err)?,
                    new_table: match args.get(4) {
                        Some(table) => {
                            serde_json::from_value(table.clone()).map_err(|e| e.to_string())?
                        }
                        None => Default::default(),
                    },
                };
                let pusher = InBackground(self.pusher.clone());
                match super::tasks::add_to_drive(&self.node, &pusher, task, now)
                    .await
                    .map_err(err)?
                {
                    super::tasks::Added::Row(row) => json!(row),
                    _ => Json::Null,
                }
            }
            // `ensureDefaultOntology(drive)`: asked by the app before it opens
            // the page with the AI tools, which put the classes of an app or a
            // table there. Answers its subject, or null.
            "ensureDefaultOntology" => json!(super::create::ensure_default_ontology(
                &self.node,
                &InBackground(self.pusher.clone()),
                &self.profiles,
                str_arg(&args, 0)?,
            )
            .await
            .map_err(err)?),
            // `setAppAgent(drive, app, secret)`: hands the app's key to this
            // node. Answers `{ agent, createdAt }`, never the secret.
            "setAppAgent" => {
                set_app_agent(
                    store,
                    str_arg(&args, 0)?,
                    str_arg(&args, 1)?,
                    str_arg(&args, 2)?,
                )
                .await?
            }
            // `appAgent(drive, app)`: `{ agent, createdAt }`, or null when the
            // app has no key here.
            "appAgent" => app_agent_info(store, str_arg(&args, 0)?, str_arg(&args, 1)?).await?,
            // `appWrite(drive, app, request)`: the write is signed by the
            // app's agent, queued in that agent's outbox and pushed on.
            // Answers `{ subject }`.
            "appWrite" => {
                let outcome = super::app_write::app_write(
                    store,
                    str_arg(&args, 0)?,
                    str_arg(&args, 1)?,
                    args.get(2).unwrap_or(&Json::Null),
                )
                .await?;
                // Nothing changed: nothing was signed, so nothing to deliver.
                if outcome.commit.commit.signature.is_some() {
                    InBackground(self.pusher.clone())
                        .push(&outcome.commit)
                        .await;
                }
                json!({ "subject": outcome.subject })
            }
            other => {
                return Err(format!(
                    "{other}: not available in the embedded renderer yet"
                ))
            }
        };
        serde_json::to_string(&answer).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{test_support::Device, NoPush};
    use crate::urls;

    fn host(d: &Device) -> EmbedHost {
        EmbedHost::new(d.node.clone(), Arc::new(NoPush), AgentProfiles::none())
    }

    async fn ask(host: &EmbedHost, method: &str, args: Json) -> Json {
        serde_json::from_str(&host.call(method, &args.to_string()).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn a_resource_the_page_settles_on_is_in_recents() {
        let d = Device::new().await;
        let recents = Arc::new(RecentsIndex::new());
        let h = host(&d).with_recents(recents.clone());
        let folder = d
            .store
            .create_resource(urls::FOLDER, &d.drive, "Reached in the page", None)
            .await
            .unwrap();
        let agent = d.store.get_default_agent().unwrap().subject;

        assert_eq!(
            ask(&h, "opened", json!([folder, d.drive])).await,
            json!(true)
        );
        // Not resources for Recents: a profile, the drive itself, something
        // this device does not have, a page without a drive.
        for (subject, drive) in [
            (agent.as_str(), d.drive.as_str()),
            (d.drive.as_str(), d.drive.as_str()),
            ("did:ad:not-here", d.drive.as_str()),
            ("", d.drive.as_str()),
            (folder.as_str(), ""),
        ] {
            assert_eq!(
                ask(&h, "opened", json!([subject, drive])).await,
                json!(false),
                "{subject}"
            );
        }
        let opened: Vec<String> = recents
            .opened(&d.drive, 10)
            .into_iter()
            .map(|(s, _)| s)
            .collect();
        assert_eq!(opened, [folder]);

        // Without an index (an older host) the call is answered, not failed.
        assert_eq!(
            ask(&host(&d), "opened", json!(["x", d.drive])).await,
            json!(false)
        );
    }

    /// A server with one page, and which servers were asked for what.
    struct OneServer {
        store: Db,
        answer: Lookup,
        asked: std::sync::Mutex<Vec<(String, Option<String>)>>,
    }

    #[async_trait::async_trait]
    impl crate::host::AgentProfileFetcher for OneServer {
        async fn fetch_agent_resource(&self, _: &str) -> Option<String> {
            None
        }

        async fn fetch_missing(&self, subject: &str, server: Option<&str>) -> Lookup {
            let asked = (subject.to_string(), server.map(str::to_string));
            self.asked.lock().unwrap().push(asked);
            if self.answer == Lookup::Found {
                let mut page = Resource::new(subject.to_string());
                page.set_unsafe(urls::NAME.into(), crate::Value::String("Far".into()))
                    .unwrap();
                let state = page.build_state_doc().unwrap().export_snapshot();
                crate::sync::ws_apply::apply_state_update(&self.store, subject, &state)
                    .await
                    .unwrap();
            }
            self.answer
        }
    }

    fn with_server(d: &Device, answer: Lookup) -> (Arc<OneServer>, EmbedHost) {
        let server = Arc::new(OneServer {
            store: d.store.clone(),
            answer,
            asked: Default::default(),
        });
        let profiles = AgentProfiles::new(server.clone());
        let host = EmbedHost::new(d.node.clone(), Arc::new(NoPush), profiles);
        (server, host)
    }

    #[tokio::test]
    async fn a_missing_page_is_asked_of_its_drives_server_and_then_opens() {
        use crate::sync::outbox::Outbox;
        let d = Device::new().await;
        let (page, far) = ("atomic:far-page", "atomic:far-drive");
        let theirs = "https://team.example";
        Outbox::confirm_server(&d.store, far, theirs, true)
            .await
            .unwrap();
        let (server, h) = with_server(&d, Lookup::Found);

        // A read alone asks no server.
        let read = json!([[page]]);
        let rows = ask(&h, "getResourcesWithSnapshots", read.clone()).await;
        assert!(rows[0]["jsonAd"].is_null());
        assert!(server.asked.lock().unwrap().is_empty());

        assert_eq!(ask(&h, "fetchMissing", json!([page, far])).await, "found");
        let rows = ask(&h, "getResourcesWithSnapshots", read).await;
        assert!(rows[0]["jsonAd"].as_str().unwrap().contains("Far"));
        // Here now, so not asked again.
        assert_eq!(ask(&h, "fetchMissing", json!([page, far])).await, "found");
        assert_eq!(
            *server.asked.lock().unwrap(),
            [(page.to_string(), Some(theirs.to_string()))]
        );
    }

    #[tokio::test]
    async fn the_page_hears_why_a_missing_resource_stays_away() {
        let d = Device::new().await;
        let page = "atomic:far-page";
        for (answer, said) in [
            (Lookup::NotFound, "notFound"),
            (Lookup::Refused, "refused"),
            (Lookup::Unreachable, "unreachable"),
        ] {
            let (server, h) = with_server(&d, answer);
            // No drive, or one this device knows nothing of: the server it is
            // connected to.
            for args in [json!([page]), json!([page, "atomic:unknown-drive"])] {
                assert_eq!(ask(&h, "fetchMissing", args).await, said);
            }
            let asked = server.asked.lock().unwrap().clone();
            assert_eq!(asked, vec![(page.to_string(), None); 2]);
        }
    }

    /// This device holds the drive and has not noted a server for it.
    #[tokio::test]
    async fn a_drive_without_a_known_server_is_asked_of_the_connected_one() {
        let d = Device::new().await;
        for (answer, said) in [
            (Lookup::NotFound, "noServer"),
            (Lookup::Unreachable, "noServer"),
            (Lookup::Refused, "refused"),
            (Lookup::Found, "found"),
        ] {
            let (server, h) = with_server(&d, answer);
            let args = json!(["atomic:far-page", d.drive]);
            assert_eq!(ask(&h, "fetchMissing", args).await, said);
            assert_eq!(server.asked.lock().unwrap()[0].1, None);
        }
    }

    #[tokio::test]
    async fn no_server_is_asked_for_what_is_deleted_here() {
        let d = Device::new().await;
        let (server, h) = with_server(&d, Lookup::Found);
        let gone = d
            .store
            .create_resource(urls::FOLDER, &d.drive, "Gone", None)
            .await
            .unwrap();
        d.store
            .remove_resource(&gone.as_str().into())
            .await
            .unwrap();
        crate::sync::tombstones::record_tombstone(&d.store, &gone);
        assert_eq!(
            ask(&h, "fetchMissing", json!([gone, d.drive])).await,
            "deleted"
        );
        assert!(!d.store.has_stored_resource(&gone.as_str().into()));

        let agent = crate::agents::Agent::new(None).unwrap().subject.to_string();
        for (other, drive) in [
            (agent.as_str(), None),
            ("atomic:a-drive", Some("atomic:a-drive")),
        ] {
            let answer = ask(&h, "fetchMissing", json!([other, drive])).await;
            assert_eq!(answer, Json::Null, "{other}");
        }
        assert!(server.asked.lock().unwrap().is_empty());
    }

    /// Like a class of an ontology that is not in this build.
    #[tokio::test]
    async fn a_web_address_is_asked_of_its_server_only_when_the_page_says_so() {
        use std::io::{Read, Write};
        crate::client::helpers::allow_private_fetch_on_this_thread();
        let d = Device::new().await;
        let (other, h) = with_server(&d, Lookup::NotFound);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let class = format!("http://{}/class/skill", listener.local_addr().unwrap());
        let body = json!({
            "@id": class,
            urls::IS_A: [urls::CLASS],
            urls::SHORTNAME: "skill",
            urls::DESCRIPTION: "Something to learn",
        })
        .to_string();
        let requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = requests.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = stream.read(&mut [0u8; 4096]);
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/ad+json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });
        let count = || requests.load(std::sync::atomic::Ordering::SeqCst);

        let read = json!([[class]]);
        let rows = ask(&h, "getResourcesWithSnapshots", read.clone()).await;
        assert!(rows[0]["jsonAd"].is_null());
        assert!(ask(&h, "getResource", json!([class])).await.is_null());
        assert_eq!(count(), 0, "a read stays on the device");

        assert_eq!(ask(&h, "fetchMissing", json!([class])).await, "found");
        assert_eq!(count(), 1);
        let rows = ask(&h, "getResourcesWithSnapshots", read).await;
        assert!(rows[0]["jsonAd"].as_str().unwrap().contains("skill"));
        // Kept, so not asked again.
        assert_eq!(ask(&h, "fetchMissing", json!([class])).await, "found");
        assert_eq!(count(), 1);
        assert!(other.asked.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_invite_made_in_the_page_is_one_the_server_verifies() {
        let d = Device::new().await;
        let h = host(&d);
        let args = json!([d.drive, true, "https://team.example/", 2]);
        let token = ask(&h, "createInviteToken", args).await;
        let token = InviteToken::decode(token.as_str().unwrap()).unwrap();
        token.verify(&d.store).await.unwrap();
        assert_eq!(token.target.to_string(), d.drive);
        assert!(token.write);
        assert_eq!(token.max_usages, Some(2));
        assert_eq!(
            token.redemption_origin().unwrap().as_deref(),
            Some("https://team.example")
        );
        // No server: an invite that opens at this device, which cannot count.
        let peer = ask(&h, "createInviteToken", json!([d.drive, true, null, null])).await;
        let peer = InviteToken::decode(peer.as_str().unwrap()).unwrap();
        peer.verify(&d.store).await.unwrap();
        assert_eq!(peer.transport.as_deref(), Some("webrtc"));
        peer.check_peer_redemption().unwrap();
        let folder = d
            .store
            .create_resource(crate::urls::FOLDER, &d.drive, "Notes", None)
            .await
            .unwrap();
        for bad in [
            json!([d.drive, true]),
            json!([d.drive, true, null, 2]),
            json!([d.drive, true, "https://a.example", 0]),
            json!([folder, true, null, null]),
        ] {
            assert!(h.call("createInviteToken", &bad.to_string()).await.is_err());
        }

        // Someone else's drive on this device: this agent may not share it.
        let mut drive = d
            .store
            .get_resource(&d.drive.as_str().into())
            .await
            .unwrap();
        let other = crate::agents::Agent::new(None).unwrap().subject.to_string();
        drive
            .set_unsafe(crate::urls::WRITE.into(), vec![other].into())
            .unwrap();
        drive.save_locally(&d.store).await.unwrap();
        let args = json!([d.drive, true, null, null]);
        assert!(h
            .call("createInviteToken", &args.to_string())
            .await
            .is_err());
    }

    #[tokio::test]
    async fn the_page_reads_and_keeps_blobs_on_this_device() {
        let d = Device::new().await;
        let h = host(&d);
        let bytes = b"a picture";
        let hash = blake3::hash(bytes);
        let hash_b64 = b64(hash.as_bytes());

        assert_eq!(ask(&h, "getBlob", json!([hash_b64])).await, Json::Null);

        ask(&h, "putBlob", json!([hash_b64, b64(bytes)])).await;
        let got = ask(&h, "getBlob", json!([hash_b64])).await;
        assert_eq!(
            crate::agents::decode_base64(got.as_str().unwrap()).unwrap(),
            bytes
        );

        // Bytes under someone else's hash are refused.
        let other = b64(blake3::hash(b"other").as_bytes());
        assert!(h
            .call("putBlob", &json!([other, b64(bytes)]).to_string())
            .await
            .is_err());
    }

    #[tokio::test]
    async fn the_page_can_measure_a_drive_on_this_device() {
        let d = Device::new().await;
        let h = host(&d);
        let folder = d
            .store
            .create_resource(urls::FOLDER, &d.drive, "Measured folder", None)
            .await
            .unwrap();

        let rows = ask(&h, "driveUsageBreakdown", json!([d.drive])).await;
        let rows = rows.as_array().unwrap();
        let row = rows
            .iter()
            .find(|r| r["subject"] == json!(folder))
            .expect("the folder is measured");
        assert_eq!(row["name"], json!("Measured folder"));
        assert!(row["loroBytes"].as_u64().unwrap() > 0, "{row}");
    }

    #[tokio::test]
    async fn a_short_ref_expands_to_its_subject() {
        let d = Device::new().await;
        let h = host(&d);
        let folder = d
            .store
            .create_resource(urls::FOLDER, &d.drive, "Ref folder", None)
            .await
            .unwrap();
        let body = folder.split_once(':').unwrap().1;
        let body = body.strip_prefix("ad:").unwrap_or(body);
        let reference = format!("#{}", &body[..8]);

        assert_eq!(
            ask(&h, "expandRef", json!([reference])).await,
            json!(folder)
        );
        assert_eq!(ask(&h, "expandRef", json!(["#zzzzzzzz"])).await, Json::Null);
        assert_eq!(ask(&h, "expandRef", json!(["#short"])).await, Json::Null);
    }

    #[tokio::test]
    async fn the_page_can_read_a_resource_under_either_spelling() {
        let d = Device::new().await;
        let h = host(&d);
        let folder = d
            .store
            .create_resource(urls::FOLDER, &d.drive, "Embed folder", None)
            .await
            .unwrap();
        let other_spelling = if folder.starts_with("atomic:") {
            folder.replacen("atomic:", "did:ad:", 1)
        } else {
            folder.replacen("did:ad:", "atomic:", 1)
        };

        let rows = ask(
            &h,
            "getResourcesWithSnapshots",
            json!([[folder, other_spelling, "did:ad:not-here"]]),
        )
        .await;
        let rows = rows.as_array().unwrap();

        for row in &rows[..2] {
            assert!(row["jsonAd"].as_str().unwrap().contains("Embed folder"));
            assert!(!row["snapshot"].as_str().unwrap().is_empty());
        }
        // Answered under the name it was asked by.
        assert!(rows[1]["jsonAd"]
            .as_str()
            .unwrap()
            .contains(&other_spelling));
        assert!(rows[2]["jsonAd"].is_null());
    }

    /// A fresh account (Get Started → a name → Continue) opens its drive
    /// first: the page reads it under the `atomic:` spelling Home hands over,
    /// and must get its name, class and Loro state, plus an empty child list.
    /// The auth proof a web page would sign for a cookie is refused, so the
    /// page must never depend on it (`noServer` in the embed's store).
    #[tokio::test]
    async fn a_fresh_identitys_drive_opens_with_its_name() {
        let store = Db::init_redb(None).await.unwrap();
        let (_agent, drive) = store.setup("Tester").await.unwrap();
        let d = Device {
            node: AtomicNode::from_db(store.clone()),
            store,
            recents: crate::host::recents::RecentsIndex::new(),
            drive,
        };
        let h = host(&d);
        let atomic = d.drive.replacen("did:ad:", "atomic:", 1);

        let rows = ask(&h, "getResourcesWithSnapshots", json!([[atomic]])).await;
        let json_ad: Json = serde_json::from_str(rows[0]["jsonAd"].as_str().unwrap()).unwrap();
        assert_eq!(json_ad["@id"], json!(atomic));
        assert_eq!(json_ad[urls::NAME], json!("Tester's Drive"));
        assert_eq!(json_ad[urls::IS_A], json!([urls::DRIVE]));
        assert!(!rows[0]["snapshot"].as_str().unwrap().is_empty());

        let children = ask(
            &h,
            "query",
            json!([{ "property": urls::PARENT, "value": atomic, "limit": 10 }]),
        )
        .await;
        assert_eq!(children["count"], 0);

        let agent = ask(&h, "agent", json!([])).await;
        let auth_proof = json!({
            "https://atomicdata.dev/properties/auth/requestedSubject": "https://embed.invalid",
            "https://atomicdata.dev/properties/auth/publicKey": "key",
            "https://atomicdata.dev/properties/auth/agent": agent,
            "https://atomicdata.dev/properties/auth/timestamp": 1,
        });
        assert!(h
            .call("sign", &json!([auth_proof.to_string()]).to_string())
            .await
            .is_err());
    }

    /// Answers one agent's profile and counts the calls.
    struct Profiles(std::sync::atomic::AtomicUsize, Option<String>);

    #[async_trait::async_trait]
    impl crate::host::AgentProfileFetcher for Profiles {
        async fn fetch_agent_resource(&self, _agent: &str) -> Option<String> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.1.clone()
        }
    }

    fn calls(p: &Profiles) -> usize {
        p.0.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn host_with(d: &Device, fetcher: Arc<Profiles>) -> EmbedHost {
        EmbedHost::new(
            d.node.clone(),
            Arc::new(NoPush),
            AgentProfiles::with_timing(
                fetcher,
                std::time::Duration::from_secs(2),
                std::time::Duration::from_secs(60),
            ),
        )
    }

    #[tokio::test]
    async fn an_agent_this_device_lacks_is_answered_from_the_server_once() {
        let d = Device::new().await;
        let reply = json!({ "@id": "https://server.test/x", urls::NAME: "Dora" }).to_string();
        let fetcher = Arc::new(Profiles(Default::default(), Some(reply)));
        let h = host_with(&d, fetcher.clone());
        let stranger = "atomic:agent:strangerkey";

        let rows = ask(&h, "getResourcesWithSnapshots", json!([[stranger]])).await;
        let json_ad = rows[0]["jsonAd"].as_str().unwrap();
        assert!(json_ad.contains("Dora"), "{json_ad}");
        assert!(json_ad.contains(stranger), "answered under the asked id");
        assert!(rows[0]["snapshot"].is_null());
        // getResource, and the other spelling's read, come from the cache.
        let one = ask(&h, "getResource", json!([stranger])).await;
        assert!(one.as_str().unwrap().contains("Dora"));
        assert_eq!(calls(&fetcher), 1);
        // Never stored as if it were ours.
        assert!(d
            .store
            .get_resource_shallow(&subject_of(&d.store, stranger))
            .is_err());
    }

    #[tokio::test]
    async fn an_agent_the_store_only_knows_by_its_key_still_gets_its_profile() {
        // The store derives a bare agent (key only, no name) for any agent
        // subject; the page needs the name from the server.
        let d = Device::new().await;
        let reply = json!({ "@id": "https://server.test/x", urls::NAME: "Dora" }).to_string();
        let fetcher = Arc::new(Profiles(Default::default(), Some(reply)));
        let h = host_with(&d, fetcher.clone());
        let stub = "atomic:agent:QmfpRIBn2JYEatT0MjSkMNoBJzstz19orwnT5oT2rcQ=";
        let rows = ask(&h, "getResourcesWithSnapshots", json!([[stub]])).await;
        let json_ad = rows[0]["jsonAd"].as_str().unwrap();
        assert!(json_ad.contains("Dora"), "{json_ad}");
        assert!(rows[0]["snapshot"].is_null());
        assert_eq!(calls(&fetcher), 1);
    }

    #[tokio::test]
    async fn an_unknown_agent_is_not_found_and_not_asked_again_for_a_minute() {
        let d = Device::new().await;
        let fetcher = Arc::new(Profiles(Default::default(), None));
        let h = host_with(&d, fetcher.clone());
        for _ in 0..3 {
            let rows = ask(
                &h,
                "getResourcesWithSnapshots",
                json!([["did:ad:agent:nobody"]]),
            )
            .await;
            assert!(rows[0]["jsonAd"].is_null());
        }
        assert_eq!(calls(&fetcher), 1);
    }

    #[tokio::test]
    async fn a_named_local_agent_and_other_subjects_never_ask_the_server() {
        let d = Device::new().await;
        let fetcher = Arc::new(Profiles(Default::default(), Some("{}".into())));
        let h = host_with(&d, fetcher.clone());
        let me = ask(&h, "agent", json!([])).await;
        let me = me.as_str().unwrap().to_string();
        let rows = ask(
            &h,
            "getResourcesWithSnapshots",
            json!([[me, "did:ad:not-here", "https://example.test/nope"]]),
        )
        .await;
        assert!(!rows[0]["jsonAd"].is_null(), "this device's own agent");
        assert!(rows[1]["jsonAd"].is_null());
        assert!(rows[2]["jsonAd"].is_null());
        assert_eq!(calls(&fetcher), 0);
    }

    #[tokio::test]
    async fn a_search_keeps_to_its_filters() {
        let d = Device::new().await;
        let h = host(&d);
        for (class, name) in [
            (urls::ONTOLOGY, "Wombat terms"),
            (urls::FOLDER, "Wombat folder"),
        ] {
            d.store
                .create_resource(class, &d.drive, name, None)
                .await
                .unwrap();
        }
        let only = json!({ "parents": d.drive, "filters": { (urls::IS_A): urls::ONTOLOGY } });
        for query in ["", "wombat"] {
            let hits = ask(&h, "search", json!([query, only])).await;
            assert_eq!(hits.as_array().unwrap().len(), 1, "{query:?}: {hits}");
        }
    }

    #[tokio::test]
    async fn the_page_can_list_the_children_of_a_folder_and_search_them() {
        let d = Device::new().await;
        let h = host(&d);
        let folder = d
            .store
            .create_resource(urls::FOLDER, &d.drive, "Embed parent", None)
            .await
            .unwrap();
        let child = d
            .store
            .create_resource(urls::FOLDER, &folder, "Quokkaembed child", None)
            .await
            .unwrap();

        let result = ask(
            &h,
            "query",
            json!([{ "property": urls::PARENT, "value": folder, "limit": 10 }]),
        )
        .await;
        let subjects: Vec<&str> = result["subjects"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Json::as_str)
            .collect();
        assert_eq!(subjects.len(), 1);
        assert!(subjects[0].ends_with(child.trim_start_matches("atomic:")));
        assert_eq!(result["count"], 1);

        let nested = ask(
            &h,
            "query",
            json!([{ "property": urls::PARENT, "value": folder, "includeResources": true }]),
        )
        .await;
        assert!(nested["resources"][0]
            .as_str()
            .unwrap()
            .contains("Quokkaembed child"));

        let hits = ask(
            &h,
            "search",
            json!(["quokkaembed", { "limit": 5, "parents": d.drive }]),
        )
        .await;
        assert!(hits
            .to_string()
            .contains(child.trim_start_matches("atomic:")));

        let status = ask(
            &h,
            "search",
            json!(["quokkaembed", { "limit": 5, "parents": d.drive, "withStatus": true }]),
        )
        .await;
        assert_eq!(status, json!({ "subjects": hits, "incomplete": false }));
    }

    #[tokio::test]
    async fn it_names_the_agent_and_says_it_is_ready() {
        let d = Device::new().await;
        let h = host(&d);
        assert_eq!(ask(&h, "init", json!([])).await, json!(true));
        assert!(ask(&h, "agent", json!([]))
            .await
            .as_str()
            .unwrap()
            .contains("agent"));
        assert!(h
            .call("noSuchMethod", "[]")
            .await
            .unwrap_err()
            .contains("not available"));
    }

    #[tokio::test]
    async fn only_a_commit_by_this_agent_gets_signed() {
        let d = Device::new().await;
        let h = host(&d);
        // No raw signing: bytes that are not a genesis certificate are refused.
        let refused = h.call("signBytes", "[\"eA\"]").await.unwrap_err();
        assert!(refused.contains("genesis certificate"), "{refused}");
        // Not a commit, or someone else's commit.
        assert!(h.call("sign", "[\"hello\"]").await.is_err());
        let agent = ask(&h, "agent", json!([])).await;
        let other = json!({
            urls::IS_A: [urls::COMMIT],
            urls::SIGNER: "did:ad:someone-else",
        });
        assert!(h
            .call("sign", &json!([other.to_string()]).to_string())
            .await
            .is_err());
        // This agent's own commit: signed, and the signature verifies.
        let mine = json!({
            urls::IS_A: [urls::COMMIT],
            urls::SIGNER: agent,
        })
        .to_string();
        let signature = ask(&h, "sign", json!([mine])).await;
        assert!(
            signature.as_str().is_some_and(|s| s.len() > 60),
            "{signature}"
        );
    }

    /// The page mints a new resource's DID by having its genesis certificate
    /// signed (`Store.mintCertDid`): this agent's certificate is signed, byte
    /// for byte, and one naming another key is not.
    #[tokio::test]
    async fn a_genesis_certificate_of_this_agent_gets_signed() {
        use crate::genesis::GenesisCert;
        let d = Device::new().await;
        let h = host(&d);
        let agent = d.store.get_default_agent().unwrap();
        let own: [u8; 32] = crate::agents::decode_base64(&agent.public_key)
            .unwrap()
            .try_into()
            .unwrap();
        let cert = |key: [u8; 32]| {
            let c = GenesisCert::new_v2(key, 1_780_000_000_000, [7; 16], None, "", "");
            crate::agents::encode_base64(&c.encode())
        };

        let signature = ask(&h, "signBytes", json!([cert(own)])).await;
        let signature = signature.as_str().unwrap();
        let mine = GenesisCert::new_v2(own, 1_780_000_000_000, [7; 16], None, "", "");
        mine.verify(signature)
            .expect("a valid signature over the cert");

        let refused = h
            .call("signBytes", &json!([cert([9; 32])]).to_string())
            .await
            .unwrap_err();
        assert!(refused.contains("this device's agent"), "{refused}");
    }

    /// Bytes in a commit's `loroUpdate` are standard, padded base64, as the
    /// page's `encodeB64` writes them.
    fn standard_base64(bytes: &[u8]) -> String {
        let url_safe = crate::agents::encode_base64(bytes)
            .replace('-', "+")
            .replace('_', "/");
        let pad = (4 - url_safe.len() % 4) % 4;
        format!("{url_safe}{}", "=".repeat(pad))
    }

    /// Counts what is handed on after `applyCommit`.
    #[derive(Default)]
    struct Counting(std::sync::atomic::AtomicUsize);

    #[async_trait::async_trait]
    impl LocalWritePusher for Counting {
        async fn push(&self, _response: &crate::commit::CommitResponse) {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    /// The data loss this guards against: text typed into a document in the
    /// page was gone when the document was opened again. The page saves by
    /// signing a commit (`sign`) and handing it over (`applyCommit`, its commit
    /// transport); reopening reads `getResourcesWithSnapshots`. Here the commit
    /// is made the way the page makes it for a DocumentV2 edit: a Loro update
    /// on top of the stored state, `previousCommit`, signed through `sign`.
    #[tokio::test]
    async fn a_typed_edit_to_a_document_is_there_when_it_is_opened_again() {
        use crate::loro::AtomicLoroDoc;
        let d = Device::new().await;
        let pushed = Arc::new(Counting::default());
        let h = EmbedHost::new(d.node.clone(), pushed.clone(), AgentProfiles::none());
        let doc_subject = d
            .store
            .create_resource(urls::DOCUMENT_V2, &d.drive, "Typed doc", None)
            .await
            .unwrap();
        let subject = subject_of(&d.store, &doc_subject);

        // The page's view of the document, as it opened it.
        let opened = ask(&h, "getResourcesWithSnapshots", json!([[doc_subject]])).await;
        let snapshot =
            crate::agents::decode_base64(opened[0]["snapshot"].as_str().unwrap()).unwrap();
        let page_doc = AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
        page_doc.set_peer_id(0x5eed).unwrap();
        let before = page_doc.oplog_vv();
        // Typing: the editor writes into the document's text.
        page_doc
            .doc()
            .get_text("documentContent")
            .insert(0, "Quokkatyped on the phone")
            .unwrap();
        page_doc.commit_with_message("e-typing");
        let update = page_doc.export_updates_since(&before);
        assert!(!update.is_empty());

        // The commit, built and signed as the page does.
        let agent = ask(&h, "agent", json!([])).await;
        let previous = d
            .store
            .get_resource(&subject)
            .await
            .unwrap()
            .get(urls::LAST_COMMIT)
            .map(|v| v.to_string())
            .unwrap_or_else(|_| "did:ad:commit:earlier".to_string());
        let mut commit = json!({
            urls::IS_A: [urls::COMMIT],
            urls::SUBJECT: doc_subject,
            urls::SIGNER: agent,
            urls::CREATED_AT: crate::utils::now(),
            urls::PREVIOUS_COMMIT: previous,
            urls::LORO_UPDATE: standard_base64(&update),
        });
        let signature = ask(&h, "sign", json!([commit.to_string()])).await;
        commit[urls::SIGNATURE] = signature;

        assert_eq!(
            ask(&h, "applyCommit", json!([commit.to_string()])).await,
            Json::Null
        );

        // Opening it again: the typed text is in what the page reads.
        let reopened = ask(&h, "getResourcesWithSnapshots", json!([[doc_subject]])).await;
        assert!(reopened[0]["jsonAd"]
            .as_str()
            .unwrap()
            .contains("Typed doc"));
        let snapshot =
            crate::agents::decode_base64(reopened[0]["snapshot"].as_str().unwrap()).unwrap();
        let text = AtomicLoroDoc::from_snapshot(&snapshot)
            .unwrap()
            .extract_document_plain_text();
        assert!(text.contains("Quokkatyped on the phone"), "{text:?}");

        // It is queued to go to the server and peers, and handed on.
        assert!(
            d.node.outbox().has_pending(&subject.pure_id()),
            "the edit is queued for sync"
        );
        for _ in 0..100 {
            if pushed.0.load(std::sync::atomic::Ordering::SeqCst) == 1 {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("the applied commit was not handed to the pusher");
    }

    #[tokio::test]
    async fn a_first_task_from_the_page_is_saved_in_one_call() {
        let d = Device::new().await;
        let h = host(&d);
        let due = "https://atomicdata.dev/task/v1/due-date";
        let (kind, group_by) = (
            "https://atomicdata.dev/properties/view-kind",
            "https://atomicdata.dev/properties/view-group-by",
        );
        let filters = "https://atomicdata.dev/properties/view-filters";
        let mine = json!([{ "property": due, "operator": "eq", "value": "x" }]);
        let new_table = json!({ "name": "Projecttaken", "row": "Taak", "views": [
            { urls::NAME: "Bord", kind: "kanban", group_by: due },
            { urls::NAME: "Mijn", kind: "table", filters: mine },
        ]});
        let args = json!([d.drive, "Call Jan", "one", { due: "2027-01-21" }, new_table]);
        let row = ask(&h, "addTask", args.clone()).await;
        let row = d
            .store
            .get_resource(&row.as_str().unwrap().into())
            .await
            .unwrap();
        assert_eq!(row.get(urls::NAME).unwrap().to_string(), "Call Jan");
        assert_eq!(row.get(due).unwrap().to_string(), "2027-01-21");
        assert_eq!(ask(&h, "addTask", args).await, Json::Null);

        let read = |subject: String| {
            let store = d.store.clone();
            async move { store.get_resource(&subject.as_str().into()).await.unwrap() }
        };
        let text = |r: &Resource, p: &str| r.get(p).unwrap().to_string();
        let table = read(text(&row, urls::PARENT)).await;
        assert_eq!(text(&table, urls::NAME), "Projecttaken");
        let class = read(text(&table, urls::CLASSTYPE_PROP)).await;
        assert_eq!(text(&class, urls::SHORTNAME), "taak");
        let views = table.get_subjects(urls::TABLE_VIEWS);
        assert_eq!(views.len(), 2);
        assert_eq!(text(&table, urls::TABLE_DEFAULT_VIEW), views[0]);
        let board = read(views[0].clone()).await;
        assert_eq!(text(&board, kind), "kanban");
        assert_eq!(text(&board, group_by), due);
        assert!(read(views[1].clone()).await.get(filters).is_ok());
    }

    /// A class that never comes must not keep the person from adding tasks.
    #[tokio::test]
    async fn a_task_is_left_to_the_page_while_a_tables_class_is_missing() {
        let d = Device::new().await;
        let h = host(&d);
        let class = crate::Value::AtomicUrl("did:ad:notherenotherenothere".into());
        let props = vec![(urls::CLASSTYPE_PROP, class)];
        d.store
            .create_resource(urls::TABLE, &d.drive, "Tasks", Some(props))
            .await
            .unwrap();
        let args = json!([d.drive, "Call Jan", "one", {}]);
        assert_eq!(ask(&h, "addTask", args).await, Json::Null);
    }

    /// A table's rows, listed the way the page's `useTableData` does: children
    /// of the table, narrowed to its classtype, sorted, one page at a time.
    #[tokio::test]
    async fn a_tables_rows_are_listed_by_parent_and_class() {
        let d = Device::new().await;
        let h = host(&d);
        let class = d
            .store
            .create_resource(urls::CLASS, &d.drive, "Row class", None)
            .await
            .unwrap();
        let table = d
            .store
            .create_resource(
                urls::TABLE,
                &d.drive,
                "A table",
                Some(vec![(
                    urls::CLASSTYPE_PROP,
                    crate::Value::AtomicUrl(class.clone().into()),
                )]),
            )
            .await
            .unwrap();
        for i in 0..3 {
            d.store
                .create_resource(&class, &table, &format!("Row {i}"), None)
                .await
                .unwrap();
        }
        // A non-row child (a view) must not be listed.
        d.store
            .create_resource(urls::FOLDER, &table, "Not a row", None)
            .await
            .unwrap();
        let result = ask(
            &h,
            "query",
            json!([{
                "property": urls::PARENT,
                "value": table,
                "filters": [{ "property": urls::IS_A, "value": class }],
                "drive": d.drive,
                "limit": 30,
                "includeResources": true,
            }]),
        )
        .await;
        assert_eq!(result["count"], 3, "{result}");
        assert_eq!(result["subjects"].as_array().unwrap().len(), 3);
    }

    /// A resource made in the page ("New resource") arrives as a genesis
    /// commit, in the `Client.postCommit` body: no `@id`.
    #[tokio::test]
    async fn a_new_resource_from_the_page_is_stored() {
        let d = Device::new().await;
        let h = host(&d);
        // A genesis commit made elsewhere, as it would cross the wire.
        let maker = Db::init_redb(Some("https://localhost".into()))
            .await
            .unwrap();
        maker.populate().await.unwrap();
        let (_agent, drive) = maker.setup("Maker").await.unwrap();
        let mut draft = Resource::new("did:ad:placeholder".into());
        draft
            .set_unsafe(
                urls::NAME.into(),
                crate::Value::String("Made in the page".into()),
            )
            .unwrap();
        draft
            .set_unsafe(urls::PARENT.into(), crate::Value::AtomicUrl(drive.into()))
            .unwrap();
        let response = draft.save_as_genesis(&maker).await.unwrap();
        let subject = response.commit.subject.to_string();
        let body = crate::client::commit_to_wire_json(&response.commit, &maker)
            .await
            .unwrap();
        assert!(!body.contains("\"@id\""));

        assert_eq!(ask(&h, "applyCommit", json!([body])).await, Json::Null);

        let rows = ask(&h, "getResourcesWithSnapshots", json!([[subject]])).await;
        assert!(rows[0]["jsonAd"]
            .as_str()
            .unwrap()
            .contains("Made in the page"));
    }

    /// The page makes the private drive when it has not read the one this device
    /// holds. The real one keeps its name and rights.
    #[tokio::test]
    async fn a_private_drive_made_in_the_page_gives_way() {
        // One database each for every run: making one takes seconds on a busy
        // machine. Each run is a new person, with a private drive of its own.
        let store = Db::init_redb(None).await.unwrap();
        let page = Db::init_redb(None).await.unwrap();
        for _ in 0..20 {
            let bob = store.create_agent(Some("Bob")).await.unwrap();
            store.set_default_agent(bob.clone());
            let node = AtomicNode::from_db(store.clone());
            let h = EmbedHost::new(node, Arc::new(NoPush), AgentProfiles::none());
            let commit = crate::home_seed::tests::real_home(&store, &bob).await;
            let home = commit.subject.clone();
            let opts = crate::commit::CommitOpts::no_validations_no_index();
            store.apply_commit(commit, &opts).await.unwrap();
            let real = store.get_resource(&home).await.unwrap();

            let seed = crate::home_seed::home_seed(bob.subject.as_str()).unwrap();
            let remade = crate::home_seed::tests::home_from(&page, &bob, seed).await;
            let body = crate::client::commit_to_wire_json(&remade, &page)
                .await
                .unwrap();
            ask(&h, "applyCommit", json!([body])).await;

            let now = store.get_resource(&home).await.unwrap();
            for prop in [urls::NAME, urls::DESCRIPTION, urls::READ, urls::WRITE] {
                assert_eq!(
                    now.get(prop).unwrap().to_string(),
                    real.get(prop).unwrap().to_string(),
                    "{prop}"
                );
            }
        }
    }

    /// An upload in the page (`Store.uploadFiles`): the bytes, then the File
    /// as a genesis commit. The page knows no server, so `downloadURL` is a
    /// path; the File has every property a peer asks for, is queued for sync,
    /// and its bytes are here for the server that then asks for them.
    #[tokio::test]
    async fn a_file_uploaded_in_the_page_is_kept_with_its_bytes() {
        use crate::host::files;
        let d = Device::new().await;
        let h = host(&d);
        let bytes = b"a picture";
        let hash = blake3::hash(bytes);
        // Prepared outside the device's store, which only hears of it through
        // the page's calls.
        let page = Db::init_redb(None).await.unwrap();
        let builder = files::file_builder(&page, &d.drive, None, "cover.png", "image/png", bytes)
            .await
            .unwrap();
        let agent = d.store.get_default_agent().unwrap();
        let commit = crate::Commit::create_did(builder, &agent, &d.store)
            .await
            .unwrap();
        let subject = commit.subject.to_string();
        let body = crate::client::commit_to_wire_json(&commit, &d.store)
            .await
            .unwrap();
        let hash_b64 = b64(hash.as_bytes());
        assert_eq!(ask(&h, "getBlob", json!([hash_b64])).await, Json::Null);

        ask(&h, "putBlob", json!([hash_b64, b64(bytes)])).await;
        ask(&h, "applyCommit", json!([body])).await;

        let file = d
            .store
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        file.check_required_props(&d.store).await.unwrap();
        assert_eq!(
            file.get(urls::DOWNLOAD_URL).unwrap().to_string(),
            format!("/download/files/{}", hash.to_hex())
        );
        assert_eq!(file.get(urls::PARENT).unwrap().to_string(), d.drive);
        assert_eq!(
            files::file_blob(&d.store, &subject).await.unwrap(),
            Some(bytes.to_vec())
        );
        assert!(d
            .node
            .outbox()
            .has_pending(&subject_of(&d.store, &subject).pure_id()));
    }

    // ---- Apps: setAppAgent, appAgent, appWrite ----

    use crate::{
        agents::Agent,
        sync::outbox::{raw as raw_outbox, Outbox},
    };

    /// An app (a folder in the device's drive), a key for it, and the right to
    /// write the app for that key's agent, as the app's creator gives it.
    struct AppFixture {
        subject: String,
        agent: Agent,
        secret: String,
    }

    async fn new_app(d: &Device, grant_write: bool) -> AppFixture {
        let subject = d
            .store
            .create_resource(urls::FOLDER, &d.drive, "An app", None)
            .await
            .unwrap();
        let agent = Agent::new(Some("The app")).unwrap();
        if grant_write {
            crate::invite_token::grant_rights(&agent.subject.to_string(), &subject, true, &d.store)
                .await
                .unwrap();
        }
        let secret = agent.build_secret().unwrap();
        AppFixture {
            subject,
            agent,
            secret,
        }
    }

    async fn give_key(h: &EmbedHost, d: &Device, app: &AppFixture) -> Json {
        ask(h, "setAppAgent", json!([d.drive, app.subject, app.secret])).await
    }

    async fn app_write_call(
        h: &EmbedHost,
        drive: &str,
        app: &str,
        request: Json,
    ) -> Result<String, String> {
        h.call("appWrite", &json!([drive, app, request]).to_string())
            .await
    }

    fn create_request(parent: &str, name: &str) -> Json {
        json!({
            "op": "create",
            "parent": parent,
            "isA": [urls::FOLDER],
            "propVals": { urls::NAME: name },
        })
    }

    #[tokio::test]
    async fn the_answers_about_an_app_key_never_hold_the_secret() {
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;

        let set = give_key(&h, &d, &app).await;
        let got = ask(&h, "appAgent", json!([d.drive, app.subject])).await;

        for answer in [&set, &got] {
            assert_eq!(answer["agent"], json!(app.agent.subject.to_string()));
            assert!(answer["createdAt"].is_i64(), "{answer}");
            let text = answer.to_string();
            assert!(!text.contains(&app.secret), "{text}");
            assert!(
                !text.contains(app.agent.private_key.as_deref().unwrap()),
                "{text}"
            );
        }

        // A secret that is not one is refused, and not repeated.
        let bad = "definitely-not-a-secret-7391";
        let err = h
            .call(
                "setAppAgent",
                &json!([d.drive, app.subject, bad]).to_string(),
            )
            .await
            .unwrap_err();
        assert!(!err.contains(bad), "{err}");
    }

    #[tokio::test]
    async fn sign_still_refuses_a_commit_by_an_app_agent() {
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;

        let commit = json!({
            urls::IS_A: [urls::COMMIT],
            urls::SIGNER: app.agent.subject.to_string(),
        });
        let refused = h
            .call("sign", &json!([commit.to_string()]).to_string())
            .await;

        assert!(refused.is_err(), "{refused:?}");
    }

    #[tokio::test]
    async fn an_app_write_lands_signed_by_the_app_agent_and_is_queued_under_it() {
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;
        let device_agent = d.store.get_default_agent().unwrap();

        let answer = ask(
            &h,
            "appWrite",
            json!([
                d.drive,
                app.subject,
                create_request(&app.subject, "Made by the app")
            ]),
        )
        .await;
        let subject = answer["subject"].as_str().unwrap().to_string();
        assert!(subject.starts_with("did:ad:") || subject.starts_with("atomic:"));

        let made = d
            .store
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        assert_eq!(made.get(urls::NAME).unwrap().to_string(), "Made by the app");
        assert_eq!(
            Subject::from(made.get(urls::PARENT).unwrap().to_string().as_str()).pure_id(),
            Subject::from(app.subject.as_str()).pure_id()
        );

        // Queued for the app agent, with a genesis it signed; not for the person.
        let app_outbox = Outbox::for_signer(d.store.clone(), app.agent.clone());
        assert!(app_outbox.has_pending(&Subject::from(subject.as_str()).pure_id()));
        let entry = &app_outbox.entries().unwrap()[0];
        let envelope: Json = serde_json::from_str(entry.envelope_json.as_deref().unwrap()).unwrap();
        let signer = envelope[urls::SIGNER].as_str().unwrap();
        assert_eq!(
            Subject::from(signer).pure_id(),
            app.agent.subject.pure_id(),
            "signed as the app"
        );
        assert_ne!(
            Subject::from(signer).pure_id(),
            device_agent.subject.pure_id()
        );
        assert!(
            raw_outbox::entries(&d.store, &device_agent.subject.to_string())
                .unwrap()
                .is_empty(),
            "not in the person's queue"
        );
    }

    #[tokio::test]
    async fn an_app_write_is_pushed() {
        let d = Device::new().await;
        let pushed = Arc::new(Counting::default());
        let h = EmbedHost::new(d.node.clone(), pushed.clone(), AgentProfiles::none());
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;

        ask(
            &h,
            "appWrite",
            json!([d.drive, app.subject, create_request(&app.subject, "Pushed")]),
        )
        .await;
        // The push runs in the background; give it a turn.
        for _ in 0..50 {
            if pushed.0.load(std::sync::atomic::Ordering::SeqCst) > 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        assert_eq!(pushed.0.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn an_app_write_where_the_app_agent_lacks_write_stores_nothing() {
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;
        // The person may write here (their drive), the app's agent may not.
        let elsewhere = d
            .store
            .create_resource(urls::FOLDER, &d.drive, "Not the app's", None)
            .await
            .unwrap();
        let before = d.store.all_resources(true).count();

        let refused = h
            .call(
                "appWrite",
                &json!([d.drive, app.subject, create_request(&elsewhere, "Sneaky")]).to_string(),
            )
            .await;

        assert!(refused.is_err(), "{refused:?}");
        assert_eq!(d.store.all_resources(true).count(), before);
        assert!(Outbox::for_signer(d.store.clone(), app.agent.clone())
            .entries()
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn an_apps_own_rights_and_place_are_the_persons() {
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;
        let person = d.store.get_default_agent().unwrap().subject.to_string();
        let write = |request: Json| app_write_call(&h, &d.drive, &app.subject, request);

        for (property, value) in [
            (urls::WRITE, json!([person])),
            (urls::READ, json!([person])),
            (urls::APPEND, json!([person])),
        ] {
            let save = json!({"op": "save", "subject": app.subject, "propVals": {property: value}});
            let err = write(save).await.unwrap_err();
            assert!(err.contains("only the person does"), "{err}");
        }
        let remove = json!({"op": "remove", "subject": app.subject, "properties": [urls::WRITE]});
        let err = write(remove).await.unwrap_err();
        assert!(err.contains("only the person does"), "{err}");
        write(json!({"op": "remove", "subject": app.subject, "properties": [urls::PARENT]}))
            .await
            .unwrap_err();
        write(json!({"op": "save", "subject": app.subject, "propVals": {urls::NAME: "Renamed"}}))
            .await
            .unwrap();

        let now = d
            .store
            .get_resource(&app.subject.as_str().into())
            .await
            .unwrap();
        assert_eq!(now.get(urls::NAME).unwrap().to_string(), "Renamed");
        assert!(now
            .get(urls::WRITE)
            .unwrap()
            .to_string()
            .contains(&app.agent.subject.to_string()));
        assert!(now.get(urls::READ).is_err());
    }

    #[tokio::test]
    async fn an_installation_on_this_device_does_not_change_what_it_may_do() {
        use crate::{app_rights::INSTALLATION_PROPERTIES, Value};
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;
        let mut resource = d
            .store
            .get_resource(&app.subject.as_str().into())
            .await
            .unwrap();
        let text = |s: &str| Value::String(s.into());
        for (property, value) in [
            (
                urls::IS_A,
                Value::ResourceArray(vec![urls::INSTALLATION.into()]),
            ),
            (urls::RELEASE_PROP, Value::AtomicUrl("atomic:one".into())),
            (urls::RELEASE_ID, text("blake3:one")),
            (urls::INSTALLATION_STATUS, text("active")),
            (urls::GRANTS, Value::Json(json!(["storage"]))),
        ] {
            resource.set_unsafe(property.into(), value).unwrap();
        }
        resource.save(&d.store).await.unwrap();
        let write = |request: Json| app_write_call(&h, &d.drive, &app.subject, request);
        let value = |property: &str| match property {
            urls::GRANTS | urls::CALL_SCOPE => json!(["other"]),
            urls::READ_SCOPE | urls::WRITE_SCOPE => json!([d.drive]),
            urls::IS_A => json!([urls::FOLDER]),
            urls::INSTALLATION_STATUS => json!("draft"),
            _ => json!("atomic:another"),
        };

        let mut let_through = Vec::new();
        for property in INSTALLATION_PROPERTIES.into_iter().chain([urls::IS_A]) {
            let set = write(json!({
                "op": "save", "subject": app.subject,
                "propVals": { property: value(property) },
            }))
            .await;
            let removed = write(json!({
                "op": "remove", "subject": app.subject, "properties": [property],
            }))
            .await;
            if set.is_ok() {
                let_through.push(format!("set {property}"));
            }
            if removed.is_ok() {
                let_through.push(format!("remove {property}"));
            }
        }
        if write(json!({"op": "destroy", "subject": app.subject}))
            .await
            .is_ok()
        {
            let_through.push("destroy".into());
        }
        assert!(let_through.is_empty(), "let through: {let_through:#?}");
    }

    /// A view may send back everything it read. What stayed the same is not
    /// written, so it does not undo what changes somewhere else meanwhile.
    #[tokio::test]
    async fn a_value_an_app_sends_back_is_not_written() {
        use crate::Value;
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;
        let subject: crate::Subject = app.subject.as_str().into();
        let mut resource = d.store.get_resource(&subject).await.unwrap();
        for (property, value) in [
            (urls::GRANTS, Value::Json(json!(["storage"]))),
            (urls::DESCRIPTION, Value::Markdown("[1]".into())),
        ] {
            resource.set_unsafe(property.into(), value).unwrap();
        }
        resource.save(&d.store).await.unwrap();
        let writers = d.store.get_resource(&subject).await.unwrap();
        let writers = json!(writers.get_subjects(urls::WRITE));
        let person = d.store.get_default_agent().unwrap().subject.to_string();

        let snapshot = d.store.get_loro_snapshot(&subject).unwrap();
        let elsewhere = crate::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
        elsewhere.use_fresh_peer().unwrap();
        let only = Value::ResourceArray(vec![person.as_str().into()]);
        let none = Value::Json(json!([]));
        elsewhere.set_property(urls::WRITE, &only).unwrap();
        elsewhere.set_property(urls::GRANTS, &none).unwrap();
        elsewhere.commit_with_message("elsewhere");

        let same = json!({
            urls::WRITE: writers, urls::GRANTS: ["storage"], urls::NAME: "An app",
            // This node knows its agent; it is not stored for being sent back.
            urls::PLUGIN_AGENT: app.agent.subject.to_string(),
        });
        let mut and_more = same.clone();
        and_more[urls::NAME] = json!("Renamed");
        // Another text, also where it is the same as JSON.
        and_more[urls::DESCRIPTION] = json!("[ 1 ]");
        for (values, changes) in [(same.clone(), 0), (and_more, 2), (same, 1)] {
            let request = json!({"op": "save", "subject": app.subject, "propVals": values});
            let written =
                super::super::app_write::app_write(&d.store, &d.drive, &app.subject, &request)
                    .await
                    .unwrap()
                    .commit;
            assert_eq!(
                written.changed_props.len(),
                changes,
                "{:?}",
                written.changed_props
            );
            assert_eq!(written.commit.signature.is_some(), changes > 0);
        }

        let update = elsewhere.export_snapshot();
        crate::sync::ws_apply::apply_state_update(&d.store, &app.subject, &update)
            .await
            .unwrap();
        let now = d.store.get_resource(&subject).await.unwrap();
        assert_eq!(now.get_subjects(urls::WRITE), [person]);
        assert_eq!(now.get(urls::GRANTS).unwrap().to_string(), "[]");
        assert_eq!(now.get(urls::DESCRIPTION).unwrap().to_string(), "[ 1 ]");
        assert!(now.get(urls::PLUGIN_AGENT).is_err());
    }

    /// The same rule as the server's `StoreApplyHost`: a table outside the
    /// app that a person granted the app's agent takes the app's data, never
    /// changes to its `write`, `read`, `append` or `parent`, and no rows moved into it.
    #[tokio::test]
    async fn an_app_granted_a_table_writes_data_there_but_not_its_rights() {
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;
        let table = d
            .store
            .create_resource(urls::FOLDER, &d.drive, "A table", None)
            .await
            .unwrap();
        crate::invite_token::grant_rights(&app.agent.subject.to_string(), &table, true, &d.store)
            .await
            .unwrap();
        let outsider = Agent::new(None).unwrap().subject.to_string();
        let write = |request: Json| app_write_call(&h, &d.drive, &app.subject, request);
        let subject = |answer: String| {
            serde_json::from_str::<Json>(&answer).unwrap()["subject"]
                .as_str()
                .unwrap()
                .to_string()
        };

        // Data goes through the grant, and a parent sent back unchanged is no move.
        write(json!({ "op": "save", "subject": table, "propVals": { urls::NAME: "Renamed" } }))
            .await
            .unwrap();
        let row = subject(
            write(json!({
                "op": "create",
                "parent": table,
                "isA": [urls::FOLDER],
                "propVals": { urls::NAME: "Row", urls::PARENT: table },
            }))
            .await
            .unwrap(),
        );
        // The app's own data stays its own to move and share.
        let own = subject(write(create_request(&app.subject, "Own")).await.unwrap());
        for right in [urls::READ, urls::APPEND] {
            write(json!({ "op": "save", "subject": own, "propVals": { right: [outsider] } }))
                .await
                .unwrap();
        }
        // Who may add rows is a person's to say. Sent back, it is no change.
        let mut stored = d.store.get_resource(&table.as_str().into()).await.unwrap();
        let person = json!([d.store.get_default_agent().unwrap().subject.to_string()]);
        stored
            .set_unsafe(
                urls::APPEND.into(),
                crate::Value::ResourceArray(vec![person[0].as_str().unwrap().into()]),
            )
            .unwrap();
        stored.save(&d.store).await.unwrap();
        write(json!({ "op": "save", "subject": table, "propVals": { urls::APPEND: person } }))
            .await
            .unwrap();

        for refused in [
            write(
                json!({ "op": "save", "subject": table, "propVals": { urls::WRITE: [outsider] } }),
            )
            .await,
            write(json!({ "op": "remove", "subject": table, "properties": [urls::READ] })).await,
            write(
                json!({ "op": "save", "subject": table, "propVals": { urls::APPEND: [outsider] } }),
            )
            .await,
            write(json!({ "op": "remove", "subject": table, "properties": [urls::APPEND] })).await,
            write(json!({
                "op": "create",
                "parent": table,
                "propVals": { urls::APPEND: [outsider] },
            }))
            .await,
            write(json!({
                "op": "create",
                "parent": table,
                "propVals": { urls::READ: [outsider] },
            }))
            .await,
            // Out of the table into the app, and from the app into the table.
            write(
                json!({ "op": "save", "subject": row, "propVals": { urls::PARENT: app.subject } }),
            )
            .await,
            write(json!({ "op": "save", "subject": own, "propVals": { urls::PARENT: table } }))
                .await,
        ] {
            let err = refused.unwrap_err();
            assert!(err.contains("outside its own data"), "{err}");
        }
        let now = d.store.get_resource(&table.as_str().into()).await.unwrap();
        for right in [urls::WRITE, urls::APPEND] {
            assert!(!now.get_subjects(right).contains(&outsider), "{right}");
        }
    }

    /// A grant on a table is for its rows: the app may not rename, retype or
    /// delete the table, nor touch a view of it other than its own tab.
    #[tokio::test]
    async fn an_app_granted_a_table_changes_its_rows_not_the_table_or_its_views() {
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;
        let kind = "https://atomicdata.dev/properties/view-kind";
        let view = "https://atomicdata.dev/classes/View";
        let make = |class: &'static str, parent: String, name, extra: Vec<_>| {
            let store = d.store.clone();
            async move {
                store
                    .create_resource(class, &parent, name, Some(extra))
                    .await
                    .unwrap()
            }
        };
        let row_class = crate::Value::AtomicUrl(urls::FOLDER.into());
        let table = make(
            urls::TABLE,
            d.drive.clone(),
            "A table",
            vec![(urls::CLASSTYPE_PROP, row_class)],
        )
        .await;
        let theirs = make(view, table.clone(), "Board", vec![]).await;
        let own_tab = make(
            view,
            table.clone(),
            "The app",
            vec![(kind, crate::Value::String(app.subject.clone()))],
        )
        .await;
        let row = make(urls::FOLDER, table.clone(), "Row", vec![]).await;
        crate::invite_token::grant_rights(&app.agent.subject.to_string(), &table, true, &d.store)
            .await
            .unwrap();
        let write = |request: Json| app_write_call(&h, &d.drive, &app.subject, request);
        let rename =
            |s: &str| json!({ "op": "save", "subject": s, "propVals": { urls::NAME: "Renamed" } });

        write(rename(&row)).await.unwrap();
        write(rename(&own_tab)).await.unwrap();
        for request in [
            rename(&table),
            json!({ "op": "remove", "subject": table, "properties": [urls::NAME] }),
            json!({ "op": "destroy", "subject": table }),
            rename(&theirs),
            json!({ "op": "destroy", "subject": theirs }),
        ] {
            let err = write(request).await.unwrap_err();
            assert!(err.contains("not the table itself"), "{err}");
        }
        write(json!({ "op": "destroy", "subject": row }))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn an_app_write_without_a_key_on_this_device_is_an_error() {
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;

        let refused = h
            .call(
                "appWrite",
                &json!([d.drive, app.subject, create_request(&app.subject, "No key")]).to_string(),
            )
            .await
            .unwrap_err();

        assert!(
            refused.contains("This app has no key on this device"),
            "{refused}"
        );
    }

    #[tokio::test]
    async fn an_app_can_save_remove_and_destroy_what_it_made() {
        let d = Device::new().await;
        let h = host(&d);
        let app = new_app(&d, true).await;
        give_key(&h, &d, &app).await;
        let write = |request: Json| app_write_call(&h, &d.drive, &app.subject, request);

        let created = write(json!({
            "op": "create",
            "parent": app.subject,
            "isA": [urls::FOLDER],
            "propVals": { urls::NAME: "First", urls::DESCRIPTION: "to be removed" },
        }))
        .await
        .unwrap();
        let subject = serde_json::from_str::<Json>(&created).unwrap()["subject"]
            .as_str()
            .unwrap()
            .to_string();

        let saved = write(json!({
            "op": "save",
            "subject": subject,
            "propVals": { urls::NAME: "Second" },
        }))
        .await
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Json>(&saved).unwrap(),
            json!({ "subject": subject })
        );
        let resource = d
            .store
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        assert_eq!(resource.get(urls::NAME).unwrap().to_string(), "Second");

        write(json!({
            "op": "remove",
            "subject": subject,
            "properties": [urls::DESCRIPTION],
        }))
        .await
        .unwrap();
        let resource = d
            .store
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        assert!(resource.get(urls::DESCRIPTION).is_err());
        assert_eq!(resource.get(urls::NAME).unwrap().to_string(), "Second");

        // An unknown op and a missing subject are refused.
        assert!(write(json!({ "op": "explode" })).await.is_err());
        assert!(write(json!({ "op": "save" })).await.is_err());

        write(json!({ "op": "destroy", "subject": subject }))
            .await
            .unwrap();
        assert!(d
            .store
            .get_resource(&subject.as_str().into())
            .await
            .is_err());
    }
}
