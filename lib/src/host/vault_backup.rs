//! Cloud Vault for a host that keeps its own store (the Flutter packages):
//! the native half of a backup, a pull and a restore.
//!
//! The format and all decisions about it live in [`crate::vault`], as for the
//! browser (`ClientDb`) and the desktop app. What this module adds is what a
//! host would otherwise have to get right itself:
//!
//! - **The drive key never leaves.** [`new_key_envelope`] makes one and
//!   returns only the wrapped form; [`DriveVault::open`] unwraps it with the
//!   signed-in agent and keeps it. The host moves sealed bytes and envelopes.
//! - **The lane.** Each vault gets a lane id of its own, with a record of the
//!   last segment this store confirmed. When the vault names another head for
//!   that lane, somebody else wrote it (this database was copied to a second
//!   computer, or put back from an old copy) and the device takes a fresh
//!   lane. See [`DriveVault::begin`].
//! - **The agent.** Every step that reads, seals or writes checks that the
//!   agent the vault was opened for is still the one signed in.
//!
//! The network half (the control plane's endpoints, presigned uploads) is the
//! host's: `packages/atomic_sync_ui` and `packages/atomic_sync_flutter`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use rand::RngCore;
use serde::{Deserialize, Serialize};

use super::{conversations::vault_proof, profiles::same_agent, rows, shared_vault};
use crate::db::trees::Tree;
use crate::vault::{
    dek::DriveVaultKey,
    object_key::{drive_prefix, parse_blob_key},
    parts::ObjectSplit,
    secret_envelope::{NewWrapper, SecretEnvelope, Unlock},
    store::{MemoryVaultStore, VaultObjectStore},
    sync::{
        blob_chunks, blob_id_hex, commit_lane_state, drive_file_hashes, export_vault_segment_split,
        import_vault_batch_into, plan_pull, read_lane_state, read_verified_blob,
        restore_blob_group, seal_blob_chunk, BlobGroupOutcome, CheckpointPolicy, PullPlan,
        SegmentKind, BLOB_SEAL_OVERHEAD,
    },
};
use crate::{
    agents::Agent, errors::AtomicResult, identifiers, urls, Db, Storelike, Subject, Value,
};

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

// ── Which drives ────────────────────────────────────────────────────────────

/// What the person (or this device) decided about backing a drive up.
///
/// The control plane cannot tell "never backed up" from "switched off": both
/// are absent from its list, and enrolling again is how it implements "on". So
/// the choice is kept here, per agent, and a drive this store once backed up
/// that is gone from the list is not enrolled again behind the person's back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum BackupChoice {
    /// Nothing decided yet: backed up automatically.
    #[default]
    Undecided,
    /// This store enrolled it.
    On,
    /// Switched off, here or on another device.
    Off,
}

/// A drive that is the signed-in agent's own to back up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnDrive {
    pub subject: String,
    pub name: String,
    pub emoji: Option<String>,
    pub choice: BackupChoice,
}

/// The drives of `store` that are its agent's own: the private drive, and the
/// drives listed on it that this agent made (first in `write`). The web app's
/// rule (`ownDrives` in `vaultAutoBackup.ts`). Only drives this store holds:
/// one that is merely listed has nothing to back up. A drive with a web address
/// lives on that server, and Cloud Vault refuses it. Whether a server hosts any
/// other drive is for the host to leave out.
pub async fn own_drives(store: &Db) -> AtomicResult<Vec<OwnDrive>> {
    let agent = store.get_default_agent()?;
    let me = agent.subject.to_string();
    let home = store.private_drive_subject()?;
    let mut found: Vec<String> = Vec::new();
    let Ok(home_resource) = store.get_resource_shallow(&home.as_str().into()) else {
        return Ok(Vec::new());
    };
    found.push(home.clone());
    if let Ok(Value::ResourceArray(listed)) = home_resource.get(urls::DRIVES) {
        for subject in listed.iter().map(|s| s.to_string()) {
            if !Subject::from(subject.as_str()).is_did()
                || found.iter().any(|f| same_drive(f, &subject))
            {
                continue;
            }
            let Ok(drive) = store.get_resource_shallow(&subject.as_str().into()) else {
                continue;
            };
            let mine = matches!(
                drive.get(urls::WRITE),
                Ok(Value::ResourceArray(writers))
                    if writers.first().is_some_and(|w| same_agent(&w.to_string(), &me))
            );
            if mine && drive.has_class(urls::DRIVE) {
                found.push(subject);
            }
        }
    }

    let mut drives = Vec::with_capacity(found.len());
    for subject in found {
        let resource = store.get_resource_shallow(&subject.as_str().into())?;
        let row = rows::with_icon(store, serde_json::json!({}), &resource);
        drives.push(OwnDrive {
            name: resource
                .get(urls::NAME)
                .map(|v| v.to_string())
                .unwrap_or_default(),
            emoji: row["emoji"].as_str().map(str::to_string),
            // Both use the one vault the account has for a drive, each with a
            // key of its own: a shared one takes the place of the backup.
            choice: match shared_vault::client::link(store, &subject.as_str().into())? {
                Some(_) => BackupChoice::Off,
                None => backup_choice(store, &agent, &subject),
            },
            subject,
        });
    }
    Ok(drives)
}

/// Whether two subjects name one drive (`did:ad:` and `atomic:` are one
/// scheme, and a drive hint is not part of the name).
pub fn same_drive(a: &str, b: &str) -> bool {
    drive_id(a) == drive_id(b)
}

fn drive_id(subject: &str) -> String {
    identifiers::canonicalize_scheme(&Subject::from(subject).pure_id())
}

fn choice_key(agent: &Agent, drive: &str) -> Vec<u8> {
    format!("vault-choice:{}:{}", agent.public_key, drive_id(drive)).into_bytes()
}

fn backup_choice(store: &Db, agent: &Agent, drive: &str) -> BackupChoice {
    store
        .kv
        .get(Tree::PluginMeta, &choice_key(agent, drive))
        .ok()
        .flatten()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Remember the choice for `drive`, for the signed-in agent in this store.
pub fn set_backup_choice(store: &Db, drive: &str, choice: BackupChoice) -> AtomicResult<()> {
    let agent = store.get_default_agent()?;
    store.kv.insert(
        Tree::PluginMeta,
        &choice_key(&agent, drive),
        &serde_json::to_vec(&choice)?,
    )?;
    store.flush()
}

// ── Whose account ───────────────────────────────────────────────────────────

fn account_key(agent: &str) -> Vec<u8> {
    let agent = identifiers::canonicalize_scheme(agent);
    format!("vault-account:{agent}").into_bytes()
}

/// Whether the account behind `session` last said that it belongs to `agent`.
/// Kept over restarts, for when the account service does not answer.
pub fn account_confirmed(store: &Db, agent: &str, session: &str) -> AtomicResult<bool> {
    let kept = store.kv.get(Tree::PluginMeta, &account_key(agent))?;
    Ok(kept.is_some_and(|hash| hash.as_slice() == blake3::hash(session.as_bytes()).as_bytes()))
}

/// Remember what the account behind `session` said about `agent`. Only a hash
/// of the session is kept, so another account, or a new sign-in, starts
/// unconfirmed. A "no" forgets every earlier "yes" of this agent.
pub fn set_account_confirmed(
    store: &Db,
    agent: &str,
    session: &str,
    confirmed: bool,
) -> AtomicResult<()> {
    let key = account_key(agent);
    if confirmed {
        let hash = blake3::hash(session.as_bytes());
        store.kv.insert(Tree::PluginMeta, &key, hash.as_bytes())?;
    } else {
        store.kv.remove(Tree::PluginMeta, &key)?;
    }
    store.flush()
}

// ── The key ─────────────────────────────────────────────────────────────────

/// Make a drive key and return it wrapped for the signed-in agent. The host
/// stores the envelope create-only and then opens whatever the vault holds, so
/// when two devices race both end up with the one that won.
pub fn new_key_envelope(store: &Db) -> AtomicResult<String> {
    let proof = vault_proof(&store.get_default_agent()?)?;
    // The epoch is not part of what is wrapped; the control plane numbers it.
    let key = DriveVaultKey::generate(1);
    SecretEnvelope::create(
        key.expose_secret(),
        &[NewWrapper::AgentSecret {
            agent_secret: &proof,
        }],
    )?
    .to_json()
}

// ── The lane ────────────────────────────────────────────────────────────────

/// The lane this store writes in one vault, and the newest segment of it this
/// store knows to be stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct OwnLane {
    lane: String,
    segment: u32,
}

fn own_lane_key(pseudonym: &str) -> Vec<u8> {
    format!("vault-own-lane:{pseudonym}").into_bytes()
}

impl OwnLane {
    fn read(store: &Db, pseudonym: &str) -> Option<Self> {
        let bytes = store
            .kv
            .get(Tree::PluginMeta, &own_lane_key(pseudonym))
            .ok()??;
        serde_json::from_slice(&bytes).ok()
    }

    fn write(&self, store: &Db, pseudonym: &str) -> AtomicResult<()> {
        store.kv.insert(
            Tree::PluginMeta,
            &own_lane_key(pseudonym),
            &serde_json::to_vec(self)?,
        )?;
        // Durable before anything is uploaded under it: a lane id lost in a
        // crash would be a lane nobody continues.
        store.flush()
    }

    /// Random, so no two installs share one and it says nothing about the
    /// device, and one per vault, so vaults cannot be linked by it.
    fn fresh() -> Self {
        let mut bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut bytes);
        Self {
            lane: bytes.iter().map(|b| format!("{b:02x}")).collect(),
            segment: 0,
        }
    }
}

// ── One open vault ──────────────────────────────────────────────────────────

/// What the control plane says a vault holds (`GET /state`).
#[derive(Debug, Clone, Default)]
pub struct VaultHeads {
    /// Lane → newest segment.
    pub lanes: BTreeMap<String, u32>,
    /// Number of the newest published checkpoint, 0 when there is none.
    pub newest_checkpoint: u64,
    /// Older checkpoints nothing contains yet.
    pub unsuperseded: Vec<u64>,
    /// Most parts one object may be cut into, 0 when it takes none.
    pub max_parts: u32,
}

/// One sealed pass, ready to upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealedPass {
    pub checkpoint: bool,
    pub lane: String,
    pub segment: u32,
    pub checkpoint_n: u64,
    /// `(object key, sealed size)`, in upload order: the parts of an object
    /// that was cut, then its head.
    pub objects: Vec<(String, u64)>,
    pub resources: usize,
    pub sealed_bytes: u64,
    /// Checkpoints only: what `POST /checkpoint` publishes.
    pub coverage: BTreeMap<String, u32>,
    pub contains: Vec<u64>,
    /// More than the vault stores for one pass, with nothing sealed. No retry
    /// changes that.
    pub too_large: bool,
}

/// What importing downloaded objects did.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Imported {
    pub resources: usize,
    pub deletions: usize,
    /// Objects that did not open or did not fully apply: the import is partial.
    pub unreadable: usize,
}

/// A local file, as the vault would store it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilePlan {
    /// Its id in this vault and the sealed size of each chunk, in order.
    Ready {
        blob_id: String,
        chunks: Vec<u64>,
    },
    /// This device has no (intact) copy of the bytes.
    Missing,
    TooLarge,
}

/// The pass in hand: what it sealed and has not handed over, and which segment
/// to commit.
struct Pending {
    pass: SealedPass,
    sealed: MemoryVaultStore,
}

/// Newest opening of each vault in this process, by database and pseudonym.
/// Two openings of one vault would number the same segment and park their
/// cursors under one key, and the commit of one would claim what the other
/// uploaded. The newest wins; an older one is refused. (Newest, not first: a
/// hot restart of a Flutter app leaves the old one behind.)
static OPENED: Mutex<Option<HashMap<(usize, String), u64>>> = Mutex::new(None);

/// A drive's Cloud Vault, opened by the signed-in agent.
pub struct DriveVault {
    store: Db,
    agent: String,
    drive: Subject,
    pseudonym: String,
    key: DriveVaultKey,
    opening: u64,
    pending: Mutex<Option<Pending>>,
    /// Downloaded objects waiting for [`DriveVault::import`].
    downloaded: Mutex<MemoryVaultStore>,
    /// The one file being read, verified against its hash.
    file: Mutex<Option<(String, Arc<Vec<u8>>)>>,
    /// Files already hashed: what each is in this vault, so a pass does not
    /// read every file again.
    files: Mutex<HashMap<String, FilePlan>>,
}

impl DriveVault {
    /// Open the vault of `drive` with the wrapped key the control plane keeps.
    /// Fails when the signed-in agent is not the one it was wrapped for.
    pub fn open(
        store: &Db,
        drive: &str,
        pseudonym: &str,
        envelope: &str,
        key_epoch: u32,
    ) -> AtomicResult<Self> {
        // The pseudonym becomes part of object keys and of keys in this store.
        if pseudonym.len() != 64 || !pseudonym.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("The Cloud Vault answered with an invalid drive id.".into());
        }
        if key_epoch == 0 {
            return Err("The Cloud Vault answered with an invalid key number.".into());
        }
        let agent = store.get_default_agent()?;
        let proof = vault_proof(&agent)?;
        let raw: [u8; 32] = SecretEnvelope::from_json(envelope)?
            .unwrap_secret(&Unlock::AgentSecret(&proof))
            .map_err(|_| "This identity cannot open the Cloud Vault of this drive.")?
            .try_into()
            .map_err(|_| "The stored key is not a Cloud Vault drive key.")?;

        let mut opened = lock(&OPENED);
        let opening = opened
            .get_or_insert_with(Default::default)
            .entry(Self::opened_key(store, pseudonym))
            .or_default();
        *opening += 1;
        Ok(Self {
            store: store.clone(),
            agent: agent.subject.to_string(),
            drive: Subject::from_raw(drive, store.get_base_domain().as_deref()),
            pseudonym: pseudonym.to_string(),
            key: DriveVaultKey::from_bytes(raw, key_epoch),
            opening: *opening,
            pending: Mutex::new(None),
            downloaded: Mutex::new(MemoryVaultStore::read_once()),
            file: Mutex::new(None),
            files: Mutex::new(HashMap::new()),
        })
    }

    fn opened_key(store: &Db, pseudonym: &str) -> (usize, String) {
        (
            Arc::as_ptr(&store.kv).cast::<()>() as usize,
            pseudonym.to_string(),
        )
    }

    pub fn key_epoch(&self) -> u32 {
        self.key.epoch()
    }

    /// Refuse when the person signed out or in as someone else since this
    /// vault was opened, or when another opening took over.
    fn check(&self) -> AtomicResult<()> {
        let agent = self.store.get_default_agent()?;
        if !same_agent(&agent.subject.to_string(), &self.agent) {
            return Err("The signed-in identity changed.".into());
        }
        let opened = lock(&OPENED);
        let newest = opened
            .as_ref()
            .and_then(|o| o.get(&Self::opened_key(&self.store, &self.pseudonym)));
        if newest != Some(&self.opening) {
            return Err("This Cloud Vault was opened again elsewhere in this app.".into());
        }
        Ok(())
    }

    /// The lane this store writes, given the heads the vault reports.
    ///
    /// Continuing a lane claims everything below its head: a checkpoint says
    /// it covers `segment - 1` of its own lane, the control plane then deletes
    /// those segments, and a pull never fetches the own lane. Both hold only
    /// while nobody else writes it. A head this store did not confirm itself
    /// says somebody did (a copy of this database on another computer, or this
    /// one put back from an old copy), or that this device stopped between an
    /// upload and recording it. All are answered the same way: a fresh lane,
    /// which ships everything once and reads the old lane as another device's.
    fn begin(&self, heads: &VaultHeads) -> AtomicResult<OwnLane> {
        self.check()?;
        if let Some(own) = OwnLane::read(&self.store, &self.pseudonym) {
            if heads.lanes.get(&own.lane).copied().unwrap_or(0) == own.segment {
                return Ok(own);
            }
            tracing::info!("[vault] the lane of this device has another head; starting a new one");
        }
        let own = OwnLane::fresh();
        own.write(&self.store, &self.pseudonym)?;
        Ok(own)
    }

    // ── Backup ──

    /// Seal what this store holds and the vault does not, as the next object.
    /// `None` when there is nothing. `checkpoint_n` is the number to use when
    /// this pass turns out to be a checkpoint.
    ///
    /// The sealed bytes stay here until [`take`](Self::take) hands each over.
    /// Nothing counts as backed up before [`commit`](Self::commit).
    pub async fn seal(
        &self,
        heads: &VaultHeads,
        checkpoint_n: u64,
    ) -> AtomicResult<Option<SealedPass>> {
        *lock(&self.pending) = None;
        let own = self.begin(heads)?;
        let segment = own
            .segment
            .checked_add(1)
            .ok_or("This Cloud Vault lane is full.")?;
        let sealed = MemoryVaultStore::new();
        let Some(summary) = export_vault_segment_split(
            &self.store,
            &self.drive,
            &self.key,
            &sealed,
            &self.pseudonym,
            &own.lane,
            segment,
            checkpoint_n,
            heads.newest_checkpoint > 0,
            &heads.lanes,
            CheckpointPolicy::default(),
            ObjectSplit::hosted(heads.max_parts),
        )
        .await?
        else {
            return Ok(None);
        };

        let mut objects = Vec::new();
        if !summary.too_large {
            for object_key in summary.parts.iter().chain([&summary.object_key]) {
                let size = sealed.get(object_key)?.len() as u64;
                objects.push((object_key.clone(), size));
            }
        }
        let pass = SealedPass {
            checkpoint: summary.kind == SegmentKind::Checkpoint,
            lane: own.lane,
            segment,
            checkpoint_n,
            objects,
            resources: summary.resources,
            sealed_bytes: summary.sealed_bytes,
            coverage: summary.coverage,
            contains: summary.contains,
            too_large: summary.too_large,
        };
        self.check()?;
        if !pass.too_large {
            *lock(&self.pending) = Some(Pending {
                pass: pass.clone(),
                sealed,
            });
        }
        Ok(Some(pass))
    }

    /// The bytes of one object of the sealed pass. Handed over once.
    pub fn take(&self, object_key: &str) -> AtomicResult<Vec<u8>> {
        self.check()?;
        lock(&self.pending)
            .as_ref()
            .and_then(|p| p.sealed.remove(object_key))
            .ok_or_else(|| "This object is not part of the sealed backup.".into())
    }

    /// Record that the sealed pass is stored: every object uploaded and
    /// confirmed, and a checkpoint published. Until then the next pass seals
    /// the same changes again.
    pub fn commit(&self) -> AtomicResult<()> {
        self.check()?;
        let Pending { pass, .. } = lock(&self.pending)
            .take()
            .ok_or("There is no sealed backup to record.")?;
        commit_lane_state(&self.store, &self.pseudonym, &pass.lane, pass.segment)?;
        // A checkpoint takes no segment number.
        if !pass.checkpoint {
            OwnLane {
                lane: pass.lane,
                segment: pass.segment,
            }
            .write(&self.store, &self.pseudonym)?;
        }
        self.store.flush()
    }

    // ── Pull and restore ──

    /// Which of `keys` (the vault's listing) to download to catch up with the
    /// other devices. Ask with an empty listing first: not `behind` means
    /// there is nothing to list.
    pub fn plan_pull(&self, heads: &VaultHeads, keys: &[String]) -> AtomicResult<PullPlan> {
        let own = self.begin(heads)?;
        Ok(plan_pull(
            &read_lane_state(&self.store, &self.pseudonym, &own.lane),
            &own.lane,
            &heads.lanes,
            keys,
            heads.newest_checkpoint,
            &heads.unsuperseded,
        ))
    }

    /// Keep one downloaded object for [`import`](Self::import).
    pub fn add_downloaded(&self, object_key: &str, sealed: Vec<u8>) -> AtomicResult<()> {
        if !object_key.starts_with(&drive_prefix(&self.pseudonym)) {
            return Err("This object belongs to another Cloud Vault.".into());
        }
        lock(&self.downloaded).put_owned(object_key, sealed)
    }

    /// Forget downloaded objects that were not imported.
    pub fn discard_downloaded(&self) {
        *lock(&self.downloaded) = MemoryVaultStore::read_once();
    }

    /// Merge the downloaded objects into the store, held to this drive: what
    /// is already here is merged with, never replaced.
    pub async fn import(&self) -> AtomicResult<Imported> {
        let vault = std::mem::replace(&mut *lock(&self.downloaded), MemoryVaultStore::read_once());
        self.check()?;
        let own = OwnLane::read(&self.store, &self.pseudonym)
            .ok_or("Plan the download before importing it.")?;
        let summary = import_vault_batch_into(
            &self.store,
            &self.key,
            &vault,
            &drive_prefix(&self.pseudonym),
            Some((&self.pseudonym, &own.lane)),
            Some(&self.drive),
        )
        .await?;
        if summary.out_of_scope > 0 {
            tracing::warn!(
                "[vault] left out {} entries that are not in this drive",
                summary.out_of_scope
            );
        }
        self.store.flush()?;
        Ok(Imported {
            resources: summary.resources_restored,
            deletions: summary.tombstones_applied,
            unreadable: summary.objects_unreadable + summary.drive_unknown,
        })
    }

    /// Whether this store holds the drive itself.
    pub fn has_drive(&self) -> bool {
        self.store
            .get_resource_shallow(&self.drive)
            .is_ok_and(|r| r.has_class(urls::DRIVE))
    }

    // ── Files ──

    /// Hashes of the files the drive's File resources name.
    pub async fn file_hashes(&self) -> AtomicResult<Vec<String>> {
        self.check()?;
        Ok(drive_file_hashes(&self.store, &self.drive).await)
    }

    /// The files of the drive whose bytes are not on this device.
    pub async fn missing_files(&self) -> AtomicResult<Vec<String>> {
        let mut missing = Vec::new();
        for hash_hex in self.file_hashes().await? {
            let hash = blake3::Hash::from_hex(&hash_hex).map_err(|e| e.to_string())?;
            if !self.store.has_blob(hash.as_bytes()).await? {
                missing.push(hash_hex);
            }
        }
        Ok(missing)
    }

    async fn read_file(&self, hash_hex: &str) -> AtomicResult<Option<Arc<Vec<u8>>>> {
        if let Some((hash, bytes)) = &*lock(&self.file) {
            if hash == hash_hex {
                return Ok(Some(bytes.clone()));
            }
        }
        // Drop the previous file before reading the next: one at a time.
        *lock(&self.file) = None;
        let bytes = read_verified_blob(&self.store, hash_hex)
            .await?
            .map(Arc::new);
        *lock(&self.file) = bytes.clone().map(|b| (hash_hex.to_string(), b));
        Ok(bytes)
    }

    /// What the file `hash_hex` is in this vault. Reads and hashes the file
    /// once; after that it is remembered for as long as the vault is open.
    pub async fn plan_file(&self, hash_hex: &str) -> AtomicResult<FilePlan> {
        self.check()?;
        if let Some(plan) = lock(&self.files).get(hash_hex) {
            return Ok(plan.clone());
        }
        let Some(bytes) = self.read_file(hash_hex).await? else {
            return Ok(FilePlan::Missing);
        };
        let plan = match blob_chunks(bytes.len() as u64) {
            None => FilePlan::TooLarge,
            Some(chunks) => FilePlan::Ready {
                blob_id: blob_id_hex(&self.key, &bytes),
                chunks: chunks
                    .iter()
                    .map(|c| c.length + BLOB_SEAL_OVERHEAD as u64)
                    .collect(),
            },
        };
        lock(&self.files).insert(hash_hex.to_string(), plan.clone());
        Ok(plan)
    }

    /// Chunk `index` of a file, sealed.
    pub async fn seal_file_chunk(&self, hash_hex: &str, index: u32) -> AtomicResult<Vec<u8>> {
        self.check()?;
        let bytes = self
            .read_file(hash_hex)
            .await?
            .ok_or("This file is no longer on this device.")?;
        let chunk = blob_chunks(bytes.len() as u64)
            .and_then(|chunks| chunks.get(index as usize).copied())
            .ok_or("This file has no such chunk.")?;
        let start = chunk.offset as usize;
        seal_blob_chunk(&self.key, &bytes[start..start + chunk.length as usize])
    }

    /// Let go of the file being read.
    pub fn close_file(&self) {
        *lock(&self.file) = None;
    }

    /// Open one stored file from its downloaded chunks (see
    /// [`add_downloaded`](Self::add_downloaded)) and keep it if it is one of
    /// `wanted`. The vault's id of a file does not say which file it is, so
    /// that is only known after opening it. Returns the hash when it was kept.
    pub async fn import_file(&self, wanted: &[String]) -> AtomicResult<Option<String>> {
        let vault = std::mem::replace(&mut *lock(&self.downloaded), MemoryVaultStore::read_once());
        self.check()?;
        let mut id = None;
        let mut chunks = Vec::new();
        for (n, object_key) in vault
            .list(&drive_prefix(&self.pseudonym))?
            .into_iter()
            .enumerate()
        {
            let (blob_id, chunk) =
                parse_blob_key(&object_key).ok_or("This object is not part of a file.")?;
            if *id.get_or_insert_with(|| blob_id.clone()) != blob_id || chunk != n as u32 {
                return Err("A part of a file in the backup is missing.".into());
            }
            chunks.push(vault.get_once(&object_key)?);
        }
        let id = id.ok_or("No file was downloaded.")?;
        let chunks: Vec<&[u8]> = chunks.iter().map(Vec::as_slice).collect();
        let wanted: HashSet<String> = wanted.iter().map(|h| h.to_ascii_lowercase()).collect();
        match restore_blob_group(&self.store, &self.key, &id, &chunks, &wanted).await? {
            BlobGroupOutcome::Restored(hash) => Ok(Some(hash)),
            BlobGroupOutcome::Unreferenced => Ok(None),
            BlobGroupOutcome::Unreadable => Err("A file in the backup could not be opened.".into()),
        }
    }
}

#[cfg(test)]
#[path = "vault_backup_tests.rs"]
mod tests;
