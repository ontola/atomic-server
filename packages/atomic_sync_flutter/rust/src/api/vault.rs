//! Cloud Vault on a store handle (`atomic_lib::host::vault_backup`): sealing,
//! importing and the bookkeeping. Dart does the network half
//! (`VaultBackup`) and sees sealed bytes and wrapped keys only; the drive key
//! stays behind [`AtomicVault`].

use super::error::AtomicError;
use super::resources::AtomicStore;
use atomic_lib::host::vault_backup::{self as host, DriveVault};
use atomic_lib::{errors::AtomicResult, Storelike};
use flutter_rust_bridge::frb;
use std::collections::HashMap;
use std::sync::Arc;

/// Whether a drive is backed up, as decided on this device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultChoice {
    /// Nothing decided: backed up automatically.
    Undecided,
    /// Backed up from here before.
    Enabled,
    /// Switched off.
    Disabled,
}

impl From<host::BackupChoice> for VaultChoice {
    fn from(choice: host::BackupChoice) -> Self {
        match choice {
            host::BackupChoice::Undecided => VaultChoice::Undecided,
            host::BackupChoice::On => VaultChoice::Enabled,
            host::BackupChoice::Off => VaultChoice::Disabled,
        }
    }
}

impl From<VaultChoice> for host::BackupChoice {
    fn from(choice: VaultChoice) -> Self {
        match choice {
            VaultChoice::Undecided => host::BackupChoice::Undecided,
            VaultChoice::Enabled => host::BackupChoice::On,
            VaultChoice::Disabled => host::BackupChoice::Off,
        }
    }
}

/// A drive the signed-in agent made and this device holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnVaultDrive {
    pub subject: String,
    pub name: String,
    pub emoji: Option<String>,
    pub choice: VaultChoice,
}

/// What the portal says a vault holds.
#[derive(Debug, Clone, Default)]
pub struct VaultHeads {
    pub lanes: HashMap<String, u32>,
    /// 0 when there is no checkpoint.
    pub newest_checkpoint: u32,
    pub unsuperseded: Vec<u32>,
    /// 0 when the portal takes no objects in parts.
    pub max_parts: u32,
}

impl From<VaultHeads> for host::VaultHeads {
    fn from(h: VaultHeads) -> Self {
        host::VaultHeads {
            lanes: h.lanes.into_iter().collect(),
            newest_checkpoint: h.newest_checkpoint.into(),
            unsuperseded: h.unsuperseded.into_iter().map(u64::from).collect(),
            max_parts: h.max_parts,
        }
    }
}

/// One sealed object of a [`SealedBackup`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealedObject {
    pub key: String,
    pub size: u32,
}

/// One sealed pass, to upload in the order of `objects`: the parts of an
/// object that was cut, then its head.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealedBackup {
    pub checkpoint: bool,
    pub lane: String,
    pub segment: u32,
    pub checkpoint_n: u32,
    pub objects: Vec<SealedObject>,
    pub coverage: HashMap<String, u32>,
    pub contains: Vec<u32>,
    /// Larger than the vault takes; nothing was sealed.
    pub too_large: bool,
}

/// What to download to catch up with other devices.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultPullPlan {
    pub behind: bool,
    pub objects: Vec<String>,
    /// The objects must be imported in one go.
    pub together: bool,
}

/// What an import did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultImported {
    pub resources: u32,
    pub deletions: u32,
    /// Objects that did not open or fully apply.
    pub unreadable: u32,
}

/// What a file of the drive is in the vault.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultFile {
    /// None when it cannot be stored from here: see `too_large`, else this
    /// device has no copy of it.
    pub blob_id: Option<String>,
    /// The sealed size of each chunk, in order.
    pub chunks: Vec<u32>,
    pub too_large: bool,
}

fn small(n: impl TryInto<u32>) -> Result<u32, AtomicError> {
    n.try_into()
        .map_err(|_| AtomicError::invalid("A number in this Cloud Vault is out of range"))
}

impl AtomicStore {
    /// The drives of the signed-in agent that are its own to back up.
    pub async fn own_vault_drives(&self) -> Result<Vec<OwnVaultDrive>, AtomicError> {
        Ok(host::own_drives(&self.db)
            .await?
            .into_iter()
            .map(|d| OwnVaultDrive {
                subject: d.subject,
                name: d.name,
                emoji: d.emoji,
                choice: d.choice.into(),
            })
            .collect())
    }

    /// Remember whether `drive` is to be backed up from this device.
    pub async fn set_vault_choice(
        &self,
        drive: String,
        choice: VaultChoice,
    ) -> Result<(), AtomicError> {
        Ok(host::set_backup_choice(&self.db, &drive, choice.into())?)
    }

    /// Whether the account behind `session` last said it belongs to `agent`.
    pub async fn vault_account_confirmed(
        &self,
        agent: String,
        session: String,
    ) -> Result<bool, AtomicError> {
        Ok(host::account_confirmed(&self.db, &agent, &session)?)
    }

    /// Remember, over restarts, what the account behind `session` said.
    pub async fn set_vault_account_confirmed(
        &self,
        agent: String,
        session: String,
        confirmed: bool,
    ) -> Result<(), AtomicError> {
        Ok(host::set_account_confirmed(
            &self.db, &agent, &session, confirmed,
        )?)
    }

    /// Whether `agent` is the signed-in agent, however it is written.
    #[frb(sync)]
    pub fn is_signed_in_as(&self, agent: String) -> bool {
        self.db
            .get_default_agent()
            .is_ok_and(|me| atomic_lib::host::profiles::same_agent(&me.subject.to_string(), &agent))
    }

    /// Make a drive key; returns it wrapped for the signed-in agent.
    pub async fn new_vault_key(&self) -> Result<String, AtomicError> {
        Ok(host::new_key_envelope(&self.db)?)
    }

    /// Open the vault of `drive` with its wrapped key. Takes over from an
    /// earlier opening of the same vault.
    pub async fn open_vault(
        &self,
        drive: String,
        pseudonym: String,
        envelope: String,
        key_epoch: u32,
    ) -> Result<AtomicVault, AtomicError> {
        Ok(AtomicVault {
            inner: Arc::new(DriveVault::open(
                &self.db, &drive, &pseudonym, &envelope, key_epoch,
            )?),
        })
    }
}

/// A drive's Cloud Vault, opened by the signed-in agent. Every call fails once
/// somebody else is signed in.
#[frb(opaque)]
pub struct AtomicVault {
    inner: Arc<DriveVault>,
}

impl AtomicVault {
    /// Vault futures are not `Send`, and sealing a large drive is heavy: run
    /// each on a thread that may block.
    #[frb(ignore)]
    async fn run<T, F>(&self, work: F) -> Result<T, AtomicError>
    where
        T: Send + 'static,
        F: FnOnce(&DriveVault, &tokio::runtime::Handle) -> AtomicResult<T> + Send + 'static,
    {
        let vault = self.inner.clone();
        let runtime = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || work(&vault, &runtime))
            .await
            .map_err(|_| AtomicError::storage("The backup stopped unexpectedly"))?
            .map_err(Into::into)
    }

    #[frb(sync)]
    pub fn key_epoch(&self) -> u32 {
        self.inner.key_epoch()
    }

    /// Seal what the vault does not have yet; None when there is nothing.
    pub async fn seal(
        &self,
        heads: VaultHeads,
        checkpoint_n: u32,
    ) -> Result<Option<SealedBackup>, AtomicError> {
        let heads = heads.into();
        let Some(pass) = self
            .run(move |v, rt| rt.block_on(v.seal(&heads, checkpoint_n.into())))
            .await?
        else {
            return Ok(None);
        };
        Ok(Some(SealedBackup {
            checkpoint: pass.checkpoint,
            lane: pass.lane,
            segment: pass.segment,
            checkpoint_n,
            objects: pass
                .objects
                .into_iter()
                .map(|(key, size)| {
                    Ok(SealedObject {
                        key,
                        size: small(size)?,
                    })
                })
                .collect::<Result<_, AtomicError>>()?,
            coverage: pass.coverage.into_iter().collect(),
            contains: pass
                .contains
                .into_iter()
                .map(small)
                .collect::<Result<_, _>>()?,
            too_large: pass.too_large,
        }))
    }

    /// The bytes of one sealed object, handed over once.
    pub async fn take_sealed(&self, key: String) -> Result<Vec<u8>, AtomicError> {
        Ok(self.inner.take(&key)?)
    }

    /// Record the sealed pass as stored. Only after every upload was
    /// confirmed, and a checkpoint published.
    pub async fn commit(&self) -> Result<(), AtomicError> {
        self.run(|v, _| v.commit()).await
    }

    /// Which of the listed `keys` to download. Ask with no keys first.
    pub async fn plan_pull(
        &self,
        heads: VaultHeads,
        keys: Vec<String>,
    ) -> Result<VaultPullPlan, AtomicError> {
        let heads = heads.into();
        let plan = self.run(move |v, _| v.plan_pull(&heads, &keys)).await?;
        Ok(VaultPullPlan {
            behind: plan.behind,
            objects: plan.objects,
            together: plan.anchor.is_some(),
        })
    }

    /// Keep one downloaded object for the next `import` or `import_file`.
    pub async fn add_downloaded(&self, key: String, sealed: Vec<u8>) -> Result<(), AtomicError> {
        Ok(self.inner.add_downloaded(&key, sealed)?)
    }

    pub async fn discard_downloaded(&self) {
        self.inner.discard_downloaded();
    }

    /// Merge the downloaded objects into the store.
    pub async fn import_downloaded(&self) -> Result<VaultImported, AtomicError> {
        let done = self.run(|v, rt| rt.block_on(v.import())).await?;
        Ok(VaultImported {
            resources: small(done.resources)?,
            deletions: small(done.deletions)?,
            unreadable: small(done.unreadable)?,
        })
    }

    /// Whether the drive itself is on this device.
    pub async fn has_drive(&self) -> bool {
        self.inner.has_drive()
    }

    /// Hashes of the files in the drive.
    pub async fn file_hashes(&self) -> Result<Vec<String>, AtomicError> {
        self.run(|v, rt| rt.block_on(v.file_hashes())).await
    }

    /// Those whose bytes are not on this device.
    pub async fn missing_files(&self) -> Result<Vec<String>, AtomicError> {
        self.run(|v, rt| rt.block_on(v.missing_files())).await
    }

    pub async fn plan_file(&self, hash: String) -> Result<VaultFile, AtomicError> {
        let plan = self
            .run(move |v, rt| rt.block_on(v.plan_file(&hash)))
            .await?;
        Ok(match plan {
            host::FilePlan::Ready { blob_id, chunks } => VaultFile {
                blob_id: Some(blob_id),
                chunks: chunks.into_iter().map(small).collect::<Result<_, _>>()?,
                too_large: false,
            },
            host::FilePlan::Missing | host::FilePlan::TooLarge => VaultFile {
                blob_id: None,
                chunks: Vec::new(),
                too_large: plan == host::FilePlan::TooLarge,
            },
        })
    }

    /// One chunk of a file, sealed.
    pub async fn seal_file_chunk(&self, hash: String, index: u32) -> Result<Vec<u8>, AtomicError> {
        self.run(move |v, rt| rt.block_on(v.seal_file_chunk(&hash, index)))
            .await
    }

    /// Let go of the file that was read last.
    pub async fn close_file(&self) {
        self.inner.close_file();
    }

    /// Open the downloaded chunks of one file and keep it when it is one of
    /// `wanted`; returns its hash then.
    pub async fn import_file(&self, wanted: Vec<String>) -> Result<Option<String>, AtomicError> {
        self.run(move |v, rt| rt.block_on(v.import_file(&wanted)))
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use atomic_lib::urls;

    async fn device(dir: &std::path::Path, secret: Option<String>) -> AtomicStore {
        let path = dir.to_string_lossy().into_owned();
        AtomicStore::open(path, secret, None, None).await.unwrap()
    }

    /// The calls Dart makes, in its order, over two stores on disk.
    #[tokio::test]
    async fn a_backup_made_over_the_bridge_restores_on_another_device() {
        let pseudonym = "ab".repeat(32);
        let root = std::env::temp_dir().join(format!("vault-bridge-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let store = device(&root.join("one"), None).await;
        let made = store.setup("Vault".into()).await.unwrap();
        let note = store
            .db
            .create_resource(urls::FOLDER, &made.drive, "Kept", None)
            .await
            .unwrap();

        let own = store.own_vault_drives().await.unwrap();
        assert_eq!(own.len(), 1);
        assert_eq!(
            (&own[0].subject, own[0].choice),
            (&made.drive, VaultChoice::Undecided)
        );
        assert!(store.is_signed_in_as(made.agent_subject.clone()));
        assert!(!store.is_signed_in_as("atomic:agent:someone".into()));

        let envelope = store.new_vault_key().await.unwrap();
        let vault = store
            .open_vault(made.drive.clone(), pseudonym.clone(), envelope.clone(), 1)
            .await
            .unwrap();
        let heads = VaultHeads {
            max_parts: 32,
            ..Default::default()
        };
        let pass = vault.seal(heads.clone(), 1).await.unwrap().unwrap();
        assert!(pass.checkpoint);
        let mut stored = Vec::new();
        for object in &pass.objects {
            let bytes = vault.take_sealed(object.key.clone()).await.unwrap();
            assert_eq!(bytes.len(), object.size as usize);
            stored.push((object.key.clone(), bytes));
        }
        vault.commit().await.unwrap();
        let heads = VaultHeads {
            newest_checkpoint: 1,
            ..heads
        };
        assert!(vault.seal(heads.clone(), 2).await.unwrap().is_none());

        let other = device(&root.join("two"), Some(made.agent_secret)).await;
        let vault = other
            .open_vault(made.drive.clone(), pseudonym, envelope, 1)
            .await
            .unwrap();
        assert!(!vault.has_drive().await);
        let keys = stored.iter().map(|(key, _)| key.clone()).collect();
        let plan = vault.plan_pull(heads, keys).await.unwrap();
        assert!(plan.behind && plan.together);
        for (key, bytes) in stored {
            vault.add_downloaded(key, bytes).await.unwrap();
        }
        assert_eq!(vault.import_downloaded().await.unwrap().unreadable, 0);
        assert!(vault.has_drive().await);
        assert!(other.get_resource_data(note).await.is_ok());
        std::fs::remove_dir_all(&root).ok();
    }
}
