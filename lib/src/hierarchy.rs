//! The Hierarchy model describes how Resources are structured in a tree-like shape.
//! It deals with authorization (read / write permissions, rights, grants)
//! See

use core::fmt;

use crate::{agents::ForAgent, errors::AtomicResult, urls, Resource, Storelike};

#[cfg(target_arch = "wasm32")]
type AsyncResult<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + 'a>>;
#[cfg(not(target_arch = "wasm32"))]
type AsyncResult<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Copy)]
pub enum Right {
    /// Full read access to the resource and its children.
    /// [urls::READ]
    Read,
    /// Full edit, update, destroy access to the resource and its children.
    /// [urls::WRITE]
    Write,
    /// Create new children (append to tree)
    /// [urls::APPEND]
    Append,
}

impl fmt::Display for Right {
    fn fmt(&self, fmt: &mut fmt::Formatter) -> fmt::Result {
        let str = match self {
            Right::Read => urls::READ,
            Right::Write => urls::WRITE,
            Right::Append => urls::APPEND,
        };
        fmt.write_str(str)
    }
}

/// The properties [`check_rights`] and envelope retention decide on: grants,
/// the parent they are inherited from, and whether signed history is kept.
/// [`classify_auth_impact`] labels exactly these, and a lens may not derive
/// them ([`crate::lens::NOT_DERIVABLE`]).
pub const RIGHTS_PROPERTIES: [&str; 5] = [
    urls::READ,
    urls::WRITE,
    urls::APPEND,
    urls::PARENT,
    urls::RETENTION,
];

/// The authorization relevance of a single commit: which authority-defining
/// facts it establishes or mutates. A cross-agent verifier (e.g. a granted
/// replica reconstructing a drive) must retain and replay these to prove who
/// may read or write a resource — ordinary content commits can be discarded,
/// these cannot. See `planning/authorization-sync.md` "Node-as-granted-replica"
/// (P2).
///
/// This *labels* a commit; it makes no rights decision (that is
/// [`check_rights`]). Derived purely from the properties a commit changed plus
/// its genesis / destroy flags — no store access.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AuthImpact {
    /// Establishes the resource and, through its signature, its creator — the
    /// root of write authority (see `planning/genesis-self-verifying.md`).
    pub genesis: bool,
    /// Mutates the `read` ACL.
    pub read: bool,
    /// Mutates the `write` ACL.
    pub write: bool,
    /// Mutates the `append` ACL.
    pub append: bool,
    /// Re-parents the resource, changing the rights it inherits.
    pub parent: bool,
    /// Destroys the resource; the tombstone is authorization-relevant.
    pub destroy: bool,
    /// Changes `retention`, which decides whether signed history below the
    /// resource is kept. Kept so that turning audit off stays provable.
    pub retention: bool,
}

impl AuthImpact {
    /// Whether this commit carries authority-defining information a cross-agent
    /// proof depends on — and so must survive any future content-commit pruning.
    /// A commit that changes only ordinary content is not critical.
    pub fn is_critical(&self) -> bool {
        self.genesis
            || self.read
            || self.write
            || self.append
            || self.parent
            || self.destroy
            || self.retention
    }
}

/// Classify a commit's [`AuthImpact`] from the property URLs it changed plus its
/// genesis / destroy flags. Pure: no store access, no rights decision.
pub fn classify_auth_impact(
    changed_props: &std::collections::HashSet<String>,
    is_genesis: bool,
    is_destroy: bool,
) -> AuthImpact {
    // A property added to the list does not compile until it has a label here.
    let [read, write, append, parent, retention] =
        RIGHTS_PROPERTIES.map(|prop| changed_props.contains(prop));
    AuthImpact {
        genesis: is_genesis,
        read,
        write,
        append,
        parent,
        destroy: is_destroy,
        retention,
    }
}

/// Throws if not allowed.
/// Returns string with explanation if allowed.
pub fn check_write<'a>(
    store: &'a impl Storelike,
    resource: &'a Resource,
    for_agent: &'a ForAgent,
) -> AsyncResult<'a, AtomicResult<String>> {
    Box::pin(check_rights(store, resource, for_agent, Right::Write))
}

/// Does the Agent have the right to read / view the properties of the selected resource, or any of its parents?
/// Throws if not allowed.
/// Returns string with explanation if allowed.
pub fn check_read<'a>(
    store: &'a impl Storelike,
    resource: &'a Resource,
    for_agent: &'a ForAgent,
) -> AsyncResult<'a, AtomicResult<String>> {
    Box::pin(check_rights(store, resource, for_agent, Right::Read))
}

/// Whether anyone may read `subject` who knows it: an Agent or a hashed
/// Property.
pub fn is_readable_by_id(subject: &crate::Subject) -> bool {
    let id = crate::agents::migrate_legacy_agent_subject(&subject.pure_id());
    crate::identifiers::is_agent_id(&id) || crate::property_identity::is_property_id(&id)
}

/// Whether `agent` holds a read grant that reaches `resource`: what decides if
/// a drive whose root the agent cannot read may name this resource to it.
///
/// [`check_read`] also lets anyone read what [`is_readable_by_id`]. That is no
/// reason to tell someone the id, so for those the parent decides here.
pub async fn check_granted_read<S: Storelike>(
    store: &S,
    resource: &Resource,
    agent: &ForAgent,
    cache: &std::sync::Mutex<RightsCache>,
) -> bool {
    if !is_readable_by_id(resource.get_subject()) {
        return check_rights_cached(store, resource, agent, Right::Read, Some(cache))
            .await
            .is_ok();
    }
    let Ok(parent) = resource.get(urls::PARENT) else {
        return false;
    };
    let parent = store.normalize_subject(&crate::Subject::from(parent.to_string()));
    if is_readable_by_id(&parent) {
        return false;
    }
    let Ok(parent) = fetch_for_rights(store, &parent).await else {
        return false;
    };
    check_rights_cached(store, &parent, agent, Right::Read, Some(cache))
        .await
        .is_ok()
}

/// Memo of rights outcomes for one agent, scoped to a single request/query.
///
/// A collection query permission-checks every member, and every one of those
/// checks ascends the same parent/drive chain. The memo caches the outcome
/// per `(right, subject)` at every recursion boundary of [`check_rights`], so
/// the ancestry is resolved once per query instead of once per member.
///
/// Must not outlive a request (rights can change between requests) and must
/// not be shared across agents — it does not key on the agent.
///
/// Lookups are by subject (not `&Resource`) so a cached verdict can skip
/// fetching the ancestor entirely — see [`cached_outcome`].
#[derive(Default)]
pub struct RightsCache {
    outcomes: std::collections::HashMap<(u8, String), bool>,
}

impl RightsCache {
    fn get(&self, right: Right, subject: &crate::Subject) -> Option<bool> {
        self.outcomes
            .get(&(right_discriminant(right), subject.pure_id()))
            .copied()
    }
}

fn right_discriminant(right: Right) -> u8 {
    match right {
        Right::Read => 0,
        Right::Write => 1,
        Right::Append => 2,
    }
}

/// Cached `(right, subject)` verdict, if any. `None` when there is no cache
/// or that pair has not been resolved yet.
fn cached_outcome(
    cache: Option<&std::sync::Mutex<RightsCache>>,
    right: Right,
    subject: &crate::Subject,
) -> Option<bool> {
    cache.and_then(|c| c.lock().ok().and_then(|g| g.get(right, subject)))
}

/// Load a resource for the rights walk: propvals-only when the store
/// supports it, falling back to a full [`Storelike::get_resource`] so an
/// un-materialized external parent can still be fetched.
async fn fetch_for_rights<S: Storelike>(
    store: &S,
    subject: &crate::Subject,
) -> AtomicResult<Resource> {
    match store.get_resource_shallow(subject).await {
        Ok(resource) => Ok(resource),
        Err(_) => store.get_resource(subject).await,
    }
}

fn cached_allow_msg() -> String {
    "Allowed (cached for this request)".into()
}

fn cached_deny_err(right: Right, for_agent_enum: &ForAgent) -> crate::errors::AtomicError {
    crate::errors::AtomicError::unauthorized(format!(
        "No {} right found for {} (cached for this request)",
        right, for_agent_enum
    ))
}

/// [`check_rights`] with an optional per-request [`RightsCache`]. The cache is
/// consulted and populated for every subject the check touches (the resource
/// itself, its drive, each ancestor), collapsing the repeated hierarchy walks
/// of a many-member listing into hashmap hits.
pub fn check_rights_cached<'a, S: Storelike>(
    store: &'a S,
    resource: &'a Resource,
    for_agent_enum: &'a ForAgent,
    right: Right,
    cache: Option<&'a std::sync::Mutex<RightsCache>>,
) -> AsyncResult<'a, AtomicResult<String>> {
    Box::pin(async move {
        let walk = RightsWalk::default();
        check_rights_step(store, resource, for_agent_enum, right, cache, &walk, 0).await
    })
}

/// The one bound on parent chains. A commit that would give a resource more
/// ancestors than this is refused ([`check_parent_chain`]), and every walk up
/// a chain (rights, [`crate::Resource::get_parent_tree`], trash, search,
/// envelope retention) follows at most this many, so a stored chain is always
/// walked to its end.
pub const MAX_PARENT_DEPTH: usize = 64;

/// Most resources one rights check ascends through (parents, drive stamps
/// and commit targets together): [`MAX_PARENT_DEPTH`] under its earlier name.
pub const MAX_RIGHTS_DEPTH: usize = MAX_PARENT_DEPTH;

/// The subjects one top-level rights check has looked at. Every hop goes
/// through [`check_rights_step`], which answers each subject at most once, so
/// the walk is bounded by [`MAX_RIGHTS_DEPTH`] and never revisits a subject.
#[derive(Default)]
struct RightsWalk {
    /// `false` while the subject is being resolved, `true` once it was denied.
    /// An allowed subject ends the whole walk, so it is never looked up again.
    seen: std::sync::Mutex<std::collections::HashMap<String, bool>>,
    /// Only rights the agent has itself count, see [`check_own_rights`].
    own_only: bool,
}

fn chain_too_deep_err(subject: &crate::Subject) -> crate::errors::AtomicError {
    crate::errors::AtomicError::unauthorized(format!(
        "Cannot resolve rights for {subject}: its parent chain is deeper than {MAX_RIGHTS_DEPTH} levels"
    ))
}

fn chain_cycle_err(subject: &crate::Subject) -> crate::errors::AtomicError {
    crate::errors::AtomicError::unauthorized(format!(
        "Cannot resolve rights for {subject}: its parent chain refers back to itself"
    ))
}

/// The refusal for a resource that grants nothing itself and has no ancestor
/// that does.
fn no_right_err(right: Right, for_agent_enum: &ForAgent) -> crate::errors::AtomicError {
    if for_agent_enum == &ForAgent::Public {
        let action = match right {
            Right::Read => "readable",
            Right::Write => "editable",
            Right::Append => "appendable",
        };
        return crate::errors::AtomicError::unauthorized(format!(
            "This resource is not publicly {}. Try signing in",
            action,
        ));
    }
    crate::errors::AtomicError::unauthorized(format!(
        "No {} right has been found for {} in this resource or its parents",
        right, for_agent_enum
    ))
}

/// One hop of a rights check: `resource` itself, then whatever it ascends to.
/// Consults and fills the per-request cache, and keeps the walk bounded: a
/// hop past [`MAX_RIGHTS_DEPTH`] or back onto a subject that is still being
/// resolved is denied.
fn check_rights_step<'a, S: Storelike>(
    store: &'a S,
    resource: &'a Resource,
    for_agent_enum: &'a ForAgent,
    right: Right,
    cache: Option<&'a std::sync::Mutex<RightsCache>>,
    walk: &'a RightsWalk,
    depth: usize,
) -> AsyncResult<'a, AtomicResult<String>> {
    Box::pin(async move {
        match cached_outcome(cache, right, resource.get_subject()) {
            Some(true) => return Ok(cached_allow_msg()),
            Some(false) => return Err(cached_deny_err(right, for_agent_enum)),
            None => {}
        }

        let key = resource.get_subject().pure_id();
        let bounded = if depth > MAX_RIGHTS_DEPTH {
            tracing::warn!(
                subject = %resource.get_subject(),
                "rights walk TERMINATED: parent chain deeper than the bound"
            );
            Err(chain_too_deep_err(resource.get_subject()))
        } else {
            let mut seen = walk.seen.lock().unwrap_or_else(|e| e.into_inner());
            match seen.get(&key) {
                // Already denied earlier in this walk (say, as the drive
                // stamp, and now again as the parent): the answer stands.
                Some(true) => Err(no_right_err(right, for_agent_enum)),
                Some(false) => {
                    tracing::warn!(
                        subject = %resource.get_subject(),
                        "rights walk TERMINATED: parent chain refers back to itself"
                    );
                    Err(chain_cycle_err(resource.get_subject()))
                }
                None => {
                    seen.insert(key.clone(), false);
                    Ok(())
                }
            }
        };

        let result = match bounded {
            Ok(()) => {
                let result =
                    check_rights_impl(store, resource, for_agent_enum, right, cache, walk, depth)
                        .await;
                if result.is_err() {
                    walk.seen
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(key, true);
                }
                result
            }
            Err(e) => Err(e),
        }
        .map_err(|e| code_write_denial(e, right));

        if let Some(cache) = cache {
            if let Ok(mut guard) = cache.lock() {
                guard.outcomes.insert(
                    (right_discriminant(right), resource.get_subject().pure_id()),
                    result.is_ok(),
                );
            }
        }
        result
    })
}

/// The parent of a resource that is not stored yet, by `pure_id`:
/// `Some(parent)` when the lookup knows the subject (`Some(None)` when it has
/// no parent), `None` to read the store instead.
pub type StagedParents<'a> = dyn Fn(&str) -> Option<Option<String>> + Sync + 'a;

/// Checks the ancestry `subject` would have with `parent` as its parent:
/// refused when the chain leads back to `subject`, loops, or is longer than
/// [`MAX_PARENT_DEPTH`]. Parent chains are finite and bounded; every walker
/// relies on that. A chain ends at the first ancestor that cannot be read.
///
/// `staged` answers for resources that are about to be written but are not
/// stored yet: see [`StagedParents`].
pub async fn check_parent_chain<S: Storelike>(
    store: &S,
    subject: &crate::Subject,
    parent: &crate::Subject,
    staged: Option<&StagedParents<'_>>,
) -> AtomicResult<()> {
    let own = store.normalize_subject(subject).pure_id();
    let mut seen = std::collections::HashSet::new();
    let mut current = store.normalize_subject(parent);
    for _ in 0..MAX_PARENT_DEPTH {
        let key = current.pure_id();
        if key == own || !seen.insert(key.clone()) {
            return Err(format!(
                "Circular parent reference: the parent chain of {subject} leads back to itself"
            )
            .into());
        }
        let next = match staged.and_then(|lookup| lookup(&key)) {
            Some(parent) => parent,
            None => match store.get_resource_shallow(&current).await {
                Ok(ancestor) => ancestor.get(urls::PARENT).ok().map(|v| v.to_string()),
                Err(_) => return Ok(()),
            },
        };
        let Some(next) = next else {
            return Ok(());
        };
        current = store.normalize_subject(&crate::Subject::from(next));
    }
    Err(format!("The parent chain of {subject} is deeper than {MAX_PARENT_DEPTH} levels").into())
}

/// What [`drive_of_parent`] found above a resource.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ParentDrive {
    Found(String),
    /// The chain has an ancestor that is not held here, loops, or is longer
    /// than [`MAX_PARENT_DEPTH`]. `last` is the furthest ancestor the walk
    /// reached (where a loop closes), `None` when the parent itself is missing.
    Unknown {
        last: Option<String>,
    },
}

impl ParentDrive {
    /// The drive, or the furthest known ancestor when there is none. For
    /// checks that must not fall back to what the resource says of itself.
    #[cfg(feature = "db")]
    pub(crate) fn or_last(self) -> Option<String> {
        match self {
            ParentDrive::Found(drive) => Some(drive),
            ParentDrive::Unknown { last } => last,
        }
    }
}

/// The drive of a resource (by `pure_id`) that is about to be written but is
/// not stored yet, `None` to read the store instead.
pub(crate) type StagedDrives<'a> = dyn Fn(&str) -> Option<String> + Sync + 'a;

/// The drive a child of `parent` belongs to: the first ancestor that is a Drive
/// or has no parent. The `drive` stamps on the way up do not decide, because
/// moving a folder does not rewrite the stamps of what is inside it. Only when
/// the chain ends early does the stamp of the furthest ancestor held here stand
/// in for the rest of it.
pub(crate) async fn drive_of_parent(
    store: &impl Storelike,
    parent: &crate::Subject,
    staged: Option<&StagedDrives<'_>>,
) -> ParentDrive {
    let mut seen = std::collections::HashSet::new();
    let mut current = parent.clone();
    let mut last = None;
    let mut stamp = None;
    for _ in 0..MAX_PARENT_DEPTH {
        let key = store.normalize_subject(&current).pure_id();
        if let Some(drive) = staged.and_then(|lookup| lookup(&key)) {
            return ParentDrive::Found(drive);
        }
        if !seen.insert(key) {
            last = Some(current.to_string());
            break;
        }
        let Ok(ancestor) = store.get_resource_shallow(&current).await else {
            break;
        };
        // A Drive without a stamp, or stamped with itself, is its own drive.
        let drive = ancestor.get_drive().map(|drive| drive.to_string());
        stamp = ancestor.get(urls::DRIVE_PROP).ok().map(|v| v.to_string());
        match ancestor.get(urls::PARENT) {
            Ok(next)
                if drive == stamp && drive.as_deref() != Some(ancestor.get_subject().as_str()) =>
            {
                last = Some(current.to_string());
                current = crate::Subject::from(next.to_string());
            }
            _ => return ParentDrive::Found(drive.unwrap_or_else(|| current.to_string())),
        }
    }
    match stamp {
        Some(drive) => ParentDrive::Found(drive),
        None => ParentDrive::Unknown { last },
    }
}

/// The drive a stored resource is in now: the one its parents lead to, else
/// its own `drive`. That stamp can be behind: moving a folder leaves the
/// stamps of its contents as they were until their next commit.
pub async fn current_drive(store: &impl Storelike, resource: &Resource) -> Option<crate::Subject> {
    current_drive_with(store, resource, None).await
}

/// [`current_drive`] when some of the parents are about to be written.
pub(crate) async fn current_drive_with(
    store: &impl Storelike,
    resource: &Resource,
    staged: Option<&StagedDrives<'_>>,
) -> Option<crate::Subject> {
    let own = resource.get_drive();
    if own.as_ref() == Some(resource.get_subject()) {
        return own;
    }
    if let Ok(parent) = resource.get(urls::PARENT) {
        let parent = crate::Subject::from(parent.to_string());
        if let ParentDrive::Found(drive) = drive_of_parent(store, &parent, staged).await {
            return Some(drive.into());
        }
    }
    own
}

/// Whether `resource` is a Commit, going by what it is rather than by the
/// properties it carries: a commit id (`atomic:commit:` / `did:ad:commit:`),
/// or a pre-DID commit row (`…/commits/{signature}` with `isA: Commit`).
/// Any resource can hold a `subject` property; that alone says nothing.
pub fn is_commit_resource(resource: &Resource) -> bool {
    let subject = resource.get_subject();
    if subject.is_commit_did() {
        return true;
    }
    if subject.is_did() {
        return false;
    }
    let legacy_path = match subject {
        crate::Subject::Internal { url, .. } | crate::Subject::External(url) => {
            url.path().contains("/commits/")
        }
        crate::Subject::Did { .. } => false,
    };
    legacy_path
        && resource
            .get(urls::IS_A)
            .ok()
            .and_then(|v| v.to_subjects(None).ok())
            .is_some_and(|classes| classes.iter().any(|c| c == urls::COMMIT))
}

/// Does the Agent have the right to _append_ to its parent?
/// This checks the `append` rights, and if that fails, checks the `write` right.
/// Throws if not allowed.
/// Returns string with explanation if allowed.
#[tracing::instrument(skip_all)]
pub async fn check_append(
    store: &impl Storelike,
    resource: &Resource,
    for_agent: &ForAgent,
) -> AtomicResult<String> {
    check_append_inner(store, resource, for_agent)
        .await
        .map_err(|e| code_write_denial(e, Right::Append))
}

/// A refusal to write or append is `UNAUTHORIZED_WRITE`: the signer may not
/// do this here, and only a rights change helps. Reads carry no commit code.
fn code_write_denial(e: crate::errors::AtomicError, right: Right) -> crate::errors::AtomicError {
    if !matches!(right, Right::Read)
        && e.code == 0
        && e.error_type == crate::errors::AtomicErrorType::UnauthorizedError
    {
        return e.with_code(crate::sync::protocol::error_code::UNAUTHORIZED_WRITE);
    }
    e
}

async fn check_append_inner(
    store: &impl Storelike,
    resource: &Resource,
    for_agent: &ForAgent,
) -> AtomicResult<String> {
    // An Agent resource is an identity. Only the key it names (or the node
    // itself) may create it, wherever the genesis says it lives: a parent
    // grants nothing here, so nobody can create `did:ad:agent:X` with their
    // own grants or profile before X ever signs in.
    let agent_subject =
        crate::agents::migrate_legacy_agent_subject(resource.get_subject().as_str());
    if crate::identifiers::is_agent_id(&agent_subject) {
        return check_agent_self_creation(store, &agent_subject, for_agent);
    }
    match resource.get_parent(store).await {
        // `Append` on the parent already honours the parent's `write` grants
        // (see `check_rights_impl`). Do NOT fall back to the new resource's
        // own `write` array: `resource` is built from the commit being
        // checked, so its grants are whatever the signer put there.
        Ok(parent) => check_rights(store, &parent, for_agent, Right::Append).await,
        Err(e) => {
            let subject = resource.get_subject().to_string();
            if crate::identifiers::is_atomic_identifier(&subject) {
                // A cert-bound resource that names no parent at all is a
                // top-level resource (a drive): anyone may mint one, and its
                // grants are its own.
                if resource.get(urls::PARENT).is_err() {
                    return Ok(String::from("DID without a parent can be created"));
                }
                // It names a parent that is not materialized here yet (the
                // parent-before-child race). The `drive` stamp stands in for
                // the parent, but only when the signer may append to that
                // drive: an attacker cannot pass this on a victim's drive,
                // and a stamp naming a drive that does not exist here proves
                // nothing.
                if let Ok(drive_val) = resource.get(urls::DRIVE_PROP) {
                    let drive_subject = crate::Subject::from(drive_val.to_string());
                    if &drive_subject != resource.get_subject() {
                        if let Ok(drive) = store.get_resource(&drive_subject).await {
                            return check_rights(store, &drive, for_agent, Right::Append).await;
                        }
                    }
                }
                return Err(e);
            }
            if resource
                .get_classes(store)
                .await?
                .iter()
                .any(|c| c.subject == urls::DRIVE)
            {
                // A parentless non-DID subject is a server path
                // (`https://host/anything` → `internal:/anything`). Only the
                // node itself may reserve those: setup and the CLI create the
                // top-level drive this way, a signed-in stranger must not.
                return check_top_level_drive_creation(store, &subject, for_agent);
            }
            Err(e)
        }
    }
}

/// Whether `resource` is a [`urls::CHAT_LOG`] page.
pub fn is_chat_log(resource: &Resource) -> bool {
    resource
        .get(urls::IS_A)
        .ok()
        .and_then(|v| v.to_subjects(None).ok())
        .is_some_and(|classes| classes.iter().any(|c| c == urls::CHAT_LOG))
}

/// Properties the server stamps itself; a client doc may carry stale ops for
/// them, and changing them gives a non-writer nothing.
const SERVER_MANAGED: [&str; 2] = [urls::LAST_COMMIT, urls::CREATED_AT];

/// Entries a commit adds or changes must not lie further ahead than
/// [`crate::chat_log::MAX_FUTURE_MS`] of the server clock.
pub fn check_chat_log_entry_times(
    entry_changes: &[crate::chat_log::EntryChange],
) -> AtomicResult<()> {
    let now = crate::utils::now();
    for change in entry_changes {
        let Some(after) = &change.after else { continue };
        let c = crate::chat_log::entry_created_at(after).ok_or_else(|| {
            crate::errors::AtomicError::other_error(format!(
                "Chat log entry {} has no numeric `c` (createdAt)",
                change.key
            ))
        })?;
        if c > now + crate::chat_log::MAX_FUTURE_MS {
            return Err(format!(
                "Chat log entry {} lies more than 10 minutes in the future (c = {c}, server time = {now}). Check your clock.",
                change.key
            )
            .into());
        }
    }
    Ok(())
}

/// The rule for a commit to a [`urls::CHAT_LOG`] page signed by someone who has
/// no `write` on it (a member with `append`): the page's `properties` and
/// `datatypes` stay as they are, and every entry the commit adds, changes or
/// removes has the signer as its author, before and after. Throws if violated.
pub fn check_chat_log_member_commit(
    store: &impl Storelike,
    for_agent: &ForAgent,
    changed_property_keys: &[String],
    datatypes_changed: bool,
    entry_changes: &[crate::chat_log::EntryChange],
) -> AtomicResult<()> {
    let signer = normalized_agent(store, for_agent);
    if let Some(key) = changed_property_keys
        .iter()
        .find(|k| !SERVER_MANAGED.contains(&k.as_str()))
    {
        return Err(crate::errors::AtomicError::unauthorized(format!(
            "Without write rights on a chat log page you can only change its entries, not the property {key}"
        )));
    }
    if datatypes_changed {
        return Err(crate::errors::AtomicError::unauthorized(
            "Without write rights on a chat log page you can only change its entries, not its datatypes".to_string(),
        ));
    }
    for change in entry_changes {
        for side in [&change.before, &change.after].into_iter().flatten() {
            let ok = crate::chat_log::entry_author(side).is_some_and(|a| {
                same_agent_key(
                    store
                        .normalize_subject(
                            &crate::agents::migrate_legacy_agent_subject(a)
                                .as_str()
                                .into(),
                        )
                        .as_str(),
                    &signer,
                )
            });
            if !ok {
                return Err(crate::errors::AtomicError::unauthorized(format!(
                    "Chat log entry {} is not yours: only its author or a writer of the chat may change or remove it",
                    change.key
                )));
            }
        }
    }
    Ok(())
}

/// Whether `for_agent` may create the parentless, non-DID drive `subject`:
/// the node's own agent, or Sudo.
fn check_top_level_drive_creation(
    store: &impl Storelike,
    subject: &str,
    for_agent: &ForAgent,
) -> AtomicResult<String> {
    if for_agent == &ForAgent::Sudo {
        return Ok("Sudo may create top-level Drives".into());
    }
    if is_node_agent(store, for_agent) {
        return Ok("The node's own agent may create top-level Drives".into());
    }
    Err(crate::errors::AtomicError::unauthorized(format!(
        "Only this node's own agent may create the top-level Drive {subject}; the commit was signed by {for_agent}"
    )))
}

/// The one spelling of `agent` that rights are compared in.
///
/// A store migrated from the pre-DID era holds its grants as
/// `internal:/agents/{pubkey}`, while the agent signing in is
/// `did:ad:agent:{pubkey}`. Same key, same identity, two spellings, and rights
/// are compared as strings, so without the translation the owner of a resource
/// silently loses every explicit right to it.
pub(crate) fn normalize_agent(store: &impl Storelike, agent: &str) -> crate::Subject {
    let migrated = crate::agents::migrate_legacy_agent_subject(agent);
    store.normalize_subject(&migrated.as_str().into())
}

/// Same key as `a` and `b`, in whatever spelling either arrives in.
pub(crate) fn same_agent_key(a: &str, b: &str) -> bool {
    let strip = |s: &str| crate::identifiers::agent_public_key(s).map(|k| k.to_string());
    match (strip(a), strip(b)) {
        (Some(ka), Some(kb)) => crate::authentication::public_keys_match(&ka, &kb),
        _ => a == b,
    }
}

/// `for_agent`, translated to the store's DID spelling.
fn normalized_agent(store: &impl Storelike, for_agent: &ForAgent) -> String {
    store
        .normalize_subject(
            &crate::agents::migrate_legacy_agent_subject(&for_agent.to_string())
                .as_str()
                .into(),
        )
        .to_string()
}

/// Whether `for_agent` is the node's own (default) agent.
fn is_node_agent(store: &impl Storelike, for_agent: &ForAgent) -> bool {
    let Ok(server_agent) = store.get_default_agent() else {
        return false;
    };
    let server = store.normalize_subject(&server_agent.subject).to_string();
    same_agent_key(&server, &normalized_agent(store, for_agent))
}

/// Whether `for_agent` may create the parentless Agent resource `subject`
/// (`did:ad:agent:{pubkey}`): the agent itself, the node's own agent, or Sudo.
fn check_agent_self_creation(
    store: &impl Storelike,
    subject: &str,
    for_agent: &ForAgent,
) -> AtomicResult<String> {
    if for_agent == &ForAgent::Sudo {
        return Ok("Sudo may create any Agent resource".into());
    }
    if same_agent_key(&normalized_agent(store, for_agent), subject) {
        return Ok("An agent may create its own Agent resource".into());
    }
    if is_node_agent(store, for_agent) {
        return Ok("The node's own agent may create Agent resources".into());
    }
    Err(crate::errors::AtomicError::unauthorized(format!(
        "Only {subject} itself may create its Agent resource; the commit was signed by {for_agent}"
    )))
}

/// Recursively checks a Resource and its Parents for rights.
/// Throws if not allowed.
/// Returns string with explanation if allowed.
#[tracing::instrument(skip_all, fields(subject = %resource.get_subject(), agent = %for_agent_enum, right = ?right))]
pub fn check_rights<'a>(
    store: &'a impl Storelike,
    resource: &'a Resource,
    for_agent_enum: &'a ForAgent,
    right: Right,
) -> AsyncResult<'a, AtomicResult<String>> {
    Box::pin(async move {
        let walk = RightsWalk::default();
        check_rights_step(store, resource, for_agent_enum, right, None, &walk, 0).await
    })
}

/// [`check_rights`], counting only rights that `for_agent_enum` has itself.
/// What everybody may do counts for nothing, on the resource and on all its
/// parents, so the public agent is always refused. For deciding who takes part
/// in something, where "anyone may look at this" is not an invitation.
pub fn check_own_rights<'a>(
    store: &'a impl Storelike,
    resource: &'a Resource,
    for_agent_enum: &'a ForAgent,
    right: Right,
) -> AsyncResult<'a, AtomicResult<String>> {
    Box::pin(async move {
        let walk = RightsWalk {
            own_only: true,
            ..Default::default()
        };
        check_rights_step(store, resource, for_agent_enum, right, None, &walk, 0).await
    })
}

fn check_rights_impl<'a, S: Storelike>(
    store: &'a S,
    resource: &'a Resource,
    for_agent_enum: &'a ForAgent,
    right: Right,
    cache: Option<&'a std::sync::Mutex<RightsCache>>,
    walk: &'a RightsWalk,
    depth: usize,
) -> AsyncResult<'a, AtomicResult<String>> {
    Box::pin(async move {
        if for_agent_enum == &ForAgent::Sudo {
            return Ok("Sudo has root access, and can edit anything.".into());
        }
        let for_agent = for_agent_enum.to_string();
        // Translated on this side too, so both operands of every comparison
        // below are in the same (DID) form regardless of which spelling the
        // caller arrived with. Idempotent for an already-DID agent.
        let normalized_for_agent = normalize_agent(store, &for_agent);
        if resource.get_subject() == &normalized_for_agent {
            return Ok("Agents can always edit themselves or their children.".into());
        }

        if let Ok(server_agent) = store.get_default_agent() {
            let normalized_server_agent = store.normalize_subject(&server_agent.subject);
            if normalized_server_agent == normalized_for_agent {
                return Ok("Server agent has root access, and can edit anything.".into());
            }
        }

        // Anyone may READ an Agent. An agent resource is an identity — a name,
        // a public key, a pointer to a home drive — and every place that shows
        // who did something has to resolve one: chat avatars, member lists,
        // "who created this". Agents belong to no drive, so no drive grant can
        // reach them, and nobody but the owner is ever listed in their `read`.
        // The result was that only presence, which carries the name inside its
        // own payload, could show a name at all; everything else read a 401 and
        // rendered a stub. Writing is untouched — still owner-only.
        if matches!(right, Right::Read)
            && !walk.own_only
            && crate::identifiers::is_agent_id(&crate::agents::migrate_legacy_agent_subject(
                resource.get_subject().as_str(),
            ))
        {
            return Ok("Agents are publicly readable.".into());
        }

        // A hashed Property's ID is the hash of its ontology, shortname and
        // datatype, so knowing the ID means knowing what it defines: anyone
        // may read it, wherever it is kept. Only when the stored fields hash
        // to the ID, so the rule never rests on a write path having checked
        // them. Only the resource itself; it grants nothing to children.
        // Hashed Classes follow once their IDs land.
        if matches!(right, Right::Read) && depth == 0 && !walk.own_only {
            let subject = resource.get_subject().pure_id();
            if crate::property_identity::is_property_id(&subject)
                && crate::commit::verify_property_genesis(&subject, resource.get_propvals()).is_ok()
            {
                return Ok("Hashed Properties are publicly readable.".into());
            }
        }

        // Writing an Agent is the owner's alone (handled above, with the
        // node). Grants stored in the Agent resource or inherited from a
        // parent do not extend it, so an Agent resource that was created
        // with someone else's grants gives them nothing.
        if matches!(right, Right::Write) {
            let agent_subject =
                crate::agents::migrate_legacy_agent_subject(resource.get_subject().as_str());
            if crate::identifiers::is_agent_id(&agent_subject) {
                // The same key in an older spelling is still the owner.
                if same_agent_key(normalized_for_agent.as_str(), &agent_subject) {
                    return Ok("Agents can always edit themselves.".into());
                }
                return Err(no_right_err(right, for_agent_enum));
            }
        }

        // Handle Commits. Only a resource that is a commit by identity counts;
        // a `subject` property on anything else has no say over its rights.
        if is_commit_resource(resource) {
            return match right {
                Right::Read => {
                    // Commits can be read when their subject / target is readable.
                    let commit_subject = resource.get(urls::SUBJECT)?;
                    // Many commits are about one resource. Its verdict is
                    // memoized after the first, so don't load it again: a
                    // commits collection would otherwise read every target
                    // once per commit.
                    // Normalized like the loaded row's subject, which is
                    // what the memo is keyed by.
                    let target_subject =
                        store.normalize_subject(&commit_subject.to_string().as_str().into());
                    match cached_outcome(cache, right, &target_subject) {
                        Some(true) => return Ok(cached_allow_msg()),
                        Some(false) => return Err(cached_deny_err(right, for_agent_enum)),
                        None => {}
                    }
                    let target = fetch_for_rights(store, &target_subject).await?;
                    check_rights_step(
                        store,
                        &target,
                        for_agent_enum,
                        right,
                        cache,
                        walk,
                        depth + 1,
                    )
                    .await
                }
                Right::Write => Err(
                    crate::errors::AtomicError::from("Commits cannot be edited.")
                        .with_code(crate::sync::protocol::error_code::IMMUTABLE_COMMIT),
                ),
                Right::Append => {
                    Err("Commits cannot have children, you cannot Append to them.".into())
                }
            };
        }

        // Check if the resource's rights explicitly refers to the agent or the public agent
        let mut properties_to_check = vec![right.to_string()];
        if matches!(right, Right::Read | Right::Append) {
            properties_to_check.push(urls::WRITE.to_string());
        }

        for prop in properties_to_check {
            if let Ok(arr_val) = resource.get(&prop) {
                for s in arr_val.to_subjects(None)? {
                    match s.as_str() {
                        // Before the arm below, which would match a caller
                        // that is the public agent itself.
                        urls::PUBLIC_AGENT if walk.own_only => {}
                        urls::PUBLIC_AGENT => {
                            return Ok(format!(
                                "PublicAgent has been granted rights in {}",
                                resource.get_subject()
                            ));
                        }
                        agent => {
                            if normalize_agent(store, agent) == normalized_for_agent {
                                return Ok(format!(
                                    "Right has been explicitly set in {}",
                                    resource.get_subject()
                                ));
                            }
                        }
                    };
                }
            }
        }

        // Try the parents recursively. The parent *subject* is known from
        // propvals, so a cached verdict skips the fetch entirely — without
        // this, every member of a listing pays a full `get_resource` of the
        // same parent even though the memo already has the answer.
        tracing::debug!(
            subject = %resource.get_subject(),
            "rights walk: no explicit grant here, ascending to parent"
        );
        match resource.get(urls::PARENT) {
            Ok(parent_val) => {
                let parent_subject = crate::Subject::from(parent_val.to_string());
                if resource.get_subject() == &parent_subject {
                    tracing::warn!(
                        subject = %resource.get_subject(),
                        "rights walk TERMINATED: circular parent (parent = same resource)"
                    );
                } else {
                    match cached_outcome(cache, right, &parent_subject) {
                        Some(true) => return Ok(cached_allow_msg()),
                        Some(false) => {
                            return Err(cached_deny_err(right, for_agent_enum));
                        }
                        None => match fetch_for_rights(store, &parent_subject).await {
                            Ok(parent) => {
                                tracing::debug!(
                                    subject = %resource.get_subject(),
                                    parent = %parent.get_subject(),
                                    "rights walk: ascending"
                                );
                                return check_rights_step(
                                    store,
                                    &parent,
                                    for_agent_enum,
                                    right,
                                    cache,
                                    walk,
                                    depth + 1,
                                )
                                .await;
                            }
                            Err(parent_err) => {
                                tracing::warn!(
                                    subject = %resource.get_subject(),
                                    agent = %for_agent,
                                    ?right,
                                    parent_err = %parent_err,
                                    "rights walk TERMINATED: parent fetch failed (this is where the 401 originates)"
                                );
                            }
                        },
                    }
                }
            }
            Err(parent_err) => {
                // Once per resource that a sync leaves out, so not a warning.
                tracing::debug!(
                    subject = %resource.get_subject(),
                    agent = %for_agent,
                    ?right,
                    parent_err = %parent_err,
                    "rights walk TERMINATED: no parent (this is where the 401 originates)"
                );
            }
        }
        // No parent held here to ask. The `drive` stamp stands in for it: a
        // child can arrive before its parent under concurrent creation, and
        // the drive's grants are what the missing chain leads to. It does not
        // stand in for a parent that is here and refuses, because the stamp of
        // something inside a moved folder still names the old drive.
        if let Ok(drive_val) = resource.get(urls::DRIVE_PROP) {
            let drive_subject = crate::Subject::from(drive_val.to_string());
            if &drive_subject != resource.get_subject() {
                match cached_outcome(cache, right, &drive_subject) {
                    Some(true) => return Ok(cached_allow_msg()),
                    Some(false) => {}
                    None => {
                        if let Ok(drive_res) = fetch_for_rights(store, &drive_subject).await {
                            return check_rights_step(
                                store,
                                &drive_res,
                                for_agent_enum,
                                right,
                                cache,
                                walk,
                                depth + 1,
                            )
                            .await;
                        }
                    }
                }
            }
        }

        Err(no_right_err(right, for_agent_enum))
    })
}

#[cfg(test)]
mod test {
    // use super::*;
    use crate::{datatype::DataType, Storelike, Value};

    /// End-to-end guard for the migration's biggest rights hazard.
    ///
    /// A pre-DID store records grants as `internal:/agents/{pubkey}` (the
    /// localized form of `https://server/agents/{pubkey}`), but the same user
    /// signs in as `did:ad:agent:{pubkey}`. Rights are matched by string
    /// equality, so an untranslated grant means the resource's own owner is
    /// refused — and because the walk then ascends and fails closed, the
    /// failure is a silent 401 rather than anything that looks like a bug.
    #[tokio::test]
    #[cfg(feature = "db")]
    async fn legacy_internal_agent_grant_still_authorizes_its_did() {
        use crate::agents::ForAgent;
        use crate::hierarchy::{check_rights, Right};

        let store = crate::db::Db::init_temp("legacy_agent_grant_rights")
            .await
            .unwrap();
        crate::test_utils::setup_test_env(&store).await.unwrap();

        // A real production-shaped key: standard base64, with a `/` in it.
        let pubkey = "+/UHiCrMCWr7O5waaKRPJ5Pq90T8ncocNkH0kYihCFM=";

        let mut resource = crate::Resource::new_instance(crate::urls::TAG, &store)
            .await
            .unwrap();
        resource
            .set(
                crate::urls::SHORTNAME.into(),
                Value::Slug("owned".into()),
                &store,
            )
            .await
            .unwrap();
        // The grant exactly as a migrated store holds it.
        resource
            .push(
                crate::urls::WRITE,
                format!("internal:/agents/{pubkey}").as_str().into(),
                true,
            )
            .unwrap();
        resource.save_locally(&store).await.unwrap();

        // ...and the agent exactly as it signs in today.
        let signed_in = ForAgent::AgentSubject(format!("did:ad:agent:{pubkey}").as_str().into());

        check_rights(&store, &resource, &signed_in, Right::Write)
            .await
            .expect("the legacy grant names this very key — its owner must keep write access");
    }

    /// Anyone can read an agent; only its owner can write it.
    ///
    /// Field bug (2026-08-17): two people on a shared drive saw each other's
    /// names only in presence, which carries the name in its own payload.
    /// Everywhere else — chat avatars, member lists, "Show profile" — resolves
    /// the agent resource, and that read was refused: an agent grants `read` to
    /// nobody but itself and belongs to no drive, so no grant could reach it.
    #[tokio::test]
    #[cfg(feature = "db")]
    async fn agents_are_readable_by_anyone_but_writable_only_by_their_owner() {
        use crate::agents::ForAgent;
        use crate::hierarchy::{check_rights, Right};

        let store = crate::db::Db::init_temp("agents_are_public").await.unwrap();
        crate::test_utils::setup_test_env(&store).await.unwrap();

        let owner_key = "+/UHiCrMCWr7O5waaKRPJ5Pq90T8ncocNkH0kYihCFM=";
        let owner = format!("did:ad:agent:{owner_key}");

        let mut agent_resource = crate::Resource::new(owner.as_str().into());
        agent_resource
            .set(
                crate::urls::NAME.into(),
                Value::String("Their Display Name".into()),
                &store,
            )
            .await
            .unwrap();
        agent_resource.save_locally(&store).await.unwrap();

        let someone_else = ForAgent::AgentSubject(
            "did:ad:agent:9Bx1xRXvB1jVHYqYcSCbnR3T9pMGHYnvXQFmJ4wMPBw=".into(),
        );

        check_rights(&store, &agent_resource, &someone_else, Right::Read)
            .await
            .expect("an agent's identity is public — otherwise nobody can show anyone's name");

        assert!(
            check_rights(&store, &agent_resource, &someone_else, Right::Write)
                .await
                .is_err(),
            "reading an agent must not imply editing it",
        );

        // A grant stored in the Agent resource does not widen that: an
        // identity is written by its own key only.
        agent_resource
            .set(
                crate::urls::WRITE.into(),
                Value::from(vec![someone_else.to_string()]),
                &store,
            )
            .await
            .unwrap();
        agent_resource.save_locally(&store).await.unwrap();
        assert!(
            check_rights(&store, &agent_resource, &someone_else, Right::Write)
                .await
                .is_err(),
            "a write grant on an Agent resource gives no one else write",
        );
        check_rights(
            &store,
            &agent_resource,
            &ForAgent::AgentSubject(owner.as_str().into()),
            Right::Write,
        )
        .await
        .expect("the owner keeps write");
    }

    // The end-to-end checks for a malicious genesis (granting itself `write`
    // to append under someone else's drive, or squatting another agent's
    // `did:ad:agent:` resource) live in `commit::test`, next to the other
    // signed-commit tests.

    mod auth_impact {
        use super::super::classify_auth_impact;
        use crate::urls;
        use std::collections::HashSet;

        fn props(items: &[&str]) -> HashSet<String> {
            items.iter().map(|s| s.to_string()).collect()
        }

        #[test]
        fn ordinary_content_change_is_not_critical() {
            // A commit that only touches description / name defines no authority.
            let impact =
                classify_auth_impact(&props(&[urls::DESCRIPTION, urls::NAME]), false, false);
            assert!(!impact.is_critical());
            assert_eq!(impact, Default::default());
        }

        #[test]
        fn a_read_grant_is_a_read_impact() {
            let impact = classify_auth_impact(&props(&[urls::READ]), false, false);
            assert!(impact.read);
            assert!(impact.is_critical());
            // Granting read says nothing about write/append/parent.
            assert!(!impact.write && !impact.append && !impact.parent);
        }

        #[test]
        fn a_write_grant_is_a_write_impact() {
            let impact = classify_auth_impact(&props(&[urls::WRITE]), false, false);
            assert!(impact.write && impact.is_critical());
        }

        #[test]
        fn an_append_grant_is_an_append_impact() {
            let impact = classify_auth_impact(&props(&[urls::APPEND]), false, false);
            assert!(impact.append && impact.is_critical());
        }

        #[test]
        fn a_reparent_changes_inherited_rights_and_is_critical() {
            let impact = classify_auth_impact(&props(&[urls::PARENT]), false, false);
            assert!(impact.parent && impact.is_critical());
        }

        #[test]
        fn a_retention_change_is_critical() {
            let impact = classify_auth_impact(&props(&[urls::RETENTION]), false, false);
            assert!(impact.retention && impact.is_critical());
        }

        #[test]
        fn genesis_is_critical_from_the_flag_regardless_of_props() {
            // Genesis is the authority root even if its changed props are all
            // ordinary content — the label comes from the flag, not the props.
            let impact = classify_auth_impact(&props(&[urls::NAME]), true, false);
            assert!(impact.genesis && impact.is_critical());
        }

        #[test]
        fn destroy_is_critical_from_the_flag() {
            // A destroy commit carries no changed props but is auth-relevant.
            let impact = classify_auth_impact(&props(&[]), false, true);
            assert!(impact.destroy && impact.is_critical());
        }

        #[test]
        fn a_commit_can_carry_several_impacts_at_once() {
            // e.g. a genesis that also seeds read + write ACLs.
            let impact = classify_auth_impact(&props(&[urls::READ, urls::WRITE]), true, false);
            assert!(impact.genesis && impact.read && impact.write);
            assert!(!impact.parent && !impact.destroy);
            assert!(impact.is_critical());
        }
    }

    #[test]
    fn display_right() {
        let read = super::Right::Read;
        assert_eq!(read.to_string(), super::urls::READ);
        let write = super::Right::Write;
        assert_eq!(write.to_string(), super::urls::WRITE);
    }

    #[tokio::test]
    async fn create_did_agent() {
        let store = crate::Store::init().await.unwrap();
        store.populate().await.unwrap();
        let agent = store.create_agent(Some("test_actor")).await.unwrap();
        store.set_default_agent(agent.clone());

        // Create a drive first so we have a valid parent with write rights
        let drive_did = crate::test_utils::create_test_drive(&store).await.unwrap();

        let subject = "https://localhost/test-did-agent";
        let mut commitbuilder = crate::commit::CommitBuilder::new(subject.into());
        commitbuilder.set(
            crate::urls::DESCRIPTION.into(),
            Value::new("Some value", &DataType::Markdown).unwrap(),
        );
        commitbuilder.set(crate::urls::PARENT.into(), Value::AtomicUrl(drive_did));
        let resource = crate::Resource::new(subject.into());
        let commit = commitbuilder.sign(&agent, &store, &resource).await.unwrap();
        let opts = crate::commit::CommitOpts {
            validate_schema: false,
            validate_constraints: false,
            validate_signature: false,
            validate_timestamp: true,
            validate_rights: true,
            validate_loro_causality: false,
            update_index: true,
            validate_for_agent: Some(agent.subject.to_string()),
            source_id: None,
        };
        store.apply_commit(commit, &opts).await.unwrap();
    }

    /// The classifier reads `changed_props`; this pins the assumption it rests
    /// on — that editing a resource's `read` ACL really does surface `read` in
    /// a real commit's changed props (and that a later edit is not genesis).
    #[tokio::test]
    async fn a_real_read_grant_commit_is_labelled_read_critical() {
        let store = crate::Store::init().await.unwrap();
        store.populate().await.unwrap();
        let agent = store.create_agent(Some("granter")).await.unwrap();
        store.set_default_agent(agent.clone());
        let drive_did = crate::test_utils::create_test_drive(&store).await.unwrap();

        let opts = crate::commit::CommitOpts {
            validate_schema: false,
            validate_constraints: false,
            validate_signature: false,
            validate_timestamp: true,
            validate_rights: true,
            validate_loro_causality: false,
            update_index: true,
            validate_for_agent: Some(agent.subject.to_string()),
            source_id: None,
        };

        // Genesis: create a resource under the drive.
        let subject = "https://localhost/granted-thing";
        let mut genesis = crate::commit::CommitBuilder::new(subject.into());
        genesis.set(
            crate::urls::PARENT.into(),
            Value::AtomicUrl(drive_did.clone()),
        );
        genesis.set(
            crate::urls::DESCRIPTION.into(),
            Value::new("x", &DataType::Markdown).unwrap(),
        );
        let commit = genesis
            .sign(&agent, &store, &crate::Resource::new(subject.into()))
            .await
            .unwrap();
        store.apply_commit(commit, &opts).await.unwrap();

        // A later, non-genesis commit that edits the `read` ACL.
        let current = store.get_resource(&subject.into()).await.unwrap();
        let mut grant = crate::commit::CommitBuilder::new(subject.into());
        grant.set(
            crate::urls::READ.into(),
            Value::ResourceArray(vec![crate::urls::PUBLIC_AGENT.into()]),
        );
        let commit = grant.sign(&agent, &store, &current).await.unwrap();
        let response = store.apply_commit(commit, &opts).await.unwrap();

        let impact = response.auth_impact();
        assert!(
            impact.read,
            "editing the read ACL must be labelled a read impact; changed_props={:?}",
            response.changed_props
        );
        assert!(impact.is_critical());
        assert!(!impact.genesis, "a later edit is not genesis");
    }

    /// Moving a resource out of a publicly readable drive and into a private
    /// one must revoke public read. The `drive` propval is a rights shortcut,
    /// so it has to track the resource's current parent, not the one it had at
    /// genesis.
    #[tokio::test]
    async fn moving_a_resource_to_a_private_drive_revokes_public_read() {
        let store = crate::Store::init().await.unwrap();
        store.populate().await.unwrap();
        let agent = store.create_agent(Some("mover")).await.unwrap();
        store.set_default_agent(agent.clone());

        let opts = crate::commit::CommitOpts {
            validate_schema: false,
            validate_constraints: false,
            validate_signature: false,
            validate_timestamp: true,
            validate_rights: true,
            validate_loro_causality: false,
            update_index: true,
            validate_for_agent: Some(agent.subject.to_string()),
            source_id: None,
        };

        // A public drive (anyone may read) and a private one (only the agent).
        let public_drive = crate::test_utils::create_test_drive(&store).await.unwrap();
        let mut drive_res = store.get_resource(&public_drive).await.unwrap();
        drive_res
            .push(crate::urls::READ, crate::urls::PUBLIC_AGENT.into(), true)
            .unwrap();
        drive_res.save_locally(&store).await.unwrap();

        let private_drive = crate::test_utils::create_test_drive(&store).await.unwrap();

        // Genesis a DID resource under the public drive. It must be a DID, since
        // that is what gets the `drive` rights-shortcut stamp.
        let mut post = crate::Resource::new("did:ad:placeholder".into());
        post.set(
            crate::urls::PARENT.into(),
            Value::AtomicUrl(public_drive.clone()),
            &store,
        )
        .await
        .unwrap();
        post.set(
            crate::urls::DESCRIPTION.into(),
            Value::new("a draft", &DataType::Markdown).unwrap(),
            &store,
        )
        .await
        .unwrap();
        // Clients stamp `drive` at genesis (create_did / browser newResource).
        post.set(
            crate::urls::DRIVE_PROP.into(),
            Value::AtomicUrl(public_drive.clone()),
            &store,
        )
        .await
        .unwrap();
        let subject = post
            .save_as_genesis(&store)
            .await
            .unwrap()
            .resource_new
            .unwrap()
            .get_subject()
            .clone();

        let resource = store.get_resource(&subject).await.unwrap();
        assert_eq!(
            resource.get(crate::urls::DRIVE_PROP).unwrap().to_string(),
            public_drive.to_string(),
            "sanity: genesis stamps the drive"
        );
        assert!(
            super::check_read(&store, &resource, &crate::agents::ForAgent::Public)
                .await
                .is_ok(),
            "sanity: a resource on a public drive is publicly readable"
        );

        // Move it to the private drive.
        let current = store.get_resource(&subject).await.unwrap();
        let mut move_commit = crate::commit::CommitBuilder::new(subject.clone());
        move_commit.set(
            crate::urls::PARENT.into(),
            Value::AtomicUrl(private_drive.clone()),
        );
        let commit = move_commit.sign(&agent, &store, &current).await.unwrap();
        store.apply_commit(commit, &opts).await.unwrap();

        let moved = store.get_resource(&subject).await.unwrap();
        assert_eq!(
            moved.get(crate::urls::PARENT).unwrap().to_string(),
            private_drive.to_string(),
            "sanity: the move landed"
        );

        let public_read = super::check_read(&store, &moved, &crate::agents::ForAgent::Public).await;
        assert!(
            public_read.is_err(),
            "a resource moved to a private drive must not stay publicly readable. \
             drive stamp is still {:?}; check_read said: {:?}",
            moved.get(crate::urls::DRIVE_PROP).map(|v| v.to_string()),
            public_read
        );
    }

    /// The CMS publication model: one drive that is *not* publicly readable,
    /// holding a public folder and a private drafts folder. Publishing and
    /// unpublishing are re-parenting between the two, so the public/private
    /// boundary is a real authorization boundary rather than a status label.
    /// Rights for everybody, on the resource or on any parent, are not rights
    /// of the agent itself. Rights by name are, wherever they are granted.
    #[tokio::test]
    async fn own_rights_leave_out_what_everybody_may_do() {
        use super::{check_own_rights, check_rights, Right};
        use crate::{agents::ForAgent, urls, Resource};

        let store = crate::Store::init().await.unwrap();
        store.populate().await.unwrap();
        let node = store.create_agent(Some("node")).await.unwrap();
        store.set_default_agent(node);
        let reader = store.create_agent(Some("reader")).await.unwrap();
        let writer = store.create_agent(Some("writer")).await.unwrap();
        let stranger = store.create_agent(Some("stranger")).await.unwrap();

        let everyone_and = |agent: &crate::agents::Agent| {
            Value::ResourceArray(vec![
                urls::PUBLIC_AGENT.into(),
                agent.subject.to_string().into(),
            ])
        };
        let mut drive = Resource::new("internal:/own-drive".into());
        drive
            .set_unsafe(urls::READ.into(), everyone_and(&reader))
            .unwrap();
        drive
            .set_unsafe(urls::WRITE.into(), everyone_and(&writer))
            .unwrap();
        store.add_resource(&drive).await.unwrap();
        let mut folder = Resource::new("internal:/own-folder".into());
        folder
            .set_unsafe(
                urls::PARENT.into(),
                Value::AtomicUrl(drive.get_subject().clone()),
            )
            .unwrap();
        folder
            .set_unsafe(
                urls::WRITE.into(),
                Value::ResourceArray(vec![urls::PUBLIC_AGENT.into()]),
            )
            .unwrap();
        store.add_resource(&folder).await.unwrap();
        let mut page = Resource::new("internal:/own-page".into());
        page.set_unsafe(
            urls::PARENT.into(),
            Value::AtomicUrl(folder.get_subject().clone()),
        )
        .unwrap();
        store.add_resource(&page).await.unwrap();

        let cases = [
            (ForAgent::from(&reader), true, false),
            (ForAgent::from(&writer), true, true),
            (ForAgent::from(&stranger), false, false),
            (ForAgent::Public, false, false),
        ];
        for resource in [&drive, &folder, &page] {
            for (agent, reads, writes) in &cases {
                for (right, own) in [(Right::Read, reads), (Right::Write, writes)] {
                    let what = format!("{right:?} on {} for {agent}", resource.get_subject());
                    assert!(
                        check_rights(&store, resource, agent, right).await.is_ok(),
                        "everybody has {what}"
                    );
                    assert_eq!(
                        check_own_rights(&store, resource, agent, right)
                            .await
                            .is_ok(),
                        *own,
                        "{what}"
                    );
                }
            }
        }

        // Anyone may read an Agent, which makes nobody its own reader.
        let agent = store.get_resource(&reader.subject).await.unwrap();
        for (who, own) in [(&stranger, false), (&reader, true)] {
            let who = ForAgent::from(who);
            let allowed = check_own_rights(&store, &agent, &who, Right::Read).await;
            assert_eq!(allowed.is_ok(), own, "{who}");
        }
    }

    #[tokio::test]
    async fn a_public_folder_in_a_private_drive_publishes_only_its_own_children() {
        let store = crate::Store::init().await.unwrap();
        store.populate().await.unwrap();
        let agent = store.create_agent(Some("editor")).await.unwrap();
        store.set_default_agent(agent.clone());

        let opts = crate::commit::CommitOpts {
            validate_schema: false,
            validate_constraints: false,
            validate_signature: false,
            validate_timestamp: true,
            validate_rights: true,
            validate_loro_causality: false,
            update_index: true,
            validate_for_agent: Some(agent.subject.to_string()),
            source_id: None,
        };

        // The drive itself is NOT publicly readable.
        let drive = crate::test_utils::create_test_drive(&store).await.unwrap();

        let make_child = |parent: crate::Subject, public: bool| {
            let store = &store;
            async move {
                let mut res = crate::Resource::new("did:ad:placeholder".into());
                res.set(crate::urls::PARENT.into(), Value::AtomicUrl(parent), store)
                    .await
                    .unwrap();
                if public {
                    res.set(
                        crate::urls::READ.into(),
                        Value::ResourceArray(vec![crate::urls::PUBLIC_AGENT.into()]),
                        store,
                    )
                    .await
                    .unwrap();
                }

                res.save_as_genesis(store)
                    .await
                    .unwrap()
                    .resource_new
                    .unwrap()
                    .get_subject()
                    .clone()
            }
        };

        // A public site folder and a private drafts folder, both on that drive.
        let site_folder = make_child(drive.clone(), true).await;
        let drafts_folder = make_child(drive.clone(), false).await;

        let published = make_child(site_folder.clone(), false).await;
        let draft = make_child(drafts_folder.clone(), false).await;

        let can_read = |subject: crate::Subject| {
            let store = &store;
            async move {
                let res = store.get_resource(&subject).await.unwrap();
                super::check_read(store, &res, &crate::agents::ForAgent::Public)
                    .await
                    .is_ok()
            }
        };

        assert!(
            !can_read(drive.clone()).await,
            "the drive itself must stay private"
        );
        assert!(
            can_read(published.clone()).await,
            "a child of the public folder inherits public read"
        );
        assert!(
            !can_read(draft.clone()).await,
            "a draft in the same drive, outside the public folder, must NOT be publicly readable"
        );

        // Publish: re-parent the draft into the public folder.
        let current = store.get_resource(&draft).await.unwrap();
        let mut publish = crate::commit::CommitBuilder::new(draft.clone());
        publish.set(
            crate::urls::PARENT.into(),
            Value::AtomicUrl(site_folder.clone()),
        );
        let commit = publish.sign(&agent, &store, &current).await.unwrap();
        store.apply_commit(commit, &opts).await.unwrap();

        assert!(
            can_read(draft.clone()).await,
            "publishing by re-parenting into the public folder must grant public read"
        );

        // Unpublish: move it back out.
        let current = store.get_resource(&draft).await.unwrap();
        let mut unpublish = crate::commit::CommitBuilder::new(draft.clone());
        unpublish.set(
            crate::urls::PARENT.into(),
            Value::AtomicUrl(drafts_folder.clone()),
        );
        let commit = unpublish.sign(&agent, &store, &current).await.unwrap();
        store.apply_commit(commit, &opts).await.unwrap();

        assert!(
            !can_read(draft.clone()).await,
            "unpublishing by re-parenting out of the public folder must revoke public read"
        );
    }

    /// Creation needs `append` on the parent. Moving an existing resource must
    /// need it on the new parent too, otherwise "create in your own drive,
    /// then move" lands content in a drive the signer has no rights on.
    #[tokio::test]
    async fn moving_a_resource_needs_append_on_the_new_parent() {
        let store = crate::Store::init().await.unwrap();
        store.populate().await.unwrap();
        let a = store.create_agent(Some("agent-a")).await.unwrap();
        let b = store.create_agent(Some("agent-b")).await.unwrap();

        let opts_for = |agent: &crate::agents::Agent| crate::commit::CommitOpts {
            validate_schema: false,
            validate_constraints: false,
            validate_signature: false,
            validate_timestamp: true,
            validate_rights: true,
            validate_loro_causality: false,
            update_index: true,
            validate_for_agent: Some(agent.subject.to_string()),
            source_id: None,
        };

        // A drive owned by the default agent, writable by `extra_writers` too.
        let make_drive = |owner: crate::agents::Agent, extra_writers: Vec<crate::Subject>| {
            let store = &store;
            async move {
                store.set_default_agent(owner.clone());
                let mut drive = crate::Resource::new("did:ad:placeholder".into());
                drive
                    .set(
                        crate::urls::IS_A.into(),
                        Value::ResourceArray(vec![crate::urls::DRIVE.into()]),
                        store,
                    )
                    .await
                    .unwrap();
                let mut writers: Vec<crate::Subject> = vec![owner.subject.clone()];
                writers.extend(extra_writers);
                drive
                    .set(
                        crate::urls::WRITE.into(),
                        Value::ResourceArray(writers.into_iter().map(Into::into).collect()),
                        store,
                    )
                    .await
                    .unwrap();
                drive
                    .save_as_genesis(store)
                    .await
                    .unwrap()
                    .resource_new
                    .unwrap()
                    .get_subject()
                    .clone()
            }
        };
        let make_child = |owner: crate::agents::Agent, parent: crate::Subject| {
            let store = &store;
            async move {
                store.set_default_agent(owner);
                let mut res = crate::Resource::new("did:ad:placeholder".into());
                res.set(crate::urls::PARENT.into(), Value::AtomicUrl(parent), store)
                    .await
                    .unwrap();
                res.save_as_genesis(store)
                    .await
                    .unwrap()
                    .resource_new
                    .unwrap()
                    .get_subject()
                    .clone()
            }
        };

        let drive_a = make_drive(a.clone(), vec![]).await;
        let drive_b = make_drive(b.clone(), vec![]).await;
        let drive_shared = make_drive(b.clone(), vec![a.subject.clone()]).await;
        let x = make_child(a.clone(), drive_a.clone()).await;
        let folder_a2 = make_child(a.clone(), drive_a.clone()).await;
        let folder_b = make_child(b.clone(), drive_b.clone()).await;
        let folder_shared = make_child(b.clone(), drive_shared.clone()).await;

        let move_to = |parent: crate::Subject| {
            let store = &store;
            let a = &a;
            let x = &x;
            let opts = opts_for(a);
            async move {
                let current = store.get_resource(x).await.unwrap();
                let mut mv = crate::commit::CommitBuilder::new(x.clone());
                mv.set(crate::urls::PARENT.into(), Value::AtomicUrl(parent));
                let commit = mv.sign(a, store, &current).await.unwrap();
                store.apply_commit(commit, &opts).await
            }
        };

        let refused = move_to(folder_b.clone()).await;
        assert!(
            refused.is_err(),
            "agent A has no append on B's folder; moving a resource there must be refused"
        );
        assert_eq!(
            refused.unwrap_err().code,
            crate::sync::protocol::error_code::UNAUTHORIZED_WRITE,
            "a refused move is an unauthorized write, whatever the wording"
        );
        let still = store.get_resource(&x).await.unwrap();
        assert_eq!(
            still.get(crate::urls::PARENT).unwrap().to_string(),
            drive_a.to_string(),
            "a refused move must leave the parent alone"
        );

        move_to(folder_a2.clone())
            .await
            .expect("moving inside a drive the signer owns is allowed");
        move_to(folder_shared.clone())
            .await
            .expect("moving to a folder the signer may append to is allowed");
    }

    /// Stores `subject` as given, without a commit, and returns it.
    #[cfg(feature = "db")]
    async fn seed(
        store: &crate::db::Db,
        subject: &str,
        props: &[(&str, Value)],
    ) -> crate::Resource {
        let mut resource = crate::Resource::new(subject.into());
        for (prop, value) in props {
            resource
                .set_unsafe((*prop).to_string(), value.clone())
                .unwrap();
        }
        store
            .add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
        store.get_resource(&subject.into()).await.unwrap()
    }

    #[cfg(feature = "db")]
    fn url(subject: &str) -> Value {
        Value::AtomicUrl(subject.into())
    }

    #[cfg(feature = "db")]
    fn public_read() -> Value {
        Value::ResourceArray(vec![crate::urls::PUBLIC_AGENT.into()])
    }

    /// A chain of `len` resources below a publicly readable root, stored as
    /// they are. Returns the subjects from the root (index 0) downwards.
    #[cfg(feature = "db")]
    async fn seed_chain(store: &crate::db::Db, name: &str, len: usize) -> Vec<String> {
        let mut subjects = vec![format!("did:ad:{name}-0")];
        seed(store, &subjects[0], &[(crate::urls::READ, public_read())]).await;
        for level in 1..=len {
            let subject = format!("did:ad:{name}-{level}");
            seed(
                store,
                &subject,
                &[(crate::urls::PARENT, url(&subjects[level - 1]))],
            )
            .await;
            subjects.push(subject);
        }
        subjects
    }

    /// Parent chains are bounded: a rights check on resources whose parents
    /// refer to each other ends, and ends in a denial.
    #[tokio::test]
    #[cfg(feature = "db")]
    // Only catches a loop that never ends; a busy CI machine needed more
    // than 30 s for the honest run.
    #[ntest::timeout(120000)]
    async fn rights_check_on_a_parent_loop_ends_in_a_denial() {
        use crate::agents::ForAgent;
        use crate::hierarchy::{check_read, check_rights_cached, check_write, Right, RightsCache};

        let store = crate::db::Db::init_temp("rights_parent_loop")
            .await
            .unwrap();
        crate::test_utils::setup_test_env(&store).await.unwrap();
        let (a, b, c) = ("did:ad:loop-a", "did:ad:loop-b", "did:ad:loop-c");
        // Two resources that are each other's parent, also through the
        // `drive` stamp, and a third below them.
        let res_a = seed(
            &store,
            a,
            &[
                (crate::urls::PARENT, url(b)),
                (crate::urls::DRIVE_PROP, url(b)),
            ],
        )
        .await;
        let res_b = seed(
            &store,
            b,
            &[
                (crate::urls::PARENT, url(a)),
                (crate::urls::DRIVE_PROP, url(a)),
            ],
        )
        .await;
        let res_c = seed(&store, c, &[(crate::urls::PARENT, url(a))]).await;

        let agent = ForAgent::AgentSubject("did:ad:agent:someone".into());
        for resource in [&res_a, &res_b, &res_c] {
            let err = check_read(&store, resource, &ForAgent::Public)
                .await
                .expect_err("a loop grants nothing");
            assert!(
                matches!(
                    err.error_type,
                    crate::errors::AtomicErrorType::UnauthorizedError
                ),
                "{err}"
            );
            check_write(&store, resource, &agent)
                .await
                .expect_err("a loop grants nothing");
            let cache = std::sync::Mutex::new(RightsCache::default());
            check_rights_cached(&store, resource, &agent, Right::Append, Some(&cache))
                .await
                .expect_err("a loop grants nothing, with a cache too");
        }

        // The ancestor walk for other callers is bounded as well.
        let tree = res_c.get_parent_tree(&store).await.unwrap();
        assert_eq!(tree.len(), 2, "each ancestor is listed once");

        // A grant on the resource itself is found before any ascent.
        let granted = seed(
            &store,
            c,
            &[
                (crate::urls::PARENT, url(a)),
                (crate::urls::READ, public_read()),
            ],
        )
        .await;
        check_read(&store, &granted, &ForAgent::Public)
            .await
            .expect("an explicit grant still counts");
    }

    /// A deep but sane tree keeps working; past the depth bound rights are
    /// denied instead of the walk going on.
    #[tokio::test]
    #[cfg(feature = "db")]
    #[ntest::timeout(60000)]
    async fn rights_are_inherited_through_deep_trees_up_to_the_depth_bound() {
        use crate::agents::ForAgent;
        use crate::hierarchy::{check_read, MAX_RIGHTS_DEPTH};

        let store = crate::db::Db::init_temp("rights_depth_bound")
            .await
            .unwrap();
        crate::test_utils::setup_test_env(&store).await.unwrap();
        let chain = seed_chain(&store, "deep", 600).await;
        let at = |level: usize| {
            let subject: crate::Subject = chain[level].as_str().into();
            let store = &store;
            async move { store.get_resource(&subject).await.unwrap() }
        };

        for level in [1, 30, MAX_RIGHTS_DEPTH] {
            check_read(&store, &at(level).await, &ForAgent::Public)
                .await
                .unwrap_or_else(|e| panic!("level {level} inherits the root's grant: {e}"));
        }
        for level in [MAX_RIGHTS_DEPTH + 1, 100, 600] {
            let err = check_read(&store, &at(level).await, &ForAgent::Public)
                .await
                .expect_err("past the bound nothing is inherited");
            assert!(err.to_string().contains("deeper than"), "{level}: {err}");
        }
        assert_eq!(
            at(600).await.get_parent_tree(&store).await.unwrap().len(),
            MAX_RIGHTS_DEPTH
        );
    }

    /// What makes a resource a Commit is its identity. A `subject` property
    /// on any other resource changes nothing about who may read or write it.
    #[tokio::test]
    #[cfg(feature = "db")]
    async fn a_subject_property_does_not_change_rights() {
        use crate::agents::ForAgent;
        use crate::hierarchy::{check_append, check_read, check_write, is_commit_resource};

        let store = crate::db::Db::init_temp("rights_subject_prop")
            .await
            .unwrap();
        crate::test_utils::setup_test_env(&store).await.unwrap();
        let owner = "did:ad:agent:+/UHiCrMCWr7O5waaKRPJ5Pq90T8ncocNkH0kYihCFM=";
        let owner_agent = ForAgent::AgentSubject(owner.into());
        let stranger = ForAgent::AgentSubject("did:ad:agent:someone-else".into());
        let writers = Value::ResourceArray(vec![owner.into()]);

        seed(&store, "did:ad:open", &[(crate::urls::READ, public_read())]).await;
        let plain = seed(
            &store,
            "did:ad:closed",
            &[(crate::urls::WRITE, writers.clone())],
        )
        .await;
        let with_subject = seed(
            &store,
            "did:ad:closed-with-subject",
            &[
                (crate::urls::WRITE, writers.clone()),
                (crate::urls::SUBJECT, url("did:ad:open")),
                (
                    crate::urls::IS_A,
                    Value::ResourceArray(vec![crate::urls::COMMIT.into()]),
                ),
            ],
        )
        .await;
        let child = seed(
            &store,
            "did:ad:closed-child",
            &[(crate::urls::PARENT, url("did:ad:closed-with-subject"))],
        )
        .await;

        assert!(!is_commit_resource(&with_subject));
        for resource in [&plain, &with_subject] {
            check_read(&store, resource, &ForAgent::Public)
                .await
                .expect_err("not public");
            check_read(&store, resource, &stranger)
                .await
                .expect_err("not shared");
            check_read(&store, resource, &owner_agent).await.unwrap();
            check_write(&store, resource, &owner_agent).await.unwrap();
        }
        check_append(&store, &child, &owner_agent).await.unwrap();
        check_read(&store, &child, &ForAgent::Public)
            .await
            .expect_err("the parent's `subject` shares nothing");
    }

    /// Commits keep their rights: readable by whoever may read the resource
    /// they are about, and never writable or appendable.
    #[tokio::test]
    #[cfg(feature = "db")]
    async fn commits_follow_their_target_for_reading_and_stay_immutable() {
        use crate::agents::ForAgent;
        use crate::hierarchy::{check_read, check_rights, check_write, is_commit_resource, Right};

        let store = crate::db::Db::init_temp("rights_commits").await.unwrap();
        crate::test_utils::setup_test_env(&store).await.unwrap();
        let owner = "did:ad:agent:+/UHiCrMCWr7O5waaKRPJ5Pq90T8ncocNkH0kYihCFM=";
        let owner_agent = ForAgent::AgentSubject(owner.into());
        seed(&store, "did:ad:open", &[(crate::urls::READ, public_read())]).await;
        seed(
            &store,
            "did:ad:closed",
            &[(crate::urls::WRITE, Value::ResourceArray(vec![owner.into()]))],
        )
        .await;

        let commit_class = Value::ResourceArray(vec![crate::urls::COMMIT.into()]);
        let commit = |subject: &str, target: &str| {
            let mut resource = crate::Resource::new(subject.into());
            resource
                .set_unsafe(crate::urls::IS_A.into(), commit_class.clone())
                .unwrap();
            resource
                .set_unsafe(crate::urls::SUBJECT.into(), url(target))
                .unwrap();
            resource
        };

        for subject in [
            "did:ad:commit:c2lnbmF0dXJl",
            "atomic:commit:c2lnbmF0dXJl",
            "internal:/commits/c2lnbmF0dXJl",
            "https://example.test/commits/c2lnbmF0dXJl",
        ] {
            let open = commit(subject, "did:ad:open");
            let closed = commit(subject, "did:ad:closed");
            assert!(is_commit_resource(&open), "{subject}");

            check_read(&store, &open, &ForAgent::Public)
                .await
                .unwrap_or_else(|e| panic!("{subject}: readable like its target: {e}"));
            check_read(&store, &closed, &ForAgent::Public)
                .await
                .expect_err("not readable when its target is not");
            check_read(&store, &closed, &owner_agent).await.unwrap();

            let err = check_write(&store, &closed, &owner_agent)
                .await
                .expect_err("commits are immutable");
            assert_eq!(
                err.code,
                crate::sync::protocol::error_code::IMMUTABLE_COMMIT
            );
            check_rights(&store, &closed, &owner_agent, Right::Append)
                .await
                .expect_err("commits have no children");
        }

        // A commit-looking path alone, without the class, is an ordinary resource.
        let mut plain = crate::Resource::new("internal:/commits/notes".into());
        plain
            .set_unsafe(crate::urls::SUBJECT.into(), url("did:ad:open"))
            .unwrap();
        assert!(!is_commit_resource(&plain));
    }
}
