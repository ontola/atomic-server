//! Background runs: a view's own module, run on this node with nobody's tab
//! open.
//!
//! A package declares background work in `plugin.json` (`background`). Nothing
//! runs until a person turns it on for one resource (the *target*, an account
//! of a sync for instance) with a signed request; that stores a *grant* which
//! pins the person as the actor and the release they approved. From then on
//! this node calls the `run(ctx)` export of the package's `ui.js` in the
//! QuickJS runtime ([`super::js_runtime`]), in bounded slices, on the
//! interval the package declared.
//!
//! `ctx.store` is the store a frame gets (`@tomic/plugin`): the same names
//! and shapes, answered by the functions behind `/app-write` and
//! `/app-document-markdown`, so a run can do exactly what the view could do
//! for the actor, signed by the Installation's agent. Every call is checked
//! again: the actor's rights now, the Installation agent's rights and scopes
//! now, and that the grant is still there. Losing a right, revoking or
//! uninstalling stops the run at its next call.
//!
//! Requests to a service go to the integration proxy this server is
//! configured for (`--integration-proxy`) and nowhere else, signed here by
//! the Installation's agent and sent by the one client every plugin's
//! request leaves through ([`HostCore::fetch`]). The connection's key grant
//! is kept where no plugin's `net.fetch` can name it, and a background run
//! has no `net.fetch`; the module never sees the grant, nor a URL it could
//! choose. A request that is not a read needs the grant's
//! separate `writes`. What a read is, is not the package's to say: without
//! `writes` every request carries [`READ_ONLY_HEADER`] and the proxy refuses
//! what its catalog does not declare as a read. Such a request other than a
//! `GET` is only sent to a proxy that has said it does that.
//!
//! Without a grant a run plugin stays proposal-only, as before.

use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicU32, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use atomic_lib::{
    agents::ForAgent, db::plugin_secret::PluginSecret, db::plugin_secret::PluginSecretKey,
    db::trees::Tree, hierarchy::check_write, sync::protocol::error_code, urls, Db, Resource,
    Storelike, Value,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};

use super::{
    host_abi::{classify, code, error, HostError, JsAbi},
    host_core::{FetchRequest, HostCore, PluginHost, ResourceGrants, Runtime},
    js_runtime::{self, StoreHost},
    other_servers::{self, Servers},
    store_host::StoreApplyHost,
};
use crate::{appstate::AppState, handlers::app_write};

/// What one slice may take: the deadline handed to the module (`ctx.deadline`).
pub const SLICE_MS: i64 = 50_000;
/// A slice still going this long after it started is stopped. Whatever it
/// saved stays saved; the next slice goes on from there.
const HARD_STOP: Duration = Duration::from_secs(80);
/// The shortest interval, whatever a package declares.
pub const MIN_INTERVAL_SECONDS: u64 = 60;
const MAX_INTERVAL_SECONDS: u64 = 7 * 24 * 3600;
/// The pause before the next slice of a run that asked to continue.
const CONTINUE_PAUSE: Duration = Duration::from_secs(1);
const MAX_BACKOFF_MS: i64 = 6 * 3600 * 1000;
/// How long a view may claim a target for a run in its own frame.
const MAX_CLAIM_MS: i64 = 10 * 60 * 1000;
/// How often the loop looks for work.
const TICK: Duration = Duration::from_secs(10);
const KEY_PREFIX: &str = "background/v1/";
const PROXY_METHODS: [&str; 5] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
/// Sent on every request of a grant without `writes`. The proxy then refuses
/// anything its catalog does not classify as a read.
const READ_ONLY_HEADER: &str = "x-atomic-read-only";
/// What a proxy that honours [`READ_ONLY_HEADER`] lists under `features` in
/// its `/catalog/apps`. An older proxy ignores the header, so without this a
/// read-only grant sends nothing but `GET`.
const READ_ONLY_FEATURE: &str = "read-only-requests";
/// How long an answer about [`READ_ONLY_FEATURE`] is trusted: `(yes, no)`.
const READ_ONLY_CHECK_MS: (i64, i64) = (5 * 60 * 1000, 60 * 1000);
const PROXY_RESPONSE_HEADERS: [&str; 4] = ["link", "retry-after", "etag", "content-type"];
/// Files one slice may import, and their bytes together: each is a download
/// by this node. A slice that reaches either ends there and the next goes on.
const MAX_IMPORTS_PER_SLICE: u32 = 100;
const MAX_IMPORT_BYTES_PER_SLICE: u64 = 250_000_000;
/// Few enough to read before turning background work on.
const MAX_IMPORT_HOSTS: usize = 20;

// ---------------------------------------------------------------------------
// The declaration in plugin.json
// ---------------------------------------------------------------------------

/// `plugin.json`'s `background`. Read from the package, not carried in the
/// release manifest, so a node that does not know the field is not handed it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Declaration {
    /// How often to run. This node's minimum is [`MIN_INTERVAL_SECONDS`].
    pub interval_seconds: u64,
    /// Shown to the person who turns it on.
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy: Option<ProxyDeclaration>,
    /// The hosts a run imports files from (`files.example.com`). Shown to the
    /// person who turns it on: nobody can be asked during a run.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub import_hosts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProxyDeclaration {
    /// Why the package wants to write at the service. Absent: it only reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_reason: Option<String>,
}

impl Declaration {
    /// The declaration in a `plugin.json`, if it has one.
    pub fn from_plugin_json(bytes: &[u8]) -> Result<Option<Self>, String> {
        let value: Json = serde_json::from_slice(bytes)
            .map_err(|e| format!("Failed to parse plugin manifest: {e}"))?;
        match value.get("background") {
            None | Some(Json::Null) => Ok(None),
            Some(raw) => {
                let declaration: Self = serde_json::from_value(raw.clone())
                    .map_err(|e| format!("plugin.json background is not valid: {e}"))?;
                declaration.validate()?;
                Ok(Some(declaration))
            }
        }
    }

    fn validate(&self) -> Result<(), String> {
        let text = |value: &str, what: &str| {
            if value.trim().is_empty() || value.len() > 300 {
                Err(format!(
                    "plugin.json background needs {what} of at most 300 characters"
                ))
            } else {
                Ok(())
            }
        };
        if self.interval_seconds == 0 || self.interval_seconds > MAX_INTERVAL_SECONDS {
            return Err(format!(
                "plugin.json background.intervalSeconds must be between 1 and {MAX_INTERVAL_SECONDS}"
            ));
        }
        text(&self.reason, "a reason")?;
        if let Some(proxy) = &self.proxy {
            if let Some(reason) = &proxy.write_reason {
                text(reason, "a proxy.writeReason")?;
            }
        }
        if self.import_hosts.len() > MAX_IMPORT_HOSTS
            || !self.import_hosts.iter().all(|host| is_public_host(host))
        {
            return Err(format!(
                "plugin.json background.importHosts lists at most {MAX_IMPORT_HOSTS} public host names, such as files.example.com"
            ));
        }
        Ok(())
    }

    /// The interval this node runs it at.
    pub fn interval_seconds(&self) -> u64 {
        self.interval_seconds.max(MIN_INTERVAL_SECONDS)
    }
}

/// Whether `host` is a host name as a file URL spells it, and nothing more.
fn is_public_host(host: &str) -> bool {
    url::Url::parse(&format!("https://{host}/")).is_ok_and(|url| {
        url.host_str() == Some(host)
            && atomic_lib::client::helpers::check_public_file_url(&url).is_ok()
    })
}

/// The release an Installation pins and what it declares, when it declares
/// background work.
pub async fn declared(
    db: &Db,
    installation: &Resource,
) -> Result<Option<(String, Declaration)>, String> {
    let Ok(Value::String(release)) = installation.get(urls::RELEASE_ID) else {
        return Ok(None);
    };
    let Some(bytes) = super::release::package_file(db, release, "plugin.json")
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    Ok(Declaration::from_plugin_json(&bytes)?.map(|declaration| (release.clone(), declaration)))
}

// ---------------------------------------------------------------------------
// The record: a grant and the status of its runs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Key {
    pub drive: String,
    /// The Installation.
    pub app: String,
    /// The resource background work was turned on for.
    pub target: String,
}

impl Key {
    pub fn new(drive: &str, app: &str, target: &str) -> Self {
        Self {
            drive: drive.into(),
            app: app.into(),
            target: target.into(),
        }
    }

    fn encode(&self) -> Vec<u8> {
        format!("{KEY_PREFIX}{}", json!([self.drive, self.app, self.target])).into_bytes()
    }

    fn decode(raw: &[u8]) -> Option<Self> {
        let text = std::str::from_utf8(raw).ok()?.strip_prefix(KEY_PREFIX)?;
        let [drive, app, target]: [String; 3] = serde_json::from_str(text).ok()?;
        Some(Self { drive, app, target })
    }

    fn lock_name(&self) -> String {
        String::from_utf8_lossy(&self.encode()).into_owned()
    }

    /// Where a connection's key grant is kept. Not among the Installation's
    /// own secrets: those a plugin can name in a `net.fetch` header
    /// (`secret:<name>`), and their origins are where it may fetch.
    pub(crate) fn secret(&self, connection: &str) -> PluginSecretKey {
        let hash = blake3::hash(json!([self.target, connection]).to_string().as_bytes());
        PluginSecretKey::new(
            &self.drive,
            &format!("{KEY_PREFIX}{}", self.app),
            &format!("background-{}", &hash.to_hex()[..40]),
        )
    }
}

/// A person's consent, and what it covers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    /// The agent who turned it on. Every effect is checked against this
    /// agent's rights at the time of the effect.
    pub actor: String,
    pub granted_at: i64,
    /// The release that was installed when the person agreed. A run of any
    /// other release waits for them to agree again.
    pub release: String,
    pub interval_seconds: u64,
    /// Access to the integration proxy. Kept apart from the store: a grant
    /// without it syncs nothing from outside, and `writes` is its own consent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy: Option<ProxyGrant>,
    /// The hosts a run may import files from. None in a grant from before
    /// this was asked.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub import_hosts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyGrant {
    pub origin: String,
    pub connections: Vec<ProxyConnection>,
    /// Whether a run may change data at the service.
    #[serde(default)]
    pub writes: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConnection {
    pub connection_id: String,
    pub platform: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    pub last_started_at: Option<i64>,
    /// When a run last reached its end without an error.
    pub last_succeeded_at: Option<i64>,
    pub last_error: Option<String>,
    pub next_run_at: Option<i64>,
    /// Failed runs in a row; each doubles the wait.
    pub failures: u32,
    /// A slice is running since then (on the node that holds the lease).
    pub running_since: Option<i64>,
    /// The run asked to continue: its next slice is due.
    pub continuing: bool,
    /// What "run now" was asked with, handed to the next slice as `ctx.request`.
    pub request: Option<Json>,
    /// A view runs the work in its own frame until then; no slice starts.
    pub foreground_until: Option<i64>,
    /// The view that holds that claim.
    pub foreground_owner: Option<String>,
    /// Why runs wait for the person (a new release, a lost right).
    pub paused: Option<String>,
    /// What the module last returned as `status`.
    pub result: Option<Json>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Record {
    pub grant: Option<Grant>,
    pub status: Status,
}

pub(crate) fn load(db: &Db, key: &Key) -> Result<Record, String> {
    match db
        .kv
        .get(Tree::PluginMeta, &key.encode())
        .map_err(|e| e.to_string())?
    {
        Some(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        None => Ok(Record::default()),
    }
}

pub(crate) fn save(db: &Db, key: &Key, record: &Record) -> Result<(), String> {
    if *record == Record::default() {
        return db
            .kv
            .remove(Tree::PluginMeta, &key.encode())
            .map(|_| ())
            .map_err(|e| e.to_string());
    }
    db.kv
        .insert(
            Tree::PluginMeta,
            &key.encode(),
            &serde_json::to_vec(record).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
    // A grant or a "running" claim that a crash forgot would be worse than
    // the cost of the flush.
    db.flush().map_err(|e| e.to_string())
}

fn all(db: &Db) -> Vec<(Key, Record)> {
    db.kv
        .iter_tree(Tree::PluginMeta)
        .filter_map(|entry| {
            let (key, value) = entry.ok()?;
            Some((Key::decode(&key)?, serde_json::from_slice(&value).ok()?))
        })
        .collect()
}

/// How many jobs are turned on.
pub(crate) fn granted(db: &Db) -> usize {
    all(db).iter().filter(|(_, r)| r.grant.is_some()).count()
}

/// What a view may know.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    /// Whether this package declares background work at all.
    pub declared: Option<Declaration>,
    pub enabled: bool,
    /// Who turned it on.
    pub actor: Option<String>,
    pub interval_seconds: Option<u64>,
    /// Whether runs may change data at the service.
    pub external_writes: bool,
    pub running: bool,
    /// A run is due and waits for its turn.
    pub queued: bool,
    /// A view runs the work in its frame right now.
    pub foreground: bool,
    pub last_started_at: Option<i64>,
    pub last_succeeded_at: Option<i64>,
    pub last_error: Option<String>,
    pub next_run_at: Option<i64>,
    pub paused: Option<String>,
    pub result: Option<Json>,
    /// The integration proxy this node sends background requests to.
    pub proxy_origin: Option<String>,
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

/// What this process is running. Held in [`AppState`].
pub struct Runner {
    /// Whether the proxy at an origin holds read-only requests to reads, and
    /// when it was asked.
    read_only: Mutex<Option<(String, bool, i64)>>,
    active: Mutex<HashSet<String>>,
    slots: Arc<tokio::sync::Semaphore>,
    wake: tokio::sync::Notify,
}

impl Runner {
    /// `slices` run at once on this node, over all Installations
    /// (`--background-slices`). The rest wait their turn, first come first
    /// served, also between two slices of one long job, so one large sync
    /// cannot keep the others out.
    pub fn new(slices: usize) -> Self {
        Self {
            read_only: Mutex::default(),
            active: Mutex::default(),
            slots: Arc::new(tokio::sync::Semaphore::new(slices.max(1))),
            wake: tokio::sync::Notify::new(),
        }
    }

    fn is_active(&self, key: &Key) -> bool {
        self.active.lock().unwrap().contains(&key.lock_name())
    }
}

fn now() -> i64 {
    atomic_lib::utils::now()
}

fn agent(subject: &str) -> ForAgent {
    ForAgent::AgentSubject(atomic_lib::Subject::from_raw(subject, None))
}

fn proxy_origin(appstate: &AppState) -> Option<String> {
    let origin = appstate.config.opts.integration_proxy.trim();
    (!origin.is_empty()).then(|| origin.trim_end_matches('/').to_string())
}

/// The state of `key`, for someone who may read the target.
pub async fn state(appstate: &AppState, key: &Key) -> Result<State, String> {
    let db = &appstate.store;
    let installation = db
        .get_resource(&key.app.as_str().into())
        .await
        .map_err(|e| e.to_string())?;
    let declared = declared(db, &installation).await?.map(|(_, d)| d);
    let record = load(db, key)?;
    let at = now();
    let status = &record.status;
    let running = status.running_since.is_some() && appstate.background.is_active(key);
    // Between two slices of one run, also while it waits for its budget.
    let due = record.grant.is_some()
        && status.paused.is_none()
        && (status.continuing || status.next_run_at.is_some_and(|next| next <= at));
    Ok(State {
        declared,
        enabled: record.grant.is_some(),
        actor: record.grant.as_ref().map(|g| g.actor.clone()),
        interval_seconds: record.grant.as_ref().map(|g| g.interval_seconds),
        external_writes: record
            .grant
            .as_ref()
            .and_then(|g| g.proxy.as_ref())
            .is_some_and(|p| p.writes),
        running,
        queued: due && !running,
        foreground: status.foreground_until.is_some_and(|until| until > at),
        last_started_at: status.last_started_at,
        last_succeeded_at: status.last_succeeded_at,
        last_error: status.last_error.clone(),
        next_run_at: record.grant.as_ref().and(status.next_run_at),
        paused: status.paused.clone(),
        result: status.result.clone(),
        proxy_origin: proxy_origin(appstate),
    })
}

/// The proxy access a person hands over when turning background work on.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnableProxy {
    pub origin: String,
    pub connections: Vec<EnableConnection>,
    #[serde(default)]
    pub writes: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnableConnection {
    pub connection_id: String,
    pub platform: String,
    /// A key grant (`s1.…`) naming the Installation's agent: the connection
    /// key sealed to the proxy. This node can pass it on, not read it.
    pub connection_key: String,
}

impl std::fmt::Debug for EnableConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EnableConnection")
            .field("connection_id", &self.connection_id)
            .field("platform", &self.platform)
            .finish_non_exhaustive()
    }
}

fn is_platform(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn is_connection_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Whether `actor` may still have this run: write on the Installation and on
/// the target, checked now.
async fn actor_may(db: &Db, key: &Key, actor: &ForAgent) -> Result<(), String> {
    for subject in [&key.app, &key.target] {
        let resource = db
            .get_resource(&subject.as_str().into())
            .await
            .map_err(|e| e.to_string())?;
        check_write(db, &resource, actor)
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Turns background work on for `key`, as `actor`, who signed the request.
/// The caller has authenticated them; their rights are checked here.
/// `import_hosts` are the declared hosts that the person was shown.
pub async fn enable(
    appstate: &AppState,
    key: &Key,
    actor: &ForAgent,
    proxy: Option<EnableProxy>,
    import_hosts: Vec<String>,
) -> Result<State, String> {
    let db = &appstate.store;
    let ForAgent::AgentSubject(subject) = actor else {
        return Err("Sign in to turn background work on".into());
    };
    actor_may(db, key, actor).await?;
    // The Installation must be this drive's, active, and have its own key.
    let signing = super::installation::resolve(db, &key.drive, &key.app)
        .await?
        .signing_as;
    if signing.as_ref().is_none_or(|k| k.app != key.app) {
        return Err("This plugin has no key of its own on this node, so it cannot run here".into());
    }
    let target = db
        .get_resource(&key.target.as_str().into())
        .await
        .map_err(|e| e.to_string())?;
    if !atomic_lib::app_rights::within(db, &target, Some(std::slice::from_ref(&key.drive))).await {
        return Err("That resource is not in this drive".into());
    }
    let installation = db
        .get_resource(&key.app.as_str().into())
        .await
        .map_err(|e| e.to_string())?;
    let (release, declaration) = declared(db, &installation)
        .await?
        .ok_or("This plugin does not declare background work")?;
    if let Some(host) = import_hosts
        .iter()
        .find(|host| !declaration.import_hosts.contains(host))
    {
        return Err(format!(
            "This plugin does not declare that it imports files from {host}"
        ));
    }
    // Before a person is asked to wait for it: can this node run it at all?
    js_runtime::embedded_runtime().map_err(|e| e.to_string())?;

    let proxy = match proxy {
        None => None,
        Some(asked) => {
            let declared = declaration
                .proxy
                .as_ref()
                .ok_or("This plugin does not declare that it uses the integration proxy")?;
            let configured = proxy_origin(appstate)
                .ok_or("This server has no integration proxy configured (--integration-proxy)")?;
            if asked.origin.trim_end_matches('/') != configured {
                return Err(format!(
                    "This server sends background requests to {configured} only; the app uses {}. Set --integration-proxy on the server, or use that proxy.",
                    asked.origin
                ));
            }
            if asked.writes && declared.write_reason.is_none() {
                return Err("This plugin does not declare that it writes to the service".into());
            }
            if asked.connections.is_empty() || asked.connections.len() > 8 {
                return Err("Name one to eight connections".into());
            }
            let mut connections = Vec::new();
            for connection in &asked.connections {
                if !is_platform(&connection.platform)
                    || !is_connection_id(&connection.connection_id)
                    || !connection.connection_key.starts_with("s1.")
                    || connection.connection_key.len() > 4096
                {
                    return Err(
                        "A connection needs a platform, an id and a key grant (s1.…)".into(),
                    );
                }
                db.set_plugin_secret(
                    &key.secret(&connection.connection_id),
                    &PluginSecret::new(
                        connection.connection_key.clone(),
                        vec![configured.clone()],
                        now(),
                    ),
                )
                .map_err(|e| e.to_string())?;
                connections.push(ProxyConnection {
                    connection_id: connection.connection_id.clone(),
                    platform: connection.platform.clone(),
                });
            }
            Some(ProxyGrant {
                origin: configured,
                connections,
                writes: asked.writes,
            })
        }
    };

    let _guard = db.lock_plugin(&key.lock_name()).await;
    let mut record = load(db, key)?;
    let at = now();
    if let Some(old) = record.grant.as_ref().and_then(|g| g.proxy.as_ref()) {
        forget_secrets(db, key, old, proxy.as_ref());
    }
    record.grant = Some(Grant {
        actor: subject.to_string(),
        granted_at: at,
        release,
        interval_seconds: declaration.interval_seconds(),
        proxy,
        import_hosts,
    });
    record.status.paused = None;
    record.status.failures = 0;
    record.status.last_error = None;
    record.status.continuing = false;
    record.status.next_run_at = Some(at);
    save(db, key, &record)?;
    drop(_guard);
    appstate.background.wake.notify_one();
    state(appstate, key).await
}

fn forget_secrets(db: &Db, key: &Key, old: &ProxyGrant, kept: Option<&ProxyGrant>) {
    for connection in &old.connections {
        if kept.is_some_and(|k| k.connections.contains(connection)) {
            continue;
        }
        let _ = db.delete_plugin_secret(&key.secret(&connection.connection_id));
    }
}

/// Turns it off: the grant and the key grants go, the history stays.
pub async fn disable(appstate: &AppState, key: &Key) -> Result<(), String> {
    let db = &appstate.store;
    let _guard = db.lock_plugin(&key.lock_name()).await;
    let mut record = load(db, key)?;
    if let Some(proxy) = record.grant.as_ref().and_then(|g| g.proxy.as_ref()) {
        forget_secrets(db, key, proxy, None);
    }
    record.grant = None;
    record.status.next_run_at = None;
    record.status.continuing = false;
    record.status.request = None;
    record.status.paused = None;
    save(db, key, &record)
}

/// "Run now": the next slice is due at once. Anyone who may write the
/// Installation and the target may ask for that. A `request` steers a run
/// that works with the rights of the person who turned it on, so it is taken
/// from that person only.
pub async fn start(
    appstate: &AppState,
    key: &Key,
    asked_by: &ForAgent,
    request: Option<Json>,
) -> Result<(), String> {
    let db = &appstate.store;
    {
        let _guard = db.lock_plugin(&key.lock_name()).await;
        let mut record = load(db, key)?;
        let Some(grant) = &record.grant else {
            return Err("Background work is not turned on here".into());
        };
        if request.is_some() && asked_by.to_string() != grant.actor {
            return Err(
                "Only the person who turned background work on can say what a run should do; start it without a request".into(),
            );
        }
        if let Some(why) = &record.status.paused {
            return Err(why.clone());
        }
        if request.as_ref().is_some_and(|r| r.to_string().len() > 4096) {
            return Err("That request is too large".into());
        }
        record.status.next_run_at = Some(now());
        record.status.request = request;
        save(db, key, &record)?;
    }
    appstate.background.wake.notify_one();
    Ok(())
}

/// Stops a run from continuing after its current slice; the next run is at
/// the usual interval.
pub async fn cancel(appstate: &AppState, key: &Key) -> Result<(), String> {
    let db = &appstate.store;
    let _guard = db.lock_plugin(&key.lock_name()).await;
    let mut record = load(db, key)?;
    let Some(grant) = &record.grant else {
        return Ok(());
    };
    record.status.continuing = false;
    record.status.request = None;
    record.status.next_run_at = Some(now() + grant.interval_seconds as i64 * 1000);
    save(db, key, &record)
}

/// A view is about to run the same work in its frame. Granted unless a slice
/// is running right now or another view (`owner`) holds a claim; while the
/// claim lasts no slice starts. The holder renews it by asking again. The two
/// checks (here and in [`claim_slice`]) are made under one lock, so a view
/// and this node never both believe the target is theirs.
pub async fn claim(
    appstate: &AppState,
    key: &Key,
    owner: &str,
    ttl_ms: i64,
) -> Result<bool, String> {
    let db = &appstate.store;
    let _guard = db.lock_plugin(&key.lock_name()).await;
    let mut record = load(db, key)?;
    if record.status.running_since.is_some() && appstate.background.is_active(key) {
        return Ok(false);
    }
    if record
        .status
        .foreground_until
        .is_some_and(|until| until > now())
        && record.status.foreground_owner.as_deref() != Some(owner)
    {
        return Ok(false);
    }
    record.status.foreground_until = Some(now() + ttl_ms.clamp(1_000, MAX_CLAIM_MS));
    record.status.foreground_owner = Some(owner.to_string());
    save(db, key, &record)?;
    Ok(true)
}

/// Ends the claim of `owner`; a claim of another view stays.
pub async fn release(appstate: &AppState, key: &Key, owner: &str) -> Result<(), String> {
    let db = &appstate.store;
    {
        let _guard = db.lock_plugin(&key.lock_name()).await;
        let mut record = load(db, key)?;
        if record.status.foreground_owner.as_deref() != Some(owner) {
            return Ok(());
        }
        record.status.foreground_until = None;
        record.status.foreground_owner = None;
        save(db, key, &record)?;
    }
    appstate.background.wake.notify_one();
    Ok(())
}

/// What a slice needs once it has been claimed.
struct Claimed {
    grant: Grant,
    source: String,
    request: Option<Json>,
    started: i64,
}

enum Claim {
    /// Nothing to do now.
    Wait,
    Run(Box<Claimed>),
}

/// Decides, under the record's lock, whether a slice starts now, and marks
/// it running. Everything that can stop background work is checked here,
/// before any of the module's code runs.
async fn claim_slice(appstate: &AppState, key: &Key) -> Result<Claim, String> {
    let db = &appstate.store;
    let _guard = db.lock_plugin(&key.lock_name()).await;
    let mut record = load(db, key)?;
    let at = now();
    let Some(grant) = record.grant.clone() else {
        return Ok(Claim::Wait);
    };
    if record.status.paused.is_some()
        || record.status.next_run_at.is_none_or(|next| next > at)
        || record
            .status
            .foreground_until
            .is_some_and(|until| until > at)
    {
        return Ok(Claim::Wait);
    }

    // Uninstalled: the record goes with the Installation.
    let Ok(installation) = db.get_resource(&key.app.as_str().into()).await else {
        if let Some(proxy) = &grant.proxy {
            forget_secrets(db, key, proxy, None);
        }
        save(db, key, &Record::default())?;
        return Ok(Claim::Wait);
    };

    let actor = agent(&grant.actor);
    let pause = |record: &mut Record, why: String| {
        record.status.paused = Some(why);
        record.status.continuing = false;
    };
    let checked: Result<String, String> = async {
        // Paused, revoked, or another drive's: `resolve` says which.
        let signing = super::installation::resolve(db, &key.drive, &key.app)
            .await?
            .signing_as;
        if signing.as_ref().is_none_or(|k| k.app != key.app) {
            return Err("this plugin has no key of its own on this node".into());
        }
        actor_may(db, key, &actor).await.map_err(|e| {
            format!("the person who turned this on may no longer write here: {e}")
        })?;
        let Some((release, _)) = declared(db, &installation).await? else {
            return Err("the installed version no longer declares background work".into());
        };
        if release != grant.release {
            return Err(
                "a new version of this plugin was installed; turn background work on again to approve it"
                    .into(),
            );
        }
        let source = super::release::package_file(db, &release, "ui.js")
            .await
            .map_err(|e| e.to_string())?
            .ok_or("the package has no ui.js")?;
        String::from_utf8(source).map_err(|_| "ui.js is not UTF-8".to_string())
    }
    .await;
    let source = match checked {
        Ok(source) => source,
        Err(why) => {
            pause(&mut record, format!("Background work is waiting: {why}."));
            save(db, key, &record)?;
            return Ok(Claim::Wait);
        }
    };

    let request = record.status.request.take();
    record.status.running_since = Some(at);
    record.status.last_started_at = Some(at);
    save(db, key, &record)?;
    Ok(Claim::Run(Box::new(Claimed {
        grant,
        source,
        request,
        started: at,
    })))
}

/// How long to wait after `failures` failed runs in a row.
fn backoff_ms(interval_seconds: u64, failures: u32) -> i64 {
    let base = interval_seconds as i64 * 1000;
    base.saturating_mul(1_i64 << failures.saturating_sub(1).min(16))
        .clamp(base, MAX_BACKOFF_MS.max(base))
}

/// Runs one slice of `key` if one is due. `Ok(true)` when the run asked to
/// continue.
pub async fn run_slice(appstate: &AppState, key: &Key) -> Result<bool, String> {
    let claimed = match claim_slice(appstate, key).await? {
        Claim::Wait => return Ok(false),
        Claim::Run(claimed) => claimed,
    };
    let db = &appstate.store;
    let outcome = execute(appstate, key, &claimed).await;

    let _guard = db.lock_plugin(&key.lock_name()).await;
    let mut record = load(db, key)?;
    let at = now();
    record.status.running_since = None;
    // Turned off, or turned on anew, while the slice ran: its outcome is the
    // old grant's and schedules nothing.
    let Some(grant) = record
        .grant
        .clone()
        .filter(|g| g.granted_at == claimed.grant.granted_at)
    else {
        save(db, key, &record)?;
        return Ok(false);
    };
    let interval = grant.interval_seconds as i64 * 1000;
    // A "run now" or a cancel that arrived while the slice ran moved the next
    // run; it wins over what this slice would schedule.
    let moved = record
        .status
        .next_run_at
        .is_some_and(|next| next > claimed.started);
    let mut again = false;
    match outcome {
        Ok(verdict) => {
            again = verdict["continue"] == json!(true);
            record.status.failures = 0;
            record.status.last_error = None;
            if let Some(result) = verdict.get("status") {
                if result.to_string().len() <= 16 * 1024 {
                    record.status.result = Some(result.clone());
                }
            }
            if !again {
                record.status.last_succeeded_at = Some(at);
            }
            // A spent budget says when there is some again.
            let wait = verdict["wait"].as_i64().unwrap_or(0);
            if moved {
                again = record.status.next_run_at.is_some_and(|next| next <= at);
            } else {
                record.status.next_run_at = Some(if again { at + wait } else { at + interval });
            }
            record.status.continuing = again;
        }
        Err(e) => {
            tracing::warn!(app = %key.app, target = %key.target, "background run failed: {e}");
            record.status.failures = record.status.failures.saturating_add(1);
            record.status.last_error = Some(e.chars().take(2000).collect());
            record.status.continuing = false;
            if !moved {
                record.status.next_run_at =
                    Some(at + backoff_ms(grant.interval_seconds, record.status.failures));
            }
        }
    }
    save(db, key, &record)?;
    Ok(again)
}

/// What a slice may still write and import, shared with the host that runs
/// it so the outcome can tell a spent budget from a failure.
#[derive(Default)]
struct Budget {
    imports: AtomicU32,
    import_bytes: AtomicU64,
    /// Set once the budget is spent: how long until the next slice, in ms.
    spent: AtomicU64,
}

/// One slice. `Err` is a failed run; a slice that only ran out of budget
/// answers `{ continue: true, wait: <ms> }` whatever the module made of it.
async fn execute(appstate: &AppState, key: &Key, claimed: &Claimed) -> Result<Json, String> {
    let budget = Arc::new(Budget::default());
    let outcome = execute_with(appstate, key, claimed, &budget).await;
    match budget.spent.load(Ordering::Relaxed) {
        0 => outcome,
        wait => {
            let mut verdict = outcome.unwrap_or_else(|_| json!({}));
            verdict["continue"] = json!(true);
            verdict["wait"] = json!(wait);
            Ok(verdict)
        }
    }
}

async fn execute_with(
    appstate: &AppState,
    key: &Key,
    claimed: &Claimed,
    budget: &Arc<Budget>,
) -> Result<Json, String> {
    let runtime = js_runtime::embedded_runtime().map_err(|e| e.to_string())?;
    let mut appstate = appstate.clone();
    // Nobody is present, so the run reads what is here.
    appstate.store = appstate.store.fetching_only_vocabulary();
    let db = Arc::new(appstate.store.clone());
    let host = BackgroundHost {
        appstate: appstate.clone(),
        key: key.clone(),
        grant: claimed.grant.clone(),
        origin: appstate.config.get_origin(),
        stop_at: std::time::Instant::now() + HARD_STOP,
        budget: budget.clone(),
        inner: JsAbi::new(
            StoreHost {
                db,
                plugin: key.app.clone(),
                drive: key.drive.clone(),
                for_agent: agent(&claimed.grant.actor),
                manifest: None,
                contacts: None,
            },
            appstate.host_abi.clone(),
        ),
    };
    let input = json!({
        "trigger": { "kind": "background", "at": claimed.started, "subject": key.target },
        "clock": "real",
        "deadline": claimed.started + SLICE_MS,
        "target": key.target,
        "app": key.app,
        "drive": key.drive,
        "actor": claimed.grant.actor,
        "request": claimed.request,
    })
    .to_string();
    let raw = runtime
        .run_within(&claimed.source, &input, host, HARD_STOP)
        .await
        .map_err(|e| e.to_string())??;
    let verdict: Json =
        serde_json::from_str(&raw).map_err(|e| format!("run() returned no JSON: {e}"))?;
    if let Some(message) = verdict.get("error").and_then(Json::as_str) {
        return Err(message.to_string());
    }
    Ok(verdict)
}

/// Everything due, each as its own task. A job keeps its place in the set of
/// active jobs across its slices, and waits for a free slot before each one.
pub fn tick(appstate: &AppState) -> usize {
    let at = now();
    let mut started = 0;
    for (key, record) in all(&appstate.store) {
        let name = key.lock_name();
        let runner = &appstate.background;
        if runner.active.lock().unwrap().contains(&name) {
            continue;
        }
        if record.grant.is_none()
            || record.status.paused.is_some()
            || record.status.next_run_at.is_none_or(|next| next > at)
        {
            continue;
        }
        runner.active.lock().unwrap().insert(name.clone());
        started += 1;
        let appstate = appstate.clone();
        actix_web::rt::spawn(async move {
            loop {
                // Left due for the node that holds the lease.
                if !appstate
                    .leases
                    .holds(&appstate.store, &key.drive, &key.app)
                    .await
                {
                    break;
                }
                let Ok(permit) = appstate.background.slots.clone().acquire_owned().await else {
                    break;
                };
                // Before the slice is claimed and marked as running.
                let Some(place) = super::run_places::take(&key.drive).await else {
                    // Stays due for the next tick.
                    break;
                };
                let again = run_slice(&appstate, &key).await;
                drop(place);
                drop(permit);
                match again {
                    Ok(true) => {
                        // Until the next slice is due: at once, or when a
                        // spent budget has some again.
                        let due = load(&appstate.store, &key)
                            .ok()
                            .and_then(|record| record.status.next_run_at)
                            .map_or(0, |next| (next - now()).max(0) as u64);
                        actix_web::rt::time::sleep(CONTINUE_PAUSE.max(Duration::from_millis(due)))
                            .await
                    }
                    Ok(false) => break,
                    Err(e) => {
                        tracing::warn!(app = %key.app, "background run could not be recorded: {e}");
                        break;
                    }
                }
            }
            appstate.background.active.lock().unwrap().remove(&name);
        });
    }
    started
}

/// A slice that was running when the process stopped left its mark. Nothing
/// runs in a process that has just started, so every mark is stale.
fn clear_interrupted(db: &Db) {
    for (key, mut record) in all(db) {
        if record.status.running_since.take().is_some() {
            if let Err(e) = save(db, &key, &record) {
                tracing::warn!("could not clear an interrupted background run: {e}");
            }
        }
    }
}

/// Starts the loop. Sleeps on a server where nobody turned anything on.
pub fn spawn(appstate: AppState) {
    clear_interrupted(&appstate.store);
    actix_web::rt::spawn(async move {
        loop {
            tokio::select! {
                _ = actix_web::rt::time::sleep(TICK) => {}
                _ = appstate.background.wake.notified() => {}
            }
            tick(&appstate);
        }
    });
}

// ---------------------------------------------------------------------------
// The host of a background run
// ---------------------------------------------------------------------------

struct BackgroundHost {
    appstate: AppState,
    key: Key,
    grant: Grant,
    /// This server's origin: how subjects and download URLs are written out.
    origin: String,
    stop_at: std::time::Instant,
    budget: Arc<Budget>,
    /// The host ABI every run plugin has (`store.get`, `calls.*`, ...).
    inner: JsAbi,
}

fn invalid(message: impl Into<String>) -> HostError {
    error(code::INVALID_ARGUMENT, message)
}

fn text(args: &Json, name: &str) -> Result<String, HostError> {
    args.get(name)
        .and_then(Json::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| invalid(format!("{name} is required")))
}

fn optional(args: &Json, name: &str) -> Option<String> {
    args.get(name).and_then(Json::as_str).map(str::to_string)
}

impl BackgroundHost {
    fn db(&self) -> &Db {
        &self.appstate.store
    }

    fn actor(&self) -> ForAgent {
        agent(&self.grant.actor)
    }

    /// The grant this run started under must still stand.
    fn still_granted(&self) -> Result<(), HostError> {
        let record = load(self.db(), &self.key).map_err(classify)?;
        if record
            .grant
            .is_some_and(|g| g.granted_at == self.grant.granted_at)
        {
            Ok(())
        } else {
            Err(error(
                code::FORBIDDEN,
                "background work was turned off for this resource",
            ))
        }
    }

    /// Reads as the actor and as the Installation's agent, within its scopes.
    async fn core(&self) -> Result<HostCore, HostError> {
        HostCore::for_run(
            Arc::new(self.db().clone()),
            &self.key.drive,
            &self.key.app,
            self.actor(),
            None,
        )
        .await
        .map_err(classify)
    }

    fn resource_json(&self, resource: &Resource) -> Result<Json, HostError> {
        let text = resource
            .to_json_ad(Some(&self.origin))
            .map_err(|e| classify(e.to_string()))?;
        let mut props: serde_json::Map<String, Json> =
            serde_json::from_str(&text).map_err(|e| classify(e.to_string()))?;
        let subject = match props.remove("@id") {
            Some(Json::String(subject)) => subject,
            _ => resource.get_subject().resolve(&self.origin),
        };
        let title = props
            .get(urls::NAME)
            .and_then(Json::as_str)
            .unwrap_or(&subject)
            .to_string();
        Ok(json!({ "subject": subject, "title": title, "props": props }))
    }

    async fn read(&self, subject: &str) -> Result<Json, HostError> {
        let resource = self
            .core()
            .await?
            .get_resource(subject)
            .await
            .map_err(classify)?;
        self.resource_json(&resource)
    }

    /// A budget is spent: the call is refused and the next slice starts in
    /// `wait_ms`. Not a failure of the run. Each budget refuses on its own,
    /// so a slice that imported its share can still save how far it got.
    fn spent(&self, wait_ms: u64, why: &str) -> HostError {
        // The first refusal says how long; later ones repeat it.
        let _ = self.budget.spent.compare_exchange(
            0,
            wait_ms.max(1),
            Ordering::Relaxed,
            Ordering::Relaxed,
        );
        error(
            code::RATE_LIMITED,
            format!("{why}; this slice ends here and the next one goes on"),
        )
    }

    /// A write through the functions behind `/app-write`, charged to the
    /// write budget of the person the run acts for: the bucket their own
    /// requests spend from (`--write-rate-limit`).
    async fn write(&self, body: app_write::AppWriteBody) -> Result<String, HostError> {
        if let Err(limited) = self
            .appstate
            .write_rate_limiter
            .check(&self.grant.actor, false)
        {
            return Err(self.spent(
                limited.retry_after_secs * 1000,
                "the write budget of the person this run works for is spent",
            ));
        }
        let mut host = StoreApplyHost::unattended(
            self.db(),
            &self.key.drive,
            &self.key.app,
            self.actor(),
            Servers::new(
                self.grant.import_hosts.clone(),
                &self.key.drive,
                other_servers::IN_BACKGROUND,
            ),
        )
        .await
        .map_err(classify)?;
        app_write::perform(&self.origin, &mut host, body)
            .await
            .map_err(|e| match e.code() {
                error_code::CAUSALITY_CONFLICT => error(code::CONFLICT, e.to_string()),
                error_code::UNAUTHORIZED_WRITE => error(code::FORBIDDEN, e.to_string()),
                _ => classify(e.to_string()),
            })
    }

    /// The person is asked before a plugin contacts another server. Nobody
    /// can answer during a run, so the host was allowed when background work
    /// was turned on.
    fn may_import_from(&self, url: &str) -> Result<(), HostError> {
        let url = url::Url::parse(url).map_err(|_| invalid("Invalid file URL"))?;
        let host = url.host_str().unwrap_or_default();
        if self
            .grant
            .import_hosts
            .iter()
            .any(|allowed| allowed == host)
        {
            return Ok(());
        }
        Err(error(
            code::FORBIDDEN,
            format!(
                "Importing files from {host} has to be allowed first: {}",
                other_servers::IN_BACKGROUND
            ),
        ))
    }

    fn body(&self, op: &str) -> app_write::AppWriteBody {
        app_write::AppWriteBody {
            drive: self.key.drive.clone(),
            app: self.key.app.clone(),
            op: op.into(),
            ..Default::default()
        }
    }

    async fn view(&mut self, op: &str, args: Json) -> Result<Json, HostError> {
        self.still_granted()?;
        match op {
            "get" => self.read(&text(&args, "subject")?).await,
            "getMany" => {
                let subjects: Vec<String> = serde_json::from_value(args["subjects"].clone())
                    .map_err(|_| invalid("getMany takes an array of subjects"))?;
                if subjects.len() > 100 {
                    return Err(invalid(
                        "getMany reads at most 100 subjects at a time; ask in batches",
                    ));
                }
                let mut out = Vec::with_capacity(subjects.len());
                for subject in subjects {
                    out.push(match self.read(&subject).await {
                        Ok(resource) => resource,
                        Err(e) => json!({ "subject": subject, "error": e.message }),
                    });
                }
                Ok(Json::Array(out))
            }
            "query" => self.query(&args).await,
            "create" => {
                let mut body = self.body("create");
                body.parent = optional(&args, "parent");
                body.is_a = serde_json::from_value(args["isA"].clone()).unwrap_or_default();
                body.prop_vals =
                    serde_json::from_value(args["propVals"].clone()).unwrap_or_default();
                let subject = self.write(body).await?;
                self.read(&subject).await
            }
            "save" => {
                let subject = text(&args, "subject")?;
                // Set first: a value that is refused leaves all as it was.
                let prop_vals: std::collections::HashMap<String, Json> =
                    serde_json::from_value(args["propVals"].clone()).unwrap_or_default();
                if !prop_vals.is_empty() {
                    let mut body = self.body("save");
                    body.subject = Some(subject.clone());
                    body.prop_vals = prop_vals;
                    self.write(body).await?;
                }
                let removed: Vec<String> =
                    serde_json::from_value(args["remove"].clone()).unwrap_or_default();
                if !removed.is_empty() {
                    let mut body = self.body("remove");
                    body.subject = Some(subject.clone());
                    body.properties = removed;
                    self.write(body).await?;
                }
                Ok(json!({ "subject": subject }))
            }
            "destroy" => {
                let mut body = self.body("destroy");
                body.subject = Some(text(&args, "subject")?);
                let subject = self.write(body).await?;
                Ok(json!({ "subject": subject }))
            }
            // `readMarkdown` also answers the body's version, for `ifVersion`.
            "getMarkdown" | "readMarkdown" => {
                let subject = text(&args, "subject")?;
                // Both bounds first; the body is then read for the actor.
                self.core()
                    .await?
                    .get_resource(&subject)
                    .await
                    .map_err(classify)?;
                let (markdown, version) =
                    app_write::document_markdown(self.db(), &subject, &self.actor())
                        .await
                        .map_err(|e| classify(e.to_string()))?;
                Ok(if op == "getMarkdown" {
                    Json::String(markdown)
                } else {
                    json!({ "markdown": markdown, "version": version })
                })
            }
            "setMarkdown" => {
                let mut body = self.body("setMarkdown");
                body.subject = Some(text(&args, "subject")?);
                body.markdown = Some(
                    args["markdown"]
                        .as_str()
                        .ok_or_else(|| invalid("markdown is required"))?
                        .to_string(),
                );
                body.if_version = optional(&args, "ifVersion");
                let subject = self.write(body).await?;
                Ok(json!({ "subject": subject }))
            }
            "importFile" => {
                if self.budget.imports.fetch_add(1, Ordering::Relaxed) >= MAX_IMPORTS_PER_SLICE
                    || self.budget.import_bytes.load(Ordering::Relaxed)
                        >= MAX_IMPORT_BYTES_PER_SLICE
                {
                    return Err(self.spent(0, "this slice imported as much as one slice may"));
                }
                let url = text(&args, "url")?;
                self.may_import_from(&url)?;
                let mut body = self.body("importFile");
                body.url = Some(url);
                body.import_hosts = self.grant.import_hosts.clone();
                body.parent = optional(&args, "parent");
                body.filename = optional(&args, "filename");
                body.mime_type = optional(&args, "mimeType");
                let subject = self.write(body).await?;
                let size = match self.db().get_resource(&subject.as_str().into()).await {
                    Ok(file) => file
                        .get(urls::FILESIZE)
                        .map_or(0, |v| v.to_int().unwrap_or(0)),
                    Err(_) => 0,
                };
                self.budget
                    .import_bytes
                    .fetch_add(size.max(0) as u64, Ordering::Relaxed);
                Ok(json!({ "subject": subject }))
            }
            "proxyRequest" => self.proxy_request(&args).await,
            "proxyDocument" => self.proxy_document(&args).await,
            "proxyConnections" => {
                let platform = text(&args, "platform")?;
                Ok(Json::Array(
                    self.proxy()?
                        .connections
                        .iter()
                        .filter(|c| c.platform == platform)
                        .map(|c| json!({ "connectionId": c.connection_id, "platform": c.platform }))
                        .collect(),
                ))
            }
            "proxyPlatforms" => {
                let proxy = self.proxy()?;
                let mut ids: Vec<&str> = proxy
                    .connections
                    .iter()
                    .map(|c| c.platform.as_str())
                    .collect();
                ids.dedup();
                Ok(json!({
                    "origin": proxy.origin,
                    "platforms": ids.iter().map(|id| json!({ "id": id, "name": id })).collect::<Vec<_>>(),
                }))
            }
            other => Err(error(
                code::UNSUPPORTED,
                format!("{other} needs a person and a page, so a background run does not have it"),
            )),
        }
    }

    /// `store.query` of a frame: subjects with `property` = `value`, a page of
    /// them, that the actor and the Installation may both read.
    async fn query(&self, args: &Json) -> Result<Json, HostError> {
        let property = text(args, "property")?;
        let value = text(args, "value")?;
        let page = args["page"].as_u64().unwrap_or(0) as usize;
        let paged = args.get("page").is_some_and(|p| !p.is_null());
        let size = (args["pageSize"].as_u64().unwrap_or(100) as usize).clamp(1, 100);
        let core = self.core().await?;
        let mut query = atomic_lib::storelike::Query::new_prop_val(&property, &value);
        for filter in args["filters"].as_array().into_iter().flatten().take(10) {
            query = query.filter(
                &text(filter, "property")?,
                Value::String(text(filter, "value")?),
            );
        }
        query.for_agent = self.actor();
        query.include_nested = true;
        query.sort_by = optional(args, "sortBy");
        query.sort_desc = args["sortDesc"] == json!(true);
        // Every member (at most 500) or one page, as a frame's host answers.
        if paged {
            query.offset = page.saturating_mul(size);
            query.limit = Some(size);
        } else {
            query.limit = Some(500);
        }
        let result = self
            .db()
            .query(&query)
            .await
            .map_err(|e| classify(e.to_string()))?;
        let mut subjects = Vec::new();
        for resource in &result.resources {
            if core.grant().check_read(self.db(), resource).await.is_ok() {
                subjects.push(Json::String(resource.get_subject().resolve(&self.origin)));
            }
        }
        Ok(Json::Array(subjects))
    }

    /// One request to the configured integration proxy, through the client
    /// every plugin's request leaves by, held to that origin
    /// ([`HostCore::to_origin`]): `(status, kept headers, body)`.
    async fn send(
        &self,
        method: &str,
        url: url::Url,
        headers: Vec<(String, String)>,
        body: Option<String>,
    ) -> Result<(u16, Json, String), HostError> {
        let origin = proxy_origin(&self.appstate)
            .ok_or_else(|| error(code::FORBIDDEN, "this server has no integration proxy"))?;
        let response = self
            .core()
            .await?
            .to_origin(origin)
            .fetch(
                FetchRequest {
                    operation: None,
                    method: method.into(),
                    url: url.into(),
                    headers,
                    body,
                },
                "write",
            )
            .await
            .map_err(|e| error(code::INTERNAL, format!("The integration proxy: {e}")))?;
        let kept: serde_json::Map<String, Json> = response
            .headers
            .into_iter()
            .filter(|(name, _)| PROXY_RESPONSE_HEADERS.contains(&name.as_str()))
            .map(|(name, value)| (name, Json::String(value)))
            .collect();
        Ok((response.status, Json::Object(kept), response.body))
    }

    fn proxy(&self) -> Result<&ProxyGrant, HostError> {
        self.grant.proxy.as_ref().ok_or_else(|| {
            error(
                code::NEEDS_APPROVAL,
                "background access to the integration proxy was not granted",
            )
        })
    }

    fn connection(&self, args: &Json) -> Result<(&ProxyGrant, &ProxyConnection), HostError> {
        let proxy = self.proxy()?;
        let platform = text(args, "platform")?;
        let asked = optional(args, "connectionId");
        let mut of_platform = proxy.connections.iter().filter(|c| c.platform == platform);
        let connection = match &asked {
            Some(id) => of_platform.find(|c| &c.connection_id == id),
            None => of_platform.next(),
        }
        .ok_or_else(|| {
            error(
                code::FORBIDDEN,
                format!("no {platform} connection was handed to background work here"),
            )
        })?;
        Ok((proxy, connection))
    }

    /// One provider call through the proxy: `{ status, headers, body }`.
    async fn proxy_request(&self, args: &Json) -> Result<Json, HostError> {
        let (proxy, connection) = self.connection(args)?;
        let method = optional(args, "method")
            .unwrap_or_else(|| "GET".into())
            .to_ascii_uppercase();
        if !PROXY_METHODS.contains(&method.as_str()) {
            return Err(invalid("Invalid proxy method"));
        }
        let path = text(args, "path")?;
        if !path.starts_with('/') || path.contains(['?', '#', '\\']) {
            return Err(invalid("A proxy path starts with / and has no query"));
        }
        let body = match &args["body"] {
            Json::Null => None,
            Json::String(body) => Some(body.clone()),
            _ => return Err(invalid("A proxy request body is JSON text")),
        };
        if method == "GET" && body.is_some() {
            return Err(invalid("A GET proxy request has no body"));
        }
        // Without `writes` the proxy's catalog decides what still passes: a
        // `GET`, or a `POST` it declares as a read. A proxy that does not
        // know the marker would let anything through, so it gets `GET` only.
        let not_allowed = || {
            error(
                code::NEEDS_APPROVAL,
                format!(
                    "{method} {path} changes data at the service, which background work was not allowed to do here"
                ),
            )
        };
        if !proxy.writes && method != "GET" {
            if method != "POST" {
                return Err(not_allowed());
            }
            if !self.proxy_holds_to_reads(&proxy.origin).await {
                return Err(error(
                    code::NEEDS_APPROVAL,
                    format!(
                        "{method} {path} was not sent: the integration proxy at {} does not say it refuses writes for read-only work (it needs a newer version)",
                        proxy.origin
                    ),
                ));
            }
        }

        let prefix = format!(
            "/proxy/{}/{}/",
            connection.connection_id, connection.platform
        );
        let mut url = url::Url::parse(&proxy.origin)
            .and_then(|origin| origin.join(&format!("{}{}", prefix, &path[1..])))
            .map_err(|_| invalid("Invalid proxy URL"))?;
        if let Some(query) = args["query"].as_object() {
            let mut pairs = url.query_pairs_mut();
            for (name, value) in query {
                match value {
                    Json::String(value) => pairs.append_pair(name, value),
                    other => pairs.append_pair(name, &other.to_string()),
                };
            }
        }
        if url.query() == Some("") {
            url.set_query(None);
        }
        // `join` resolved any `..`: the result must still be this connection's.
        if url.origin().ascii_serialization() != proxy.origin || !url.path().starts_with(&prefix) {
            return Err(invalid(
                "The path leaves the integration proxy's connection",
            ));
        }

        let connection_key = self
            .db()
            .use_plugin_secret(
                &self.key.secret(&connection.connection_id),
                &proxy.origin,
                now(),
                |value| value.to_string(),
            )
            .map_err(|e| classify(e.to_string()))?
            .ok_or_else(|| {
                error(
                    code::FORBIDDEN,
                    "the key grant of this connection is gone; turn background work on again",
                )
            })?;
        let signing = super::installation::resolve(self.db(), &self.key.drive, &self.key.app)
            .await
            .map_err(classify)?
            .signing_as
            .filter(|k| k.app == self.key.app)
            .ok_or_else(|| error(code::FORBIDDEN, "this plugin has no key of its own"))?;
        let payload = body.clone().unwrap_or_default();
        let mut headers = self
            .db()
            .with_app_agent(&signing, |agent| {
                sign_proxy_request(
                    agent,
                    &method,
                    url.as_str(),
                    payload.as_bytes(),
                    &connection_key,
                )
            })
            .map_err(|e| classify(e.to_string()))?
            .ok_or_else(|| {
                error(
                    code::FORBIDDEN,
                    "installation identity is missing or revoked",
                )
            })?
            .map_err(classify)?;
        headers.push(("x-connection-key".into(), connection_key));
        if !proxy.writes {
            headers.push((READ_ONLY_HEADER.into(), "1".into()));
        }
        if body.is_some() {
            headers.push(("content-type".into(), "application/json".into()));
        }
        if let Some(if_match) = optional(args, "ifMatch") {
            headers.push(("if-match".into(), if_match));
        }

        let (status, response_headers, text) = self.send(&method, url, headers, body).await?;
        let parsed = if text.is_empty() {
            Json::Null
        } else {
            serde_json::from_str(&text).unwrap_or(Json::String(text))
        };
        if status == 403 && !proxy.writes && parsed["error"] == "read_only" {
            return Err(not_allowed());
        }
        Ok(json!({ "status": status, "headers": response_headers, "body": parsed }))
    }

    /// Whether the proxy says it refuses what is not a read when asked to
    /// ([`READ_ONLY_FEATURE`]). Anything but a clear yes is a no.
    async fn proxy_holds_to_reads(&self, origin: &str) -> bool {
        let cache = &self.appstate.background.read_only;
        if let Some((_, supported, at)) = cache
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(cached, _, _)| cached == origin)
        {
            let fresh = if *supported {
                READ_ONLY_CHECK_MS.0
            } else {
                READ_ONLY_CHECK_MS.1
            };
            if now() - at < fresh {
                return *supported;
            }
        }
        let supported = match url::Url::parse(&format!("{origin}/catalog/apps")) {
            Ok(url) => match self.send("GET", url, Vec::new(), None).await {
                Ok((200, _, text)) => serde_json::from_str::<Json>(&text)
                    .ok()
                    .and_then(|index| {
                        Some(
                            index["features"]
                                .as_array()?
                                .iter()
                                .any(|feature| feature == READ_ONLY_FEATURE),
                        )
                    })
                    .unwrap_or(false),
                _ => false,
            },
            Err(_) => false,
        };
        *cache.lock().unwrap() = Some((origin.to_string(), supported, now()));
        supported
    }

    /// The public catalog document of a platform: `{ text, selection? }`.
    async fn proxy_document(&self, args: &Json) -> Result<Json, HostError> {
        let proxy = self.proxy()?;
        let platform = text(args, "platform")?;
        if !is_platform(&platform) {
            return Err(invalid("Invalid platform"));
        }
        let read = async |file: String| -> Result<Option<String>, HostError> {
            let url = url::Url::parse(&format!("{}/catalog/{file}", proxy.origin))
                .map_err(|_| invalid("Invalid proxy URL"))?;
            let (status, _, text) = self.send("GET", url, Vec::new(), None).await?;
            match status {
                404 => Ok(None),
                200..=299 => Ok(Some(text)),
                other => Err(error(
                    code::INTERNAL,
                    format!("The integration catalog answered HTTP {other}"),
                )),
            }
        };
        let text = read(format!("{platform}.yaml")).await?.ok_or_else(|| {
            error(
                code::NOT_FOUND,
                format!("The integration catalog has no platform {platform}"),
            )
        })?;
        let selection = read(format!("{platform}.selection.json")).await?;
        Ok(match selection {
            Some(selection) => json!({ "text": text, "selection": selection }),
            None => json!({ "text": text }),
        })
    }
}

/// Version 2 request-signature headers for the integration proxy, by the
/// Installation's agent. A request that carries `x-connection-key` signs a
/// sixth line, the SHA-256 of that header's value, so the key it presents
/// cannot be swapped (integration-proxy README, "Request signatures").
fn sign_proxy_request(
    agent: &atomic_lib::agents::Agent,
    method: &str,
    url: &str,
    body: &[u8],
    connection_key: &str,
) -> Result<Vec<(String, String)>, String> {
    use atomic_lib::authentication::{
        request_signature_message_v2, sha256_hex, SIGNATURE_VERSION_2, SIGNATURE_VERSION_HEADER,
    };
    let at = now();
    let message = format!(
        "{}\n{}",
        request_signature_message_v2(method, url, at, &sha256_hex(body)),
        sha256_hex(connection_key.as_bytes())
    );
    let signature = atomic_lib::commit::sign_message(
        &message,
        agent
            .private_key
            .as_ref()
            .ok_or("No private key in agent")?,
        &agent.public_key,
    )
    .map_err(|e| e.to_string())?;
    Ok(vec![
        ("x-atomic-public-key".into(), agent.public_key.to_string()),
        ("x-atomic-signature".into(), signature),
        ("x-atomic-timestamp".into(), at.to_string()),
        ("x-atomic-agent".into(), agent.subject.to_string()),
        (SIGNATURE_VERSION_HEADER.into(), SIGNATURE_VERSION_2.into()),
    ])
}

#[async_trait::async_trait]
impl PluginHost for BackgroundHost {
    async fn abi(&mut self, function: &str, args: &str) -> Result<String, HostError> {
        if let Some(op) = function.strip_prefix("view.") {
            let mut args: Vec<Json> = serde_json::from_str(args)
                .map_err(|e| invalid(format!("the arguments are not a JSON array: {e}")))?;
            let args = if args.is_empty() {
                Json::Null
            } else {
                args.swap_remove(0)
            };
            return self.view(op, args).await.map(|out| out.to_string());
        }
        if function == "time.sleep" {
            let args: Vec<Json> = serde_json::from_str(args).unwrap_or_default();
            let asked = Duration::from_millis(args.first().and_then(Json::as_u64).unwrap_or(0));
            let left = self
                .stop_at
                .saturating_duration_since(std::time::Instant::now());
            // Waiting holds no thread: the run is parked until the timer fires.
            tokio::time::sleep(asked.min(left)).await;
            return Ok("null".into());
        }
        // The proxy is reached through `ctx.store.proxy`, signed and marked
        // by this host, and no other way.
        if function == "net.fetch" {
            return Err(error(
                code::UNSUPPORTED,
                "a background run has no net.fetch; it reaches a service through ctx.store.proxy",
            ));
        }
        self.still_granted()?;
        self.inner.abi(function, args).await
    }

    async fn resource_grants(&mut self) -> ResourceGrants {
        self.inner.resource_grants().await
    }

    fn runtime(&self) -> Runtime {
        Runtime::Background {
            memory_mib: self.appstate.config.opts.background_memory_mb,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failures_wait_longer_each_time_up_to_a_limit() {
        assert_eq!(backoff_ms(300, 1), 300_000);
        assert_eq!(backoff_ms(300, 2), 600_000);
        assert_eq!(backoff_ms(300, 4), 2_400_000);
        assert_eq!(backoff_ms(300, 40), MAX_BACKOFF_MS);
        // An interval longer than the limit is never shortened by it.
        assert_eq!(backoff_ms(24 * 3600, 3), 24 * 3600 * 1000);
    }
}
