//! The store, as the planner and the applier see it.
//!
//! Planning and applying are deliberately written against narrow traits so
//! they can be tested against fixtures. This is the one implementation that
//! touches real data, and it is where the rights check lives.

use std::collections::HashMap;

use atomic_lib::{
    agents::ForAgent,
    app_rights::{
        as_stored, as_stored_for_removal, changed_properties, changes, moved_to, new_place,
        sends_back, AppOwnData,
    },
    db::app_agent::AppAgentKey,
    hierarchy::check_write,
    urls, Db, Resource, Storelike, Subject, Value,
};
use serde_json::Value as Json;

use crate::plugins::{
    apply::{ApplyHost, CreateRequest},
    installation::{within, Scopes},
    other_servers::{is_elsewhere, Servers},
    plan::PlanHost,
};

/// Compatibility accessor for callers that only need the installation signer.
/// Ownership and lifecycle validation live in the shared installation resolver.
pub async fn app_signing_for(
    db: &Db,
    drive: &str,
    plugin: &str,
) -> Result<Option<AppAgentKey>, String> {
    Ok(super::installation::resolve(db, drive, plugin)
        .await?
        .signing_as)
}

pub async fn check_effective_read(
    db: &Db,
    resource: &Resource,
    account: &ForAgent,
    app: Option<&AppAgentKey>,
) -> Result<(), String> {
    atomic_lib::hierarchy::check_read(db, resource, account)
        .await
        .map_err(|e| e.to_string())?;
    if let Some(key) = app {
        let info = db
            .get_app_agent_info(key)
            .map_err(|e| e.to_string())?
            .ok_or("app identity is missing")?;
        atomic_lib::hierarchy::check_read(db, resource, &ForAgent::AgentSubject(info.agent.into()))
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub struct StoreApplyHost {
    pub store: Db,
    pub for_agent: ForAgent,
    /// The app whose key signs these writes, when it has one.
    ///
    /// Without it the server's own agent signs, and the history then says the
    /// server made a change that an app decided on. The signer is the author —
    /// a commit carries one identity — so this is the only place the two can
    /// be made to agree.
    pub signing_as: Option<AppAgentKey>,
    /// The Installation these writes are for, also when this node holds no key
    /// for it and the server's own agent signs.
    pub installation: Option<String>,
    /// Nobody is present: the servers a person was shown beforehand, which is
    /// all that may be named here. No limit when a person is.
    pub servers: Option<Servers>,
    /// The `error_code` of the last rights refusal. `ApplyHost` reports
    /// failures as plain strings, so the code travels beside them for the
    /// callers that answer a client (`/app-write`).
    pub refusal_code: std::sync::atomic::AtomicU16,
}

impl StoreApplyHost {
    /// All execution paths resolve the same installation and retain the actor's
    /// rights as an independent bound on effects.
    pub async fn for_installation(
        store: &Db,
        drive: &str,
        plugin: &str,
        for_agent: ForAgent,
    ) -> Result<Self, String> {
        let resolved = super::installation::resolve(store, drive, plugin).await?;
        Ok(Self {
            store: store.clone(),
            for_agent,
            signing_as: resolved.signing_as,
            installation: resolved.installation,
            servers: None,
            refusal_code: Default::default(),
        })
    }

    /// `for_installation` for work that runs without a person: saves only what
    /// is on `servers`, and contacts no other server itself.
    pub async fn unattended(
        store: &Db,
        drive: &str,
        plugin: &str,
        for_agent: ForAgent,
        servers: Servers,
    ) -> Result<Self, String> {
        let store = store.fetching_only_vocabulary();
        let mut host = Self::for_installation(&store, drive, plugin, for_agent).await?;
        host.servers = Some(servers);
        Ok(host)
    }

    fn refused(&self, e: atomic_lib::AtomicError) -> String {
        self.refusal_code
            .store(e.code, std::sync::atomic::Ordering::Relaxed);
        e.to_string()
    }

    /// The refusal that follows is one of rights.
    fn refuse_write(&self) {
        self.refusal_code.store(
            atomic_lib::sync::protocol::error_code::UNAUTHORIZED_WRITE,
            std::sync::atomic::Ordering::Relaxed,
        );
    }

    /// Refuses a subject that only another server has, when nobody is present.
    fn must_be_here(&self, subject: &str) -> Result<(), String> {
        if self.servers.is_none() || !is_elsewhere(&self.store, subject) {
            return Ok(());
        }
        self.refuse_write();
        Err(format!(
            "{subject} is not on this server, and no other server is asked for it when no person is present"
        ))
    }

    fn leaves_out(&self, property: &str, value: &Value) -> bool {
        let servers = self.servers.as_ref();
        servers.is_some_and(|servers| servers.leaves_out(&self.store, property, value))
    }

    /// The rule of [`Servers`] for a value that replaces `before`.
    fn may_name(
        &self,
        property: &str,
        value: &Value,
        before: Option<&Value>,
    ) -> Result<(), String> {
        let Some(servers) = &self.servers else {
            return Ok(());
        };
        servers
            .check(&self.store, property, value, before)
            .inspect_err(|_| self.refuse_write())
    }

    /// A selected installation must still have a key at effect time. Only an
    /// explicitly legacy host may use the default signer.
    fn app_agent(&self) -> Result<Option<atomic_lib::agents::Agent>, String> {
        let Some(key) = &self.signing_as else {
            return Ok(None);
        };

        self.store
            .with_app_agent(key, |agent| agent.clone())
            .map_err(|e| format!("could not read {}'s key: {e}", key.app))?
            .map(Some)
            .ok_or_else(|| "installation identity is missing or revoked".to_string())
    }

    pub(crate) async fn commit(&self, resource: &mut Resource, what: &str) -> Result<(), String> {
        let result = match self.app_agent()? {
            Some(agent) => resource.save_as(&agent, &self.store).await,
            None => resource.save(&self.store).await,
        };

        result.map(|_| ()).map_err(|e| format!("{what}: {e}"))
    }

    /// The Installation's write scope, as its resource lists it. No limit for
    /// a host that is not an Installation's (a legacy plugin, the server's own
    /// agent).
    async fn write_scope(&self) -> Scopes {
        let Some(key) = &self.signing_as else {
            return Scopes::default();
        };
        match self.store.get_resource(&key.app.as_str().into()).await {
            Ok(owner) if owner.has_class(urls::INSTALLATION) => Scopes::of(&owner, &key.drive),
            _ => Scopes::default(),
        }
    }

    /// Refuses unless the Installation's own agent may write `resource`: by
    /// the hierarchy, and by the Installation's `writeScope`. The one place the
    /// scope is enforced, for every path that writes as an Installation
    /// (`apply`, triggers, schedules, app writes, sync).
    pub async fn installation_may_write(&self, resource: &Resource) -> Result<(), String> {
        let Some(agent) = self.app_agent()? else {
            return Ok(());
        };
        check_write(
            &self.store,
            resource,
            &ForAgent::AgentSubject(agent.subject),
        )
        .await
        .map_err(|e| self.refused(e))?;
        if !self
            .write_scope()
            .await
            .allows_write(&self.store, resource)
            .await
        {
            return Err(format!(
                "the installation has no right to write {}: outside its write scope",
                resource.get_subject()
            ));
        }
        Ok(())
    }

    /// Refuses unless `for_agent` and the Installation may write here.
    pub async fn may_write(&self, subject: &str) -> Result<(), String> {
        self.must_be_here(subject)?;
        let resource = self
            .store
            .get_resource(&subject.into())
            .await
            .map_err(|e| format!("{subject} could not be read: {e}"))?;

        check_write(&self.store, &resource, &self.for_agent)
            .await
            .map_err(|e| self.refused(e))?;
        self.installation_may_write(&resource).await
    }

    /// The shared rule (`atomic_lib::app_rights`): through a grant outside
    /// its own data an app agent changes data, never its rights
    /// or its place. A move (`new_parent`) also needs write on the destination.
    ///
    /// Here rather than in one handler, so every path that writes as an app
    /// or Installation (`/app-write`, `apply`, triggers, schedules, sync) gets
    /// it.
    async fn refuse_rights_outside_own_data<'a>(
        &self,
        place: &str,
        touched: impl Iterator<Item = &'a str> + Send,
        new_parent: Option<&str>,
    ) -> Result<(), String> {
        atomic_lib::app_rights::refuse_rights_outside_own_data(self, place, touched, new_parent)
            .await
            .inspect_err(|_| self.refuse_write())?;
        match new_parent {
            Some(parent) => self.may_write(parent).await,
            None => Ok(()),
        }
    }

    /// `may_write` for a change to an existing resource, or its deletion: a
    /// grant on a table is for its rows (`atomic_lib::app_rights`).
    async fn may_edit(&self, subject: &str) -> Result<(), String> {
        self.may_write(subject).await?;
        let (Some(key), Some(agent)) = (&self.signing_as, self.app_agent()?) else {
            return Ok(());
        };
        let resource = self
            .store
            .get_resource(&subject.into())
            .await
            .map_err(|e| format!("{subject} could not be read: {e}"))?;
        atomic_lib::app_rights::refuse_table_itself(
            self,
            &self.store,
            &resource,
            &key.app,
            agent.subject.as_str(),
        )
        .await
        .inspect_err(|_| self.refuse_write())
    }

    /// The shared rule for what is installed (`atomic_lib::app_rights`): only
    /// a person changes what an app may do, installs one or deletes it.
    async fn refuse_installed(
        &self,
        before: Option<&Resource>,
        after: Option<&Resource>,
    ) -> Result<(), String> {
        let app = self.signing_as.as_ref().map(|key| &key.app);
        let Some(app) = app.or(self.installation.as_ref()) else {
            return Ok(());
        };
        let agent = self.app_agent()?.map(|agent| agent.subject.to_string());
        self.store
            .refuse_installed(
                &[Subject::from(app.as_str()).pure_id()],
                agent.as_deref().unwrap_or_default(),
                before,
                after,
            )
            .await
            .inspect_err(|_| self.refuse_write())
    }

    /// The shared rules for `before` becoming `after`.
    async fn may_become(&self, before: &Resource, after: &Resource) -> Result<(), String> {
        self.refuse_installed(Some(before), Some(after)).await?;
        let changed = changes(before, after);
        self.refuse_rights_outside_own_data(
            &before.get_subject().to_string(),
            changed.iter().map(String::as_str),
            new_place(before, after).as_deref(),
        )
        .await
    }

    /// Replaces the rich-text body of `subject` with `markdown`, under the
    /// same rights as `set`. The whole body is replaced: the edit is made on
    /// the resource's existing Loro doc, so the old body stays in its
    /// history, but what someone typed into it since the caller read it is
    /// no longer in the document. With `if_version` (what
    /// [`atomic_lib::document_markdown::body_version`] gave the caller) the
    /// write is refused instead, as a conflict, when the body is no longer
    /// that one; the check and the write are one step for every other commit
    /// on the resource.
    pub async fn set_document_markdown(
        &self,
        subject: &str,
        markdown: &str,
        if_version: Option<&str>,
    ) -> Result<(), String> {
        use atomic_lib::document_markdown::{body_version, write_document_text_showing};
        self.may_edit(subject).await?;

        let mut resource = self
            .store
            .get_resource(&subject.into())
            .await
            .map_err(|e| format!("{subject} could not be read: {e}"))?;
        let doc = resource.live_doc().map_err(|e| e.to_string())?;
        let shows = |src: &str| {
            let servers = self.servers.as_ref();
            servers.is_none_or(|servers| servers.may_load(&self.store, src))
        };
        write_document_text_showing(doc.doc(), markdown, &shows).map_err(|e| e.to_string())?;

        let Some(version) = if_version else {
            return self
                .commit(&mut resource, &format!("could not write {subject}"))
                .await;
        };
        let agent = match self.app_agent()? {
            Some(agent) => agent,
            None => self.store.get_default_agent().map_err(|e| e.to_string())?,
        };
        resource
            .save_as_if(&agent, &self.store, &|stored| {
                if body_version(stored.live_doc()?.doc()) == version {
                    return Ok(());
                }
                Err(atomic_lib::AtomicError::from(format!(
                    "{subject} was edited since it was read; nothing was written"
                ))
                .with_code(atomic_lib::sync::protocol::error_code::CAUSALITY_CONFLICT))
            })
            .await
            .map_err(|e| self.refused(e))
    }

    async fn value_for(&self, property: &str, value: Json) -> Result<Value, String> {
        if !Subject::is_published_vocabulary(property) {
            self.must_be_here(property)?;
        }
        let full = self
            .store
            .get_property(property)
            .await
            .map_err(|e| format!("{property} is not a property: {e}"))?;

        json_to_value(value, &full.data_type).map_err(|e| format!("{}: {e}", full.shortname))
    }
}

impl AppOwnData for StoreApplyHost {
    /// Under the app (or Installation) it signs for, or for an Installation
    /// under a subtree its `writeScope` lists. Everything is, for a host
    /// without an app agent.
    async fn is_own_data(&self, subject: &str) -> bool {
        let Some(key) = &self.signing_as else {
            return true;
        };
        let Ok(resource) = self.store.get_resource(&subject.into()).await else {
            return false;
        };
        if within(&self.store, &resource, Some(std::slice::from_ref(&key.app))).await {
            return true;
        }
        match self.write_scope().await.write {
            Some(roots) => within(&self.store, &resource, Some(&roots)).await,
            None => false,
        }
    }
}

#[async_trait::async_trait]
impl PlanHost for StoreApplyHost {
    fn create_subject(&mut self, parent: &str) -> String {
        // A resource under a DID drive gets its identity from a genesis
        // certificate, which cannot be guessed before it is signed. So the
        // plan carries a placeholder and the applier reports back what the
        // store actually minted — showing a plausible-looking URL that will
        // never exist would be worse than showing an obvious placeholder.
        if is_did(parent) {
            return format!("_new:{}", ulid::Ulid::new().to_string().to_lowercase());
        }

        format!(
            "{}/{}",
            parent.trim_end_matches('/'),
            ulid::Ulid::new().to_string().to_lowercase(),
        )
    }

    async fn get_property(&mut self, subject: &str) -> Option<(String, String)> {
        let resource = self.store.get_resource(&subject.into()).await.ok()?;
        check_effective_read(
            &self.store,
            &resource,
            &self.for_agent,
            self.signing_as.as_ref(),
        )
        .await
        .ok()?;
        let property = self.store.get_property(subject).await.ok()?;

        Some((property.data_type.to_string(), property.shortname))
    }

    async fn read_resource(&mut self, subject: &str) -> Option<HashMap<String, Json>> {
        // A subject that could not be fetched is indistinguishable from one
        // that was never created, and both mean the same thing for planning:
        // there is nothing here to change.
        self.must_be_here(subject).ok()?;
        let resource = self.store.get_resource(&subject.into()).await.ok()?;
        check_effective_read(
            &self.store,
            &resource,
            &self.for_agent,
            self.signing_as.as_ref(),
        )
        .await
        .ok()?;

        // Through JSON-AD, so the planner compares against the same shape the
        // plugin was given when it read the resource.
        let json = resource.to_json_ad(None).ok()?;
        let mut map: HashMap<String, Json> = serde_json::from_str(&json).ok()?;
        map.remove("@id");

        Some(map)
    }
}

#[async_trait::async_trait]
impl ApplyHost for StoreApplyHost {
    async fn create(&mut self, request: CreateRequest) -> Result<String, String> {
        self.may_write(&request.parent).await?;
        let moved = moved_to(
            request.prop_vals.iter().map(|(k, v)| (k.as_str(), v)),
            &request.parent,
        );
        self.refuse_rights_outside_own_data(
            &request.parent,
            changed_properties(
                request.prop_vals.keys().map(String::as_str),
                moved.is_some(),
            ),
            moved,
        )
        .await?;

        let mut resource = Resource::new(self.create_subject(&request.parent));

        resource
            .set_unsafe(
                urls::PARENT.into(),
                Value::AtomicUrl(Subject::from_raw(&request.parent, None)),
            )
            .map_err(|e| e.to_string())?;

        if !request.is_a.is_empty() {
            let classes = Value::ResourceArray(
                request
                    .is_a
                    .iter()
                    .map(|class| {
                        atomic_lib::values::SubResource::Subject(Subject::from_raw(class, None))
                    })
                    .collect(),
            );
            self.may_name(urls::IS_A, &classes, None)?;
            resource
                .set_unsafe(urls::IS_A.into(), classes)
                .map_err(|e| e.to_string())?;
        }

        for (property, value) in request.prop_vals {
            let value = self
                .value_for(&property, stamp_import_approval(&property, value))
                .await?;
            if self.leaves_out(&property, &value) {
                continue;
            }
            self.may_name(&property, &value, None)?;

            resource
                .set_unsafe(property, value)
                .map_err(|e| e.to_string())?;
        }

        self.refuse_installed(None, Some(&resource)).await?;

        // Signed by the app here too. Under a DID drive the signature *is* the
        // subject, so signing as the server would mint the app's own data
        // under the server's name rather than merely mislabelling its author.
        match (is_did(&request.parent), self.app_agent()?) {
            (true, Some(agent)) => {
                resource
                    .save_as_genesis_signed_by(&agent, &self.store)
                    .await
            }
            (true, None) => resource.save_as_genesis(&self.store).await,
            (false, Some(agent)) => resource.save_as(&agent, &self.store).await,
            (false, None) => resource.save(&self.store).await,
        }
        .map_err(|e| format!("could not create a resource under {}: {e}", request.parent))?;

        // Read the subject after saving: genesis mints it from the signature,
        // so it is not knowable before.
        Ok(resource.get_subject().to_string())
    }

    async fn set(&mut self, subject: &str, prop_vals: HashMap<String, Json>) -> Result<(), String> {
        self.may_edit(subject).await?;

        let mut resource = self
            .store
            .get_resource(&subject.into())
            .await
            .map_err(|e| format!("{subject} could not be read: {e}"))?;
        let before = as_stored(&resource);
        let agent = self.app_agent()?.map(|agent| agent.subject.to_string());
        let agent = agent.unwrap_or_default();
        let mut written = false;

        for (property, value) in prop_vals {
            let value = self
                .value_for(&property, stamp_import_approval(&property, value))
                .await?;
            if sends_back(&before, &property, &value, &agent) || self.leaves_out(&property, &value)
            {
                continue;
            }
            self.may_name(&property, &value, before.get(&property).ok())?;

            resource
                .set_unsafe(property, value)
                .map_err(|e| e.to_string())?;
            written = true;
        }
        if !written {
            return Ok(());
        }
        self.may_become(&before, &resource).await?;

        self.commit(&mut resource, &format!("could not write {subject}"))
            .await?;

        Ok(())
    }

    async fn remove(&mut self, subject: &str, properties: Vec<String>) -> Result<(), String> {
        self.may_edit(subject).await?;

        let mut resource = self
            .store
            .get_resource(&subject.into())
            .await
            .map_err(|e| format!("{subject} could not be read: {e}"))?;
        let before = as_stored_for_removal(&resource, &properties);

        for property in properties {
            resource
                .remove_propval(&property)
                .map_err(|e| e.to_string())?;
        }
        self.may_become(&before, &resource).await?;

        self.commit(&mut resource, &format!("could not write {subject}"))
            .await?;

        Ok(())
    }

    async fn destroy(&mut self, subject: &str) -> Result<(), String> {
        self.may_edit(subject).await?;

        let mut resource = self
            .store
            .get_resource(&subject.into())
            .await
            .map_err(|e| format!("{subject} could not be read: {e}"))?;
        self.refuse_installed(Some(&resource), None).await?;

        match self.app_agent()? {
            Some(agent) => resource.destroy_as(&agent, &self.store).await,
            None => resource.destroy(&self.store).await,
        }
        .map_err(|e| format!("could not destroy {subject}: {e}"))?;

        Ok(())
    }
}

/// A JSON value from a verdict, as the datatype its property declares. Lives
/// in `atomic_lib` so the phone's app writes convert values the same way.
pub(crate) use atomic_lib::values::json_to_value;

/// Whether resources under this parent are identified by genesis certificate
/// rather than by path.
fn is_did(subject: &str) -> bool {
    atomic_lib::identifiers::is_atomic_identifier(subject)
}

/// Mark each approved import write, even when two previews have identical data.
fn stamp_import_approval(property: &str, mut value: Json) -> Json {
    if property == urls::IMPORT_BASELINE {
        if let Some(object) = value.as_object_mut() {
            object.insert(
                "approval".into(),
                Json::String(atomic_lib::utils::random_string(32)),
            );
        }
    }
    value
}

#[cfg(test)]
mod installation_tests {
    use super::*;
    use atomic_lib::{agents::Agent, db::app_agent::AppAgent};

    #[actix_rt::test]
    async fn revoked_installation_never_falls_back_to_server_signing() {
        let mut fixture = crate::plugins::test_fixture::fixture("revoked_installation").await;
        crate::plugins::test_fixture::write_plugin(&mut fixture, "revocation test").await;
        let db = &fixture.appstate.store;
        let key = AppAgentKey::new(&fixture.drive, &fixture.plugin);
        let agent = Agent::new(None).unwrap();
        db.set_app_agent(
            &key,
            &AppAgent::new(agent.subject.to_string(), agent.build_secret().unwrap(), 0),
        )
        .unwrap();
        let selected = app_signing_for(db, &fixture.drive, &fixture.plugin)
            .await
            .unwrap();
        assert_eq!(selected, Some(key.clone()));
        let host = StoreApplyHost {
            store: db.clone(),
            for_agent: ForAgent::AgentSubject(agent.subject),
            signing_as: selected,
            installation: None,
            servers: None,
            refusal_code: Default::default(),
        };
        db.delete_app_agent(&key).unwrap();
        assert!(
            host.app_agent().is_err(),
            "an already-selected installation must fail closed after revocation"
        );
        assert!(
            app_signing_for(db, &fixture.drive, &fixture.plugin)
                .await
                .is_err(),
            "a future run must not treat revoked as legacy"
        );
    }
}

#[cfg(test)]
mod destroy_identity_tests {
    use super::*;
    use atomic_lib::{agents::Agent, db::app_agent::AppAgent, storelike::Query};

    #[actix_rt::test]
    async fn destroy_uses_the_selected_installation_signer() {
        let mut f = crate::plugins::test_fixture::fixture("destroy_signer").await;
        crate::plugins::test_fixture::write_plugin(&mut f, "unused").await;
        let db = &f.appstate.store;
        let app = Agent::new(None).unwrap();
        let key = AppAgentKey::new(&f.drive, &f.plugin);
        db.set_app_agent(
            &key,
            &AppAgent::new(app.subject.to_string(), app.build_secret().unwrap(), 0),
        )
        .unwrap();
        let owner = db.get_default_agent().unwrap().subject;
        let mut root = db.get_resource(&f.plugin.as_str().into()).await.unwrap();
        root.set_unsafe(
            urls::WRITE.into(),
            Value::ResourceArray(vec![app.subject.clone().into(), owner.clone().into()]),
        )
        .unwrap();
        root.save(db).await.unwrap();
        let mut host = StoreApplyHost::for_installation(
            db,
            &f.drive,
            &f.plugin,
            ForAgent::AgentSubject(owner),
        )
        .await
        .unwrap();
        let subject = host
            .create(CreateRequest {
                parent: f.plugin,
                is_a: vec![],
                prop_vals: HashMap::new(),
            })
            .await
            .unwrap();
        host.destroy(&subject).await.unwrap();
        let commits = db
            .query(&Query::new_prop_val(urls::SUBJECT, &subject))
            .await
            .unwrap();
        let destroy = commits
            .resources
            .iter()
            .find(|r| r.get(urls::DESTROY).is_ok_and(|v| v.to_string() == "true"))
            .expect("destroy commit");
        assert_eq!(
            destroy.get(urls::SIGNER).unwrap().to_string(),
            app.subject.to_string()
        );
    }

    /// Every path that writes as an Installation goes through
    /// `StoreApplyHost` (triggers, schedules, app writes, sync, `apply`), so
    /// its write scope has to hold there, not only in the host ABI.
    #[actix_rt::test]
    async fn a_verdict_outside_the_write_scope_is_refused_by_the_host() {
        use crate::plugins::{
            host_abi::tests::{install_scoped, share, COUNTER_MANIFEST, COUNTER_WASM},
            test_fixture::{fixture, genesis},
        };
        let f = fixture("write_scope_host").await;
        let (db, drive) = (&f.appstate.store, f.drive.clone());
        let child = |parent: &str, name: &str| {
            genesis(
                db,
                vec![
                    (urls::PARENT, Value::AtomicUrl(parent.into())),
                    (urls::NAME, Value::String(name.into())),
                ],
            )
        };
        let docs = child(&drive, "docs").await;
        let inside = child(&docs, "inside").await;
        let outside = child(&drive, "outside").await;
        let app = install_scoped(
            &f,
            "counter",
            COUNTER_MANIFEST,
            COUNTER_WASM,
            vec![(
                urls::WRITE_SCOPE,
                Value::ResourceArray(vec![docs.as_str().into()]),
            )],
        )
        .await;
        // The agent holds write on `outside` too, by hand: only the scope
        // limits it.
        share(db, &outside, &[&app.agent], &[&app.agent]).await;

        let owner = db.get_default_agent().unwrap().subject;
        let mut host = StoreApplyHost::for_installation(
            db,
            &drive,
            &app.installation,
            ForAgent::AgentSubject(owner),
        )
        .await
        .unwrap();
        let rename = || HashMap::from([(urls::NAME.to_string(), serde_json::json!("renamed"))]);
        host.set(&inside, rename()).await.unwrap();
        let err = host.set(&outside, rename()).await.unwrap_err();
        assert!(err.contains("write scope"), "{err}");
        assert_eq!(
            db.get_resource(&outside.as_str().into())
                .await
                .unwrap()
                .get(urls::NAME)
                .unwrap()
                .to_string(),
            "outside"
        );
    }

    /// An Installation given `write` on a resource outside its own data (as
    /// Connect does for a service's Platform) writes data there, through any
    /// path that writes as it, but never its rights or its place.
    #[actix_rt::test]
    async fn a_grant_to_an_installation_does_not_reach_rights_or_parent() {
        use crate::plugins::{
            host_abi::tests::{install_scoped, share, COUNTER_MANIFEST, COUNTER_WASM},
            test_fixture::{fixture, genesis},
        };
        let f = fixture("installation_grant_rights").await;
        let (db, drive) = (&f.appstate.store, f.drive.clone());
        let platform = genesis(
            db,
            vec![
                (urls::PARENT, Value::AtomicUrl(drive.as_str().into())),
                (urls::NAME, Value::String("platform".into())),
            ],
        )
        .await;
        let app = install_scoped(&f, "counter", COUNTER_MANIFEST, COUNTER_WASM, vec![]).await;
        share(db, &platform, &[&app.agent], &[&app.agent]).await;
        let outsider = atomic_lib::agents::Agent::new(None)
            .unwrap()
            .subject
            .to_string();
        let owner = db.get_default_agent().unwrap().subject;
        let mut host = StoreApplyHost::for_installation(
            db,
            &drive,
            &app.installation,
            ForAgent::AgentSubject(owner),
        )
        .await
        .unwrap();
        let one = |k: &str, v: serde_json::Value| HashMap::from([(k.to_string(), v)]);

        // Data goes through the grant.
        host.set(&platform, one(urls::NAME, serde_json::json!("GitHub")))
            .await
            .unwrap();
        let principal = host
            .create(CreateRequest {
                parent: platform.clone(),
                is_a: vec![],
                // The same parent again is no move.
                prop_vals: one(urls::PARENT, serde_json::json!(platform)),
            })
            .await
            .unwrap();

        // In its own data it says who may do what.
        share(db, &app.installation, &[&app.agent], &[&app.agent]).await;
        let own = host
            .create(CreateRequest {
                parent: app.installation.clone(),
                is_a: vec![],
                prop_vals: one(urls::APPEND, serde_json::json!([outsider])),
            })
            .await
            .unwrap();
        host.set(&own, one(urls::READ, serde_json::json!([outsider])))
            .await
            .unwrap();

        // Rights and moves do not.
        for err in [
            host.set(&platform, one(urls::WRITE, serde_json::json!([outsider])))
                .await
                .unwrap_err(),
            host.remove(&platform, vec![urls::READ.to_string()])
                .await
                .unwrap_err(),
            host.set(&platform, one(urls::APPEND, serde_json::json!([outsider])))
                .await
                .unwrap_err(),
            host.remove(&platform, vec![urls::APPEND.to_string()])
                .await
                .unwrap_err(),
            host.create(CreateRequest {
                parent: platform.clone(),
                is_a: vec![],
                prop_vals: one(urls::APPEND, serde_json::json!([outsider])),
            })
            .await
            .unwrap_err(),
            host.create(CreateRequest {
                parent: platform.clone(),
                is_a: vec![],
                prop_vals: one(urls::READ, serde_json::json!([outsider])),
            })
            .await
            .unwrap_err(),
            host.set(
                &principal,
                one(urls::PARENT, serde_json::json!(app.installation)),
            )
            .await
            .unwrap_err(),
        ] {
            assert!(err.contains("outside its own data"), "{err}");
        }
        let now = db.get_resource(&platform.as_str().into()).await.unwrap();
        assert!(!now
            .get(urls::WRITE)
            .unwrap()
            .to_string()
            .contains(&outsider));
    }

    /// What an Installation may do is changed only by a person, whichever path
    /// writes as it.
    #[actix_rt::test]
    async fn an_installation_does_not_change_what_it_may_do() {
        use crate::plugins::{
            host_abi::tests::{
                install_scoped, share, CALLER_MANIFEST, CALLER_WASM, COUNTER_MANIFEST, COUNTER_WASM,
            },
            test_fixture::{fixture, genesis},
        };
        use atomic_lib::app_rights::INSTALLATION_PROPERTIES;
        use serde_json::json;
        let f = fixture("installation_itself").await;
        let (db, drive) = (&f.appstate.store, f.drive.clone());
        let folder = genesis(
            db,
            vec![
                (urls::PARENT, Value::AtomicUrl(drive.as_str().into())),
                (urls::NAME, Value::String("elsewhere".into())),
            ],
        )
        .await;
        let app = install_scoped(&f, "counter", COUNTER_MANIFEST, COUNTER_WASM, vec![]).await;
        let other = install_scoped(&f, "caller", CALLER_MANIFEST, CALLER_WASM, vec![]).await;
        // Every right the hierarchy can give it, by way of the drive.
        share(db, &drive, &[&app.agent], &[&app.agent]).await;

        let mut host = StoreApplyHost::for_installation(
            db,
            &drive,
            &app.installation,
            ForAgent::AgentSubject(db.get_default_agent().unwrap().subject),
        )
        .await
        .unwrap();
        let value = |property: &str| match property {
            urls::GRANTS | urls::CALL_SCOPE => json!(["storage", "full-drive-access"]),
            urls::READ_SCOPE | urls::WRITE_SCOPE | urls::READ | urls::WRITE | urls::APPEND => {
                json!([folder])
            }
            urls::IS_A => json!([urls::FOLDER]),
            urls::PARENT => json!(folder),
            urls::INSTALLATION_STATUS => json!("draft"),
            _ => json!("atomic:other"),
        };
        let mut let_through = Vec::new();
        for subject in [&app.installation, &other.installation] {
            let whose = if *subject == app.installation {
                "its own"
            } else {
                "another's"
            };
            for property in INSTALLATION_PROPERTIES.into_iter().chain([
                urls::IS_A,
                urls::READ,
                urls::WRITE,
                urls::APPEND,
                urls::PARENT,
            ]) {
                let was = db.get_resource(&subject.as_str().into()).await.unwrap();
                let was = was.get(property).ok().cloned();
                for what in ["set", "remove"] {
                    let done = if what == "set" {
                        let values = HashMap::from([(property.to_string(), value(property))]);
                        host.set(subject, values).await
                    } else {
                        host.remove(subject, vec![property.to_string()]).await
                    };
                    if done.is_err() {
                        continue;
                    }
                    let_through.push(format!("{what} {whose} {property}"));
                    // As it was, for the next one.
                    let mut now = db.get_resource(&subject.as_str().into()).await.unwrap();
                    match &was {
                        Some(was) => {
                            now.set_unsafe(property.into(), was.clone()).unwrap();
                        }
                        None => now.remove_propval(property).unwrap(),
                    }
                    now.save(db).await.unwrap();
                }
            }
        }
        for subject in [&other.installation, &app.installation, &drive] {
            if host.destroy(subject).await.is_ok() {
                let_through.push(format!("destroy {subject}"));
            }
        }
        let made = host
            .create(CreateRequest {
                parent: drive.clone(),
                is_a: vec![urls::INSTALLATION.into()],
                prop_vals: HashMap::from([
                    (urls::NAME.to_string(), json!("third")),
                    (urls::NAMESPACE.to_string(), json!("example")),
                    (urls::RELEASE_PROP.to_string(), json!("atomic:none")),
                    (urls::RELEASE_ID.to_string(), json!("blake3:none")),
                    (urls::INSTALLATION_STATUS.to_string(), json!("draft")),
                ]),
            })
            .await;
        if made.is_ok() {
            let_through.push("create one".into());
        }
        assert!(let_through.is_empty(), "let through: {let_through:#?}");
    }

    /// The same for a folder another app is in. The host refuses it before it
    /// signs, with the key of the Installation and without.
    #[actix_rt::test]
    async fn an_installation_does_not_delete_a_folder_with_another_app() {
        use crate::plugins::{
            host_abi::tests::{install_scoped, share, COUNTER_MANIFEST, COUNTER_WASM},
            test_fixture::{fixture, genesis},
        };
        let f = fixture("folder_with_another").await;
        let (db, drive) = (&f.appstate.store, f.drive.clone());
        let folder = async |parent: &str| {
            let is_a = Value::ResourceArray(vec![urls::FOLDER.into()]);
            genesis(
                db,
                vec![
                    (urls::PARENT, Value::AtomicUrl(parent.into())),
                    (urls::NAME, Value::String("a folder".into())),
                    (urls::IS_A, is_a),
                ],
            )
            .await
        };
        let (with, without) = (folder(&drive).await, folder(&drive).await);
        // An Installation is always directly in a drive, an app of the drive
        // can be anywhere.
        let other = folder(&with).await;
        let agent = Agent::new(None).unwrap();
        db.set_app_agent(
            &AppAgentKey::new(&drive, &other),
            &AppAgent::new(agent.subject.to_string(), agent.build_secret().unwrap(), 0),
        )
        .unwrap();
        let app = install_scoped(&f, "counter", COUNTER_MANIFEST, COUNTER_WASM, vec![]).await;
        share(db, &drive, &[&app.agent], &[&app.agent]).await;

        let owner = ForAgent::AgentSubject(db.get_default_agent().unwrap().subject);
        let mut host = StoreApplyHost::for_installation(db, &drive, &app.installation, owner)
            .await
            .unwrap();
        for own_key in [true, false] {
            if !own_key {
                host.signing_as = None;
                host.installation = Some(app.installation.clone());
            }
            for subject in [&with, &other] {
                let err = host.destroy(subject).await.unwrap_err();
                assert_eq!(err, "An app may not change what is installed.");
                db.get_resource(&subject.as_str().into()).await.unwrap();
            }
        }
        host.destroy(&without).await.unwrap();
    }
}
