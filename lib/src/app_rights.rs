//! The rule for an app's writes outside its own data.
//!
//! An app agent writes its own data (under the app or Installation it signs
//! for) freely. Anywhere else it writes only because a person put it on a
//! resource's `write`: a table it is a tab on, a connected service. Through
//! such a grant it may change data, never the rights or the place of what it
//! reaches. Otherwise it could widen its own grant, which taking the agent off
//! the `write` list again cannot undo, or move rows out from under the person
//! who granted it. An invite signed by an app gives rights too, so it is only
//! for the app's own data (`Db::refuse_app_invite`).
//!
//! A grant on a table is for its rows. The table itself (its name, its row
//! class, deleting it) and its views stay the person's, except the view that is
//! the app's own tab there ([`refuse_table_itself`]).
//!
//! What an app or Installation may do is changed only by a person: its rights,
//! its place, what was approved when it was installed and which release it is
//! (`Db::refuse_installed`). Deleting it is such a change too, and so is
//! deleting, moving or sharing what holds it.
//!
//! Every path that writes as an app follows this one rule: the server's
//! `StoreApplyHost` (`/app-write`, `apply`, triggers, schedules, sync) and the
//! device's `host::app_write`. Each says what its app's own data is
//! ([`AppOwnData`]); the rule is the same. What is installed, and who may do
//! what outside the app's own data or moves it in there, is also checked on every commit that is
//! applied and on state a peer sends (`Db::refuse_app_commit`,
//! `Db::refuse_app_state`), whichever way it came.

use std::{collections::HashSet, future::Future};

use serde_json::Value as Json;

use crate::{
    agents::same_agent,
    errors::{AtomicError, AtomicErrorType},
    hierarchy::StagedParents,
    sync::protocol::error_code,
    urls, Resource, Storelike, Subject, Value,
};

/// The properties that decide who may do what with a resource and what is in
/// it, and where all of it sits.
pub const RIGHTS_PROPERTIES: [&str; 4] = [urls::WRITE, urls::READ, urls::APPEND, urls::PARENT];

/// The ones of [`RIGHTS_PROPERTIES`] that a commit is held to outside the app's
/// own data. A commit's `parent` has a rule of its own ([`refuse_moving_in`]);
/// for the rest of it the hosts that write as an app decide
/// (`planning/app-table-access.md`).
pub(crate) const SHARING_PROPERTIES: [&str; 3] = [urls::WRITE, urls::READ, urls::APPEND];

/// What a person approved when they installed something: what it may do and
/// which release it is.
pub const INSTALLATION_PROPERTIES: [&str; 8] = [
    urls::GRANTS,
    urls::READ_SCOPE,
    urls::WRITE_SCOPE,
    urls::CALL_SCOPE,
    urls::INSTALLATION_STATUS,
    urls::RELEASE_PROP,
    urls::RELEASE_ID,
    urls::PLUGIN_AGENT,
];

/// Whether `resource` is one of `roots` or below one, by its parents. No roots
/// means no limit.
pub async fn within(store: &impl Storelike, resource: &Resource, roots: Option<&[String]>) -> bool {
    let Some(roots) = roots else {
        return true;
    };
    let roots: Vec<String> = roots
        .iter()
        .map(|r| Subject::from(r.as_str()).pure_id())
        .collect();
    let mut current = resource.clone();
    for _ in 0..64 {
        if roots.contains(&current.get_subject().pure_id()) {
            return true;
        }
        match current.get_parent(store).await {
            Ok(parent) => current = parent,
            Err(_) => return false,
        }
    }
    false
}

/// The names in a JSON list (or an object's keys), in either encoding a client
/// may have stored it in.
pub fn json_names(resource: &Resource, property: &str) -> Option<Vec<String>> {
    let json = match resource.get(property).ok()? {
        Value::Json(json) => json.clone(),
        Value::String(s) => serde_json::from_str(s).ok()?,
        _ => return None,
    };
    match json {
        Json::Array(items) => Some(
            items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect(),
        ),
        Json::Object(map) => Some(map.keys().cloned().collect()),
        _ => None,
    }
}

/// The subtrees an Installation of `drive` lists in `scope` (its `readScope` or
/// `writeScope`). `full-drive-access` adds the drive. `None` is no limit.
pub fn scope_roots(installation: &Resource, scope: &str, drive: &str) -> Option<Vec<String>> {
    let mut roots = installation
        .get(scope)
        .ok()
        .map(|v| v.to_subjects(None).unwrap_or_default());
    let wide = json_names(installation, urls::GRANTS)
        .is_some_and(|names| names.iter().any(|n| n == "full-drive-access"));
    if wide {
        roots.get_or_insert_with(Vec::new).push(drive.to_string());
    }
    roots
}

/// The `parent` among a write's values, when it differs from `current`.
pub fn moved_to<'a>(
    mut prop_vals: impl Iterator<Item = (&'a str, &'a Json)>,
    current: &str,
) -> Option<&'a str> {
    prop_vals
        .find(|(property, _)| *property == urls::PARENT)
        .and_then(|(_, value)| value.as_str())
        .filter(|parent| *parent != current)
}

/// The properties a create or save changes. A `parent` equal to the current
/// one (a view that sends every field back) is no move, so it is left out
/// unless the write `moved`.
pub fn changed_properties<'a>(
    properties: impl Iterator<Item = &'a str>,
    moved: bool,
) -> impl Iterator<Item = &'a str> {
    properties.filter(move |p| moved || *p != urls::PARENT)
}

/// What an app agent's own data is, for one writer.
pub trait AppOwnData {
    /// Whether `subject` is the app agent's own data.
    fn is_own_data(&self, subject: &str) -> impl Future<Output = bool> + Send;
}

/// Refuses a write that changes one of [`RIGHTS_PROPERTIES`] (among `touched`)
/// of `place`, unless `place`, and a move's `new_parent`, are the app's own
/// data. Whether the app may write `new_parent` at all is the caller's
/// ordinary write check.
pub async fn refuse_rights_outside_own_data<'a>(
    owner: &(impl AppOwnData + Sync),
    place: &str,
    mut touched: impl Iterator<Item = &'a str> + Send,
    new_parent: Option<&str>,
) -> Result<(), String> {
    let Some(property) = touched.find(|p| RIGHTS_PROPERTIES.contains(p)) else {
        return Ok(());
    };
    let own = owner.is_own_data(place).await
        && match new_parent {
            Some(parent) => owner.is_own_data(parent).await,
            None => true,
        };
    if own {
        Ok(())
    } else {
        Err(outside_own_data(property))
    }
}

/// The shortnames of the properties that bind an app to what it was installed
/// from: its catalog entry, that entry's version and download, and the release
/// of a connection. Each drive has its own properties for them
/// (`catalog-app.ts`, `release_binding.rs`).
pub const ORIGIN_SHORTNAMES: [&str; 5] = [
    "app-catalog-id",
    "app-version",
    "app-module",
    "app-module-integrity",
    "plugin-connection",
];

/// A value as plain JSON in one spelling, whichever way it was stored: a
/// client that knows no datatype writes JSON as text, and an identifier has an
/// older scheme.
fn plain(value: &Value) -> Json {
    fn canonical(json: Json) -> Json {
        match json {
            Json::String(text) => Json::String(crate::identifiers::canonicalize_scheme(&text)),
            Json::Array(items) => items.into_iter().map(canonical).collect(),
            other => other,
        }
    }
    let json = crate::serialize::val_to_serde(value.clone(), "", false)
        .unwrap_or_else(|_| Json::String(value.to_string()));
    canonical(match json {
        Json::String(text) if text.starts_with(['[', '{']) => {
            serde_json::from_str(&text).unwrap_or(Json::String(text))
        }
        other => other,
    })
}

fn same_value(a: Option<&Value>, b: Option<&Value>) -> bool {
    a == b || matches!((a, b), (Some(a), Some(b)) if plain(a) == plain(b))
}

/// Whether a write by the app agent `agent` sends back what `stored` has, so
/// that there is nothing to write. Writing it again could undo what somebody
/// else changes at the same time.
///
/// A text that is spelled another way is another text, except where it holds
/// what a person decides. And what the server fills in, which agent this is,
/// is not stored for being sent back.
pub fn sends_back(stored: &Resource, property: &str, value: &Value, agent: &str) -> bool {
    let Ok(was) = stored.get(property) else {
        return property == urls::PLUGIN_AGENT && same_agent(&value.to_string(), agent);
    };
    let is_text = |v: &Value| matches!(v, Value::String(_) | Value::Markdown(_));
    let decided = RIGHTS_PROPERTIES.contains(&property)
        || INSTALLATION_PROPERTIES.contains(&property)
        || property == urls::IS_A;
    was == value || ((decided || !(is_text(was) && is_text(value))) && plain(was) == plain(value))
}

/// The resource as it is now, without its history, to compare a change with.
pub fn as_stored(resource: &Resource) -> Resource {
    Resource::from_propvals(
        resource.get_propvals().clone(),
        resource.get_subject().clone(),
    )
}

/// [`as_stored`], to compare a removal of `properties` with. That always counts
/// as a change, also of one that is absent here: another device may have set it.
pub fn as_stored_for_removal(resource: &Resource, properties: &[String]) -> Resource {
    let mut propvals = resource.get_propvals().clone();
    for property in properties {
        propvals
            .entry(property.clone())
            .or_insert_with(|| Value::String(String::new()));
    }
    Resource::from_propvals(propvals, resource.get_subject().clone())
}

/// The properties that differ between the two. One that is sent back with the
/// value it had is no change; one that is gone is.
pub fn changes(before: &Resource, after: &Resource) -> Vec<String> {
    let gone = before
        .get_propvals()
        .keys()
        .filter(|p| after.get(p).is_err());
    after
        .get_propvals()
        .keys()
        .filter(|p| !same_value(before.get(p).ok(), after.get(p).ok()))
        .chain(gone)
        .cloned()
        .collect()
}

/// Where `after` is, when that is somewhere else than `before`.
pub fn new_place(before: &Resource, after: &Resource) -> Option<String> {
    let place = after.get(urls::PARENT).ok()?;
    (!same_value(before.get(urls::PARENT).ok(), Some(place))).then(|| place.to_string())
}

const NOT_INSTALLED_BY_AN_APP: &str = "An app may not change what is installed.";

/// Whether `resource` is one of `apps` or an Installation.
pub(crate) fn is_installed(apps: &[String], resource: &Resource) -> bool {
    apps.contains(&resource.get_subject().pure_id()) || resource.has_class(urls::INSTALLATION)
}

/// Whether one of `apps` is in `holder` (a pure id): below it by its parents
/// or, where one of those is not here, by the `drive` it names. The same walk
/// that finds who has rights on it. Reads this store only, and what several of
/// them are in once.
pub(crate) async fn holds_one_of(
    store: &impl Storelike,
    holder: &str,
    apps: &[String],
) -> Result<bool, String> {
    // Of these it is known that they are not in it.
    let mut seen = HashSet::new();
    for app in apps {
        let mut path = Vec::new();
        // An app that is gone is in nothing.
        let mut current = held(store, &app.as_str().into()).await?;
        while let Some(resource) = current {
            path.push(resource.get_subject().pure_id());
            current = None;
            if path.len() > crate::hierarchy::MAX_PARENT_DEPTH {
                break;
            }
            for next in [urls::PARENT, urls::DRIVE_PROP]
                .into_iter()
                .filter_map(|property| place_of(&resource, property))
            {
                if next.pure_id() == holder {
                    return Ok(true);
                }
                if seen.contains(&next.pure_id()) {
                    break;
                }
                current = held(store, &next).await?;
                if current.is_some() {
                    break;
                }
            }
        }
        // Where the walk was cut short, another may come further.
        if path.len() <= crate::hierarchy::MAX_PARENT_DEPTH {
            seen.extend(path);
        }
    }
    Ok(false)
}

/// What this store has of `subject`, or `None` when that is nothing.
async fn held(store: &impl Storelike, subject: &Subject) -> Result<Option<Resource>, String> {
    match store.get_resource_shallow(subject).await {
        Ok(resource) => Ok(Some(resource)),
        Err(e) if e.error_type == crate::errors::AtomicErrorType::NotFoundError => Ok(None),
        Err(e) => Err(format!("{subject} could not be read: {e}")),
    }
}

/// The `parent` or `drive` that `resource` names, unless that is itself.
fn place_of(resource: &Resource, property: &str) -> Option<Subject> {
    let subject = Subject::from(resource.get(property).ok()?.to_string());
    (subject.pure_id() != resource.get_subject().pure_id()).then_some(subject)
}

/// Refuses rights that an app (`apps`) gives on `resource` by invite, unless
/// that is its own data. The app itself, and any Installation, is a person's.
pub(crate) async fn refuse_invite(
    store: &impl Storelike,
    apps: &[String],
    resource: &Resource,
) -> Result<(), String> {
    refuse_over_installed(store, apps, resource).await?;
    if is_own_data_of(store, apps, resource).await? {
        return Ok(());
    }
    Err("An app may not invite anyone outside its own data".to_string())
}

/// Whether `resource` is below one of `apps` by its parents: that app's own
/// data. A `drive` it names says nothing about that.
async fn is_own_data_of(
    store: &impl Storelike,
    apps: &[String],
    resource: &Resource,
) -> Result<bool, String> {
    Ok(place_among(store, apps, resource, None).await? == Place::Below)
}

/// Where something is, seen from a few roots.
#[derive(Debug, PartialEq, Eq)]
enum Place {
    Below,
    Elsewhere,
    /// The parents lead to this one (a pure id), which is not here.
    Unknown(String),
}

/// Whether `resource` is below one of `roots` (pure ids) by its parents. Of
/// what is about to be written, `staged` says the parent.
async fn place_among(
    store: &impl Storelike,
    roots: &[String],
    resource: &Resource,
    staged: Option<&StagedParents<'_>>,
) -> Result<Place, String> {
    let mut next = place_of(resource, urls::PARENT);
    for _ in 0..=crate::hierarchy::MAX_PARENT_DEPTH {
        let Some(place) = next else {
            return Ok(Place::Elsewhere);
        };
        let key = place.pure_id();
        if roots.contains(&key) {
            return Ok(Place::Below);
        }
        next = match staged.and_then(|parent_of| parent_of(&key)) {
            Some(parent) => parent.map(Subject::from),
            None => match held(store, &place).await? {
                Some(place) => place_of(&place, urls::PARENT),
                None => return Ok(Place::Unknown(key)),
            },
        };
    }
    Ok(Place::Elsewhere)
}

/// Where something was before a change. What this store has goes before what
/// is written together with it (`staged`), which may move its parents too.
async fn old_place_among(
    store: &impl Storelike,
    roots: &[String],
    before: &Resource,
    staged: Option<&StagedParents<'_>>,
) -> Result<Place, String> {
    match place_among(store, roots, before, None).await? {
        Place::Unknown(_) if staged.is_some() => place_among(store, roots, before, staged).await,
        place => Ok(place),
    }
}

/// Why a change by an app's agent is not applied.
#[derive(Debug)]
pub(crate) enum Refused {
    /// Only a person makes it.
    ByRule(String),
    /// Whose data this is cannot be told: one of its parents is not here. The
    /// same change can be right once that is.
    ParentNotHere(Subject),
}

impl From<String> for Refused {
    fn from(reason: String) -> Self {
        Self::ByRule(reason)
    }
}

impl From<Refused> for AtomicError {
    fn from(refused: Refused) -> Self {
        match refused {
            Refused::ByRule(reason) => {
                AtomicError::unauthorized(reason).with_code(error_code::UNAUTHORIZED_WRITE)
            }
            // The wording that says a parent is not here everywhere else.
            Refused::ParentNotHere(subject) => AtomicError {
                message: format!(
                    "Parent of {subject} not found: one of its parents is not on this node, so \
                     it is not known whose data this is"
                ),
                error_type: AtomicErrorType::NotFoundError,
                subject: Some(subject.to_string()),
                code: error_code::MISSING_PARENT,
            },
        }
    }
}

/// `apps`, and what the `writeScope` of the Installations among them lists, as
/// for the hosts ([`AppOwnData`]). `drive_of` says which drive an app is in.
async fn own_roots(
    store: &impl Storelike,
    apps: &[String],
    drive_of: &impl Fn(&str) -> Option<String>,
) -> Result<Vec<String>, String> {
    let mut roots = apps.to_vec();
    for app in apps {
        let Some(installation) = held(store, &app.as_str().into()).await? else {
            continue;
        };
        if let (true, Some(drive)) = (installation.has_class(urls::INSTALLATION), drive_of(app)) {
            let scope = scope_roots(&installation, urls::WRITE_SCOPE, &drive);
            roots.extend(scope.into_iter().flatten().map(|root| pure(&root)));
        }
    }
    Ok(roots)
}

/// Refuses that the agent of `apps` changes who may do what with something
/// outside its own data ([`SHARING_PROPERTIES`]), or makes something there that
/// says so. `before` is absent for something new. Where a parent is not here it
/// is not known whose data it is, so the change waits for that.
///
/// Its own data is what is below the app, for an Installation also what its
/// `writeScope` lists ([`own_roots`]), and the agent's own resource, which only
/// it signs. Whoever makes something may write it: a node adds that by itself,
/// so a new resource whose `write` names the agent alone says nothing about
/// rights. Nothing is read when none of it changes.
pub(crate) async fn refuse_sharing(
    store: &impl Storelike,
    apps: &[String],
    agent: &str,
    (before, after): (Option<&Resource>, &Resource),
    staged: Option<&StagedParents<'_>>,
    drive_of: &impl Fn(&str) -> Option<String>,
) -> Result<(), Refused> {
    let of_its_maker = |property: &str| {
        let names = || after.get(property).ok()?.to_subjects(None).ok();
        before.is_none()
            && property == urls::WRITE
            && names().is_some_and(|names| names.iter().all(|name| same_agent(name, agent)))
    };
    let was = |property: &str| before.and_then(|before| before.get(property).ok());
    let Some(property) = SHARING_PROPERTIES
        .into_iter()
        .find(|p| !same_value(was(p), after.get(p).ok()) && !of_its_maker(p))
    else {
        return Ok(());
    };
    if same_agent(after.get_subject().as_str(), agent) {
        return Ok(());
    }
    // A move says both where it was and where it goes.
    let moved = before.filter(|before| new_place(before, after).is_some());
    let mut place = place_of_both(store, apps, moved, after, staged).await?;
    if place != Place::Below {
        let roots = own_roots(store, apps, drive_of).await?;
        if roots.len() > apps.len() {
            if roots.contains(&after.get_subject().pure_id()) {
                return Ok(());
            }
            place = place_of_both(store, &roots, moved, after, staged).await?;
        }
    }
    match place {
        Place::Below => Ok(()),
        Place::Elsewhere => Err(Refused::ByRule(outside_own_data(property))),
        Place::Unknown(_) => Err(Refused::ParentNotHere(after.get_subject().clone())),
    }
}

/// Below `roots` when `after` is, and `moved` where that is something; not
/// known when that goes for one of them and the other is not elsewhere.
async fn place_of_both(
    store: &impl Storelike,
    roots: &[String],
    moved: Option<&Resource>,
    after: &Resource,
    staged: Option<&StagedParents<'_>>,
) -> Result<Place, String> {
    let to = place_among(store, roots, after, staged).await?;
    let Some(before) = moved.filter(|_| to != Place::Elsewhere) else {
        return Ok(to);
    };
    Ok(match old_place_among(store, roots, before, staged).await? {
        Place::Below => to,
        from => from,
    })
}

/// Refuses that the agent of `apps` moves something from outside its own data
/// to below the app itself: there it would be the app's own. A move between two
/// places outside it, and one of its own data, is not refused here. Something
/// new is no move, and nothing is read for a change that is none.
///
/// Its own data is the same as for [`refuse_sharing`]. A place that leads to a
/// parent that is not here is not known, and the move waits for that. Unless
/// both lead to the same one: then it stays on the same side.
pub(crate) async fn refuse_moving_in(
    store: &impl Storelike,
    apps: &[String],
    agent: &str,
    (before, after): (Option<&Resource>, &Resource),
    staged: Option<&StagedParents<'_>>,
    drive_of: &impl Fn(&str) -> Option<String>,
) -> Result<(), Refused> {
    let Some(before) = before.filter(|before| new_place(before, after).is_some()) else {
        return Ok(());
    };
    let subject = after.get_subject();
    if same_agent(subject.as_str(), agent) {
        return Ok(());
    }
    let to = place_among(store, apps, after, staged).await?;
    if to == Place::Elsewhere {
        return Ok(());
    }
    let roots = own_roots(store, apps, drive_of).await?;
    if roots.contains(&subject.pure_id()) {
        return Ok(());
    }
    match (old_place_among(store, &roots, before, staged).await?, to) {
        (Place::Below, _) => Ok(()),
        (Place::Unknown(from), Place::Unknown(to)) if from == to => Ok(()),
        (Place::Elsewhere, Place::Below) => Err(Refused::ByRule(
            "An app may not move something from outside its own data into it".to_string(),
        )),
        _ => Err(Refused::ParentNotHere(subject.clone())),
    }
}

fn outside_own_data(property: &str) -> String {
    format!("An app may not change {property} outside its own data")
}

/// Whether an app deletes `before`, or changes its place or who may do what
/// with it: that goes for everything in it.
pub(crate) fn changes_what_it_holds(before: &Resource, after: Option<&Resource>) -> bool {
    !after.is_some_and(|after| {
        RIGHTS_PROPERTIES
            .into_iter()
            .all(|p| same_value(before.get(p).ok(), after.get(p).ok()))
    })
}

/// Refuses it for `resource` when one of `others` (apps that the agent of
/// `apps` is not the agent of) is that, or is in it. What an app has in its own
/// data it may clean up, whatever that is.
pub(crate) async fn refuse_over_others(
    store: &impl Storelike,
    apps: &[String],
    others: &[String],
    resource: &Resource,
) -> Result<(), String> {
    if others.is_empty() || is_own_data_of(store, apps, resource).await? {
        return Ok(());
    }
    let holder = resource.get_subject().pure_id();
    if others.contains(&holder) || holds_one_of(store, &holder, others).await? {
        return Err(NOT_INSTALLED_BY_AN_APP.to_string());
    }
    Ok(())
}

/// Refuses what gives an app's agent a say over an app or Installation by way
/// of `resource`: that itself, or what one of `apps` is in.
pub(crate) async fn refuse_over_installed(
    store: &impl Storelike,
    apps: &[String],
    resource: &Resource,
) -> Result<(), String> {
    let refused = || Err(NOT_INSTALLED_BY_AN_APP.to_string());
    if is_installed(apps, resource) {
        return refused();
    }
    if holds_one_of(store, &resource.get_subject().pure_id(), apps).await? {
        return refused();
    }
    Ok(())
}

/// Whether `property`, which an app changes on what is installed, says what
/// that was installed from.
///
/// Such a property is the drive's own, so only this store is asked. When it is
/// not here (it may still arrive), one the resource has (`stored`) is taken to
/// be one: installing put it there. One the app adds is not: a setting of its
/// own can be there before its property is.
async fn is_origin(store: &impl Storelike, property: &str, stored: bool) -> bool {
    const VOCABULARY: &str = "https://atomicdata.dev/";
    match store.get_resource_shallow(&property.into()).await {
        Ok(term) => term
            .get(urls::SHORTNAME)
            .is_ok_and(|name| ORIGIN_SHORTNAMES.contains(&name.to_string().as_str())),
        Err(_) => stored && !property.starts_with(VOCABULARY),
    }
}

/// Refuses a change by the agent of an app (`apps`, the pure ids of what it is
/// the agent of) that only a person makes: to the rights, the place, the
/// approval or the release of the app itself or of any Installation, to
/// install one, or to delete or move one, or change who may do what with it,
/// by way of what it is in.
///
/// `before` is absent for something new, `after` for a deletion. Only the two
/// are compared, so it does not matter how the change was made or which right
/// allowed it.
///
/// This is about `apps` and what they are in. Every path asks
/// `Db::refuse_installed`, which also knows the other apps in the drive.
pub(crate) async fn refuse_installed(
    store: &impl Storelike,
    apps: &[String],
    agent: &str,
    before: Option<&Resource>,
    after: Option<&Resource>,
) -> Result<(), String> {
    let refused = || Err(NOT_INSTALLED_BY_AN_APP.to_string());
    let is_installation = |r: Option<&Resource>| r.is_some_and(|r| r.has_class(urls::INSTALLATION));
    let installation = is_installation(before) || is_installation(after);
    let Some(before) = before else {
        return if installation { refused() } else { Ok(()) };
    };
    let itself = apps.contains(&before.get_subject().pure_id());

    if !itself && !installation {
        return if changes_what_it_holds(before, after) {
            refuse_over_installed(store, apps, before).await
        } else {
            Ok(())
        };
    }
    let Some(after) = after else {
        return refused();
    };

    let differs = |property: &str| !same_value(before.get(property).ok(), after.get(property).ok());
    if let Some(property) = RIGHTS_PROPERTIES.into_iter().find(|p| differs(p)) {
        return if itself {
            Err(format!(
                "An app may not change its own {property}: only the person does"
            ))
        } else {
            refused()
        };
    }
    // A view that sends everything back also sends what the server fills in:
    // which agent this is.
    let names_itself = || {
        before.get(urls::PLUGIN_AGENT).is_err()
            && after
                .get(urls::PLUGIN_AGENT)
                .is_ok_and(|named| same_agent(&named.to_string(), agent))
    };
    if INSTALLATION_PROPERTIES
        .into_iter()
        .any(|p| differs(p) && !(p == urls::PLUGIN_AGENT && names_itself()))
        || (installation && differs(urls::IS_A))
    {
        return refused();
    }
    for property in changes(before, after) {
        if is_origin(store, &property, before.get(&property).is_ok()).await {
            return refused();
        }
    }
    Ok(())
}

const VIEW: &str = "https://atomicdata.dev/classes/View";
/// What draws a View: the subject of an app, on that app's tab.
const VIEW_KIND: &str = "https://atomicdata.dev/properties/view-kind";

/// Refuses a change to, or the deletion of, a table that names the app `agent`
/// on its own `write`, or of a view of such a table that is not the tab of
/// `app`. A grant higher up (a connected service) does include its tables.
pub async fn refuse_table_itself(
    owner: &(impl AppOwnData + Sync),
    store: &impl Storelike,
    resource: &Resource,
    app: &str,
    agent: &str,
) -> Result<(), String> {
    let own_tab = || {
        resource
            .get(VIEW_KIND)
            .is_ok_and(|kind| Subject::from(kind.to_string()).pure_id() == pure(app))
    };
    let table = if resource.has_class(urls::TABLE) {
        Some(resource.clone())
    } else if resource.has_class(VIEW) && !own_tab() {
        resource.get_parent(store).await.ok()
    } else {
        None
    };
    let granted = table.is_some_and(|table| {
        table.has_class(urls::TABLE)
            && table
                .get(urls::WRITE)
                .and_then(|writers| writers.to_subjects(None))
                .is_ok_and(|writers| writers.iter().any(|w| same_agent(w, agent)))
    });
    if granted && !owner.is_own_data(&resource.get_subject().to_string()).await {
        return Err(
            "An app may change the rows of this table, not the table itself or its views".into(),
        );
    }
    Ok(())
}

fn pure(subject: &str) -> String {
    Subject::from(subject).pure_id()
}

#[cfg(all(test, feature = "db"))]
mod applied_tests;

#[cfg(test)]
mod tests {
    use super::*;

    struct Under(&'static str);

    impl AppOwnData for Under {
        async fn is_own_data(&self, subject: &str) -> bool {
            subject.starts_with(self.0)
        }
    }

    #[test]
    fn a_parent_sent_back_unchanged_is_no_move() {
        let same = serde_json::json!("did:ad:table");
        let other = serde_json::json!("did:ad:elsewhere");
        assert_eq!(
            moved_to([(urls::PARENT, &same)].into_iter(), "did:ad:table"),
            None
        );
        assert_eq!(
            moved_to([(urls::PARENT, &other)].into_iter(), "did:ad:table"),
            Some("did:ad:elsewhere")
        );
        let keys = [urls::PARENT, urls::NAME];
        assert_eq!(
            changed_properties(keys.into_iter(), false).collect::<Vec<_>>(),
            [urls::NAME]
        );
        assert_eq!(changed_properties(keys.into_iter(), true).count(), 2);
    }

    #[tokio::test]
    async fn rights_change_only_within_own_data() {
        let app = Under("did:ad:app");

        // Data anywhere, rights at home.
        refuse_rights_outside_own_data(&app, "did:ad:table", [urls::NAME].into_iter(), None)
            .await
            .unwrap();
        for right in [urls::WRITE, urls::READ, urls::APPEND] {
            let rights = || [urls::NAME, right].into_iter();
            refuse_rights_outside_own_data(&app, "did:ad:app/row", rights(), None)
                .await
                .unwrap();
            // Rights elsewhere.
            let err = refuse_rights_outside_own_data(&app, "did:ad:table", rights(), None)
                .await
                .unwrap_err();
            assert!(err.contains(right), "{err}");
        }
        // A move out of its own data.
        refuse_rights_outside_own_data(
            &app,
            "did:ad:app/row",
            [urls::PARENT].into_iter(),
            Some("did:ad:table"),
        )
        .await
        .unwrap_err();
    }

    fn resource(values: &[(&str, Value)]) -> Resource {
        let mut resource = Resource::new("did:ad:installation".into());
        for (property, value) in values {
            resource
                .set_unsafe(property.to_string(), value.clone())
                .unwrap();
        }
        resource
    }

    #[test]
    fn a_value_sent_back_is_no_change_however_it_is_written() {
        let text = |s: &str| Value::String(s.into());
        let list = serde_json::json!(["did:ad:a", "did:ad:b"]);
        for (property, stored, sent) in [
            (
                urls::GRANTS,
                text(r#"["storage"]"#),
                Value::Json(serde_json::json!(["storage"])),
            ),
            (
                urls::WRITE_SCOPE,
                Value::ResourceArray(vec!["atomic:a".into(), "atomic:b".into()]),
                Value::Json(list),
            ),
            (
                urls::PARENT,
                Value::AtomicUrl("did:ad:drive".into()),
                text("atomic:drive"),
            ),
        ] {
            let before = resource(&[(property, stored)]);
            assert!(changes(&before, &resource(&[(property, sent)])).is_empty());
            assert_eq!(changes(&before, &resource(&[])), [property]);
            assert_eq!(changes(&resource(&[]), &before), [property]);
        }
        // An empty scope allows nothing, and none limits nothing.
        let empty = resource(&[(urls::READ_SCOPE, Value::ResourceArray(vec![]))]);
        assert_eq!(changes(&empty, &resource(&[])), [urls::READ_SCOPE]);
    }

    /// The browser holds to the same lists, on a drive no server hosts.
    #[test]
    fn the_browser_has_the_same_lists() {
        let theirs: Json = serde_json::from_str(include_str!(
            "../../browser/data-browser/src/helpers/extensions/installed.json"
        ))
        .unwrap();
        assert_eq!(
            theirs["properties"],
            serde_json::json!(INSTALLATION_PROPERTIES)
        );
        assert_eq!(theirs["rights"], serde_json::json!(RIGHTS_PROPERTIES));
        assert_eq!(
            theirs["originShortnames"],
            serde_json::json!(ORIGIN_SHORTNAMES)
        );
    }
}
