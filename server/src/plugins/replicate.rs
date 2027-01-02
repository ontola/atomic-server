//! Endpoint: replicate a drive to another Atomic Server.
//!
//! The *data* moves over the ordinary sync protocol
//! ([`atomic_lib::sync::replicate`]). This endpoint is only the **trigger**:
//! it's how a user says "back this drive up over there".
//!
//! It is not a sync frame, and that is on purpose. Frames are dispatched by one
//! shared handler for both WebSocket clients and Iroh peers, so a "replicate to
//! host X" frame would let any paired device make this server open outbound
//! connections to hosts of its choosing. Nor is it a resource in the drive: a
//! drive's sync set is its root plus every child, so a target stored there would
//! be pushed to the target itself, and the receiving server — running this same
//! code — would read it and replicate onward. The trigger has to live outside
//! the data it acts on.

use atomic_lib::{
    endpoints::{BoxFuture, Endpoint, HandlePostContext},
    errors::AtomicResult,
    hierarchy::check_write,
    storelike::ResourceResponse,
    sync::{
        protocol,
        replicate::{
            may_write, merge_drive_with_host, replicate_drive_to_remote, ReplicateAuth,
            ReplicateOutcome,
        },
    },
    urls, Db, ReplicationTarget, Resource, Storelike, Value,
};
use serde::Deserialize;

#[derive(Deserialize)]
struct ReplicateRequest {
    /// The drive to replicate.
    drive: String,
    /// The remote server, as an origin (`https://example.com`) or a WebSocket
    /// URL (`wss://example.com/ws`).
    target: String,
    /// `target` already hosts the drive: merge our copy with the one there,
    /// both ways, once. Nothing is stored, so a drive that moves on is not
    /// pushed to its old host at every start.
    #[serde(default)]
    merge: bool,
    /// A replication proof for `drive` and `target`, signed by who asks: the
    /// values of an `AUTH` frame, passed on as they are. Without it this
    /// server signs in at the target as itself.
    #[serde(default)]
    auth: Option<serde_json::Value>,
}

pub fn replicate_drive_endpoint() -> Endpoint {
    Endpoint::builder("/replicate-drive")
        .description(
            "Replicates a Drive to another Atomic Server, so it is hosted in both places. \
             Requires write access to the Drive.",
        )
        .handle_post(handle_replicate_request)
        .build()
}

/// Accept either an origin or a full WebSocket URL, and normalise to the `/ws`
/// endpoint the sync protocol lives on.
fn to_ws_url(target: &str) -> AtomicResult<String> {
    let trimmed = target.trim().trim_end_matches('/');

    if trimmed.starts_with("ws://") || trimmed.starts_with("wss://") {
        return Ok(if trimmed.ends_with("/ws") {
            trimmed.to_string()
        } else {
            format!("{trimmed}/ws")
        });
    }

    if let Some(rest) = trimmed.strip_prefix("https://") {
        return Ok(format!("wss://{rest}/ws"));
    }

    if let Some(rest) = trimmed.strip_prefix("http://") {
        return Ok(format!("ws://{rest}/ws"));
    }

    Err(format!("Not a server URL: {target}").into())
}

/// Replication pushes a local drive. A saved target may outlive that copy,
/// and a partially loaded resource is not a drive we can export yet.
async fn local_drive(store: &Db, drive: &str) -> AtomicResult<Resource> {
    let subject = drive.into();
    // A plain get_resource can fall back to fetching a missing URL.
    if store.has_stored_resource(&subject) {
        let root = store.get_resource(&subject).await?;
        if root.has_class(urls::DRIVE) {
            return Ok(root);
        }
    }

    Err("This drive is not available locally for replication.".into())
}

fn missing_files(outcome: &ReplicateOutcome) -> &'static str {
    if outcome.files_missing {
        " It still lacks the contents of some files, which a next sync asks for again."
    } else {
        ""
    }
}

fn unverified_replication(ws_url: &str, pushed: usize) -> String {
    if pushed == 0 {
        format!("No resources were sent to {ws_url}. Could not confirm that the drive is complete there.")
    } else {
        format!(
            "Sent {pushed} resources to {ws_url}, but could not confirm that the drive is complete there."
        )
    }
}

fn handle_replicate_request<'a>(
    context: HandlePostContext<'a>,
) -> BoxFuture<'a, AtomicResult<ResourceResponse>> {
    Box::pin(async move {
        let HandlePostContext {
            store,
            body,
            subject,
            for_agent,
        } = context;

        let request: ReplicateRequest =
            serde_json::from_slice(&body).map_err(|e| format!("Failed to parse request: {e}"))?;
        let ws_url = to_ws_url(&request.target)?;

        if request.merge && !store.has_stored_resource(&request.drive.as_str().into()) {
            return described(&subject, "There is no copy of this drive here.".into());
        }

        // Saying where a drive is replicated is a write-level decision about
        // that drive, so it takes write rights on it — the same check that
        // guards any other change to the drive.
        let drive_resource = local_drive(store, &request.drive).await?;
        check_write(store, &drive_resource, for_agent)
            .await
            .map_err(|_| "You need write access to the drive you're replicating.")?;

        let authorized_by = match for_agent {
            atomic_lib::agents::ForAgent::AgentSubject(s) => s.to_string(),
            _ => return Err("Replication must be requested by a signed-in agent.".into()),
        };

        // The target comes from a caller, and is stored and dialled again on
        // every restart: it must be a public server before it is kept.
        atomic_lib::client::ensure_public_url(&ws_url).await?;

        if request.merge {
            // Sent and taken as one identity. A desktop node runs as the person
            // who signed in to it; one that does not cannot speak for them.
            let own = store.get_default_agent()?;
            let asked_by = atomic_lib::Subject::from(authorized_by.as_str());
            if own.subject.pure_id() != asked_by.pure_id() {
                return Err("This node does not run as the agent that asked for this.".into());
            }
            let outcome = merge_drive_with_host(store, &request.drive, &ws_url, own).await?;
            tracing::info!(
                "[replicate] merged {} with {ws_url}: {outcome:?}",
                request.drive
            );

            return described(
                &subject,
                format!(
                    "Sent {} resources to {ws_url} and took {}.{}",
                    outcome.pushed,
                    outcome.pulled,
                    missing_files(&outcome)
                ),
            );
        }

        // A target is pushed to again at every start, without a proof.
        let own_auth = sign_as_this_server(store, &request.drive).await;
        if own_auth.is_ok() {
            store.add_replication_target(
                &request.drive,
                &ReplicationTarget {
                    url: ws_url.clone(),
                    authorized_by,
                },
            )?;
        }
        let auth = match request.auth {
            Some(proof) => ReplicateAuth::PreSigned(protocol::encode_auth_values(&proof)),
            None => own_auth?,
        };

        let outcome =
            replicate_drive_to_remote(store, &request.drive, &ws_url, for_agent, auth).await?;

        // A hash mismatch alone does not establish that the receiver
        // rejected a push. There may have been nothing to send.
        if !outcome.delivered {
            return Err(unverified_replication(&ws_url, outcome.pushed).into());
        }

        described(
            &subject,
            format!(
                "Replicated {} resources and {} blobs to {ws_url}.{}",
                outcome.pushed,
                outcome.blobs_served,
                missing_files(&outcome)
            ),
        )
    })
}

fn described(subject: &url::Url, text: String) -> AtomicResult<ResourceResponse> {
    let mut result = Resource::new(subject.to_string());
    result.set_unsafe(urls::DESCRIPTION.into(), Value::String(text))?;

    Ok(result.into())
}

/// Sign in at the target as this server itself. Refused unless the drive grants
/// this server write access: the target would take the first part of the drive
/// from anyone, and then hold this server to the rights in it.
async fn sign_as_this_server(store: &Db, drive: &str) -> AtomicResult<ReplicateAuth> {
    let agent = store.get_default_agent()?;
    if !may_write(store, drive, &(&agent).into()).await {
        return Err(
            "This server has no rights on the drive, so it can only copy it with your signature. \
             Update the app and try again."
                .into(),
        );
    }
    Ok(ReplicateAuth::Agent(Box::new(agent)))
}

/// Re-push every drive that has a replication target, once, at startup.
///
/// This is what makes the feature declarative rather than a one-shot command: a
/// target survives a restart, and anything committed while the remote was
/// unreachable catches up on boot. Failures are logged, never fatal — a hosted
/// backup being down must not stop the server. Returns how many targets failed.
pub async fn reconcile_replication_targets(store: &Db) -> usize {
    let mut failed = 0;
    let drives = match store.get_all_replication_targets() {
        Ok(drives) => drives,
        Err(e) => {
            tracing::warn!("[replicate] could not read replication targets: {e}");

            return failed;
        }
    };

    for (drive, targets) in drives {
        // Keep the targets so that a restored local drive can retry on boot.
        if let Err(e) = local_drive(store, &drive).await {
            tracing::debug!("[replicate] skipping {drive}: {e}");
            continue;
        }

        for target in targets {
            let export_as =
                atomic_lib::agents::ForAgent::AgentSubject(target.authorized_by.as_str().into());

            if let Err(e) = atomic_lib::client::ensure_public_url(&target.url).await {
                failed += 1;
                tracing::warn!("[replicate] {drive} to {} skipped: {e}", target.url);
                continue;
            }

            let replicated = async {
                let auth = sign_as_this_server(store, &drive).await?;
                replicate_drive_to_remote(store, &drive, &target.url, &export_as, auth).await
            };
            match replicated.await {
                Ok(outcome) if outcome.delivered => tracing::info!(
                    "[replicate] {drive} is complete at {} ({} pushed){}",
                    target.url,
                    outcome.pushed,
                    missing_files(&outcome)
                ),
                Ok(outcome) => tracing::warn!(
                    "[replicate] {drive}: {}",
                    unverified_replication(&target.url, outcome.pushed)
                ),
                Err(e) => {
                    failed += 1;
                    tracing::warn!("[replicate] {drive} to {} failed: {e}", target.url)
                }
            }
        }
    }
    failed
}

#[cfg(test)]
mod tests {
    use super::*;
    use atomic_lib::agents::ForAgent;

    fn body(drive: &str, target: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({ "drive": drive, "target": target })).unwrap()
    }

    async fn call(
        store: &Db,
        body: Vec<u8>,
        for_agent: &ForAgent,
    ) -> AtomicResult<ResourceResponse> {
        handle_replicate_request(HandlePostContext {
            subject: url::Url::parse("http://example.com/replicate-drive").unwrap(),
            store,
            for_agent,
            body,
        })
        .await
    }

    #[test]
    fn normalises_a_target_to_the_sync_endpoint() {
        assert_eq!(to_ws_url("https://a.com").unwrap(), "wss://a.com/ws");
        assert_eq!(
            to_ws_url("http://localhost:9883").unwrap(),
            "ws://localhost:9883/ws"
        );
        assert_eq!(
            to_ws_url("http://localhost:9883/").unwrap(),
            "ws://localhost:9883/ws"
        );
        assert_eq!(to_ws_url("wss://a.com/ws").unwrap(), "wss://a.com/ws");
        assert!(to_ws_url("a.com").is_err());
    }

    #[tokio::test]
    async fn refuses_a_target_that_is_not_public_and_keeps_nothing() {
        let store = Db::init_temp("replicate_private_target").await.unwrap();
        let (agent, drive) = store.setup("Alice").await.unwrap();
        let owner = ForAgent::AgentSubject(agent.subject.clone());

        for target in [
            "http://127.0.0.1:9",
            "http://169.254.169.254",
            "ws://[::1]:9/ws",
        ] {
            let error = call(&store, body(&drive, target), &owner)
                .await
                .err()
                .expect("a private target is refused");
            assert!(error.to_string().contains("not a public one"), "{error}");
        }
        assert!(store.get_all_replication_targets().unwrap().is_empty());
    }

    #[test]
    fn an_unverified_empty_push_does_not_claim_rejection() {
        let message = unverified_replication("wss://example.com/ws", 0);
        assert!(message.contains("No resources were sent"));
        assert!(!message.contains("not authorized"));
    }

    #[tokio::test]
    async fn skips_missing_classless_and_non_drive_sources_without_losing_targets() {
        let store = Db::init_temp("replicate_invalid_sources").await.unwrap();
        let (agent, drive) = store.setup("Alice").await.unwrap();
        let owner = ForAgent::AgentSubject(agent.subject.clone());
        assert!(local_drive(&store, &drive).await.is_ok());

        let mut stub = Resource::new("atomic:stub".into());
        stub.set_unsafe(urls::NAME.into(), Value::String("Partial".into()))
            .unwrap();
        store
            .add_resource_opts(&stub, false, true, true)
            .await
            .unwrap();
        assert!(store.has_stored_resource(stub.get_subject()));
        assert!(store.has_stored_resource(&agent.subject));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = ReplicationTarget {
            url: format!("ws://{}/ws", listener.local_addr().unwrap()),
            authorized_by: agent.subject.to_string(),
        };
        let sources = ["atomic:missing", "atomic:stub", agent.subject.as_str()];
        let exercise = async {
            for source in sources {
                assert!(call(&store, body(source, &target.url), &owner)
                    .await
                    .is_err());
                assert!(store.get_replication_targets(source).unwrap().is_empty());
                // Simulate a target persisted by a previous version.
                store.add_replication_target(source, &target).unwrap();
            }
            reconcile_replication_targets(&store).await;
        };
        tokio::select! {
            _ = listener.accept() => panic!("invalid sources must not contact the target"),
            () = exercise => {}
        }

        for source in sources {
            assert_eq!(
                store.get_replication_targets(source).unwrap(),
                std::slice::from_ref(&target)
            );
        }
    }

    /// Choosing where a drive is copied to is a decision about that drive, so it
    /// takes write rights on it. Without this, anyone who can reach the server
    /// could name a host and have the drive shipped there.
    #[tokio::test]
    async fn refuses_a_caller_without_write_access_to_the_drive() {
        let store = Db::init_temp("replicate_endpoint_acl").await.unwrap();
        let (agent, drive) = store.setup("Alice").await.unwrap();

        // Lock the drive down to Alice, so "public" is genuinely not a writer.
        let mut drive_resource = store.get_resource(&drive.as_str().into()).await.unwrap();
        drive_resource.ensure_materialized().unwrap();
        drive_resource
            .set_unsafe(
                urls::WRITE.into(),
                Value::ResourceArray(vec![agent.subject.to_string().into()]),
            )
            .unwrap();
        drive_resource.save_locally(&store).await.unwrap();

        let denied = call(
            &store,
            body(&drive, "https://evil.example.com"),
            &ForAgent::Public,
        )
        .await;

        assert!(
            denied.is_err(),
            "an outsider must not be able to replicate the drive"
        );
        assert!(
            store.get_replication_targets(&drive).unwrap().is_empty(),
            "a refused request must not leave a target behind"
        );
    }

    /// The target is server-local config, not drive data — the whole reason this
    /// is an endpoint. It must never appear inside the drive it describes, or it
    /// would be replicated to the target, which would then act on it.
    #[tokio::test]
    async fn the_target_is_not_stored_in_the_drive() {
        let store = Db::init_temp("replicate_endpoint_local").await.unwrap();
        let (agent, drive) = store.setup("Alice").await.unwrap();

        store
            .add_replication_target(
                &drive,
                &ReplicationTarget {
                    url: "wss://backup.example.com/ws".into(),
                    authorized_by: agent.subject.to_string(),
                },
            )
            .unwrap();

        let targets = store.get_replication_targets(&drive).unwrap();
        assert_eq!(targets.len(), 1);

        // The drive's sync set is exactly what would be pushed to the target.
        let subjects =
            atomic_lib::sync::engine::collect_drive_subjects(&store, &drive.as_str().into()).await;

        for subject in &subjects {
            let resource = store.get_resource(&subject.as_str().into()).await.unwrap();
            let as_json = resource.to_json_ad(None).unwrap_or_default();
            assert!(
                !as_json.contains("backup.example.com"),
                "the replication target leaked into {subject}, which gets pushed to it"
            );
        }
    }

    /// The desktop app asks this for every hosted drive it opens.
    #[tokio::test]
    async fn a_merge_needs_a_copy_and_the_nodes_own_agent_and_keeps_no_target() {
        let store = Db::init_temp("replicate_merge_guards").await.unwrap();
        let (agent, drive) = store.setup("Alice").await.unwrap();
        let owner = ForAgent::AgentSubject(agent.subject.clone());
        let merge = |drive: &str| {
            serde_json::to_vec(&serde_json::json!({
                "drive": drive, "target": "https://1.1.1.1", "merge": true
            }))
            .unwrap()
        };

        call(&store, merge("atomic:missing"), &owner)
            .await
            .expect("nothing to do for a drive that is not here");

        // The node now runs as somebody else than the owner who asks.
        let other = store.create_agent(Some("Node")).await.unwrap();
        store.set_default_agent(other);
        let error = call(&store, merge(&drive), &owner).await.err().unwrap();
        assert!(error.to_string().contains("does not run as"), "{error}");
        assert!(store.get_all_replication_targets().unwrap().is_empty());
    }
}
