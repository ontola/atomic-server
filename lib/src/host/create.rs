//! New resources made on the device, as the web app's "New" buttons make
//! them: a class, a name and the drive as parent, signed by this device's
//! agent and queued in the outbox like every other local write.

use super::{apply_and_push, profiles::AgentProfiles, save_and_push, LocalWritePusher};
use crate::{
    agents::Agent, commit::CommitBuilder, errors::AtomicResult, hierarchy, runtime::AtomicNode,
    sync::outbox::Outbox, urls, Commit, Resource, Storelike, Subject, Value,
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

/// The name a resource gets when none was given.
pub const UNTITLED: &str = "Untitled";

/// Create a resource of `class_url` named `name` (trimmed; [`UNTITLED`] when
/// empty) directly under `drive`, signed by the device's agent. Returns its
/// subject.
///
/// Only `isA`, `name` and `parent` are set, as the web app's basic "New"
/// handlers do (`BasicInstanceHandlers.ts`). A `DocumentV2` needs nothing
/// more: its editor writes the document's Loro content on the first edit.
pub async fn create_resource_of_class(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    drive: &str,
    class_url: &str,
    name: &str,
) -> AtomicResult<String> {
    if drive.trim().is_empty() {
        return Err("No drive to create the resource in".into());
    }
    if class_url.trim().is_empty() {
        return Err("No class for the new resource".into());
    }
    let name = match name.trim() {
        "" => UNTITLED,
        name => name,
    };
    let agent = node.db().get_default_agent()?;
    let mut builder = child_builder(drive, class_url);
    builder.set(urls::NAME.into(), Value::String(name.to_string()));
    create_and_push(node, pusher, &agent, builder).await
}

pub(super) fn child_builder(parent: &str, class: &str) -> CommitBuilder {
    let mut builder = CommitBuilder::new("placeholder".into());
    builder.set(urls::IS_A.into(), Value::ResourceArray(vec![class.into()]));
    builder.set(urls::PARENT.into(), Value::AtomicUrl(parent.into()));
    builder
}

/// Create a DID resource with the agent that prepared its contents. A host
/// may have already used this identity to encrypt the content or set rights.
pub async fn create_and_push(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    agent: &Agent,
    builder: CommitBuilder,
) -> AtomicResult<String> {
    let commit = Commit::create_did(builder, agent, node.db()).await?;
    let subject = commit.subject.to_string();
    apply_and_push(node, pusher, commit).await?;
    Ok(subject)
}

/// A `DocumentV2` named `name` under `parent`, its body written from the
/// Markdown `text` (a template: headings, paragraphs, lists; see
/// [`crate::document_markdown`]). The editor opens it like a document typed
/// in the app. Two commits, both signed by the device's agent: the resource,
/// then its body. Empty `text` leaves the body to the editor.
pub async fn create_document(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    parent: &str,
    name: &str,
    text: &str,
) -> AtomicResult<String> {
    let subject = create_resource_of_class(node, pusher, parent, urls::DOCUMENT_V2, name).await?;
    if text.trim().is_empty() {
        return Ok(subject);
    }
    let mut doc = node.db().get_resource(&subject.as_str().into()).await?;
    crate::document_markdown::write_document_text(doc.live_doc()?.doc(), text)?;
    doc.live_doc()?.commit();
    let response = node.save_locally(&mut doc).await?;
    pusher.push(&response).await;
    Ok(subject)
}

/// A `DocumentV2` named `name` under `parent` whose body is a copy of the
/// body of the document `source` (a template the clerk keeps): headings,
/// lists and text with its marks. Two commits, as [`create_document`].
pub async fn create_document_from(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    parent: &str,
    name: &str,
    source: &str,
) -> AtomicResult<String> {
    let template = node.db().get_resource(&source.into()).await?;
    let body = template.build_state_doc()?;
    let subject = create_resource_of_class(node, pusher, parent, urls::DOCUMENT_V2, name).await?;
    let mut doc = node.db().get_resource(&subject.as_str().into()).await?;
    crate::document_markdown::copy_document_body(body.doc(), doc.live_doc()?.doc())?;
    doc.live_doc()?.commit();
    let response = node.save_locally(&mut doc).await?;
    pusher.push(&response).await;
    Ok(subject)
}

/// `DEFAULT_ONTOLOGY_DESCRIPTION` of the web app (`drive-location.ts`).
const DEFAULT_ONTOLOGY_DESCRIPTION: &str = "The default ontology of this drive. Classes and properties created in this drive are organized here.";

/// How long the server of a drive may take to say that it has an ontology.
const ONTOLOGY_LOOKUP: Duration = Duration::from_secs(5);

/// One [`ensure_default_ontology`] at a time per drive.
static ENSURING: Mutex<Option<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> = Mutex::new(None);

/// The default ontology of `drive`, where the classes and properties made in it
/// go (an app's, a table's). Made as the web app does at sign-in
/// (`Store.ensureDefaultOntology`) when the drive has none: a drive made by
/// [`crate::Db::create_drive`] does not. `None` when this device does not hold
/// the drive or its agent may not edit it.
///
/// A drive that is on a server is looked up there first (through `profiles`),
/// as another device may have made one. When that cannot be asked, or the drive
/// has no server, two devices can each make one. The pointer then settles on
/// the same one everywhere; the other stays behind, with what was put in it.
pub async fn ensure_default_ontology(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    profiles: &AgentProfiles,
    drive: &str,
) -> AtomicResult<Option<String>> {
    let store = node.db();
    let subject = Subject::from_raw(drive, store.get_base_domain().as_deref());
    let turn = {
        let mut turns = ENSURING.lock().expect("ontology turns poisoned");
        let turns = turns.get_or_insert_with(HashMap::new);
        turns.retain(|_, turn| turn.strong_count() > 0);
        let known = turns.get(&subject.pure_id()).and_then(Weak::upgrade);
        known.unwrap_or_else(|| {
            let turn = Arc::new(tokio::sync::Mutex::new(()));
            turns.insert(subject.pure_id(), Arc::downgrade(&turn));
            turn
        })
    };
    let _turn = turn.lock().await;

    let pointer = |r: &Resource| r.get(urls::DEFAULT_ONTOLOGY).ok().map(|o| o.to_string());
    if !store.has_stored_resource(&subject) {
        return Ok(None);
    }
    let resource = store.get_resource(&subject).await?;
    if let Some(ontology) = pointer(&resource) {
        return Ok(Some(ontology));
    }
    let agent = store.get_default_agent()?;
    // Without the node's own agent, who may edit anything on its device: what
    // the drive itself grants is what counts.
    let granted = store.with_own_agent(None);
    if !resource.has_class(urls::DRIVE)
        || hierarchy::check_write(&granted, &resource, &(&agent).into())
            .await
            .is_err()
    {
        return Ok(None);
    }
    if let Some(server) = Outbox::drive_server(store, subject.as_str())? {
        let asked = profiles.fetch_missing(subject.as_str(), Some(&server));
        let _ = tokio::time::timeout(ONTOLOGY_LOOKUP, asked).await;
        if let Some(ontology) = pointer(&store.get_resource(&subject).await?) {
            return Ok(Some(ontology));
        }
    }

    let mut builder = child_builder(subject.as_str(), urls::ONTOLOGY);
    builder.set(urls::SHORTNAME.into(), Value::Slug("ontology".into()));
    builder.set(urls::NAME.into(), Value::String("Ontology".into()));
    builder.set(
        urls::DESCRIPTION.into(),
        Value::Markdown(DEFAULT_ONTOLOGY_DESCRIPTION.into()),
    );
    for list in [urls::CLASSES, urls::PROPERTIES, urls::INSTANCES] {
        builder.set(list.into(), Value::ResourceArray(vec![]));
    }
    let ontology = create_and_push(node, pusher, &agent, builder).await?;
    let mut resource = store.get_resource(&subject).await?;
    resource.set_unsafe(
        urls::DEFAULT_ONTOLOGY.into(),
        Value::AtomicUrl(ontology.as_str().into()),
    )?;
    save_and_push(node, pusher, &mut resource).await?;
    Ok(Some(ontology))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{lists, test_support::Device, AgentProfileFetcher, Lookup, NoPush};
    use crate::Db;

    async fn pointer(store: &Db, drive: &str) -> Option<String> {
        let drive = store.get_resource(&drive.into()).await.unwrap();
        drive
            .get(urls::DEFAULT_ONTOLOGY)
            .ok()
            .map(|o| o.to_string())
    }

    #[tokio::test]
    async fn a_drive_gets_one_default_ontology_when_it_is_first_needed() {
        let d = Device::new().await;
        assert_eq!(pointer(&d.store, &d.drive).await, None);
        let none = AgentProfiles::none();
        let ensure = || ensure_default_ontology(&d.node, &NoPush, &none, &d.drive);
        let (a, b) = futures::join!(ensure(), ensure());
        let ontology = a.unwrap().unwrap();
        assert_eq!(b.unwrap().as_ref(), Some(&ontology));
        assert_eq!(ensure().await.unwrap().as_ref(), Some(&ontology));
        assert_eq!(pointer(&d.store, &d.drive).await.as_ref(), Some(&ontology));

        // What the web app's `createDefaultOntology` sets.
        let made = d
            .store
            .get_resource(&ontology.as_str().into())
            .await
            .unwrap();
        for (property, value) in [
            (urls::PARENT, d.drive.as_str()),
            (urls::SHORTNAME, "ontology"),
            (urls::NAME, "Ontology"),
            (urls::DESCRIPTION, DEFAULT_ONTOLOGY_DESCRIPTION),
        ] {
            assert_eq!(made.get(property).unwrap().to_string(), value);
        }
        assert!(made.has_class(urls::ONTOLOGY));
        for list in [urls::CLASSES, urls::PROPERTIES, urls::INSTANCES] {
            assert!(made
                .get(list)
                .unwrap()
                .to_subjects(None)
                .unwrap()
                .is_empty());
        }
        // Both go to the person's other devices.
        assert!(d.node.outbox().has_pending(&ontology));
        assert!(d.node.outbox().has_pending(&d.drive));
    }

    #[tokio::test]
    async fn a_drive_the_agent_may_not_edit_gets_no_ontology() {
        let d = Device::new().await;
        let other = Agent::new(Some("Guest")).unwrap();
        d.store.set_default_agent(other);
        let none = AgentProfiles::none();
        for drive in [d.drive.as_str(), "did:ad:not-here"] {
            assert_eq!(
                ensure_default_ontology(&d.node, &NoPush, &none, drive)
                    .await
                    .unwrap(),
                None
            );
        }
        assert_eq!(pointer(&d.store, &d.drive).await, None);
    }

    /// A server whose copy of the drive has a pointer already, or one that
    /// cannot be reached.
    struct HasOntology(Db, Option<&'static str>);

    #[async_trait::async_trait]
    impl AgentProfileFetcher for HasOntology {
        async fn fetch_agent_resource(&self, _: &str) -> Option<String> {
            None
        }

        async fn fetch_missing(&self, subject: &str, server: Option<&str>) -> Lookup {
            assert_eq!(server, Some("https://team.example"));
            let Some(ontology) = self.1 else {
                return Lookup::Unreachable;
            };
            let mut drive = self.0.get_resource(&subject.into()).await.unwrap();
            drive
                .set_unsafe(
                    urls::DEFAULT_ONTOLOGY.into(),
                    Value::AtomicUrl(ontology.into()),
                )
                .unwrap();
            let state = drive.build_state_doc().unwrap().export_snapshot();
            crate::sync::ws_apply::apply_state_update(&self.0, subject, &state)
                .await
                .unwrap();
            Lookup::Found
        }
    }

    #[tokio::test]
    async fn the_server_of_the_drive_is_asked_before_one_is_made() {
        for theirs in [Some("atomic:made-elsewhere"), None] {
            let d = Device::new().await;
            Outbox::confirm_server(&d.store, &d.drive, "https://team.example", true)
                .await
                .unwrap();
            let profiles = AgentProfiles::new(Arc::new(HasOntology(d.store.clone(), theirs)));
            let ontology = ensure_default_ontology(&d.node, &NoPush, &profiles, &d.drive)
                .await
                .unwrap()
                .unwrap();
            match theirs {
                Some(theirs) => assert_eq!(ontology, theirs),
                None => assert!(d.store.has_stored_resource(&ontology.as_str().into())),
            }
            assert_eq!(pointer(&d.store, &d.drive).await, Some(ontology));
        }
    }

    /// Two devices without a connection each make one.
    #[tokio::test]
    async fn two_devices_that_each_made_one_settle_on_the_same_pointer() {
        let a = Device::new().await;
        let agent = a.store.get_default_agent().unwrap();
        let b = Db::init_redb(None).await.unwrap();
        b.set_default_agent(agent);
        let subject: Subject = a.drive.as_str().into();
        let state = |store: &Db| store.get_loro_snapshot(&subject).unwrap();
        crate::sync::ws_apply::apply_state_update(&b, &a.drive, &state(&a.store))
            .await
            .unwrap();
        let none = AgentProfiles::none();
        let node = AtomicNode::from_db(b.clone());
        let first = ensure_default_ontology(&a.node, &NoPush, &none, &a.drive).await;
        let second = ensure_default_ontology(&node, &NoPush, &none, &a.drive).await;
        let made = [first.unwrap().unwrap(), second.unwrap().unwrap()];
        assert_ne!(made[0], made[1]);

        let (from_a, from_b) = (state(&a.store), state(&b));
        for (store, theirs) in [(&a.store, from_b), (&b, from_a)] {
            crate::sync::ws_apply::apply_state_update(store, &a.drive, &theirs)
                .await
                .unwrap();
        }
        let settled = pointer(&a.store, &a.drive).await.unwrap();
        assert_eq!(pointer(&b, &a.drive).await.as_ref(), Some(&settled));
        assert!(made.contains(&settled));
    }

    #[tokio::test]
    async fn a_document_is_created_under_the_drive_by_the_device_agent() {
        let d = Device::new().await;
        let mut rx = d.store.subscribe_events();
        let subject = create_resource_of_class(
            &d.node,
            &NoPush,
            &d.drive,
            urls::DOCUMENT_V2,
            " Pelican notes ",
        )
        .await
        .unwrap();
        assert_ne!(subject, d.drive);

        let r = d
            .store
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        assert_eq!(
            r.get(urls::IS_A).unwrap().to_subjects(None).unwrap(),
            vec![urls::DOCUMENT_V2.to_string()]
        );
        assert_eq!(r.get(urls::NAME).unwrap().to_string(), "Pelican notes");
        assert_eq!(r.get(urls::PARENT).unwrap().to_string(), d.drive);

        // Signed by this device's agent.
        let agent = d.store.get_default_agent().unwrap().subject.to_string();
        d.pump(&mut rx).await;
        let created = d
            .recents
            .activity(500)
            .into_iter()
            .find(|a| a.subject == subject)
            .expect("listed in the activity");
        assert_eq!(created.actor.as_deref(), Some(agent.as_str()));
        // The person's own work is not "activity" (that is others'), so the
        // feed leaves it out.
        let profiles = crate::host::profiles::AgentProfiles::none();
        assert!(
            lists::list_activity(&d.store, &d.recents, &profiles, None, 500)
                .await
                .iter()
                .all(|a| a.subject != subject)
        );

        // Found by search in its drive.
        let hits = lists::search(&d.store, Some(&d.drive), "pelican", 5).unwrap();
        assert!(hits.iter().any(|h| h["subject"] == subject), "{hits:?}");
    }

    #[tokio::test]
    async fn an_empty_name_becomes_untitled() {
        let d = Device::new().await;
        let subject = create_resource_of_class(&d.node, &NoPush, &d.drive, urls::FOLDER, "  ")
            .await
            .unwrap();
        let r = d
            .store
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        assert_eq!(r.get(urls::NAME).unwrap().to_string(), UNTITLED);
    }

    #[tokio::test]
    async fn push_runs_once_after_each_queued_write_and_skips_failures() {
        struct Observe(AtomicNode, std::sync::Mutex<Vec<String>>);
        #[async_trait::async_trait]
        impl LocalWritePusher for Observe {
            async fn push(&self, response: &crate::commit::CommitResponse) {
                let subject = response.commit.subject.to_string();
                assert!(self.0.outbox().has_pending(&subject));
                self.1.lock().unwrap().push(subject);
            }
        }
        let d = Device::new().await;
        let pushed = Observe(d.node.clone(), Default::default());
        let subject =
            create_resource_of_class(&d.node, &pushed, &d.drive, urls::DOCUMENT_V2, "Queued")
                .await
                .unwrap();
        // Simulate delivery so the edit must queue the subject again.
        d.node.outbox().clear(&subject).unwrap();
        let id = subject.as_str().into();
        let mut doc = d.store.get_resource(&id).await.unwrap();
        doc.set_unsafe(urls::NAME.into(), Value::String("Edited".into()))
            .unwrap();
        save_and_push(&d.node, &pushed, &mut doc).await.unwrap();

        d.store.clear_default_agent();
        assert!(save_and_push(&d.node, &pushed, &mut doc).await.is_err());
        assert_eq!(*pushed.1.lock().unwrap(), [subject.clone(), subject]);
    }

    #[tokio::test]
    async fn no_drive_or_class_is_an_error() {
        let d = Device::new().await;
        assert!(
            create_resource_of_class(&d.node, &NoPush, "", urls::FOLDER, "x")
                .await
                .is_err()
        );
        assert!(
            create_resource_of_class(&d.node, &NoPush, &d.drive, "", "x")
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn a_document_from_a_template_has_its_text() {
        let d = Device::new().await;
        let text = "# Proposal\n\nThe team, gathered in a meeting,\n\n## Considering that\n\n- there are too few benches";
        let subject = create_document(&d.node, &NoPush, &d.drive, "Benches proposal", text)
            .await
            .unwrap();
        let r = d
            .store
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        assert_eq!(r.get(urls::NAME).unwrap().to_string(), "Benches proposal");
        let body = r.build_state_doc().unwrap().extract_document_plain_text();
        assert!(body.contains("Considering that"), "{body}");
        assert!(body.contains("there are too few benches"), "{body}");
    }

    #[tokio::test]
    async fn a_document_made_from_another_has_its_body() {
        let d = Device::new().await;
        let template = create_document(
            &d.node,
            &NoPush,
            &d.drive,
            "Proposal template",
            "# Proposal\n\n## Given that\n\n- **something** important",
        )
        .await
        .unwrap();
        let made = create_document_from(&d.node, &NoPush, &d.drive, "My proposal", &template)
            .await
            .unwrap();
        let read = |s: String| {
            let store = d.store.clone();
            async move { store.get_resource(&s.as_str().into()).await.unwrap() }
        };
        let r = read(made.clone()).await;
        assert_eq!(r.get(urls::NAME).unwrap().to_string(), "My proposal");
        let body = r.build_state_doc().unwrap().extract_document_plain_text();
        assert!(body.contains("Given that"), "{body}");
        assert!(body.contains("important"), "{body}");
        // The template is left as it was.
        let t = read(template).await;
        assert_eq!(t.get(urls::NAME).unwrap().to_string(), "Proposal template");
    }
}
