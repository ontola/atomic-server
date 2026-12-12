//! Restore an account's Cloud Vault drive onto a device. The host supplies
//! downloaded ciphertext. The signed-in agent opens the envelope here so the
//! proof and unwrapped drive key never cross the bridge.

use super::{conversations::vault_proof, profiles::same_agent};
use crate::vault::{
    dek::DriveVaultKey,
    secret_envelope::{SecretEnvelope, Unlock},
    store::VaultObjectStore,
    sync::{drive_file_hashes, drive_prefix, import_referenced_blobs, import_vault_batch_into},
};
use crate::{errors::AtomicResult, identifiers, urls, Db, Storelike, Subject};

fn current_agent(store: &Db, expected: &str) -> AtomicResult<crate::agents::Agent> {
    let agent = store.get_default_agent()?;
    if !same_agent(&agent.subject.to_string(), expected) {
        return Err("The signed-in account changed. Open the drive list again.".into());
    }
    Ok(agent)
}

/// Validate a full restore independently of anything the device already
/// holds. A corrupt pack, missing part or backup of a different drive must
/// not leave a locally named drive that hides the option to try again.
async fn replay(
    store: &Db,
    drive: &Subject,
    pseudonym: &str,
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
) -> AtomicResult<()> {
    let restored = import_vault_batch_into(
        store,
        key,
        vault,
        &drive_prefix(pseudonym),
        // Keep the deletion ledger for retries. This reader never uploads:
        // its per-store cursor cannot collide with a writer's hex lane ID.
        Some((pseudonym, "local-restore")),
        Some(drive),
    )
    .await?;
    if restored.objects_unreadable > 0 || restored.drive_unknown > 0 {
        return Err("Some changes in this backup could not be restored. Try again.".into());
    }
    if restored.packs_read == 0
        || !store
            .get_resource_shallow(drive)
            .is_ok_and(|r| r.has_class(urls::DRIVE))
    {
        return Err("This backup does not contain the selected drive.".into());
    }
    Ok(())
}

/// Restore the selected drive without switching to it. Return the number
/// of files absent from both this device and the backup.
pub async fn restore_drive(
    store: &Db,
    agent_subject: &str,
    drive_subject: &str,
    drive_pseudonym: &str,
    envelope: &str,
    key_epoch: u32,
    vault: &dyn VaultObjectStore,
) -> AtomicResult<u32> {
    if !identifiers::is_resource_id(drive_subject)
        || drive_pseudonym.len() != 64
        || !drive_pseudonym.bytes().all(|b| b.is_ascii_hexdigit())
        || key_epoch == 0
    {
        return Err("Invalid Cloud Vault drive details.".into());
    }
    let drive = Subject::from(drive_subject);
    let agent = current_agent(store, agent_subject)?;
    let proof = vault_proof(&agent)?;
    let raw = SecretEnvelope::from_json(envelope)?
        .unwrap_secret(&Unlock::AgentSecret(&proof))
        .map_err(|_| "This identity cannot open the drive backup.")?;
    let key = DriveVaultKey::from_bytes(
        raw.try_into()
            .map_err(|_| "Invalid Cloud Vault drive key.")?,
        key_epoch,
    );

    // Replay into memory first. Never write plaintext to a staging file.
    let hashes = {
        let scratch = Db::init_redb(None).await?;
        replay(&scratch, &drive, drive_pseudonym, &key, vault).await?;
        // This scratch store has no default agent, so the normal read check
        // does not inherit the device owner's local root permissions.
        crate::hierarchy::check_read(
            &scratch,
            &scratch.get_resource_shallow(&drive)?,
            &crate::agents::ForAgent::AgentSubject(agent.subject),
        )
        .await
        .map_err(|_| "Your account cannot read this drive.")?;
        drive_file_hashes(&scratch, &drive).await
    };

    current_agent(store, agent_subject)?;
    let files = import_referenced_blobs(store, hashes, &key, drive_pseudonym, vault).await?;
    if files.blobs_unreadable > 0 {
        return Err("Some files in the backup could not be verified. Try again.".into());
    }

    // Replay the original scoped history to merge with local edits and
    // preserve tombstones. Do not copy the scratch database over this one.
    current_agent(store, agent_subject)?;
    replay(store, &drive, drive_pseudonym, &key, vault).await?;
    current_agent(store, agent_subject)?;
    store.remember_opened_drive(&drive.pure_id())?;
    store.flush()?;
    Ok(files.blobs_missing as u32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::test_support::Device;
    use crate::vault::{
        parts::ObjectSplit,
        secret_envelope::NewWrapper,
        store::MemoryVaultStore,
        sync::{blob_prefix, export_vault_blobs, export_vault_segment_split},
    };
    use crate::Value;

    const PSEUDONYM: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const FILE: &[u8] = b"contents of a file in a restored drive";

    struct Backup {
        phone: Db,
        agent: String,
        drive: String,
        envelope: String,
        vault: MemoryVaultStore,
        part: String,
        blob: String,
        file: String,
    }

    impl Backup {
        async fn new() -> Self {
            let desktop = Device::new().await.store;
            let agent = desktop.get_default_agent().unwrap();
            let phone = Db::init_redb(None).await.unwrap();
            phone
                .load_agent_from_secret(&agent.build_secret().unwrap())
                .await
                .unwrap();
            let home = phone.ensure_private_drive().await.unwrap();
            phone.set_active_drive(&home).unwrap();
            let drive = desktop.create_drive("A project").await.unwrap();
            let hash = blake3::hash(FILE);
            desktop.put_blob(hash.as_bytes(), FILE).await.unwrap();
            let file = desktop
                .create_resource(
                    urls::FILE,
                    &drive,
                    "notes.txt",
                    Some(vec![
                        (urls::INTERNAL_ID, Value::String(hash.to_hex().to_string())),
                        (
                            urls::BLOB,
                            Value::AtomicUrl(identifiers::blob_subject(&hash.to_hex()).into()),
                        ),
                    ]),
                )
                .await
                .unwrap();

            let key = DriveVaultKey::generate(3);
            let proof = vault_proof(&agent).unwrap();
            let envelope = SecretEnvelope::create(
                key.expose_secret(),
                &[NewWrapper::AgentSecret {
                    agent_secret: &proof,
                }],
            )
            .unwrap()
            .to_json()
            .unwrap();
            let vault = MemoryVaultStore::new();
            let subject = Subject::from(drive.as_str());
            let backup = export_vault_segment_split(
                &desktop,
                &subject,
                &key,
                &vault,
                PSEUDONYM,
                &"a".repeat(64),
                1,
                1,
                false,
                &Default::default(),
                Default::default(),
                ObjectSplit {
                    max_object_bytes: 512,
                    part_bytes: 256,
                    max_parts: 128,
                },
            )
            .await
            .unwrap()
            .unwrap();
            let part = backup.parts[0].clone();
            export_vault_blobs(&desktop, &subject, &key, PSEUDONYM, &vault)
                .await
                .unwrap();
            let blob = vault.list(&blob_prefix(PSEUDONYM)).unwrap().remove(0);
            Self {
                phone,
                agent: agent.subject.to_string(),
                drive,
                envelope,
                vault,
                part,
                blob,
                file,
            }
        }

        async fn restore(&self) -> AtomicResult<u32> {
            restore_drive(
                &self.phone,
                &self.agent,
                &self.drive,
                PSEUDONYM,
                &self.envelope,
                3,
                &self.vault,
            )
            .await
        }

        fn has_drive(&self) -> bool {
            self.phone.has_stored_resource(&self.drive.as_str().into())
        }
    }

    #[tokio::test]
    async fn restore_remembers_drive_with_files_without_switching_and_preserves_edits() {
        let b = Backup::new().await;
        let home = b.phone.get_active_drive();
        assert!(!b.has_drive());
        assert_eq!(b.restore().await.unwrap(), 0);
        assert!(b
            .phone
            .list_drives()
            .await
            .unwrap()
            .iter()
            .any(|d| d.subject == b.drive && d.name == "A project"));
        assert_eq!(b.phone.get_active_drive(), home);
        let bytes = b
            .phone
            .get_blob(blake3::hash(FILE).as_bytes())
            .await
            .unwrap();
        assert_eq!(bytes.as_deref(), Some(FILE));
        let drive = Subject::from(b.drive.as_str());
        let mut edited = b.phone.get_resource(&drive).await.unwrap();
        edited
            .set_unsafe(urls::NAME.into(), Value::String("Edited here".into()))
            .unwrap();
        edited.save_locally(&b.phone).await.unwrap();
        // This deletion only happened on the phone and is newer than the backup.
        let file = Subject::from(b.file.as_str());
        b.phone.remove_resource(&file).await.unwrap();
        b.vault.remove(&b.blob);
        assert_eq!(b.restore().await.unwrap(), 0);
        assert!(!b.phone.has_stored_resource(&file));
        assert_eq!(
            b.phone
                .get_resource_shallow(&drive)
                .unwrap()
                .get(urls::NAME)
                .unwrap()
                .to_string(),
            "Edited here"
        );
    }

    #[tokio::test]
    async fn missing_part_and_corrupt_file_leave_the_drive_available_to_retry() {
        let b = Backup::new().await;
        let part = b.vault.remove(&b.part).unwrap();
        assert!(b.restore().await.is_err());
        assert!(!b.has_drive());
        b.vault.put(&b.part, &part).unwrap();
        b.vault.put(&b.blob, b"broken file").unwrap();
        assert!(b.restore().await.is_err());
        assert!(!b.has_drive());
        // A backup made without files is usable, with an explicit count.
        b.vault.remove(&b.blob);
        assert_eq!(b.restore().await.unwrap(), 1);
        assert!(b.has_drive());
    }

    #[tokio::test]
    async fn another_drive_or_another_agent_cannot_adopt_the_download() {
        let mut b = Backup::new().await;
        let other = Device::new().await;
        let selected = std::mem::replace(&mut b.drive, other.drive);
        assert!(b.restore().await.is_err());
        b.drive = selected;
        assert!(!b.has_drive());
        let switched = other.store.get_default_agent().unwrap();
        b.phone.set_default_agent(switched.clone());
        assert!(b.restore().await.unwrap_err().message.contains("changed"));
        b.agent = switched.subject.to_string();
        assert!(b
            .restore()
            .await
            .unwrap_err()
            .message
            .contains("cannot open"));
        assert!(!b.has_drive());
    }
}
