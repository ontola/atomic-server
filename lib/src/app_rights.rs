//! The rule for an app's writes outside its own data.
//!
//! An app agent writes its own data (under the app or Installation it signs
//! for) freely. Anywhere else it writes only because a person put it on a
//! resource's `write`: a table it is a tab on, a connected service. Through
//! such a grant it may change data, never the rights or the place of what it
//! reaches. Otherwise it could widen its own grant, which taking the agent off
//! the `write` list again cannot undo, or move rows out from under the person
//! who granted it.
//!
//! A grant on a table is for its rows. The table itself (its name, its row
//! class, deleting it) and its views stay the person's, except the view that is
//! the app's own tab there ([`refuse_table_itself`]).
//!
//! On the app itself, what says who may do what, where it lives and which
//! catalog entry it came from is the person's too ([`refuse_app_itself`]).
//!
//! Every path that writes as an app follows this one rule: the server's
//! `StoreApplyHost` (`/app-write`, `apply`, triggers, schedules, sync) and the
//! device's `host::app_write`. Each says what its app's own data is
//! ([`AppOwnData`]); the rule is the same.

use std::future::Future;

use serde_json::Value as Json;

use crate::{agents::same_agent, urls, Resource, Storelike, Subject};

/// The properties that decide who may do what, and where a resource sits.
pub const RIGHTS_PROPERTIES: [&str; 3] = [urls::WRITE, urls::READ, urls::PARENT];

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

/// Refuses a write that changes `write`, `read` or `parent` (among `touched`)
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
        Err(format!(
            "An app may not change {property} outside its own data"
        ))
    }
}

/// The shortname of the property that names the catalog entry an app was
/// installed from. Each drive has its own property for it (`catalog-app.ts`).
const CATALOG_ID: &str = "app-catalog-id";

/// Refuses a change to `write`, `read`, `parent` or the catalog entry (among
/// `touched`) of `app` itself: those are changed only by the person. What the
/// app has under it stays its own.
pub async fn refuse_app_itself<'a>(
    store: &impl Storelike,
    app: &str,
    resource: &Resource,
    touched: impl Iterator<Item = &'a str> + Send,
) -> Result<(), String> {
    if resource.get_subject().pure_id() != pure(app) {
        return Ok(());
    }
    for property in touched {
        if RIGHTS_PROPERTIES.contains(&property) {
            return Err(format!(
                "An app may not change its own {property}: only the person does"
            ));
        }
        let is_origin = match store.get_resource(&property.into()).await {
            Ok(term) => term
                .get(urls::SHORTNAME)
                .is_ok_and(|name| name.to_string() == CATALOG_ID),
            Err(_) => false,
        };
        if is_origin {
            return Err("An app may not change what is installed.".into());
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
        let rights = || [urls::NAME, urls::WRITE].into_iter();

        // Data anywhere, rights at home.
        refuse_rights_outside_own_data(&app, "did:ad:table", [urls::NAME].into_iter(), None)
            .await
            .unwrap();
        refuse_rights_outside_own_data(&app, "did:ad:app/row", rights(), None)
            .await
            .unwrap();

        // Rights elsewhere, or a move out of its own data.
        let err = refuse_rights_outside_own_data(&app, "did:ad:table", rights(), None)
            .await
            .unwrap_err();
        assert!(err.contains(urls::WRITE), "{err}");
        refuse_rights_outside_own_data(
            &app,
            "did:ad:app/row",
            [urls::PARENT].into_iter(),
            Some("did:ad:table"),
        )
        .await
        .unwrap_err();
    }
}
