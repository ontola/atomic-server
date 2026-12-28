use atomic_lib::{
    agents::{same_agent, ForAgent},
    endpoints::{BoxFuture, Endpoint, HandlePostContext},
    errors::{AtomicError, AtomicResult},
    hierarchy::check_write,
    storelike::ResourceResponse,
    urls, Db, Resource, Storelike, Value,
};
use serde::Deserialize;

#[derive(Deserialize)]
struct BindDriveRequest {
    #[serde(rename = "https://atomicdata.dev/properties/initialDrive")]
    drive: String,
}

/// `owner_agent` is the operator's `ATOMIC_OWNER_AGENT`, in any spelling.
pub fn bind_drive_endpoint(owner_agent: Option<String>) -> Endpoint {
    Endpoint::builder("/bind-drive")
        .params([urls::SETUP_RESET])
        .description("Binds the current host to a Drive DID, routing all requests on this domain to that drive.")
        .handle_post(move |context| handle_bind_drive_request(context, owner_agent.clone()))
        .build()
}

/// Whether `for_agent` runs this server: its own agent, or the configured owner.
fn is_operator(store: &Db, owner_agent: Option<&str>, for_agent: &ForAgent) -> bool {
    match for_agent {
        ForAgent::Sudo => true,
        ForAgent::Public => false,
        ForAgent::AgentSubject(caller) => {
            let is_caller = |agent: &str| same_agent(agent, caller.as_str());
            owner_agent.is_some_and(is_caller)
                || store
                    .get_default_agent()
                    .is_ok_and(|own| is_caller(own.subject.as_str()))
        }
    }
}

/// Who may bind, rebind or reset `host`: the operator, always, and whoever has
/// write rights on the drive the host is bound to now. A host without a drive
/// has no such writer. Neither has a drive that anyone may write: anyone can
/// make an agent, so signing in proves nothing there.
async fn check_may_change_host(
    store: &Db,
    host: &str,
    owner_agent: Option<&str>,
    for_agent: &ForAgent,
) -> AtomicResult<()> {
    if is_operator(store, owner_agent, for_agent) {
        return Ok(());
    }
    if for_agent == &ForAgent::Public {
        return Err(AtomicError::unauthorized(
            "Binding a host to a drive requires authentication.".into(),
        ));
    }
    let Some(current_drive) = store.get_drive_did(host).await? else {
        return Err(AtomicError::unauthorized(
            "This host is not bound to a drive yet. Only this server's own agent or its owner (ATOMIC_OWNER_AGENT) can bind it.".into(),
        ));
    };
    let current_drive = store.get_resource(&current_drive).await?;
    if check_write(store, &current_drive, for_agent).await.is_err()
        || check_write(store, &current_drive, &ForAgent::Public)
            .await
            .is_ok()
    {
        return Err(AtomicError::unauthorized(
            "This host is already bound to a drive. Only agents with write access to the current drive, or the owner of this server, can rebind it.".into(),
        ));
    }
    Ok(())
}

fn handle_bind_drive_request<'a>(
    context: HandlePostContext<'a>,
    owner_agent: Option<String>,
) -> BoxFuture<'a, AtomicResult<ResourceResponse>> {
    Box::pin(async move {
        let HandlePostContext {
            store,
            body,
            subject,
            for_agent,
        } = context;

        let host = subject.host_str().unwrap_or("localhost");

        check_may_change_host(store, host, owner_agent.as_deref(), for_agent).await?;

        // ?reset clears the drive mapping for this host.
        let is_reset = subject.query_pairs().any(|(k, _)| k == "reset");

        if is_reset {
            store.remove_drive_mapping(host)?;
            let root = store
                .get_resource(&"internal:/".into())
                .await
                .unwrap_or_else(|_| Resource::new("internal:/".into()));
            return Ok(root.into());
        }

        let request: BindDriveRequest =
            serde_json::from_slice(&body).map_err(|e| format!("Failed to parse request: {}", e))?;

        // Whoever may change the host still needs a say over the drive it will
        // serve. The server's own agent has write rights on every drive.
        let target_drive = store
            .get_resource(&request.drive.clone().into())
            .await
            .map_err(|_| format!("Drive not found: {}", request.drive))?;
        check_write(store, &target_drive, for_agent)
            .await
            .map_err(|_| "You need write access to the drive you're binding this host to.")?;

        // The mapping is the routing source of truth: requests on this host now
        // resolve `/` (and drive-relative paths) to the bound drive.
        store.add_drive_mapping(host, &Value::AtomicUrl(request.drive.into()))?;

        Ok(target_drive.into())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use atomic_lib::{agents::Agent, Subject};

    fn bind_body(drive: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "https://atomicdata.dev/properties/initialDrive": drive
        }))
        .unwrap()
    }

    async fn call(
        store: &Db,
        url: &str,
        body: Vec<u8>,
        for_agent: &ForAgent,
    ) -> AtomicResult<ResourceResponse> {
        call_with_owner(store, None, url, body, for_agent).await
    }

    async fn call_with_owner(
        store: &Db,
        owner_agent: Option<&str>,
        url: &str,
        body: Vec<u8>,
        for_agent: &ForAgent,
    ) -> AtomicResult<ResourceResponse> {
        handle_bind_drive_request(
            HandlePostContext {
                subject: url::Url::parse(url).unwrap(),
                store,
                for_agent,
                body,
            },
            owner_agent.map(str::to_string),
        )
        .await
    }

    async fn bound(store: &Db, host: &str) -> Option<String> {
        let drive = store.get_drive_did(host).await.unwrap();
        drive.map(|d| d.to_string())
    }

    /// A new agent with a drive that only it can write, as signing up on an
    /// open server gives anyone. The server's own agent stays what it was.
    async fn someone_with_a_drive(store: &Db) -> (Agent, String) {
        let own = store.get_default_agent().unwrap();
        let (agent, drive) = store.setup("Someone").await.unwrap();
        store.set_default_agent(own);
        (agent, drive)
    }

    #[tokio::test]
    async fn binds_host_and_routes_root_to_drive() {
        let store = Db::init_temp("setup_endpoint_bind").await.unwrap();
        let (agent, drive) = store.setup("Setup Tester").await.unwrap();
        let for_agent = ForAgent::AgentSubject(agent.subject.clone());

        // An anonymous caller must not be able to claim an unbound host.
        let denied = call(
            &store,
            "http://example.com/bind-drive",
            bind_body(&drive),
            &ForAgent::Public,
        )
        .await;
        assert!(denied.is_err());
        assert!(store.get_drive_did("example.com").await.unwrap().is_none());

        // The server's own agent binds the host.
        call(
            &store,
            "http://example.com/bind-drive",
            bind_body(&drive),
            &for_agent,
        )
        .await
        .unwrap();
        let bound = store.get_drive_did("example.com").await.unwrap().unwrap();
        assert_eq!(bound.as_str(), drive);

        // Root on the bound host now resolves to the drive.
        let resolved = store
            .resolve_request_target(
                &Subject::from_raw("/", None),
                "example.com",
                "/",
                "http://example.com",
            )
            .await
            .unwrap();
        assert_eq!(resolved.subject.as_str(), drive);

        // ?reset unbinds the host again.
        call(
            &store,
            "http://example.com/bind-drive?reset=true",
            Vec::new(),
            &for_agent,
        )
        .await
        .unwrap();
        assert!(store.get_drive_did("example.com").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn reset_is_refused_without_write_access() {
        let store = Db::init_temp("setup_endpoint_reset_denied").await.unwrap();
        let (agent, drive) = store.setup("Setup Tester").await.unwrap();
        let owner = ForAgent::AgentSubject(agent.subject.clone());
        call(
            &store,
            "http://example.com/bind-drive",
            bind_body(&drive),
            &owner,
        )
        .await
        .unwrap();

        // A second agent without rights on the drive, and the Public agent.
        let other = atomic_lib::agents::Agent::new(None).unwrap();
        let other = ForAgent::AgentSubject(other.subject.clone());
        for url in [
            "http://example.com/bind-drive?reset=true",
            "http://example.com/bind-drive?reset",
            "http://example.com/a/../bind-drive?reset=true",
        ] {
            for who in [&ForAgent::Public, &other] {
                assert!(
                    call(&store, url, Vec::new(), who).await.is_err(),
                    "{url} as {who}"
                );
                let bound = store.get_drive_did("example.com").await.unwrap().unwrap();
                assert_eq!(bound.as_str(), drive);
            }
        }
    }

    #[tokio::test]
    async fn only_the_operator_binds_an_unbound_host() {
        let store = Db::init_temp("bind_drive_unbound").await.unwrap();
        let (own, own_drive) = store.setup("Server").await.unwrap();
        let (stranger, strangers_drive) = someone_with_a_drive(&store).await;
        let (owner, owners_drive) = someone_with_a_drive(&store).await;
        let owner_id = owner.subject.to_string();
        let owner_id = Some(owner_id.as_str());

        // Write rights on the target drive do not make the host theirs, however
        // the host is spelled.
        for host in [
            "example.com",
            "EXAMPLE.com",
            "example.com.",
            "example.com:9883",
            "localhost",
            "127.0.0.1",
        ] {
            for who in [&ForAgent::from(&stranger), &ForAgent::Public] {
                for query in ["", "?reset=true"] {
                    let url = format!("http://{host}/bind-drive{query}");
                    let body = bind_body(&strangers_drive);
                    assert!(
                        call_with_owner(&store, owner_id, &url, body, who)
                            .await
                            .is_err(),
                        "{url} as {who}"
                    );
                }
            }
            assert!(store.list_drive_mappings().unwrap().is_empty(), "{host}");
        }

        for (host, who, drive) in [
            ("server.example.com", &own, &own_drive),
            ("owner.example.com", &owner, &owners_drive),
        ] {
            let url = format!("http://{host}/bind-drive");
            call_with_owner(&store, owner_id, &url, bind_body(drive), &who.into())
                .await
                .unwrap();
            assert_eq!(bound(&store, host).await.as_ref(), Some(drive));
        }

        // Being the owner gives no say over someone else's drive.
        let url = "http://other.example.com/bind-drive";
        let body = bind_body(&strangers_drive);
        assert!(
            call_with_owner(&store, owner_id, url, body, &(&owner).into())
                .await
                .is_err()
        );
        // Without a configured owner, that agent is a stranger too.
        assert!(
            call(&store, url, bind_body(&owners_drive), &(&owner).into())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn the_operator_recovers_a_host_bound_to_someone_elses_drive() {
        let store = Db::init_temp("bind_drive_recover").await.unwrap();
        let (own, own_drive) = store.setup("Server").await.unwrap();
        let (_, strangers_drive) = someone_with_a_drive(&store).await;
        let (owner, owners_drive) = someone_with_a_drive(&store).await;
        let owner_id = owner.subject.to_string();
        let url = "http://example.com/bind-drive";

        // Also when the drive the host points at is not here (any more).
        for taken_by in [strangers_drive.as_str(), "atomic:gone"] {
            for (who, drive) in [(&own, &own_drive), (&owner, &owners_drive)] {
                let who = ForAgent::from(who);
                let taken = Value::AtomicUrl(taken_by.into());

                store.add_drive_mapping("example.com", &taken).unwrap();
                call_with_owner(&store, Some(&owner_id), url, bind_body(drive), &who)
                    .await
                    .unwrap();
                assert_eq!(bound(&store, "example.com").await.as_ref(), Some(drive));

                store.add_drive_mapping("example.com", &taken).unwrap();
                let reset = format!("{url}?reset=true");
                call_with_owner(&store, Some(&owner_id), &reset, Vec::new(), &who)
                    .await
                    .unwrap();
                assert_eq!(bound(&store, "example.com").await, None);
            }
        }
    }

    /// Write rights on the bound drive are enough to point its host elsewhere,
    /// unless everyone has them.
    #[tokio::test]
    async fn a_writer_of_the_bound_drive_rebinds_unless_everyone_is_one() {
        let store = Db::init_temp("bind_drive_writer").await.unwrap();
        store.setup("Server").await.unwrap();
        let (writer, drive) = someone_with_a_drive(&store).await;
        let url = "http://example.com/bind-drive";
        let taken = Value::AtomicUrl(drive.as_str().into());
        store.add_drive_mapping("example.com", &taken).unwrap();

        call(&store, url, bind_body(&drive), &(&writer).into())
            .await
            .unwrap();

        // A drive that anyone may edit does not give its host away.
        let mut resource = store.get_resource(&drive.as_str().into()).await.unwrap();
        resource
            .set(
                urls::WRITE.into(),
                vec![writer.subject.to_string(), urls::PUBLIC_AGENT.to_string()].into(),
                &store,
            )
            .await
            .unwrap();
        store
            .add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
        check_write(&store, &resource, &ForAgent::Public)
            .await
            .unwrap();
        let stranger = ForAgent::from(Agent::new(None).unwrap());
        for url in [url, "http://example.com/bind-drive?reset=true"] {
            for who in [&ForAgent::Public, &stranger] {
                assert!(
                    call(&store, url, bind_body(&drive), who).await.is_err(),
                    "{url} as {who}"
                );
                assert_eq!(bound(&store, "example.com").await.as_ref(), Some(&drive));
            }
        }
    }

    /// `atomic:agent:` and `did:ad:agent:` name the same agent, on either side
    /// of the comparison.
    #[tokio::test]
    async fn the_operator_is_recognised_in_either_spelling() {
        use atomic_lib::identifiers::{canonicalize_scheme, to_legacy_scheme};
        let store = Db::init_temp("bind_drive_spelling").await.unwrap();
        let (own, own_drive) = store.setup("Server").await.unwrap();
        let (owner, owners_drive) = someone_with_a_drive(&store).await;
        let spellings = |agent: &Agent| {
            let id = agent.subject.to_string();
            [canonicalize_scheme(&id), to_legacy_scheme(&id)]
        };

        for configured in spellings(&owner) {
            for (agent, drive) in [(&own, &own_drive), (&owner, &owners_drive)] {
                for caller in spellings(agent) {
                    call_with_owner(
                        &store,
                        Some(&configured),
                        "http://example.com/bind-drive",
                        bind_body(drive),
                        &ForAgent::AgentSubject(Subject::from_raw(&caller, None)),
                    )
                    .await
                    .unwrap_or_else(|e| panic!("{caller}, owner {configured}: {e}"));
                    store.remove_drive_mapping("example.com").unwrap();
                }
            }
        }
    }

    /// The registered endpoint gets the owner from the config, also on a server
    /// that is open on purpose.
    #[actix_rt::test]
    async fn the_configured_owner_reaches_the_endpoint() {
        let owner = Agent::new(None).unwrap();
        let owner_id = owner.subject.to_string();
        for mode in ["open", "owner"] {
            let args = ["--host-mode", mode, "--owner-agent", &owner_id];
            let appstate = crate::tests::init_test_appstate(&args).await;
            let store = &appstate.store;
            let (_, drive) = someone_with_a_drive(store).await;
            store
                .add_drive_mapping("example.com", &Value::AtomicUrl(drive.into()))
                .unwrap();

            let reset = "http://example.com/bind-drive?reset=true";
            let stranger = ForAgent::from(Agent::new(None).unwrap());
            assert!(store
                .post_resource(reset, Vec::new(), &stranger)
                .await
                .is_err());
            store
                .post_resource(reset, Vec::new(), &(&owner).into())
                .await
                .unwrap();
            assert_eq!(bound(store, "example.com").await, None, "{mode}");
        }
    }
}
