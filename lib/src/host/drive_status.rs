//! Device-local sync history, independent of the peer list and Vault. A
//! device can sync different drives at different times with the same peer.

use crate::{db::trees::Tree, errors::AtomicResult, sync::outbox::Outbox, Db, Storelike, Subject};
use std::collections::HashMap;

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveSyncStatus {
    /// Last confirmed exchange for this drive on this device, Unix ms.
    pub last_sync_ms: Option<i64>,
    /// Distinct resources awaiting delivery in the signed-in agent's outbox,
    /// excluding blocked ones. None means we could not establish a count.
    pub pending_changes: Option<usize>,
    /// Resources parked after repeated refusals. Disjoint from pending.
    pub blocked_changes: Option<usize>,
}

fn key(agent: &str, drive: &str) -> Vec<u8> {
    format!("drive_sync_ms\0{agent}\0{drive}").into_bytes()
}

/// Call only after a completed exchange, with the identity that authenticated
/// it. A switch of account or active drive while the request was in flight
/// must not move this timestamp to a different account or drive.
pub fn record_sync(store: &Db, agent: &Subject, drive: &str) {
    let drive = Subject::from_raw(drive, store.get_base_domain().as_deref()).pure_id();
    let key = key(&agent.pure_id(), &drive);
    if let Err(e) = store
        .kv
        .insert(Tree::PluginMeta, &key, &crate::utils::now().to_le_bytes())
    {
        tracing::warn!("Could not record drive sync time: {e}");
    }
}

/// One local outbox pass across all requested drives. Preserve the caller's
/// spelling for lookups while using canonical ids for all stored state.
pub fn drive_sync_statuses(
    store: &Db,
    drives: &[String],
) -> AtomicResult<HashMap<String, DriveSyncStatus>> {
    let signer = store.get_default_agent()?;
    let agent = signer.subject.pure_id();
    let counts = Outbox::for_signer(store.clone(), signer)
        .counts_by_drive()
        .ok();
    let domain = store.get_base_domain();
    let mut statuses = HashMap::with_capacity(drives.len());
    for drive in drives {
        let id = Subject::from_raw(drive, domain.as_deref()).pure_id();
        let mut status = DriveSyncStatus::default();
        if store.has_resource_locally(&id) {
            status.last_sync_ms = store
                .kv
                .get(Tree::PluginMeta, &key(&agent, &id))
                .ok()
                .flatten()
                .and_then(|value| value.as_slice().try_into().ok())
                .map(i64::from_le_bytes)
                .filter(|timestamp| *timestamp > 0);
            if let Some(counts) = &counts {
                let queue = counts.get(&id).copied().unwrap_or_default();
                status.pending_changes = Some(queue.pending);
                status.blocked_changes = Some(queue.blocked);
            }
        }
        statuses.insert(drive.clone(), status);
    }
    Ok(statuses)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{host::test_support::Device, sync::outbox::raw, urls, Value};
    use serde_json::json;

    #[tokio::test]
    async fn reports_only_the_signers_drives_and_coalesces_repeated_edits() {
        let d = Device::new().await;
        let agent = d.store.get_default_agent().unwrap();
        let second = d.store.create_drive("Second").await.unwrap();
        let alias = format!("{}?drive=x", crate::identifiers::to_legacy_scheme(&d.drive));
        let drives = [alias.clone(), second.clone(), "atomic:absent".into()];

        let note = d.new_chat("Draft").await;
        for subject in [&note, &note, &d.drive] {
            let mut resource = d
                .store
                .get_resource(&subject.as_str().into())
                .await
                .unwrap();
            resource
                .set(
                    urls::NAME.into(),
                    Value::String(crate::utils::random_string(6)),
                    &d.store,
                )
                .await
                .unwrap();
            d.node.save_locally(&mut resource).await.unwrap();
        }
        // The outstanding request was issued before the account changed.
        d.store
            .set_default_agent(crate::agents::Agent::new(Some("Other")).unwrap());
        record_sync(&d.store, &agent.subject, &d.drive);
        let other = drive_sync_statuses(&d.store, &drives).unwrap();
        assert_eq!(other[&alias].last_sync_ms, None);
        assert_eq!(other[&alias].pending_changes, Some(0));

        d.store.set_default_agent(agent);
        d.store.reset_fetch_counters();
        let rows = drive_sync_statuses(&d.store, &drives).unwrap();
        assert!(rows[&alias].last_sync_ms.is_some());
        assert_eq!(rows[&alias].pending_changes, Some(2));
        assert_eq!(rows[&alias].blocked_changes, Some(0));
        assert_eq!(rows[&second].last_sync_ms, None);
        assert_eq!(rows[&second].pending_changes, Some(0));
        assert_eq!(
            serde_json::to_value(&rows["atomic:absent"]).unwrap(),
            json!({"lastSyncMs": null, "pendingChanges": null, "blockedChanges": null})
        );
        assert_eq!(
            d.store.get_resource_call_count(),
            0,
            "metadata reads stay local"
        );
        assert_eq!(
            d.store.get_resource_shallow_call_count(),
            0,
            "modern queues need no resource reads"
        );

        d.node.outbox().clear(&note).unwrap();
        assert_eq!(
            drive_sync_statuses(&d.store, &drives).unwrap()[&alias].pending_changes,
            Some(1)
        );
    }

    #[tokio::test]
    async fn an_incomplete_queue_is_unknown_but_keeps_the_last_confirmed_time() {
        let d = Device::new().await;
        let agent = d.store.get_default_agent().unwrap().subject;
        record_sync(&d.store, &agent, &d.drive);
        raw::write(
            &d.store,
            &agent.pure_id(),
            &[(d.drive.clone(), b"?".to_vec())],
            &[],
        )
        .unwrap();
        let rows = drive_sync_statuses(&d.store, std::slice::from_ref(&d.drive)).unwrap();
        assert_eq!(rows[&d.drive].pending_changes, None);
        assert_eq!(rows[&d.drive].blocked_changes, None);
        assert!(rows[&d.drive].last_sync_ms.is_some());
    }
}
