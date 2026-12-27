//! Where sealed vault objects live — Phase 1 of
//! `atomic-saas/planning/CLOUD_VAULT_ARCHITECTURE.md`.
//!
//! Deliberately the narrowest interface that a backup and a restore need. The
//! hosted path puts presigned S3 URLs behind it and the control plane never
//! sees plaintext; the filesystem implementation here needs no infrastructure
//! at all, which is what lets the format's round-trip tests run as plain unit
//! tests and what makes an independent restore checkable — the point of
//! decision 8.

use crate::errors::AtomicResult;

/// Object storage for sealed vault objects, addressed by key.
///
/// Keys mirror the S3 layout in the architecture doc
/// (`vault/<pseudonym>/lanes/<device>/seg-000001.pack`), so a filesystem
/// vault and a bucket hold the same shape and a restore does not care which it
/// is reading.
pub trait VaultObjectStore: Sync {
    fn put(&self, key: &str, bytes: &[u8]) -> AtomicResult<()>;
    fn get(&self, key: &str) -> AtomicResult<Vec<u8>>;
    /// Keys under `prefix`, sorted. Sorted because lane segments must be
    /// replayed in order: `seg-000002` builds on `seg-000001`.
    fn list(&self, prefix: &str) -> AtomicResult<Vec<String>>;

    /// [`Self::put`], handing the bytes over. A store that keeps objects in
    /// memory takes them as they are rather than keeping a second copy.
    fn put_owned(&self, key: &str, bytes: Vec<u8>) -> AtomicResult<()> {
        self.put(key, &bytes)
    }

    /// Read an object its reader needs once: a part of an object in parts,
    /// which is only ever read through its head. A store built to be read
    /// once ([`MemoryVaultStore::read_once`]) hands it over and forgets it,
    /// so reassembling an object does not hold its parts and the whole at the
    /// same time. Every other store reads it as [`Self::get`] does.
    fn get_once(&self, key: &str) -> AtomicResult<Vec<u8>> {
        self.get(key)
    }
}

/// An in-memory vault. Useful in tests and in WASM, where there is no
/// filesystem to speak of.
#[derive(Default)]
pub struct MemoryVaultStore {
    objects: std::sync::Mutex<std::collections::BTreeMap<String, Vec<u8>>>,
    /// [`VaultObjectStore::get_once`] takes the object out.
    read_once: bool,
}

impl MemoryVaultStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// A staging store whose parts are read once: what a host builds from
    /// downloaded objects to import them, so a part leaves the store as it
    /// is added to its object ([`VaultObjectStore::get_once`]).
    pub fn read_once() -> Self {
        Self {
            read_once: true,
            ..Self::default()
        }
    }

    pub fn len(&self) -> usize {
        self.objects.lock().expect("vault store lock").len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Take an object out, so a host handing objects over one by one does
    /// not keep a second copy of each.
    pub fn remove(&self, key: &str) -> Option<Vec<u8>> {
        self.objects.lock().ok()?.remove(key)
    }
}

impl VaultObjectStore for MemoryVaultStore {
    fn put(&self, key: &str, bytes: &[u8]) -> AtomicResult<()> {
        self.objects
            .lock()
            .map_err(|_| "vault store lock poisoned")?
            .insert(key.to_string(), bytes.to_vec());
        Ok(())
    }

    fn put_owned(&self, key: &str, bytes: Vec<u8>) -> AtomicResult<()> {
        self.objects
            .lock()
            .map_err(|_| "vault store lock poisoned")?
            .insert(key.to_string(), bytes);
        Ok(())
    }

    fn get_once(&self, key: &str) -> AtomicResult<Vec<u8>> {
        if !self.read_once {
            return self.get(key);
        }
        self.objects
            .lock()
            .map_err(|_| "vault store lock poisoned")?
            .remove(key)
            .ok_or_else(|| format!("vault object not found: {key}").into())
    }

    fn get(&self, key: &str) -> AtomicResult<Vec<u8>> {
        self.objects
            .lock()
            .map_err(|_| "vault store lock poisoned")?
            .get(key)
            .cloned()
            .ok_or_else(|| format!("vault object not found: {key}").into())
    }

    fn list(&self, prefix: &str) -> AtomicResult<Vec<String>> {
        // BTreeMap iteration is already sorted, which is the ordering guarantee
        // the trait promises.
        Ok(self
            .objects
            .lock()
            .map_err(|_| "vault store lock poisoned")?
            .keys()
            .filter(|k| k.starts_with(prefix))
            .cloned()
            .collect())
    }
}

/// A vault in a directory. Object keys become relative paths, so the layout on
/// disk is readable and diffable — handy when debugging a restore, and it means
/// `find` is a valid vault inspection tool.
///
/// A write is all or nothing, also when the disk is pulled out halfway: an
/// object gets its name only once its bytes are on the disk. Names that start
/// with a dot are never objects: a write that was cut short leaves one, and
/// macOS puts its own (`._name`, `.DS_Store`) on disks of another format.
#[cfg(not(target_arch = "wasm32"))]
pub struct FilesystemVaultStore {
    root: std::path::PathBuf,
    must_exist: bool,
}

#[cfg(not(target_arch = "wasm32"))]
impl FilesystemVaultStore {
    pub fn new(root: impl Into<std::path::PathBuf>) -> Self {
        Self {
            root: root.into(),
            must_exist: false,
        }
    }

    /// Reject keys that would escape the vault root. These keys come from a
    /// pack index or a server listing, neither of which a restoring client
    /// should trust with the ability to write outside the directory it was
    /// pointed at.
    fn resolve(&self, key: &str) -> AtomicResult<std::path::PathBuf> {
        if key.is_empty() {
            return Err("vault object key must not be empty".into());
        }
        if key.starts_with('/') || key.contains("..") || key.contains('\\') {
            return Err(format!("refusing unsafe vault object key: {key}").into());
        }
        Ok(self.root.join(key))
    }
}

/// What a backup folder needs on top of storing objects.
#[cfg(feature = "ws")]
impl FilesystemVaultStore {
    /// Never makes `root` itself: where a disk was, that would fill the disk
    /// below it.
    pub(crate) fn existing(root: impl Into<std::path::PathBuf>) -> Self {
        Self {
            root: root.into(),
            must_exist: true,
        }
    }

    /// The size of an object and the start of its bytes. Every sealed object
    /// starts with a random nonce, so two objects with the same fingerprint are
    /// the same one.
    pub(crate) fn fingerprint(&self, key: &str) -> AtomicResult<String> {
        use std::io::Read;
        let read = || -> std::io::Result<String> {
            let file = std::fs::File::open(self.root.join(key))?;
            let size = file.metadata()?.len();
            let mut start = Vec::with_capacity(FINGERPRINT_BYTES);
            file.take(FINGERPRINT_BYTES as u64)
                .read_to_end(&mut start)?;
            Ok(format!("{size}:{}", hex::encode(start)))
        };
        self.resolve(key)?;
        read().map_err(|e| format!("failed to read vault object {key}: {e}").into())
    }

    /// The objects under `prefix` with their sizes, sorted.
    pub(crate) fn list_sizes(&self, prefix: &str) -> AtomicResult<Vec<(String, u64)>> {
        self.list(prefix)?
            .into_iter()
            .map(|key| {
                let size = std::fs::metadata(self.resolve(&key)?)
                    .map_err(|e| format!("failed to read vault object {key}: {e}"))?
                    .len();
                Ok((key, size))
            })
            .collect()
    }

    pub(crate) fn remove(&self, key: &str) -> AtomicResult<()> {
        std::fs::remove_file(self.resolve(key)?)
            .map_err(|e| format!("failed to remove vault object {key}: {e}").into())
    }

    /// Remove what writes that were cut short left behind. Only while nobody
    /// else writes here.
    pub(crate) fn remove_unfinished(&self) -> AtomicResult<()> {
        let mut unfinished = Vec::new();
        collect_files(&self.root, &self.root, &mut unfinished, &|name| {
            name.starts_with(UNFINISHED_PREFIX)
        })?;
        for path in unfinished {
            let _ = std::fs::remove_file(self.root.join(path));
        }
        Ok(())
    }
}

/// Header and nonce of a sealed object.
#[cfg(feature = "ws")]
const FINGERPRINT_BYTES: usize = 30;

#[cfg(not(target_arch = "wasm32"))]
const UNFINISHED_PREFIX: &str = ".unfinished-";

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn write_whole(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(std::io::ErrorKind::InvalidInput.into());
    };
    std::fs::create_dir_all(parent)?;
    let unfinished = parent.join(format!(
        "{UNFINISHED_PREFIX}{:08x}-{}",
        rand::random::<u32>(),
        name.to_string_lossy()
    ));
    let written = (|| {
        let mut file = std::fs::File::create(&unfinished)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&unfinished, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&unfinished);
        return written;
    }
    // The new name has to survive as well. Windows cannot open a directory and
    // some network disks cannot sync one, which is no reason to fail: without
    // it a power cut can only lose the newest object, not damage one.
    if let Ok(directory) = std::fs::File::open(parent) {
        let _ = directory.sync_all();
    }
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
impl VaultObjectStore for FilesystemVaultStore {
    fn put(&self, key: &str, bytes: &[u8]) -> AtomicResult<()> {
        if self.must_exist && !self.root.is_dir() {
            return Err(format!("the vault folder {} is gone", self.root.display()).into());
        }
        write_whole(&self.resolve(key)?, bytes)
            .map_err(|e| format!("failed to write vault object: {e}").into())
    }

    fn get(&self, key: &str) -> AtomicResult<Vec<u8>> {
        let path = self.resolve(key)?;
        std::fs::read(&path).map_err(|e| format!("vault object not found: {key} ({e})").into())
    }

    fn list(&self, prefix: &str) -> AtomicResult<Vec<String>> {
        let mut found = Vec::new();
        // Not the whole tree: a folder can hold many drives.
        let directory = match prefix.rsplit_once('/') {
            Some((directory, _)) => self.resolve(directory)?,
            None => self.root.clone(),
        };
        collect_files(&self.root, &directory, &mut found, &|name| {
            !name.starts_with('.')
        })?;
        found.retain(|k| k.starts_with(prefix));
        found.sort();
        Ok(found)
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn collect_files(
    root: &std::path::Path,
    dir: &std::path::Path,
    out: &mut Vec<String>,
    wanted: &dyn Fn(&str) -> bool,
) -> AtomicResult<()> {
    if !dir.exists() {
        return Ok(());
    }
    let entries =
        std::fs::read_dir(dir).map_err(|e| format!("failed to read vault directory: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("failed to read vault entry: {e}"))?;
        let path = entry.path();
        if path.is_dir() {
            collect_files(root, &path, out, wanted)?;
        } else if !wanted(&entry.file_name().to_string_lossy()) {
            continue;
        } else if let Ok(relative) = path.strip_prefix(root) {
            out.push(relative.to_string_lossy().replace('\\', "/"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exercise(store: &dyn VaultObjectStore) {
        store
            .put("vault/p/lanes/d/seg-000002.pack", b"two")
            .unwrap();
        store
            .put("vault/p/lanes/d/seg-000001.pack", b"one")
            .unwrap();
        store
            .put("vault/p/checkpoints/ckpt-1.loro", b"ckpt")
            .unwrap();

        assert_eq!(
            store.get("vault/p/lanes/d/seg-000001.pack").unwrap(),
            b"one"
        );

        // Sorted, so segments replay in the order they were written.
        let lane = store.list("vault/p/lanes/d/").unwrap();
        assert_eq!(
            lane,
            vec![
                "vault/p/lanes/d/seg-000001.pack".to_string(),
                "vault/p/lanes/d/seg-000002.pack".to_string()
            ]
        );

        assert_eq!(store.list("vault/p/").unwrap().len(), 3);
        assert!(store.list("vault/nothing/").unwrap().is_empty());
        assert!(store.get("vault/p/missing").is_err());
    }

    /// Same convention as `tests/cross_process_sync.rs` — this crate has no
    /// tempfile dependency and one test directory is not worth adding it.
    struct TempDir(std::path::PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "atomic-vault-{name}-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn memory_store_behaves() {
        exercise(&MemoryVaultStore::new());
    }

    #[test]
    fn filesystem_store_behaves() {
        let dir = TempDir::new("behaves");
        exercise(&FilesystemVaultStore::new(&dir.0));
    }

    #[test]
    fn filesystem_store_survives_a_reopen() {
        let dir = TempDir::new("reopen");
        FilesystemVaultStore::new(&dir.0)
            .put("vault/p/lanes/d/seg-000001.pack", b"durable")
            .unwrap();
        // A restore runs in a different process than the backup did.
        let reopened = FilesystemVaultStore::new(&dir.0);
        assert_eq!(
            reopened.get("vault/p/lanes/d/seg-000001.pack").unwrap(),
            b"durable"
        );
    }

    #[test]
    fn filesystem_store_does_not_list_what_is_not_an_object() {
        let dir = TempDir::new("dotfiles");
        let store = FilesystemVaultStore::new(&dir.0);
        store
            .put("vault/p/lanes/d/seg-000001.pack", b"one")
            .unwrap();
        let lane = dir.0.join("vault/p/lanes/d");
        for name in [
            ".unfinished-0a-seg-000002.pack",
            "._seg-000001.pack",
            ".DS_Store",
        ] {
            std::fs::write(lane.join(name), b"half").unwrap();
        }
        assert_eq!(
            store.list("vault/p/").unwrap(),
            ["vault/p/lanes/d/seg-000001.pack"]
        );

        #[cfg(feature = "ws")]
        {
            store.remove_unfinished().unwrap();
            assert!(!lane.join(".unfinished-0a-seg-000002.pack").exists());
            assert!(lane.join(".DS_Store").exists(), "not ours to remove");
        }
    }

    /// The object that was there stays whole when writing over it fails.
    #[test]
    fn filesystem_store_leaves_nothing_half_written() {
        let dir = TempDir::new("whole");
        let store = FilesystemVaultStore::new(&dir.0);
        // A directory in its place makes the rename fail, after the write.
        std::fs::create_dir_all(dir.0.join("vault/p/taken/inside")).unwrap();
        assert!(store.put("vault/p/taken", b"new").is_err());
        assert!(store.list("vault/p/").unwrap().is_empty());
        assert_eq!(
            std::fs::read_dir(dir.0.join("vault/p")).unwrap().count(),
            1,
            "the unfinished file is gone"
        );
    }

    #[test]
    fn filesystem_store_refuses_to_escape_its_root() {
        let dir = TempDir::new("escape");
        let store = FilesystemVaultStore::new(&dir.0);
        for key in ["../escape", "vault/../../escape", "/etc/passwd", ""] {
            assert!(store.put(key, b"x").is_err(), "should reject {key:?}");
            assert!(store.get(key).is_err(), "should reject {key:?}");
        }
    }
}
