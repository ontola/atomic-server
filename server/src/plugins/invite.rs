use atomic_lib::{
    class_extender::BoxFuture,
    endpoints::{Endpoint, HandleGetContext, HandlePostContext},
    errors::AtomicResult,
    storelike::ResourceResponse,
    urls, Resource, Storelike, Value,
};

use crate::invite_token::{acceptance_lock, InviteToken, InviteTokenExt};

fn read_token_from_subject(subject: &url::Url) -> Option<String> {
    for (k, v) in subject.query_pairs() {
        if k.as_ref() == "token" {
            return Some(v.to_string());
        }
    }

    None
}

pub fn invite_endpoint() -> Endpoint {
    Endpoint::builder(urls::PATH_INVITE)
        .shortname("invites")
        .params(["token"])
        .description("Stateless invite endpoint that accepts user-signed tokens.")
        .handle(handle_invite_request)
        .handle_post(handle_invite_post)
        .build()
}

pub fn handle_invite_request<'a>(
    context: HandleGetContext<'a>,
) -> BoxFuture<'a, AtomicResult<ResourceResponse>> {
    Box::pin(async move {
        let HandleGetContext {
            subject,
            store,
            for_agent: _for_agent,
        } = context;

        let token_str = match read_token_from_subject(&subject) {
            Some(t) => t,
            None => {
                return invite_endpoint()
                    .to_resource_response(store, subject.as_str())
                    .await;
            }
        };

        let token = InviteToken::decode(&token_str)?;
        token.check_http_redemption(&store.get_server_url())?;
        token.verify(store).await?;
        store
            .refuse_app_invite(token.signer.as_str(), &token.target)
            .await?;

        // GET is preview mode only: return a virtual Invite resource so users can review before accepting
        let mut invite = Resource::new_instance(urls::INVITE, store).await?;
        invite.set_subject(subject.to_string());
        // `invite/target` is required on class Invite (`lib/defaults/default_store.json`).
        // If we skip it, the client-side WASM validator rejects the PUT into
        // OPFS, the resource never lands in the store, and the invite page
        // spins on "loading…" forever.
        invite
            .set(
                urls::TARGET.into(),
                Value::AtomicUrl(token.target.clone()),
                store,
            )
            .await?;
        invite
            .set(urls::WRITE_BOOL.into(), Value::Boolean(token.write), store)
            .await?;
        invite
            .set(
                urls::EXPIRES_AT.into(),
                Value::Timestamp(token.expires_at),
                store,
            )
            .await?;

        // Let the page say so up front when nobody can use this link anymore.
        if let Some(left) = token.usages_left(store)? {
            invite
                .set(urls::USAGES_LEFT.into(), Value::Integer(left), store)
                .await?;
        }

        let target_resource = store.get_resource(&token.target.clone()).await?;
        let title = target_resource
            .get(urls::NAME)
            .map(|v| v.to_string())
            .unwrap_or_else(|_| token.target.to_string());
        invite
            .set(
                urls::DESCRIPTION.into(),
                Value::Markdown(format!(
                    "Stateless invite to {} the resource: {}",
                    if token.write { "edit" } else { "view" },
                    title
                )),
                store,
            )
            .await?;

        Ok(invite.into())
    })
}

pub fn handle_invite_post<'a>(
    context: HandlePostContext<'a>,
) -> BoxFuture<'a, AtomicResult<ResourceResponse>> {
    Box::pin(async move {
        let HandlePostContext {
            subject,
            store,
            for_agent,
            ..
        } = context;

        let token_str = match read_token_from_subject(&subject) {
            Some(t) => t,
            None => {
                return invite_endpoint()
                    .to_resource_response(store, subject.as_str())
                    .await;
            }
        };

        let token = InviteToken::decode(&token_str)?;
        token.check_http_redemption(&store.get_server_url())?;
        token.verify(store).await?;
        store
            .refuse_app_invite(token.signer.as_str(), &token.target)
            .await?;

        // A cookie or WebSocket proof names the agent as `did:ad:agent:`, a
        // signed request as `atomic:agent:`. Everything below writes it down,
        // and clients compare what they read by string (#3385).
        let agent = match for_agent {
            atomic_lib::agents::ForAgent::AgentSubject(s) => {
                atomic_lib::identifiers::canonicalize_scheme(s.as_str())
            }
            atomic_lib::agents::ForAgent::Sudo => {
                return Err("Sudo agent cannot accept invites.".into());
            }
            atomic_lib::agents::ForAgent::Public => {
                return Err("Accepting invite requires an authenticated agent.".into());
            }
        };

        // Check and record under one lock, so two people opening a one-use link
        // at the same moment cannot both get in.
        let _guard = acceptance_lock().lock().await;
        token.check_usages(store, agent.as_str())?;

        if atomic_lib::identifiers::is_agent_id(agent.as_str())
            && store.get_resource(&agent.as_str().into()).await.is_err()
        {
            let mut new_agent = Resource::new_instance(urls::AGENT, store).await?;
            new_agent.set_subject(agent.to_string());
            if let Some(pk) = atomic_lib::identifiers::agent_public_key(agent.as_str()) {
                new_agent
                    .set_string(urls::PUBLIC_KEY.into(), pk, store)
                    .await?;
            }
            new_agent.save_locally(store).await?;
        }

        // Reserve a limited place durably before the first grant. A retry by
        // the same agent can finish a partial grant after a process failure.
        if token.max_usages.is_some() {
            token.record_acceptance(store, agent.as_str())?;
            store.flush()?;
        }
        add_rights(agent.as_str(), token.target.as_str(), token.write, store).await?;
        if token.write {
            add_rights(agent.as_str(), token.target.as_str(), false, store).await?;
        }

        if token.max_usages.is_none() {
            token.record_acceptance(store, agent.as_str())?;
        }

        let mut redirect = Resource::new_instance(urls::REDIRECT, store).await?;
        redirect
            .set(
                urls::DESTINATION.into(),
                Value::AtomicUrl(token.target.clone()),
                store,
            )
            .await?;
        redirect.set_subject(subject.to_string());

        Ok(redirect.into())
    })
}

pub use atomic_lib::invite_token::add_rights;

#[cfg(test)]
mod tests {
    use super::*;
    use atomic_lib::agents::Agent;

    #[tokio::test]
    async fn accepting_twice_adds_rights_once() {
        let store = atomic_lib::test_utils::init_store().await;
        let drive = atomic_lib::test_utils::create_test_drive(&store)
            .await
            .unwrap();
        let agent = Agent::new(None).unwrap().subject.to_string();

        for _ in 0..3 {
            add_rights(&agent, drive.as_str(), true, &store)
                .await
                .unwrap();
            add_rights(&agent, drive.as_str(), false, &store)
                .await
                .unwrap();
        }

        let drive = store.get_resource(&drive).await.unwrap();
        for prop in [urls::READ, urls::WRITE] {
            let count = drive
                .get(prop)
                .map(|v| match v {
                    Value::ResourceArray(a) => a.iter().filter(|s| s.to_string() == agent).count(),
                    _ => 0,
                })
                .unwrap_or(0);
            assert_eq!(count, 1, "{prop} should list the agent once");
        }
    }

    /// #3385: the agent of a request authenticated by cookie or WebSocket
    /// arrives as `did:ad:agent:`; what is written keeps the `atomic:` spelling.
    #[tokio::test]
    async fn accepting_writes_the_canonical_agent_spelling() {
        use crate::invite_token::InviteTokenExt;
        use atomic_lib::identifiers::{canonicalize_scheme, to_legacy_scheme};
        let store = atomic_lib::test_utils::init_store().await;
        let drive = atomic_lib::test_utils::create_test_drive(&store)
            .await
            .unwrap();
        let issuer = store.get_default_agent().unwrap();
        let token = InviteToken::new_for_server(
            drive.to_string(),
            true,
            atomic_lib::utils::now() + 100_000,
            &issuer,
            Some(2),
            Some(&store.get_server_url()),
        )
        .unwrap();
        let guest = Agent::new(None).unwrap();
        let canonical = canonicalize_scheme(guest.subject.as_str());
        assert!(canonical.starts_with("atomic:agent:"), "{canonical}");
        let legacy = to_legacy_scheme(&canonical);
        let mut legacy_agent = guest.clone();
        legacy_agent.subject = atomic_lib::Subject::from_raw(&legacy, None);

        accept(&store, &token, &legacy_agent).await.unwrap();
        // The same person in the other spelling is the same acceptance.
        accept(&store, &token, &guest).await.unwrap();

        // What clients read: the Loro doc, not the stored propvals.
        let snapshot = store.get_loro_snapshot(&drive).unwrap();
        let doc = atomic_lib::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
        let in_doc = format!("{:?}", doc.doc().get_deep_value());
        assert!(!in_doc.contains(&legacy), "{in_doc}");
        let drive = store.get_resource(&drive).await.unwrap();
        for prop in [urls::READ, urls::WRITE] {
            let listed = drive.get_subjects(prop);
            assert!(!listed.contains(&legacy), "{prop}: {listed:?}");
            assert_eq!(
                listed.iter().filter(|s| **s == canonical).count(),
                1,
                "{prop}: {listed:?}"
            );
        }
        assert_eq!(token.accepted_by(&store).unwrap(), vec![canonical.clone()]);
        let created = store
            .get_resource(&canonical.as_str().into())
            .await
            .unwrap();
        assert_eq!(created.get_subject().to_string(), canonical);
    }

    /// An agent already listed in the oldest spelling (`https://host/agents/{key}`)
    /// gets no second entry when it accepts an invite.
    #[tokio::test]
    async fn accepting_adds_no_second_entry_for_the_oldest_spelling() {
        use atomic_lib::identifiers::canonicalize_scheme;
        let store = atomic_lib::test_utils::init_store().await;
        let drive = atomic_lib::test_utils::create_test_drive(&store)
            .await
            .unwrap();
        let guest = Agent::new(None).unwrap();
        let oldest = format!("http://localhost/agents/{}", guest.public_key);
        let mut resource = store.get_resource(&drive).await.unwrap();
        resource
            .push(urls::READ, oldest.as_str().into(), true)
            .unwrap();
        resource.save_locally(&store).await.unwrap();

        let issuer = store.get_default_agent().unwrap();
        let token = InviteToken::new_for_server(
            drive.to_string(),
            false,
            atomic_lib::utils::now() + 100_000,
            &issuer,
            None,
            Some(&store.get_server_url()),
        )
        .unwrap();
        accept(&store, &token, &guest).await.unwrap();

        let canonical = canonicalize_scheme(guest.subject.as_str());
        let listed = store
            .get_resource(&drive)
            .await
            .unwrap()
            .get_subjects(urls::READ);
        assert!(listed.contains(&oldest), "{listed:?}");
        assert!(!listed.contains(&canonical), "{listed:?}");
    }

    async fn accept(
        store: &atomic_lib::Db,
        token: &InviteToken,
        agent: &Agent,
    ) -> AtomicResult<ResourceResponse> {
        let mut subject = url::Url::parse("http://localhost/invites").unwrap();
        subject
            .query_pairs_mut()
            .append_pair("token", &token.encode().unwrap());
        let for_agent = atomic_lib::agents::ForAgent::AgentSubject(agent.subject.clone());

        handle_invite_post(HandlePostContext {
            subject,
            store,
            for_agent: &for_agent,
            body: Vec::new(),
        })
        .await
    }

    async fn preview(
        store: &atomic_lib::Db,
        token: &InviteToken,
    ) -> AtomicResult<ResourceResponse> {
        let mut subject = url::Url::parse("http://localhost/invites").unwrap();
        subject
            .query_pairs_mut()
            .append_pair("token", &token.encode().unwrap());

        handle_invite_request(HandleGetContext {
            subject,
            store,
            for_agent: &atomic_lib::agents::ForAgent::Public,
        })
        .await
    }

    #[tokio::test]
    async fn one_use_invite_admits_one_agent() {
        let store = atomic_lib::test_utils::init_store().await;
        let drive = atomic_lib::test_utils::create_test_drive(&store)
            .await
            .unwrap();
        let issuer = store.get_default_agent().unwrap();
        let token = InviteToken::new_for_server(
            drive.to_string(),
            false,
            atomic_lib::utils::now() + 100_000,
            &issuer,
            Some(1),
            Some(&store.get_server_url()),
        )
        .unwrap();
        let first = Agent::new(None).unwrap();
        let second = Agent::new(None).unwrap();

        accept(&store, &token, &first).await.unwrap();
        // Opening the link again is harmless for someone already let in.
        accept(&store, &token, &first).await.unwrap();

        let err = match accept(&store, &token, &second).await {
            Ok(_) => panic!("a second agent got in on a one-use invite"),
            Err(e) => e,
        };
        assert!(err.to_string().contains("no usages left"), "{err}");

        let drive = store.get_resource(&drive).await.unwrap();
        let readers = drive.get(urls::READ).unwrap().to_string();
        assert!(readers.contains(first.subject.as_str()));
        assert!(
            !readers.contains(second.subject.as_str()),
            "a rejected accept must not grant rights"
        );
    }

    /// An app gives nobody rights outside its own data, also not by invite.
    #[tokio::test]
    async fn the_agent_of_an_app_invites_only_to_its_own_data() {
        use atomic_lib::db::app_agent::{AppAgent, AppAgentKey};
        let store = atomic_lib::test_utils::init_store().await;
        store.set_node_key([3u8; atomic_lib::vault::keys::KEK_LEN]);
        let drive = atomic_lib::test_utils::create_test_drive(&store)
            .await
            .unwrap()
            .to_string();
        let mut made = Vec::new();
        for name in ["An app", "A page"] {
            let page = store.create_resource(urls::FOLDER, &drive, name, None);
            made.push(page.await.unwrap());
        }
        for (parent, name) in [(0, "Its own"), (1, "In a page"), (2, "Deeper")] {
            let page = store.create_resource(urls::FOLDER, &made[parent], name, None);
            made.push(page.await.unwrap());
        }
        let app = Agent::new(Some("The app")).unwrap();
        store
            .set_app_agent(
                &AppAgentKey::new(&drive, &made[0]),
                &AppAgent::new(app.subject.to_string(), app.build_secret().unwrap(), 0),
            )
            .unwrap();
        add_rights(app.subject.as_str(), &drive, true, &store)
            .await
            .unwrap();
        let person = store.get_default_agent().unwrap();

        for (target, signer, may) in [
            (&drive, &app, false),
            (&made[0], &app, false),
            (&made[1], &app, false),
            (&made[3], &app, false),
            (&made[2], &app, true),
            (&made[4], &app, true),
            (&drive, &person, true),
            (&made[0], &person, true),
            (&made[1], &person, true),
            (&made[2], &person, true),
        ] {
            for write in [false, true] {
                let expires = atomic_lib::utils::now() + 100_000;
                let token = InviteToken::new(target.clone(), write, expires, signer, None).unwrap();
                let guest = Agent::new(None).unwrap();
                let accepted = accept(&store, &token, &guest).await;
                assert_eq!(accepted.is_ok(), may, "{target} {write}");
                assert_eq!(preview(&store, &token).await.is_ok(), may, "{target}");
                let shared = store.get_resource(&target.as_str().into()).await.unwrap();
                let readers = shared.get_subjects(urls::READ);
                assert_eq!(readers.contains(&guest.subject.to_string()), may);
            }
        }
    }
}
