//! When an issued agent first calls `/mcp`, the node writes `used-at` on that
//! agent's resource. The app's "Check it works" step in the Connect dialog
//! subscribes to the agent and switches to "Connected" when it appears; a
//! connection that was approved but never used stays without it.
//!
//! One commit per agent, ever: the first call. Later calls only hit an
//! in-memory set, so `/mcp` gets no extra write on its hot path.

use std::{collections::HashSet, sync::Mutex};

use atomic_lib::{urls, Storelike, Value};

use super::tokens::Grant;
use crate::appstate::AppState;

/// Agents already known to carry `used-at`, so the store is read once per
/// agent per process. Cleared when it grows large; a miss only costs a read.
fn recorded() -> &'static Mutex<HashSet<String>> {
    static RECORDED: std::sync::OnceLock<Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    RECORDED.get_or_init(Default::default)
}

const MAX_REMEMBERED: usize = 10_000;

/// Marks the grant's issued agent as used, the first time. Errors are logged,
/// never returned: the request it rides on must not fail because of it.
pub async fn record_first_use(appstate: &AppState, grant: &Grant) {
    {
        let known = recorded().lock().unwrap_or_else(|e| e.into_inner());
        if known.contains(&grant.agent) {
            return;
        }
    }

    match mark(appstate, grant).await {
        Ok(()) => {
            let mut known = recorded().lock().unwrap_or_else(|e| e.into_inner());
            if known.len() >= MAX_REMEMBERED {
                known.clear();
            }
            known.insert(grant.agent.clone());
        }
        Err(e) => tracing::warn!("Could not record first use of {}: {e}", grant.agent),
    }
}

async fn mark(appstate: &AppState, grant: &Grant) -> Result<(), String> {
    let store = &appstate.store;
    let mut resource = match store.get_resource(&grant.agent.as_str().into()).await {
        Ok(resource) => resource,
        // Approving names the agent; if that write failed, make it now.
        Err(_) => grant
            .agent_key(appstate)?
            .to_resource()
            .map_err(|e| e.to_string())?,
    };
    if resource.get(urls::USED_AT).is_ok() {
        return Ok(());
    }
    resource
        .set(
            urls::USED_AT.into(),
            Value::Timestamp(atomic_lib::utils::now()),
            store,
        )
        .await
        .map_err(|e| e.to_string())?;
    resource
        .save_locally(store)
        .await
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::{self, Opts},
        mcp::tokens::issued_agent,
    };

    async fn appstate() -> AppState {
        use clap::Parser;
        let unique = atomic_lib::utils::random_string(10);
        let opts = Opts::parse_from([
            "atomic-server",
            "--initialize",
            "--data-dir",
            &format!("./.temp/{unique}/db"),
            "--config-dir",
            &format!("./.temp/{unique}/config"),
        ]);
        let mut config = config::build_config(opts).expect("failed init config");
        config.search_index_path = format!("./.temp/{unique}/search_index").into();
        config.vector_search_index_path = format!("./.temp/{unique}/vector_search_index").into();

        AppState::init(config).await.expect("failed init appstate")
    }

    fn grant(appstate: &AppState, nonce: &str) -> Grant {
        let agent = issued_agent(appstate, "did:ad:person", "client", nonce, None).unwrap();

        Grant {
            agent: agent.subject.to_string(),
            client_id: "client".into(),
            person: "did:ad:person".into(),
            nonce: nonce.into(),
            write: false,
        }
    }

    async fn used_at(appstate: &AppState, agent: &str) -> Option<i64> {
        match appstate
            .store
            .get_resource(&agent.into())
            .await
            .ok()?
            .get(urls::USED_AT)
        {
            Ok(Value::Timestamp(t)) => Some(*t),
            _ => None,
        }
    }

    #[actix_rt::test]
    async fn the_first_call_marks_the_agent_and_later_calls_keep_that_moment() {
        let appstate = appstate().await;

        // Named at approval, as `oauth::approve` does.
        let named = grant(&appstate, &atomic_lib::utils::random_string(8));
        let mut resource = issued_agent(
            &appstate,
            "did:ad:person",
            "client",
            &named.nonce,
            Some("Codex"),
        )
        .unwrap()
        .to_resource()
        .unwrap();
        resource.save_locally(&appstate.store).await.unwrap();
        assert_eq!(used_at(&appstate, &named.agent).await, None);

        record_first_use(&appstate, &named).await;
        let first = used_at(&appstate, &named.agent)
            .await
            .expect("the first call sets used-at");

        record_first_use(&appstate, &named).await;
        assert_eq!(used_at(&appstate, &named.agent).await, Some(first));
        let resource = appstate
            .store
            .get_resource(&named.agent.as_str().into())
            .await
            .unwrap();
        assert_eq!(
            resource.get(urls::NAME).unwrap().to_string(),
            "Codex",
            "the name given at approval stays"
        );
    }

    #[actix_rt::test]
    async fn an_agent_without_a_resource_gets_one() {
        let appstate = appstate().await;
        let unnamed = grant(&appstate, &atomic_lib::utils::random_string(8));

        record_first_use(&appstate, &unnamed).await;

        assert!(used_at(&appstate, &unnamed.agent).await.is_some());
    }
}
