//! Drives: create, list, and the active drive.

use super::*;

// ── 3. Drive ───────────────────────────────────────────────────────────────

/// Create a new drive. Returns the drive subject.
pub async fn create_drive(name: String) -> Result<String, String> {
    db()?.create_drive(&name).await.map_err(err)
}

/// Get the active drive subject, if one is set.
#[frb(sync)]
pub fn get_active_drive() -> Option<String> {
    db().ok()?.get_active_drive()
}

/// Set the active drive.
pub async fn set_active_drive(subject: String) -> Result<(), String> {
    db()?.set_active_drive(&subject).map_err(err)
}

/// The current agent's private drive, derived without creating it.
pub async fn private_drive_subject() -> Result<String, String> {
    db()?.private_drive_subject().map_err(err)
}

/// Remove a drive from the list without deleting the drive or its contents.
pub async fn forget_drive(subject: String) -> Result<(), String> {
    atomic_lib::host::lists::forget_drive(&node()?, crate::host::pusher().as_ref(), &subject)
        .await
        .map_err(err)
}

/// The drives taken off the list, here or on another device of the person, as
/// [`list_drives_with_names`] rows.
pub async fn list_removed_drives() -> Result<String, String> {
    let rows = atomic_lib::host::lists::list_removed_drives(db()?).await;
    serde_json::to_string(&rows).map_err(|e| e.to_string())
}

/// Put a drive that was taken off the list back on it.
pub async fn put_back_drive(subject: String) -> Result<(), String> {
    db()?.list_drive_in_home(&subject).await.map_err(err)
}

/// Tell the linked account which drives were taken off the list or put back,
/// and hear what the person's other devices did. `session` is the account
/// session as the app keeps it. True when the removed drives changed. What
/// fails is tried again the next time.
pub async fn sync_removed_drives(session: String) -> Result<bool, String> {
    #[cfg(target_arch = "wasm32")]
    {
        let _ = session;
        Ok(false)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let account = crate::api::shared_vault::transport(&session).map_err(|e| e.message)?;
        db()?.sync_removed_drives(&account).await.map_err(err)
    }
}

/// The drives of the current agent that this device syncs, by use: also those
/// taken off the list elsewhere ([`list_drives_with_names`] leaves them out).
pub async fn list_drives() -> Result<Vec<String>, String> {
    let store = db()?;
    let drives = store.list_drives().await.map_err(err)?;
    Ok(atomic_lib::host::lists::order_drives_by_use(
        store,
        crate::host::recents(),
        drives,
        |d| (d.subject.as_str(), d.name.as_str()),
    )
    .into_iter()
    .map(|d| d.subject)
    .collect())
}

/// The drives a person can choose from. Returns JSON-encoded array of {subject, name,
/// emoji?} (`emoji` is the drive's own icon, absent when it has none).
pub async fn list_drives_with_names() -> Result<String, String> {
    let store = db()?;
    let drives = atomic_lib::host::lists::list_shown_drives(store, crate::host::recents())
        .await
        .map_err(err)?;
    let mut rows = serde_json::to_value(&drives).map_err(|e| e.to_string())?;
    if let Some(rows) = rows.as_array_mut() {
        for row in rows {
            let Some(subject) = row["subject"].as_str().map(str::to_string) else {
                continue;
            };
            let subject = subject.as_str();
            // A server refused this agent the drive: say so rather than hide it.
            if let Ok(default) = super::state::default_store() {
                if default.sync.is_drive_denied(&default.db, subject) {
                    row["unreadable"] = true.into();
                }
            }
            if let Some(drive) = atomic_lib::host::rows::row_resource(store, &subject.into()).await
            {
                *row = atomic_lib::host::rows::with_icon(store, row.take(), &drive);
            }
        }
    }
    serde_json::to_string(&rows).map_err(|e| e.to_string())
}

// ── Legacy stubs (kept for frb_generated.rs compatibility) ─────────────────
// These will be removed when FRB codegen is regenerated.

// Legacy stubs — removed.

#[frb(sync)]
pub fn set_drive(subject: String) {
    if let Ok(store) = db() {
        let _ = store.set_active_drive(&subject);
    }
}

#[frb(sync)]
pub fn get_drive() -> Option<String> {
    db().ok()?.get_active_drive()
}
