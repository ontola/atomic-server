//! A log under any resource: many small records as entries on `ChatLog`
//! pages instead of a resource each (tens of bytes instead of kilobytes). See
//! `atomic_lib::host::log`. Fields are a flat JSON object; ids are
//! `<page>#<key>`.

use super::error::AtomicError;
use super::resources::AtomicStore;
use atomic_lib::host::log;
use atomic_lib::Storelike;

fn parse(fields_json: &str) -> Result<serde_json::Value, AtomicError> {
    serde_json::from_str(fields_json).map_err(|e| AtomicError::invalid(format!("Not JSON: {e}")))
}

impl AtomicStore {
    /// Add an entry to the log of `parent` and return its id. `page_name`
    /// puts it on the page with that name (one per day, say), made when
    /// needed; `None` uses the newest page with room. `key` gives the entry a
    /// fixed key (a migration that must agree between devices); `None` makes
    /// a fresh time-sorted one.
    pub async fn append_log_entry(
        &self,
        parent: String,
        fields_json: String,
        page_name: Option<String>,
        key: Option<String>,
    ) -> Result<String, AtomicError> {
        log::append_log_entry(
            &self.node(),
            self.pusher().as_ref(),
            &parent,
            &parse(&fields_json)?,
            page_name.as_deref(),
            key.as_deref(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Replace the fields of entry `id` (author and createdAt stay unless
    /// given). Also puts back a removed entry under its old id.
    pub async fn put_log_entry(&self, id: String, fields_json: String) -> Result<(), AtomicError> {
        log::put_log_entry(
            &self.node(),
            self.pusher().as_ref(),
            &id,
            &parse(&fields_json)?,
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Remove entry `id`.
    pub async fn remove_log_entry(&self, id: String) -> Result<(), AtomicError> {
        log::remove_log_entry(&self.node(), self.pusher().as_ref(), &id)
            .await
            .map_err(AtomicError::from)
    }

    /// The newest `limit` entries of the log of `parent`, oldest first, as a
    /// JSON array of objects (their fields plus `id`).
    pub async fn recent_log_entries(
        &self,
        parent: String,
        limit: u32,
    ) -> Result<String, AtomicError> {
        let entries = log::recent_log_entries(&self.db, &parent, limit as usize)
            .await
            .map_err(AtomicError::from)?;
        Ok(serde_json::Value::Array(entries).to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_log_through_the_bridge() {
        let dir = std::env::temp_dir().join(format!("log-bridge-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = AtomicStore::open(dir.to_string_lossy().into_owned(), None, None, None)
            .await
            .unwrap();
        store.setup("Test".into()).await.unwrap();
        let drive = store.drive().unwrap();
        let id = store
            .append_log_entry(
                drive.clone(),
                r#"{"kind":"feed","start":1}"#.into(),
                Some("2026-12-06".into()),
                None,
            )
            .await
            .unwrap();
        store
            .put_log_entry(id.clone(), r#"{"kind":"feed","start":1,"end":2}"#.into())
            .await
            .unwrap();
        let all: serde_json::Value =
            serde_json::from_str(&store.recent_log_entries(drive.clone(), 10).await.unwrap())
                .unwrap();
        assert_eq!(all[0]["id"], serde_json::json!(id));
        assert_eq!(all[0]["end"], serde_json::json!(2));
        store.remove_log_entry(id).await.unwrap();
        assert_eq!(store.recent_log_entries(drive, 10).await.unwrap(), "[]");
        assert!(store
            .append_log_entry("x".into(), "no json".into(), None, None)
            .await
            .is_err());
    }
}

impl AtomicStore {
    /// Public assertion for the drive creator to check against a paired member.
    pub async fn vault_recipient(&self) -> Result<String, AtomicError> {
        let r = atomic_lib::vault::shared::Recipient::register(&self.db.get_default_agent()?)?;
        serde_json::to_string(&r).map_err(|e| AtomicError::invalid(e.to_string()))
    }

    /// Explicitly subscribe a paired log parent to this relay.
    pub async fn enable_vault_log(
        &self,
        drive: String,
        parent: String,
        base: String,
        session: String,
    ) -> Result<(), AtomicError> {
        atomic_lib::vault::shared_log::client::Relay::new(&base, session)?
            .subscribe(&self.db, &drive, &parent)
            .await?;
        Ok(())
    }

    pub async fn disable_vault_log(&self, parent: String) -> Result<(), AtomicError> {
        atomic_lib::vault::shared_log::disable(&self.db, &parent)?;
        Ok(())
    }

    /// Process one bounded batch of saved local writes and remote commits.
    pub async fn sync_vault_log(
        &self,
        drive: String,
        parent: String,
        base: String,
        session: String,
    ) -> Result<(), AtomicError> {
        atomic_lib::vault::shared_log::client::Relay::new(&base, session)?
            .sync(&self.db, &drive, &parent)
            .await?;
        Ok(())
    }
}
