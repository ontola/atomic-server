//! Offline backup: an encrypted copy of the agent's drives in a folder, on an
//! external disk say. The folder and the agent's secret are enough to restore;
//! no account, server or Cloud Vault is involved.
//! Design: `planning/offline-drive-backup.md`.
//!
//! The objects are those of a Cloud Vault (`planning/encrypted-vault-format.md`)
//! in a [`FilesystemVaultStore`]. This module is what the control plane is for
//! a hosted vault: it reads which objects there are, picks the next number and
//! removes what a newer checkpoint made superfluous.
//!
//! ```text
//! Atomic backup/
//!   atomic-backup.json              ← says what this folder is
//!   vault/<pseudonym>/drive.json    ← the drive's name (sealed) and its key,
//!   vault/<pseudonym>/drive.copy.json   wrapped under the agent's secret
//!   vault/<pseudonym>/{lanes,checkpoints,blobs}/…
//!   damaged/…                       ← objects that no longer open
//! ```
//!
//! **The folder is the truth.** A person can empty it, or put an older copy
//! back. So what this device remembers of it is compared with what is there
//! before every pass ([`Vault::catch_up`]), and on any difference it starts
//! over with a whole checkpoint: a change on top of history that is not in the
//! folder could never be restored.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::{
    conversations::vault_proof,
    profiles::same_agent,
    vault_backup::{new_key_envelope, same_drive},
};
use crate::db::trees::Tree;
use crate::vault::{
    dek::DriveVaultKey,
    envelope::{self, ObjectKind},
    lane::{begin_lane, distrust_vault, OwnLane},
    object_key::{
        blob_object_key, blob_prefix, checkpoint_prefix, drive_prefix, parse_blob_key,
        parse_checkpoint_key, parse_part_key, parse_segment_key,
    },
    parts::{ObjectSplit, MAX_PARTS},
    secret_envelope::{SecretEnvelope, Unlock},
    store::{write_whole, FilesystemVaultStore, VaultObjectStore},
    sync::{
        blob_chunks, blob_id_hex, blobs_to_store, commit_lane_state, drive_files, drive_versions,
        export_vault_segment_split, import_vault_objects_into, open_blob, plan_pull, read_claims,
        read_lane_state, read_verified_blob, seal_blob_chunk, CheckpointPolicy, Claims, DriveFile,
        FileChunks, MissingFiles, SegmentKind, BLOB_SEAL_OVERHEAD,
    },
};
use crate::{
    agents::Agent,
    errors::AtomicResult,
    identifiers,
    loro::{AtomicLoroDoc, VersionID},
    sync::tombstones,
    urls, Db, Storelike, Subject,
};

const FOLDER_NAME: &str = "Atomic backup";
const MARKER: &str = "atomic-backup.json";
const README: &str = "README.txt";
const LOCK: &str = ".lock";
/// Two of them: without the key in it nothing of the drive can be read.
const MANIFESTS: [&str; 2] = ["drive.json", "drive.copy.json"];
const README_TEXT: &str = "This folder is an encrypted backup of Atomic drives.\n\n\
To restore it: install the Atomic desktop app (https://atomic.place), sign in with the \
secret of the account that made this backup, and choose Settings > Backup folder > \
Restore from a folder.\n\n\
Do not change or remove files in here yourself.\n";

/// How many names of missing files are kept to show.
const NAMES_SHOWN: usize = 20;

// ── What the app is told ────────────────────────────────────────────────────

/// Why the backup of a drive is not complete.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Problem {
    /// The drive is in the person's list and not on this device.
    NotHere,
    /// It lives on a server under a web address, which a restore on another
    /// computer could not give back.
    Unsupported,
    /// Its server could not be asked for the newest version.
    HostUnreachable,
    /// Files whose bytes could not be found anywhere.
    FilesMissing {
        count: usize,
        names: Vec<String>,
    },
    /// More history than one object can hold.
    TooLarge,
    /// A newer version of the app made its backup, which this one leaves alone.
    NewerVersion,
    /// Objects of another device that could not be read in full.
    Unreadable {
        count: usize,
    },
    Failed {
        detail: String,
    },
}

/// The last pass over one drive.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DriveReport {
    /// When everything this device had of the drive was last in the folder
    /// (Unix ms), apart from what [`Self::problems`] says.
    pub last_backup: Option<i64>,
    /// Empty when the backup is complete.
    pub problems: Vec<Problem>,
    /// Bytes the pass wrote.
    pub written: u64,
}

impl DriveReport {
    pub fn is_complete(&self) -> bool {
        self.last_backup.is_some() && self.problems.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveStatus {
    pub subject: String,
    pub name: String,
    /// Whether the person wants it in the backup.
    pub included: bool,
    /// Whether this device holds it.
    pub here: bool,
    pub report: DriveReport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum FolderState {
    /// No folder chosen.
    Off,
    Ready,
    /// The folder is not there: the disk is not connected, say.
    Away,
    /// Another app or computer is using it.
    Busy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub folder: Option<PathBuf>,
    pub state: FolderState,
    /// Why the last pass on this device did not get through. None once one did.
    pub failed: Option<String>,
    pub drives: Vec<DriveStatus>,
}

/// A drive in a backup folder that the signed-in agent can restore.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Restorable {
    pub subject: String,
    pub name: String,
    pub last_backup: Option<i64>,
}

/// What a folder holds, for a restore.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderContents {
    /// The backup itself, which can be a folder in the one that was chosen.
    /// None when there is no backup in it.
    pub folder: Option<PathBuf>,
    pub drives: Vec<Restorable>,
    /// Drives that were backed up with another secret.
    pub other_identity: usize,
    /// Drives that a newer version of the app backed up.
    pub newer_version: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Restored {
    pub subject: String,
    pub name: String,
    /// Resources that were new or changed here.
    pub resources: usize,
    pub files: usize,
    /// Empty when everything came back.
    pub problems: Vec<Problem>,
}

/// Told before each drive: its name, how many are done and how many there are.
pub type OnProgress<'a> = &'a dyn Fn(&str, usize, usize);

// ── Settings ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Settings {
    folder: Option<PathBuf>,
    /// The backup is the root of a disk. With the disk gone, its mount point
    /// can still be there as an empty folder, so only the marker tells.
    is_disk: bool,
    /// Drives that are left out.
    excluded: BTreeSet<String>,
    reports: BTreeMap<String, DriveReport>,
    /// See [`Status::failed`].
    failed: Option<String>,
}

fn drive_id(subject: &str) -> String {
    identifiers::canonicalize_scheme(&Subject::from(subject).pure_id())
}

impl Settings {
    fn key(store: &Db) -> AtomicResult<Vec<u8>> {
        let agent = store.get_default_agent()?;
        Ok(format!("folder-backup:{}", agent.public_key).into_bytes())
    }

    fn read(store: &Db) -> AtomicResult<Self> {
        Ok(match store.kv.get(Tree::PluginMeta, &Self::key(store)?)? {
            Some(bytes) => serde_json::from_slice(&bytes)?,
            None => Self::default(),
        })
    }

    fn change(store: &Db, change: impl FnOnce(&mut Self)) -> AtomicResult<()> {
        static CHANGING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one_at_a_time = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let mut settings = Self::read(store)?;
        change(&mut settings);
        store.kv.insert(
            Tree::PluginMeta,
            &Self::key(store)?,
            &serde_json::to_vec(&settings)?,
        )?;
        store.flush()
    }
}

/// Back up to `chosen` from now on, or stop with `None`. What is in the folder
/// stays there. Makes the folder's own subfolder, and only here: a pass never
/// makes it, since it may be on a disk that is not connected.
pub fn set_folder(store: &Db, chosen: Option<&Path>) -> AtomicResult<()> {
    let folder = match chosen {
        None => None,
        Some(chosen) => {
            if !chosen.is_dir() {
                return Err(format!("{} is not a folder", chosen.display()).into());
            }
            let root = find(chosen).unwrap_or_else(|| chosen.join(FOLDER_NAME));
            std::fs::create_dir_all(&root)
                .and_then(|()| label(&root))
                .map_err(|e| format!("Could not write to {}: {e}", root.display()))?;
            Some(root)
        }
    };
    Settings::change(store, |settings| {
        if settings.folder != folder {
            settings.reports.clear();
            settings.failed = None;
        }
        settings.is_disk = folder.as_deref().is_some_and(is_mount_point);
        settings.folder = folder;
    })
}

/// Whether `drive` goes along in the backup. All do until told otherwise.
pub fn set_included(store: &Db, drive: &str, included: bool) -> AtomicResult<()> {
    Settings::change(store, |settings| {
        if included {
            settings.excluded.remove(&drive_id(drive));
        } else {
            settings.excluded.insert(drive_id(drive));
        }
    })
}

/// The folder that is backed up to.
pub fn folder(store: &Db) -> AtomicResult<Option<PathBuf>> {
    Ok(Settings::read(store)?.folder)
}

pub async fn status(store: &Db) -> AtomicResult<Status> {
    let settings = Settings::read(store)?;
    let state = match &settings.folder {
        None => FolderState::Off,
        Some(folder) if is_there(folder, settings.is_disk) => FolderState::Ready,
        Some(_) => FolderState::Away,
    };
    let drives = store
        .list_drives()
        .await?
        .into_iter()
        .map(|drive| DriveStatus {
            included: !settings.excluded.contains(&drive_id(&drive.subject)),
            here: holds(store, &drive.subject),
            report: settings
                .reports
                .get(&drive_id(&drive.subject))
                .cloned()
                .unwrap_or_default(),
            name: drive.name,
            subject: drive.subject,
        })
        .collect();
    Ok(Status {
        folder: settings.folder,
        state,
        failed: settings.failed,
        drives,
    })
}

fn holds(store: &Db, drive: &str) -> bool {
    store
        .get_resource_shallow(&drive.into())
        .is_ok_and(|root| root.has_class(urls::DRIVE))
}

// ── The folder ──────────────────────────────────────────────────────────────

fn is_backup(dir: &Path) -> bool {
    dir.join(MARKER).is_file() || pseudonyms(dir).is_ok_and(|found| !found.is_empty())
}

/// The backup in `chosen`: the folder itself, or the one made inside it.
fn find(chosen: &Path) -> Option<PathBuf> {
    [chosen.to_path_buf(), chosen.join(FOLDER_NAME)]
        .into_iter()
        .find(|dir| is_backup(dir))
}

fn label(root: &Path) -> std::io::Result<()> {
    if !root.join(MARKER).is_file() {
        write_whole(&root.join(README), README_TEXT.as_bytes())?;
        write_whole(&root.join(MARKER), b"{\"atomicBackup\":1}\n")?;
    }
    Ok(())
}

fn is_mount_point(root: &Path) -> bool {
    let Some(parent) = root.parent() else {
        return true;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        matches!(
            (std::fs::metadata(root), std::fs::metadata(parent)),
            (Ok(root), Ok(parent)) if root.dev() != parent.dev()
        )
    }
    #[cfg(not(unix))]
    {
        let _ = parent;
        false
    }
}

fn is_there(root: &Path, is_disk: bool) -> bool {
    root.is_dir() && (!is_disk || root.join(MARKER).is_file())
}

/// Hold the folder for one pass. `None` when somebody else does. The system
/// lets go of it when the app stops, however that happens.
fn lock_folder(root: &Path) -> AtomicResult<Option<std::fs::File>> {
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(root.join(LOCK))
        .map_err(|e| format!("Could not write to {}: {e}", root.display()))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => {
            Err(format!("{} cannot be locked: {e}", root.display()).into())
        }
    }
}

fn pseudonyms(root: &Path) -> std::io::Result<Vec<String>> {
    let vaults = match std::fs::read_dir(root.join("vault")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        vaults => vaults?,
    };
    let mut found = Vec::new();
    for entry in vaults {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit()) {
            found.push(name);
        }
    }
    found.sort();
    Ok(found)
}

// ── One drive's manifest ────────────────────────────────────────────────────

/// `drive.json`: what the control plane keeps of a hosted vault.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Manifest {
    format: u8,
    key_epoch: u32,
    /// The drive key, wrapped under the agent's secret.
    key: SecretEnvelope,
    /// [`DriveInfo`], sealed with that key (hex).
    drive: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct DriveInfo {
    subject: String,
    name: String,
}

const MANIFEST_FORMAT: u8 = 1;

/// Whether a newer version of the app wrote this manifest. Looks at nothing
/// else: the rest can have another shape by then.
fn is_newer(json: &[u8]) -> bool {
    #[derive(Deserialize)]
    struct Format {
        format: u64,
    }
    serde_json::from_slice::<Format>(json).is_ok_and(|m| m.format > MANIFEST_FORMAT.into())
}

/// What there is of the manifest of one vault.
enum Found {
    Open(OpenManifest),
    /// At least one copy is from a newer version of the app, which can have
    /// stopped before it wrote the other. Nothing may be written here.
    Newer,
    /// Damaged, gone or of another identity.
    Closed,
}

struct OpenManifest {
    pseudonym: String,
    key: DriveVaultKey,
    info: DriveInfo,
    json: Vec<u8>,
}

impl OpenManifest {
    fn seal(
        key: &DriveVaultKey,
        wrapped: SecretEnvelope,
        info: &DriveInfo,
    ) -> AtomicResult<Vec<u8>> {
        let sealed = envelope::seal(key, ObjectKind::Index, &serde_json::to_vec(info)?)?;
        Ok(serde_json::to_vec_pretty(&Manifest {
            format: MANIFEST_FORMAT,
            key_epoch: key.epoch(),
            key: wrapped,
            drive: hex::encode(sealed),
        })?)
    }

    fn open(pseudonym: &str, json: Vec<u8>, proof: &[u8]) -> AtomicResult<Self> {
        let manifest: Manifest = serde_json::from_slice(&json)?;
        if manifest.format != MANIFEST_FORMAT {
            return Err(format!("Unknown format {}", manifest.format).into());
        }
        let raw: [u8; 32] = manifest
            .key
            .unwrap_secret(&Unlock::AgentSecret(proof))?
            .try_into()
            .map_err(|_| "The key in this backup is not a drive key.")?;
        let key = DriveVaultKey::from_bytes(raw, manifest.key_epoch);
        let sealed = hex::decode(&manifest.drive).map_err(|e| e.to_string())?;
        let (_, info) = envelope::open(&key, &sealed)?;
        Ok(Self {
            pseudonym: pseudonym.to_string(),
            key,
            info: serde_json::from_slice(&info)?,
            json,
        })
    }

    fn write(root: &Path, pseudonym: &str, json: &[u8]) -> AtomicResult<()> {
        for name in MANIFESTS {
            write_whole(&root.join(drive_prefix(pseudonym)).join(name), json)
                .map_err(|e| format!("Could not write to {}: {e}", root.display()))?;
        }
        Ok(())
    }

    fn read(root: &Path, pseudonym: &str, proof: &[u8]) -> Found {
        let copies: Vec<_> = MANIFESTS
            .iter()
            .filter_map(|name| std::fs::read(root.join(drive_prefix(pseudonym)).join(name)).ok())
            .collect();
        if copies.iter().any(|json| is_newer(json)) {
            return Found::Newer;
        }
        copies
            .into_iter()
            .find_map(|json| {
                Self::open(pseudonym, json, proof)
                    .inspect_err(|e| tracing::debug!("[backup] manifest of {pseudonym}: {e}"))
                    .ok()
            })
            .map_or(Found::Closed, Found::Open)
    }
}

/// The vaults in the folder that this identity can open.
#[derive(Default)]
struct Manifests {
    open: Vec<OpenManifest>,
    /// Drives, as far as this device knows them, whose backup a newer version
    /// of the app has taken over.
    newer: Vec<String>,
}

/// Reads the manifests. One that is damaged or gone is put back when this
/// device kept it.
fn manifests(store: &Db, root: &Path, proof: &[u8]) -> AtomicResult<Manifests> {
    let mut out = Manifests::default();
    for pseudonym in pseudonyms(root).map_err(|e| format!("{}: {e}", root.display()))? {
        let found = OpenManifest::read(root, &pseudonym, proof);
        if let Found::Open(manifest) = found {
            out.open.push(manifest);
            continue;
        }
        let Some(kept) = Known::read(store, &pseudonym)?.manifest else {
            continue;
        };
        let Ok(manifest) = OpenManifest::open(&pseudonym, kept.into_bytes(), proof) else {
            continue;
        };
        if matches!(found, Found::Newer) {
            out.newer.push(manifest.info.subject);
        } else {
            OpenManifest::write(root, &pseudonym, &manifest.json)?;
            out.open.push(manifest);
        }
    }
    Ok(out)
}

// ── What this device knows of one vault ─────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct StoredFile {
    id: String,
    size: u64,
}

/// Next to the lane state, which is the same as for a Cloud Vault.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
struct Known {
    manifest: Option<String>,
    /// The history objects after the last pass, with their fingerprints.
    seen: BTreeMap<String, String>,
    /// What a file is called in this vault, by its hash. Finding that out
    /// takes reading the whole file.
    files: BTreeMap<String, StoredFile>,
    /// Files in the folder that the drive no longer refers to, with the
    /// checkpoint at which that was first seen.
    unused: BTreeMap<String, u64>,
    /// The next object has to hold everything, and the pass that found that
    /// out wrote none.
    whole: bool,
    /// What was too large to write ([`Vault::to_write`]), so it is not
    /// prepared again for nothing. Empty: something was, not known what.
    too_large: Option<String>,
}

impl Known {
    fn key(pseudonym: &str) -> Vec<u8> {
        format!("folder-backup-vault:{pseudonym}").into_bytes()
    }

    fn read(store: &Db, pseudonym: &str) -> AtomicResult<Self> {
        Ok(
            match store.kv.get(Tree::PluginMeta, &Self::key(pseudonym))? {
                Some(bytes) => serde_json::from_slice(&bytes)?,
                None => Self::default(),
            },
        )
    }

    fn write(&self, store: &Db, pseudonym: &str) -> AtomicResult<()> {
        if Self::read(store, pseudonym)? == *self {
            return Ok(());
        }
        store.kv.insert(
            Tree::PluginMeta,
            &Self::key(pseudonym),
            &serde_json::to_vec(self)?,
        )?;
        store.flush()
    }
}

// ── One drive in the folder ─────────────────────────────────────────────────

struct Vault<'a> {
    store: &'a Db,
    root: &'a Path,
    objects: FilesystemVaultStore,
    drive: Subject,
    pseudonym: String,
    key: DriveVaultKey,
    known: Known,
    written: u64,
}

/// The history objects in the folder.
struct Listing {
    /// Key (parts included) → fingerprint.
    objects: BTreeMap<String, String>,
    /// Lane → its newest segment. Of every lane that one is kept when the
    /// others are removed, so this says how far the lane got.
    lanes: BTreeMap<String, u32>,
    /// Ascending.
    checkpoints: Vec<u64>,
}

impl Listing {
    fn newest(&self) -> u64 {
        self.checkpoints.last().copied().unwrap_or(0)
    }

    fn keys(&self) -> Vec<String> {
        self.objects.keys().cloned().collect()
    }

    /// The objects themselves, without the parts they are cut into.
    fn heads(&self) -> impl Iterator<Item = &String> {
        self.objects
            .keys()
            .filter(|key| parse_part_key(key).is_none())
    }
}

/// What reading the changes of other devices came to.
struct CaughtUp {
    /// The next object has to hold everything.
    whole: bool,
    /// Objects that opened and did not apply in full.
    unreadable: usize,
}

impl<'a> Vault<'a> {
    fn open(store: &'a Db, root: &'a Path, manifest: OpenManifest) -> AtomicResult<Self> {
        let mut known = Known::read(store, &manifest.pseudonym)?;
        known.manifest = Some(String::from_utf8_lossy(&manifest.json).into_owned());
        Ok(Self {
            objects: FilesystemVaultStore::existing(root),
            drive: Subject::from_raw(&manifest.info.subject, store.get_base_domain().as_deref()),
            pseudonym: manifest.pseudonym,
            key: manifest.key,
            store,
            root,
            known,
            written: 0,
        })
    }

    /// The vault of `drive`, made when the folder has none.
    fn for_drive(
        store: &'a Db,
        root: &'a Path,
        found: &mut Vec<OpenManifest>,
        drive: &str,
        proof: &[u8],
    ) -> AtomicResult<Self> {
        let info = DriveInfo {
            subject: drive.to_string(),
            name: store
                .get_resource_shallow(&drive.into())?
                .get(urls::NAME)
                .map(|name| name.to_string())
                .unwrap_or_default(),
        };
        let mut written = 0;
        let manifest = match found
            .iter()
            .position(|manifest| same_drive(&manifest.info.subject, drive))
        {
            Some(at) => {
                let mut manifest = found.swap_remove(at);
                if manifest.info.name != info.name {
                    let wrapped = serde_json::from_slice::<Manifest>(&manifest.json)?.key;
                    manifest.json = OpenManifest::seal(&manifest.key, wrapped, &info)?;
                    OpenManifest::write(root, &manifest.pseudonym, &manifest.json)?;
                    written = manifest.json.len() as u64;
                }
                manifest
            }
            None => {
                let wrapped = SecretEnvelope::from_json(&new_key_envelope(store)?)?;
                let raw: [u8; 32] = wrapped
                    .unwrap_secret(&Unlock::AgentSecret(proof))?
                    .try_into()
                    .map_err(|_| "The new key is not a drive key.")?;
                let key = DriveVaultKey::from_bytes(raw, 1);
                // Random, so the folder does not say which drive it is.
                let pseudonym = hex::encode(rand::random::<[u8; 32]>());
                let json = OpenManifest::seal(&key, wrapped, &info)?;
                OpenManifest::write(root, &pseudonym, &json)?;
                written = json.len() as u64;
                // What a restore reads, not what was meant to be written.
                match OpenManifest::read(root, &pseudonym, proof) {
                    Found::Open(manifest) => manifest,
                    _ => return Err("The backup could not be read back after writing it.".into()),
                }
            }
        };
        let mut vault = Self::open(store, root, manifest)?;
        vault.written = written;
        // Kept before there is anything to lose.
        vault.remember()?;
        Ok(vault)
    }

    fn remember(&self) -> AtomicResult<()> {
        self.known.write(self.store, &self.pseudonym)
    }

    fn list(&self) -> AtomicResult<Listing> {
        let prefix = drive_prefix(&self.pseudonym);
        let mut listing = Listing {
            objects: BTreeMap::new(),
            lanes: BTreeMap::new(),
            checkpoints: Vec::new(),
        };
        for directory in [
            format!("{prefix}lanes/"),
            checkpoint_prefix(&self.pseudonym),
        ] {
            for key in self.objects.list(&directory)? {
                if let Some((lane, segment)) = parse_segment_key(&key) {
                    let newest = listing.lanes.entry(lane).or_default();
                    *newest = segment.max(*newest);
                } else if let Some(n) = parse_checkpoint_key(&key) {
                    listing.checkpoints.push(n);
                } else if parse_part_key(&key).is_none() {
                    continue;
                }
                let fingerprint = self.objects.fingerprint(&key)?;
                listing.objects.insert(key, fingerprint);
            }
        }
        listing.checkpoints.sort_unstable();
        Ok(listing)
    }

    fn checkpoint_key(&self, n: u64) -> String {
        crate::vault::object_key::checkpoint_key(&self.pseudonym, n)
    }

    /// Whether the folder still holds what this device knows to be in it.
    /// Another device removes objects too, after a checkpoint that has them.
    fn is_as_left(&self, listing: &Listing) -> bool {
        let Some(own) = OwnLane::read(self.store, &self.pseudonym) else {
            // Nothing on record to be wrong about.
            return true;
        };
        let state = read_lane_state(self.store, &self.pseudonym, &own.lane);
        // A first backup that was too large left nothing.
        let nothing_yet = own.segment == 0 && listing.objects.is_empty();
        if (self.known.seen.is_empty() && !nothing_yet)
            || state.applied_checkpoint > listing.newest()
        {
            return false;
        }
        let mut gone = BTreeSet::new();
        for (key, fingerprint) in &self.known.seen {
            match listing.objects.get(key) {
                Some(now) if now == fingerprint => {}
                Some(_) => return false,
                None => {
                    gone.insert(parse_part_key(key).map_or_else(|| key.clone(), |(head, _)| head));
                }
            }
        }
        gone.is_empty()
            || read_claims(
                &self.key,
                &self.objects,
                &self.checkpoint_key(listing.newest()),
            )
            .is_ok_and(|claims| gone.iter().all(|key| claims.include(key)))
    }

    /// Settle which lane this device writes and take in what other devices
    /// put in the folder.
    async fn catch_up(&mut self) -> AtomicResult<CaughtUp> {
        let mut out = CaughtUp {
            whole: self.known.whole,
            unreadable: 0,
        };
        let mut listing = self.list()?;
        if !self.is_as_left(&listing) {
            tracing::warn!("[backup] the folder is not as this device left it; starting over");
            distrust_vault(self.store, &self.pseudonym)?;
            out.whole = true;
        }
        let before = OwnLane::read(self.store, &self.pseudonym);
        let mut last = Vec::new();
        loop {
            let own = begin_lane(self.store, &self.pseudonym, &listing.lanes)?;
            let state = read_lane_state(self.store, &self.pseudonym, &own.lane);
            out.whole |= before
                .as_ref()
                .is_some_and(|before| state.unsure_lanes.contains(&before.lane));
            let older: Vec<u64> = listing
                .checkpoints
                .iter()
                .copied()
                .filter(|n| *n != listing.newest())
                .collect();
            let plan = plan_pull(
                &state,
                &own.lane,
                &listing.lanes,
                &listing.keys(),
                listing.newest(),
                &older,
            );
            // One older checkpoint at a time, until nothing new comes of it.
            if plan.objects.is_empty() || plan.objects == last {
                return Ok(out);
            }
            let imported = import_vault_objects_into(
                self.store,
                &self.key,
                &self.objects,
                &plan.objects,
                Some((&self.pseudonym, &own.lane)),
                Some(&self.drive),
            )
            .await;
            self.store.flush()?;
            out.unreadable = match &imported {
                Ok(summary) => summary.objects_unreadable + summary.drive_unknown,
                Err(e) => {
                    tracing::warn!("[backup] could not read the folder: {e}");
                    plan.objects.len()
                }
            };
            if out.unreadable > 0 && self.set_aside_damaged(&plan.objects)? {
                // Whatever built on it is unsure, so say everything again.
                out.whole = true;
                out.unreadable = 0;
            } else {
                imported?;
            }
            last = plan.objects;
            listing = self.list()?;
        }
    }

    /// Move objects that no longer open out of the way, or every pass would
    /// trip over them. Kept, in case the disk is to blame.
    fn set_aside_damaged(&self, keys: &[String]) -> AtomicResult<bool> {
        let mut any = false;
        for key in keys.iter().filter(|key| parse_part_key(key).is_none()) {
            // A disk that fails to read is no proof that the object is damaged.
            self.objects.get(key)?;
            if let Err(e) = read_claims(&self.key, &self.objects, key) {
                tracing::warn!("[backup] {key} is damaged: {e}");
                let to = self.root.join("damaged").join(key);
                let moved = to
                    .parent()
                    .map_or(Ok(()), std::fs::create_dir_all)
                    .and_then(|()| std::fs::rename(self.root.join(key), &to));
                moved.map_err(|e| format!("Could not move {key}: {e}"))?;
                any = true;
            }
        }
        Ok(any)
    }

    /// Says whether the next object would come out the same: what the drive
    /// is, what it is added to and how much fits. Reads no documents.
    async fn to_write(&self, listing: &Listing, whole: bool, split: ObjectSplit) -> String {
        let drive = drive_versions(self.store, &self.drive).await;
        let folder: Vec<_> = listing.objects.keys().collect();
        let all = format!("{drive:?} {folder:?} {whole} {:?}", split.max_bytes());
        blake3::hash(all.as_bytes()).to_hex().to_string()
    }

    /// Write what the folder lacks as the next object. True when it was too
    /// large, and nothing was written.
    async fn write_history(&mut self, agent: &Agent, caught_up: &CaughtUp) -> AtomicResult<bool> {
        let listing = self.list()?;
        let own = OwnLane::read(self.store, &self.pseudonym).ok_or("No lane to write")?;
        let segment = own.segment.checked_add(1).ok_or("This lane is full")?;
        let split = object_split();
        // Looked up before the export, so a change made during it counts as one.
        let to_write = match &self.known.too_large {
            Some(refused) => {
                let now = self.to_write(&listing, caught_up.whole, split).await;
                if now == *refused {
                    return Ok(true);
                }
                now
            }
            None => String::new(),
        };
        #[cfg(test)]
        tests::PREPARED.with(|n| n.set(n.get() + 1));
        let Some(summary) = export_vault_segment_split(
            self.store,
            &self.drive,
            &self.key,
            &self.objects,
            &self.pseudonym,
            &own.lane,
            segment,
            listing.newest() + 1,
            listing.newest() > 0 && !caught_up.whole,
            &listing.lanes,
            CheckpointPolicy::default(),
            split,
        )
        .await?
        else {
            self.known.seen = listing.objects;
            self.remember()?;
            return Ok(false);
        };
        if summary.too_large {
            self.known.too_large = Some(to_write);
            self.known.whole = caught_up.whole;
            self.known.seen = listing.objects;
            self.remember()?;
            return Ok(true);
        }
        self.written += summary.sealed_bytes;

        // Nothing counts as backed up, and nothing older goes, before the
        // object opens as a restore would open it.
        let claims = match read_claims(&self.key, &self.objects, &summary.object_key) {
            Ok(claims) => claims,
            Err(e) => {
                let _ = self.objects.remove(&summary.object_key);
                return Err(format!("The backup could not be read back: {e}").into());
            }
        };
        check_agent(self.store, agent)?;
        commit_lane_state(self.store, &self.pseudonym, &own.lane, segment)?;
        self.store.flush()?;

        if summary.kind == SegmentKind::Checkpoint {
            self.prune(&claims, caught_up.unreadable == 0).await?;
        }
        self.known.seen = self.list()?.objects;
        self.known.whole = false;
        self.known.too_large = None;
        self.remember()?;
        Ok(false)
    }

    /// Remove what neither the newest checkpoint nor the one before it needs.
    /// The one before stays with everything written since, so the folder can
    /// still be restored when the newest turns out to be damaged.
    async fn prune(&mut self, newest: &Claims, read_all: bool) -> AtomicResult<()> {
        let listing = self.list()?;
        let [.., before, n] = listing.checkpoints[..] else {
            return Ok(());
        };
        let claims = match read_claims(&self.key, &self.objects, &self.checkpoint_key(before)) {
            Ok(claims) => claims,
            Err(e) => {
                tracing::warn!("[backup] keeping everything, checkpoint {before}: {e}");
                return Ok(());
            }
        };
        let is_lane_head = |key: &str| {
            parse_segment_key(key).is_some_and(|(lane, at)| listing.lanes.get(&lane) == Some(&at))
        };
        let mut removed = HashSet::new();
        for key in listing.heads() {
            if newest.include(key) && claims.include(key) && !is_lane_head(key) {
                self.objects.remove(key)?;
                removed.insert(key.clone());
            }
        }
        // Parts go after the object they belong to, also those of a write that
        // never got to it.
        for key in listing.objects.keys() {
            if let Some((head, _)) = parse_part_key(key) {
                if removed.contains(&head) || !listing.objects.contains_key(&head) {
                    self.objects.remove(key)?;
                }
            }
        }
        if read_all {
            self.prune_files(before, n).await?;
        }
        Ok(())
    }

    async fn prune_files(&mut self, before: u64, newest: u64) -> AtomicResult<()> {
        let mut used = HashSet::new();
        let stored = self.stored_files()?;
        for file in drive_files(self.store, &self.drive).await {
            // The folder may have it under a name this device cannot tell.
            if file.blobs().next().is_some() && !file.is_held(|blob| self.is_stored(&stored, blob))
            {
                return Ok(());
            }
            // As a whole, in chunks, or both: whatever there is stays.
            let ids = file.blobs().filter_map(|blob| self.known.files.get(blob));
            used.extend(ids.map(|stored| stored.id.clone()));
        }
        self.known
            .unused
            .retain(|id, _| stored.contains_key(id) && !used.contains(id));
        for (id, chunks) in stored {
            if used.contains(&id) {
                continue;
            }
            let since = *self.known.unused.entry(id.clone()).or_insert(newest);
            if since > before {
                continue;
            }
            for chunk in chunks.keys() {
                self.objects
                    .remove(&blob_object_key(&self.pseudonym, &id, *chunk))?;
            }
            let _ = std::fs::remove_dir(self.root.join(blob_prefix(&self.pseudonym)).join(&id));
            self.known.unused.remove(&id);
            self.known.files.retain(|_, file| file.id != id);
        }
        Ok(())
    }

    /// Id → chunk → size of every file in the folder.
    fn stored_files(&self) -> AtomicResult<BTreeMap<String, BTreeMap<u32, u64>>> {
        let mut stored: BTreeMap<String, BTreeMap<u32, u64>> = BTreeMap::new();
        for (key, size) in self.objects.list_sizes(&blob_prefix(&self.pseudonym))? {
            if let Some((id, chunk)) = parse_blob_key(&key) {
                stored.entry(id).or_default().insert(chunk, size);
            }
        }
        Ok(stored)
    }

    /// Write every file of the drive that the folder lacks. Bytes that are not
    /// on this device are looked for in the folder and on the drive's server.
    /// Says which files are still missing.
    async fn write_files(&mut self, host: Option<&str>) -> AtomicResult<Option<Problem>> {
        let files = drive_files(self.store, &self.drive).await;
        let by_hash = by_hash(&files);
        let mut stored = self.stored_files()?;
        let blobs = blobs_to_store(self.store, &by_hash, |blob| self.is_stored(&stored, blob));
        for blob in blobs.await? {
            if !self.is_stored(&stored, &blob) {
                self.write_file(&mut stored, &blob).await?;
            }
        }
        let mut missing = MissingFiles::without(by_hash, |blob| self.is_stored(&stored, blob));
        if !missing.is_empty() {
            self.find_in_folder(&stored, &mut missing).await?;
        }
        if let Some(host) = host {
            self.fetch_files(host, &mut stored, &mut missing).await?;
        }
        self.remember()?;
        Ok(missing_files(&files, |blob| self.is_stored(&stored, blob)))
    }

    /// Take the `missing` files from the drive's server, in chunks where they
    /// have those. The whole is asked for when a chunk is not there.
    async fn fetch_files(
        &mut self,
        host: &str,
        stored: &mut BTreeMap<String, BTreeMap<u32, u64>>,
        missing: &mut MissingFiles,
    ) -> AtomicResult<()> {
        for file in missing.files().cloned().collect::<Vec<_>>() {
            let mut blobs: Vec<String> = missing
                .chunks_of(&file)
                .into_iter()
                .flatten()
                .cloned()
                .collect();
            let mut in_chunks = !blobs.is_empty();
            blobs.push(file.clone());
            for blob in blobs {
                if missing.chunks_of(&file).is_none() {
                    break;
                }
                if !in_chunks && blob != file {
                    continue;
                }
                let hash = blake3::Hash::from_hex(&blob).map_err(|e| e.to_string())?;
                let fetched = match crate::client::fetch_file(host, &hash).await {
                    Ok(bytes) => {
                        self.store.put_blob(hash.as_bytes(), &bytes).await?;
                        self.write_file(stored, &blob).await?
                    }
                    Err(e) => {
                        tracing::warn!("[backup] {e}");
                        false
                    }
                };
                if fetched {
                    missing.arrived(&blob);
                } else {
                    in_chunks = false;
                }
            }
        }
        Ok(())
    }

    fn is_stored(&self, stored: &BTreeMap<String, BTreeMap<u32, u64>>, blob: &str) -> bool {
        // Complete without a stored copy.
        if is_empty_file(blob) {
            return true;
        }
        self.known.files.get(blob).is_some_and(|file| {
            let chunks = stored.get(&file.id);
            blob_chunks(file.size).is_some_and(|wanted| {
                wanted.iter().all(|chunk| {
                    chunks.and_then(|chunks| chunks.get(&chunk.index))
                        == Some(&(chunk.length + BLOB_SEAL_OVERHEAD as u64))
                })
            })
        })
    }

    /// False when this device does not have the bytes, or too many of them.
    async fn write_file(
        &mut self,
        stored: &mut BTreeMap<String, BTreeMap<u32, u64>>,
        blob: &str,
    ) -> AtomicResult<bool> {
        let Some(bytes) = read_verified_blob(self.store, blob).await? else {
            return Ok(false);
        };
        let Some(chunks) = blob_chunks(bytes.len() as u64) else {
            return Ok(false);
        };
        let id = blob_id_hex(&self.key, &bytes);
        let present = stored.entry(id.clone()).or_default();
        for chunk in chunks {
            let size = chunk.length + BLOB_SEAL_OVERHEAD as u64;
            if present.get(&chunk.index) == Some(&size) {
                continue;
            }
            let start = chunk.offset as usize;
            let sealed = seal_blob_chunk(&self.key, &bytes[start..start + chunk.length as usize])?;
            self.objects
                .put(&blob_object_key(&self.pseudonym, &id, chunk.index), &sealed)?;
            present.insert(chunk.index, size);
            self.written += size;
        }
        let size = bytes.len() as u64;
        self.known
            .files
            .insert(blob.to_string(), StoredFile { id, size });
        Ok(true)
    }

    /// Take the `missing` files that are in the folder to this device. What a
    /// file there is can only be told by opening it, so remember that. Returns
    /// how many are complete now.
    async fn find_in_folder(
        &mut self,
        stored: &BTreeMap<String, BTreeMap<u32, u64>>,
        missing: &mut MissingFiles,
    ) -> AtomicResult<usize> {
        let mut wanted = missing.blobs_of(missing.files());
        let recognized: BTreeMap<String, String> = self
            .known
            .files
            .iter()
            .map(|(hash, file)| (file.id.clone(), hash.clone()))
            .collect();
        let mut taken = 0;
        for (id, chunks) in stored {
            if wanted.is_empty() {
                break;
            }
            if recognized
                .get(id)
                .is_some_and(|hash| !wanted.contains(hash))
            {
                continue;
            }
            let mut sealed = Vec::with_capacity(chunks.len());
            for index in 0..chunks.len() as u32 {
                match self
                    .objects
                    .get(&blob_object_key(&self.pseudonym, id, index))
                {
                    Ok(bytes) => sealed.push(bytes),
                    Err(_) => break,
                }
            }
            let sealed: Vec<&[u8]> = sealed.iter().map(Vec::as_slice).collect();
            // Checks the bytes against the id, so also that none are absent.
            let Ok((bytes, hash)) = open_blob(&self.key, id, &sealed) else {
                continue;
            };
            let size = bytes.len() as u64;
            if wanted.contains(&hash) {
                let key = blake3::Hash::from_hex(&hash).map_err(|e| e.to_string())?;
                self.store.put_blob(key.as_bytes(), &bytes).await?;
                taken += missing.take(&hash, &mut wanted).len();
            }
            self.known.files.insert(
                hash,
                StoredFile {
                    id: id.clone(),
                    size,
                },
            );
        }
        Ok(taken)
    }
}

fn object_split() -> ObjectSplit {
    #[cfg(test)]
    if let Some(split) = tests::SPLIT.with(std::cell::Cell::get) {
        return split;
    }
    ObjectSplit::hosted(MAX_PARTS)
}

/// Refuse to go on for somebody else than who the pass started for.
fn check_agent(store: &Db, agent: &Agent) -> AtomicResult<()> {
    let now = store.get_default_agent()?;
    if same_agent(&now.subject.to_string(), &agent.subject.to_string()) {
        Ok(())
    } else {
        Err("The signed-in identity changed.".into())
    }
}

// ── A pass over all drives ──────────────────────────────────────────────────

/// Bring the folder up to date. `hosts` says on which server a drive is hosted
/// (`https://…`), as far as the app knows: this device can be behind on it.
///
/// What comes of each drive is kept for [`status`], and so is why a pass did
/// not get through: most passes start by themselves, with nobody to tell.
/// Returns the state of the folder; anything but `Ready` means nothing was
/// done, or not everything.
pub async fn run(
    store: &Db,
    hosts: &BTreeMap<String, String>,
    on_progress: OnProgress<'_>,
) -> AtomicResult<FolderState> {
    let settings = Settings::read(store)?;
    let agent = store.get_default_agent()?;
    let result = pass(store, hosts, on_progress).await;
    // Of another identity these are not the settings, nor is it their failure.
    check_agent(store, &agent)?;
    let failed = match &result {
        Ok(FolderState::Ready) => None,
        Ok(_) => return result,
        // The disk went.
        Err(_)
            if settings
                .folder
                .as_deref()
                .is_some_and(|root| !is_there(root, settings.is_disk)) =>
        {
            return Ok(FolderState::Away)
        }
        Err(e) => Some(e.to_string()),
    };
    if Settings::read(store)?.failed != failed {
        Settings::change(store, |now| {
            if now.folder == settings.folder {
                now.failed = failed;
            }
        })?;
    }
    result
}

async fn pass(
    store: &Db,
    hosts: &BTreeMap<String, String>,
    on_progress: OnProgress<'_>,
) -> AtomicResult<FolderState> {
    let settings = Settings::read(store)?;
    let Some(root) = settings.folder.clone() else {
        return Ok(FolderState::Off);
    };
    if !is_there(&root, settings.is_disk) {
        return Ok(FolderState::Away);
    }
    let Some(_lock) = lock_folder(&root)? else {
        return Ok(FolderState::Busy);
    };
    // Somebody emptied it.
    label(&root).map_err(|e| format!("Could not write to {}: {e}", root.display()))?;
    FilesystemVaultStore::existing(&root).remove_unfinished()?;

    let agent = store.get_default_agent()?;
    let proof = vault_proof(&agent)?;
    let mut found = manifests(store, &root, &proof)?;
    let host_of = |drive: &str| {
        hosts
            .iter()
            .find(|(subject, _)| same_drive(subject, drive))
            .map(|(_, host)| host.as_str())
    };
    // The private drive lists the others, and may be newer on its server.
    let home = store.private_drive_subject()?;
    if let Some(host) = host_of(&home) {
        if let Err(e) = take_from_host(store, &home, host, &agent).await {
            tracing::warn!("[backup] {host} did not give the list of drives: {e}");
        }
    }
    let drives: Vec<_> = store
        .list_drives()
        .await?
        .into_iter()
        .filter(|drive| !settings.excluded.contains(&drive_id(&drive.subject)))
        .collect();
    for (done, drive) in drives.iter().enumerate() {
        on_progress(&drive.name, done, drives.len());
        let id = drive_id(&drive.subject);
        let host = host_of(&drive.subject);
        let result = back_up(store, &root, &agent, &mut found, &drive.subject, host).await;
        check_agent(store, &agent)?;
        if result.is_err() && !is_there(&root, settings.is_disk) {
            return Ok(FolderState::Away);
        }
        Settings::change(store, |now| {
            if now.folder.as_ref() != Some(&root) {
                return;
            }
            let report = now.reports.entry(id).or_default();
            let earlier = report.last_backup;
            *report = result.unwrap_or_else(|e| {
                tracing::warn!("[backup] {}: {e}", drive.subject);
                DriveReport {
                    problems: vec![Problem::Failed {
                        detail: e.to_string(),
                    }],
                    ..Default::default()
                }
            });
            report.last_backup = report.last_backup.or(earlier);
        })?;
    }
    Ok(FolderState::Ready)
}

async fn back_up(
    store: &Db,
    root: &Path,
    agent: &Agent,
    found: &mut Manifests,
    drive: &str,
    host: Option<&str>,
) -> AtomicResult<DriveReport> {
    let mut report = DriveReport::default();
    if !Subject::from(drive).is_did() {
        report.problems.push(Problem::Unsupported);
        return Ok(report);
    }
    if found.newer.iter().any(|newer| same_drive(newer, drive)) {
        report.problems.push(Problem::NewerVersion);
        return Ok(report);
    }
    let host = match host {
        Some(at) => match take_from_host(store, drive, at, agent).await {
            Ok(()) => host,
            Err(e) => {
                tracing::warn!("[backup] {at} did not give {drive}: {e}");
                report.problems.push(Problem::HostUnreachable);
                None
            }
        },
        None => None,
    };
    if !holds(store, drive) {
        // Also after it was removed from this device: its backup stays.
        report.problems.insert(0, Problem::NotHere);
        return Ok(report);
    }

    let mut vault = Vault::for_drive(store, root, &mut found.open, drive, &vault_proof(agent)?)?;
    let caught_up = vault.catch_up().await?;
    // The files first, so no history refers to one that is not there yet.
    vault.write_files(host).await?;
    if vault.write_history(agent, &caught_up).await? {
        report.problems.push(Problem::TooLarge);
    } else {
        report.last_backup = Some(crate::utils::now());
    }
    // And those that were added meanwhile.
    report.problems.extend(vault.write_files(None).await?);
    if caught_up.unreadable > 0 {
        report.problems.push(Problem::Unreadable {
            count: caught_up.unreadable,
        });
    }
    report.written = vault.written;
    Ok(report)
}

/// A file without any bytes is complete without a stored copy.
fn is_empty_file(blob: &str) -> bool {
    blake3::Hash::from_hex(blob).is_ok_and(|hash| hash == blake3::hash(b""))
}

/// `files` by the hash of the whole. When two hold the same bytes and are not
/// cut alike, the whole and the chunks are listed apart, so that each finds its
/// own. So are the chunks of a file that does not say what the whole is.
fn by_hash(files: &[DriveFile]) -> FileChunks {
    let mut found = FileChunks::new();
    let mut apart = BTreeSet::new();
    for file in files {
        let chunks: BTreeSet<String> = file.chunks.iter().cloned().collect();
        let Some(whole) = &file.whole else {
            apart.extend(chunks);
            continue;
        };
        match found.get_mut(whole) {
            None => {
                found.insert(whole.clone(), chunks);
            }
            Some(known) if *known == chunks => {}
            Some(known) => {
                apart.append(known);
                apart.extend(chunks);
            }
        }
    }
    for chunk in apart {
        found.entry(chunk).or_default();
    }
    found
}

/// The files of which `has` does not know all bytes, and those that do not say
/// which bytes they have.
fn missing_files(files: &[DriveFile], has: impl Fn(&str) -> bool) -> Option<Problem> {
    let mut names: Vec<String> = files
        .iter()
        .filter(|file| !file.is_held(&has))
        .map(|file| file.name.clone())
        .collect();
    if names.is_empty() {
        return None;
    }
    names.sort();
    let count = names.len();
    names.truncate(NAMES_SHOWN);
    Some(Problem::FilesMissing { count, names })
}

/// Bring this device's copy of `drive` up to date with its server. Sends the
/// server nothing.
async fn take_from_host(store: &Db, drive: &str, host: &str, agent: &Agent) -> AtomicResult<()> {
    let host = host.trim_end_matches('/');
    let ws = match (host.strip_prefix("https://"), host.strip_prefix("http://")) {
        (Some(rest), _) => format!("wss://{rest}/ws"),
        (_, Some(rest)) => format!("ws://{rest}/ws"),
        _ => return Err(format!("Not a server: {host}").into()),
    };
    crate::client::ensure_public_url(&ws).await?;
    crate::sync::replicate::take_drive_from_host(store, drive, &ws, agent.clone()).await?;
    Ok(())
}

// ── Restore ─────────────────────────────────────────────────────────────────

/// What there is to restore in `chosen` for the signed-in agent.
pub fn contents(store: &Db, chosen: &Path) -> AtomicResult<FolderContents> {
    let mut out = FolderContents {
        folder: find(chosen),
        drives: Vec::new(),
        other_identity: 0,
        newer_version: 0,
    };
    let Some(root) = &out.folder else {
        return Ok(out);
    };
    let proof = vault_proof(&store.get_default_agent()?)?;
    for pseudonym in pseudonyms(root).map_err(|e| format!("{}: {e}", root.display()))? {
        let manifest = match OpenManifest::read(root, &pseudonym, &proof) {
            Found::Open(manifest) => manifest,
            Found::Newer => {
                out.newer_version += 1;
                continue;
            }
            Found::Closed => {
                out.other_identity += 1;
                continue;
            }
        };
        let DriveInfo { subject, name } = manifest.info.clone();
        let objects = Vault::open(store, root, manifest)?.list()?.keys();
        if objects.is_empty() {
            // Stopped before its first backup was there.
            continue;
        }
        let last_backup = objects
            .iter()
            .filter_map(|key| std::fs::metadata(root.join(key)).ok()?.modified().ok())
            .max()
            .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|at| at.as_millis() as i64);
        out.drives.push(Restorable {
            subject,
            name,
            last_backup,
        });
    }
    out.drives.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// Bring the drives in `chosen` back to this device: all that the signed-in
/// agent can open, or only those in `only`. What is here already is merged
/// with, never replaced. Changes nothing in the folder.
pub async fn restore(
    store: &Db,
    chosen: &Path,
    only: Option<&[String]>,
    on_progress: OnProgress<'_>,
) -> AtomicResult<Vec<Restored>> {
    let found = contents(store, chosen)?;
    let root = found
        .folder
        .ok_or_else(|| format!("There is no Atomic backup in {}.", chosen.display()))?;
    if found.drives.is_empty() && found.newer_version > 0 {
        return Err(
            "This backup was made by a newer version of Atomic. Update the app first.".into(),
        );
    }
    if found.drives.is_empty() && found.other_identity > 0 {
        return Err(
            "This backup was made with another secret. Sign in with that one first.".into(),
        );
    }
    // A disk that is read-only has no lock to take, and nobody writes to it.
    let _lock = match lock_folder(&root) {
        Ok(Some(lock)) => Some(lock),
        Ok(None) => return Err("The backup folder is in use. Try again in a moment.".into()),
        Err(_) => None,
    };

    let agent = store.get_default_agent()?;
    let proof = vault_proof(&agent)?;
    let mut wanted = Vec::new();
    for pseudonym in pseudonyms(&root).map_err(|e| format!("{}: {e}", root.display()))? {
        let Found::Open(manifest) = OpenManifest::read(&root, &pseudonym, &proof) else {
            continue;
        };
        if only.is_none_or(|only| only.iter().any(|d| same_drive(d, &manifest.info.subject))) {
            wanted.push(manifest);
        }
    }
    let total = wanted.len();
    let mut out = Vec::new();
    for (done, manifest) in wanted.into_iter().enumerate() {
        check_agent(store, &agent)?;
        let DriveInfo { subject, name } = manifest.info.clone();
        on_progress(&name, done, total);
        out.push(match restore_drive(store, &root, manifest).await {
            Ok(Some(restored)) => restored,
            Ok(None) => continue,
            Err(e) => Restored {
                subject,
                name,
                resources: 0,
                files: 0,
                problems: vec![Problem::Failed {
                    detail: e.to_string(),
                }],
            },
        });
    }
    Ok(out)
}

/// The drives on the list that merging the private drive dropped. The app makes
/// that drive with a list of its own when somebody signs in, and of two lists
/// that do not know each other Loro keeps one. `here` is the drive before the
/// merge.
fn drives_of_the_lost_list(here: &[u8], merged: &[u8]) -> AtomicResult<Vec<String>> {
    let here = AtomicLoroDoc::from_snapshot(here)?.doc().oplog_frontiers();
    let merged = AtomicLoroDoc::from_snapshot(merged)?;
    let kept = drive_list(&merged);
    let restored: loro::Frontiers = merged
        .doc()
        .oplog_frontiers()
        .iter()
        .filter(|head| !here.contains(head))
        .collect();
    let mut lost = Vec::new();
    for side in [here, restored] {
        // One side that knows the other has nothing to lose: what is not on its
        // list was taken off.
        if side.is_empty() || side == merged.doc().oplog_frontiers() {
            return Ok(Vec::new());
        }
        let side = drive_list(&merged.fork_at(&VersionID::from_frontiers(&side))?);
        if let Some((id, drives)) = side {
            if kept.as_ref().is_none_or(|(kept, _)| *kept != id) {
                lost.extend(drives);
            }
        }
    }
    Ok(lost)
}

/// The list of drives in a private drive, and which list it is.
fn drive_list(doc: &AtomicLoroDoc) -> Option<(loro::ContainerID, Vec<String>)> {
    use loro::ContainerTrait;
    let list = doc.doc().get_map("properties").get(urls::DRIVES)?;
    let list = list.into_container().ok()?.into_list().ok()?;
    let drives = list.to_vec().into_iter();
    Some((
        list.id(),
        drives
            .filter_map(|drive| Some(drive.into_string().ok()?.to_string()))
            .collect(),
    ))
}

/// `None` when the folder holds nothing of it yet.
async fn restore_drive(
    store: &Db,
    root: &Path,
    manifest: OpenManifest,
) -> AtomicResult<Option<Restored>> {
    let DriveInfo { subject, name } = manifest.info.clone();
    let mut vault = Vault::open(store, root, manifest)?;
    let listing = vault.list()?;
    if listing.objects.is_empty() {
        return Ok(None);
    }
    // A deletion made here wins over a backup that does not know of it, which
    // is right for a drive in use. For one that was deleted here, bringing it
    // back is the point: read as somebody who has no record of it.
    let deleted_here = !holds(store, &subject) && tombstones::is_tombstoned(store, &subject);
    let as_left = vault.is_as_left(&listing);
    if !as_left {
        distrust_vault(store, &vault.pseudonym)?;
    }
    let lane = match deleted_here {
        true => None,
        false => Some(begin_lane(store, &vault.pseudonym, &listing.lanes)?.lane),
    };
    let home = store.private_drive_subject()?;
    let is_home = same_drive(&home, &subject);
    let home_here = store
        .get_loro_snapshot(&home.as_str().into())
        .filter(|_| is_home);
    let summary = import_vault_objects_into(
        store,
        &vault.key,
        &vault.objects,
        &listing.keys(),
        lane.as_deref().map(|lane| (vault.pseudonym.as_str(), lane)),
        Some(&vault.drive),
    )
    .await?;
    store.flush()?;
    if !holds(store, &subject) {
        return Err("The drive itself is not in this backup.".into());
    }
    let mut problems = Vec::new();
    let unreadable = summary.objects_unreadable + summary.drive_unknown;
    if unreadable > 0 {
        problems.push(Problem::Unreadable { count: unreadable });
    }

    let files = drive_files(store, &vault.drive).await;
    if files
        .iter()
        .any(|file| file.blobs().any(|b| is_empty_file(b)))
    {
        store.put_blob(blake3::hash(b"").as_bytes(), b"").await?;
    }
    let mut missing = MissingFiles::among(store, by_hash(&files)).await?;
    let taken = vault
        .find_in_folder(&vault.stored_files()?, &mut missing)
        .await?;
    let mut here = HashSet::new();
    for blob in files.iter().flat_map(|file| file.blobs()) {
        let hash = blake3::Hash::from_hex(blob).map_err(|e| e.to_string())?;
        if store.has_blob(hash.as_bytes()).await? {
            here.insert(blob.as_str());
        }
    }
    problems.extend(missing_files(&files, |blob| here.contains(blob)));
    // Otherwise the next backup starts over, with everything this device has.
    if lane.is_some() && as_left {
        vault.known.seen = listing.objects;
    }
    vault.remember()?;

    if is_home {
        // With its list of drives, so more can be added to that.
        store.mark_private_drive_synced(&home)?;
        store.list_waiting_drives().await?;
        let merged = store.get_loro_snapshot(&home.as_str().into());
        if let (Some(here), Some(merged)) = (home_here, merged) {
            for drive in drives_of_the_lost_list(&here, &merged)? {
                store.list_drive_in_home(&drive).await?;
            }
        }
    } else {
        store.list_drive_in_home(&subject).await?;
    }
    store.flush()?;
    Ok(Some(Restored {
        subject,
        name,
        resources: summary.resources_restored,
        files: taken,
        problems,
    }))
}

#[cfg(test)]
#[path = "folder_backup_tests.rs"]
mod tests;
