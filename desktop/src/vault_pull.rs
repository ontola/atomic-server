//! Bringing what other devices backed up into the embedded node: what to
//! download (`vault_pull_plan`) and merging it (`vault_import`, which a full
//! restore uses too). As in the browser, only sealed bytes cross the WebView
//! boundary; see `vaultPullPlan` and `vaultImport` in `wasm/src/lib.rs`.
use crate::{vault_ipc, EmbeddedNode};
use atomic_lib::vault::{
  dek::DriveVaultKey,
  lane::{begin_lane, OwnLane},
  store::{MemoryVaultStore, VaultObjectStore as _},
  sync::{drive_prefix, import_vault_batch_into, plan_pull, read_lane_state},
};
use atomic_lib::{Db, Storelike, Subject};
use base64::Engine as _;
use std::collections::BTreeMap;
use std::sync::Arc;
use vault_ipc::STANDARD;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultObjectIn {
  object_key: String,
  /// base64
  sealed: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultImportOut {
  packs_read: usize,
  resources_restored: usize,
  tombstones_applied: usize,
  /// Objects the newest checkpoint already subsumed, so they were never read.
  objects_skipped: usize,
  /// Objects that would not open. Non-zero means part of the vault is corrupt
  /// or foreign; everything else still restored.
  objects_unreadable: usize,
  /// Entries and deletions left out because they are outside the drive.
  out_of_scope: usize,
  /// Subjects the import wrote to, deleted, and stored as another document
  /// than before. An open window brings its own copies up to date with these
  /// (`Store.mergeFromLocalDatabase`).
  changed_subjects: Vec<String>,
  removed_subjects: Vec<String>,
  replaced_subjects: Vec<String>,
}

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultPullPlan {
  behind: bool,
  objects: Vec<String>,
  anchor: Option<String>,
}

/// The lane to pull, export and import under, for the vault whose newest
/// segments are `lane_heads`. Ask before every pass. See `begin_lane`.
#[tauri::command]
pub(crate) async fn vault_lane(
  drive_pseudonym: String,
  lane_heads: BTreeMap<String, u32>,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
) -> Result<OwnLane, String> {
  begin_lane(&vault_ipc::store_of(&node)?, &drive_pseudonym, &lane_heads)
    .map_err(|e| format!("Could not choose where to back up to: {e}"))
}

/// What a device that already holds the drive downloads to catch up. Call it
/// without `object_keys` first: `behind: false` means nothing to list.
#[tauri::command]
pub(crate) async fn vault_pull_plan(
  drive_pseudonym: String,
  device_pubkey: String,
  lane_heads: BTreeMap<String, u32>,
  object_keys: Option<Vec<String>>,
  published_checkpoint: Option<u64>,
  unsuperseded_checkpoints: Option<Vec<u64>>,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
) -> Result<VaultPullPlan, String> {
  Ok(plan(
    &vault_ipc::store_of(&node)?,
    &drive_pseudonym,
    &device_pubkey,
    &lane_heads,
    &object_keys.unwrap_or_default(),
    published_checkpoint.unwrap_or(0),
    &unsuperseded_checkpoints.unwrap_or_default(),
  ))
}

fn plan(
  store: &Db,
  drive_pseudonym: &str,
  device_pubkey: &str,
  lane_heads: &BTreeMap<String, u32>,
  object_keys: &[String],
  published_checkpoint: u64,
  unsuperseded: &[u64],
) -> VaultPullPlan {
  let state = read_lane_state(store, drive_pseudonym, device_pubkey);
  let plan = plan_pull(
    &state,
    device_pubkey,
    lane_heads,
    object_keys,
    published_checkpoint,
    unsuperseded,
  );
  VaultPullPlan {
    behind: plan.behind,
    objects: plan.objects,
    anchor: plan.anchor,
  }
}

/// Merge downloaded vault objects into the node's store. With `drive_subject`
/// only what is in that drive is written or removed.
#[tauri::command]
pub(crate) async fn vault_import(
  key: String,
  key_epoch: u32,
  drive_pseudonym: String,
  device_pubkey: String,
  objects: Vec<VaultObjectIn>,
  drive_subject: Option<String>,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
) -> Result<VaultImportOut, String> {
  let store = vault_ipc::store_of(&node)?;
  let key = vault_ipc::decode_key(&key, key_epoch)?;

  vault_ipc::on_worker_thread(move || {
    vault_ipc::block_on(import(
      &store,
      &key,
      &drive_pseudonym,
      &device_pubkey,
      objects,
      drive_subject.as_deref(),
    ))?
  })
  .await
}

async fn import(
  store: &Db,
  key: &DriveVaultKey,
  drive_pseudonym: &str,
  device_pubkey: &str,
  objects: Vec<VaultObjectIn>,
  drive_subject: Option<&str>,
) -> Result<VaultImportOut, String> {
  let staging = MemoryVaultStore::read_once();
  for VaultObjectIn { object_key, sealed } in objects {
    let sealed = STANDARD
      .decode(sealed)
      .map_err(|e| format!("Vault object {object_key} is not valid base64: {e}"))?;
    staging
      .put_owned(&object_key, sealed)
      .map_err(|e| format!("Could not stage vault object {object_key}: {e}"))?;
  }

  let drive = drive_subject
    .filter(|subject| !subject.is_empty())
    .map(|subject| Subject::from_raw(subject, store.get_base_domain().as_deref()));
  let summary = import_vault_batch_into(
    store,
    key,
    &staging,
    &drive_prefix(drive_pseudonym),
    Some((drive_pseudonym, device_pubkey)),
    drive.as_ref(),
  )
  .await
  .map_err(|e| format!("Could not restore from the vault: {e}"))?;
  // A checkpoint is as large as the drive: do not download it again after a
  // crash.
  store
    .flush()
    .map_err(|e| format!("Could not store what came from the vault: {e}"))?;

  Ok(VaultImportOut {
    packs_read: summary.packs_read,
    resources_restored: summary.resources_restored,
    tombstones_applied: summary.tombstones_applied,
    objects_skipped: summary.objects_skipped,
    objects_unreadable: summary.objects_unreadable,
    out_of_scope: summary.out_of_scope,
    changed_subjects: summary.changed.into_iter().collect(),
    removed_subjects: summary.removed.into_iter().collect(),
    replaced_subjects: summary.replaced.into_iter().collect(),
  })
}

#[cfg(test)]
mod tests {
  use super::*;
  use atomic_lib::urls::{DESCRIPTION, FOLDER, NAME};
  use atomic_lib::vault::sync::{commit_lane_state, export_vault_segment, CheckpointPolicy};
  use atomic_lib::Value;

  const PSEUDONYM: &str = "drive";

  fn key() -> DriveVaultKey {
    DriveVaultKey::from_bytes([7; 32], 1)
  }

  struct Device {
    store: Db,
    lane: String,
    segment: u32,
  }

  impl Device {
    async fn new(name: &str, letter: char) -> Self {
      let store = Db::init_temp(name).await.unwrap();
      store.setup(name).await.unwrap();
      Self {
        store,
        lane: letter.to_string().repeat(64),
        segment: 0,
      }
    }

    /// Seal what this device has not backed up yet, into `vault`.
    async fn back_up(&mut self, drive: &Subject, vault: &MemoryVaultStore) -> Option<String> {
      let checkpoint_exists = !vault.is_empty();
      let summary = export_vault_segment(
        &self.store,
        drive,
        &key(),
        vault,
        PSEUDONYM,
        &self.lane,
        self.segment + 1,
        1,
        checkpoint_exists,
        &BTreeMap::new(),
        CheckpointPolicy {
          bytes_ratio: f64::MAX,
          ..Default::default()
        },
      )
      .await
      .unwrap()?;
      commit_lane_state(&self.store, PSEUDONYM, &self.lane, self.segment + 1).unwrap();
      if checkpoint_exists {
        self.segment += 1;
      }
      Some(summary.object_key)
    }

    fn plan(&self, vault: &MemoryVaultStore) -> VaultPullPlan {
      let listed = vault.list(&drive_prefix(PSEUDONYM)).unwrap();
      let none = BTreeMap::new();
      plan(&self.store, PSEUDONYM, &self.lane, &none, &listed, 1, &[])
    }

    /// Download what the plan names and import it.
    async fn pull(&self, drive: &Subject, vault: &MemoryVaultStore) -> VaultImportOut {
      let objects = self
        .plan(vault)
        .objects
        .into_iter()
        .map(|object_key| VaultObjectIn {
          sealed: STANDARD.encode(vault.get(&object_key).unwrap()),
          object_key,
        })
        .collect();
      let drive = Some(drive.as_str());
      import(&self.store, &key(), PSEUDONYM, &self.lane, objects, drive)
        .await
        .unwrap()
    }

    async fn edit(&self, subject: &str, property: &str, value: &str) {
      let mut resource = self.store.get_resource(&subject.into()).await.unwrap();
      resource
        .set_unsafe(property.into(), Value::String(value.into()))
        .unwrap();
      resource.save_locally(&self.store).await.unwrap();
    }

    async fn value(&self, subject: &str, property: &str) -> String {
      let resource = self.store.get_resource(&subject.into()).await.unwrap();
      resource.get(property).unwrap().to_string()
    }

    async fn holds(&self, subject: &str) -> bool {
      self.store.get_resource(&subject.into()).await.is_ok()
    }
  }

  #[actix_rt::test]
  async fn a_device_with_edits_of_its_own_catches_up() {
    let vault = MemoryVaultStore::new();
    let mut a = Device::new("desktop_pull_a", 'a').await;
    let mut b = Device::new("desktop_pull_b", 'b').await;
    let drive: Subject = a.store.setup("drive").await.unwrap().1.as_str().into();
    let folder = |store: Db, name: &'static str| {
      let drive = drive.clone();
      async move {
        store
          .create_resource(FOLDER, drive.as_str(), name, None)
          .await
          .unwrap()
      }
    };
    let shared = folder(a.store.clone(), "shared").await;
    let doomed = folder(a.store.clone(), "doomed").await;
    let checkpoint = a.back_up(&drive, &vault).await.unwrap();
    assert_eq!(b.plan(&vault).anchor.as_ref(), Some(&checkpoint));
    b.pull(&drive, &vault).await;
    assert!(b.holds(&doomed).await);

    // Not backed up yet when A's changes come in.
    b.edit(&shared, DESCRIPTION, "written on b").await;
    a.edit(&shared, NAME, "renamed on a").await;
    let made = folder(a.store.clone(), "made on a").await;
    a.store
      .remove_resource(&doomed.as_str().into())
      .await
      .unwrap();
    let first = a.back_up(&drive, &vault).await.unwrap();

    assert_eq!(
      b.plan(&vault),
      VaultPullPlan {
        behind: true,
        objects: vec![first],
        anchor: None,
      }
    );
    let imported = b.pull(&drive, &vault).await;
    assert_eq!(imported.objects_unreadable, 0);
    assert_eq!(imported.out_of_scope, 0);
    let pure = |subject: &str| Subject::from_raw(subject, None).pure_id();
    assert!(imported.changed_subjects.contains(&pure(&shared)));
    assert!(imported.changed_subjects.contains(&pure(&made)));
    assert_eq!(imported.removed_subjects, [pure(&doomed)]);
    assert!(imported.replaced_subjects.is_empty());

    assert_eq!(b.value(&shared, NAME).await, "renamed on a");
    assert_eq!(b.value(&shared, DESCRIPTION).await, "written on b");
    assert_eq!(b.value(&made, NAME).await, "made on a");
    assert!(!b.holds(&doomed).await);
    assert!(!b.plan(&vault).behind);

    // B's own edit still goes out, and A gets it.
    let from_b = b.back_up(&drive, &vault).await.unwrap();
    assert_eq!(a.plan(&vault).objects, [from_b]);
    a.pull(&drive, &vault).await;
    assert_eq!(a.value(&shared, DESCRIPTION).await, "written on b");

    // Only the new segment, not the checkpoint or what was read before.
    a.edit(&shared, NAME, "renamed again").await;
    let second = a.back_up(&drive, &vault).await.unwrap();
    let plan = b.plan(&vault);
    assert_eq!((plan.objects, plan.anchor), (vec![second], None));
    b.pull(&drive, &vault).await;
    assert_eq!(b.value(&shared, NAME).await, "renamed again");
    assert!(!b.plan(&vault).behind);
  }
}
