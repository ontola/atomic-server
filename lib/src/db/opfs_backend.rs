//! OPFS StorageBackend for redb.
//! Uses the Origin Private File System (FileSystemSyncAccessHandle) for
//! persistent storage in Web Workers.
//!
//! The FileSystemSyncAccessHandle API is synchronous, which is exactly what
//! redb's StorageBackend trait requires. It's only available in Web Workers.

use std::io;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

/// A redb StorageBackend that persists to OPFS (Origin Private File System).
/// Must be created in a Web Worker — `FileSystemSyncAccessHandle` is not
/// available on the main thread.
pub struct OpfsBackend {
    handle: web_sys::FileSystemSyncAccessHandle,
    /// The file's size. This backend holds the file's only access handle, so
    /// the size changes only through `write` and `set_len` here. Asking the
    /// browser (`getSize`) on every check cost as much time as the writes
    /// themselves when a large drive was first synced.
    size: std::cell::Cell<u64>,
}

impl std::fmt::Debug for OpfsBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpfsBackend").finish()
    }
}

// Safety: WASM is single-threaded. These impls satisfy redb's trait bounds.
unsafe impl Send for OpfsBackend {}
unsafe impl Sync for OpfsBackend {}

impl Drop for OpfsBackend {
    /// A `FileSystemSyncAccessHandle` holds an exclusive lock on the file until
    /// it is closed — an unclosed handle survives until GC, and while it lives
    /// `removeEntry` fails with `NoModificationAllowedError` and a re-open
    /// fails to acquire the handle. Every open that does NOT end in a live
    /// redb `Database` (a bad header, the wrong encryption key, a redb open
    /// error) would otherwise leak the lock, which is exactly the state the
    /// wrong-key self-heal needs to delete the file from. `close()` is
    /// idempotent, so the explicit `StorageBackend::close` calls stay valid.
    fn drop(&mut self) {
        self.handle.close();
    }
}

/// Whether an OPFS failure means the browser is refusing storage to this
/// origin outright, rather than something being wrong with our file.
///
/// `navigator.storage.getDirectory()` throws `SecurityError` (or
/// `NotAllowedError`) when the origin has no access to storage at all —
/// Safari private browsing, "Prevent cross-site tracking" on an embedded or
/// partitioned origin, or site data blocked by the user. It is a property of
/// the browsing session, not of the data: retrying cannot help, and there is
/// nothing to repair or delete.
///
/// `UnknownError` is included for a different reason: it is what Safari
/// reports when another sync access handle for the file is still open, and
/// [OpfsBackend::open] only surfaces it after backing off for several seconds.
/// Its message — "an unknown transient reason (e.g. out of memory)" — is
/// misleading enough that showing it to a user is worse than useless. By the
/// time it reaches here the practical outcome is identical to blocked storage:
/// no local cache this session, the app runs against the server, and a reload
/// usually clears it.
///
/// Callers use this to degrade to server-only mode with one plain sentence,
/// instead of surfacing a wasm stack trace on every page load for a condition
/// the user may well have chosen deliberately.
///
/// `NoModificationAllowedError` is Firefox's report of that same conflict, and
/// is treated the same way for the same reason.
///
/// WebKit can also report that conflict as `InvalidStateError`, for example
/// when a page it froze in its back/forward cache still has the file open.
/// That name covers many other faults (using a closed handle, say), and
/// `error` is a whole message, so the name alone does not count here: only the
/// text that [`OpfsBackend::open`] puts in front of it does.
pub fn is_storage_blocked_error(error: &str) -> bool {
    error.contains("SecurityError")
        || error.contains("NotAllowedError")
        || error.contains("UnknownError")
        || error.contains("NoModificationAllowedError")
        || error.contains(FILE_IN_USE)
}

/// Starts the error of [`OpfsBackend::open`] when WebKit kept refusing the
/// access handle with `InvalidStateError`.
const FILE_IN_USE: &str = "the database file is still open elsewhere";

/// The text [`is_storage_blocked_error`] recognises, when the last refusal of
/// an access handle was WebKit's report of a file that is open elsewhere.
/// `error` is kept in it, as the page words its message by it.
pub fn file_in_use_message(name: &str, error: &str) -> Option<String> {
    (name == "InvalidStateError").then(|| format!("{FILE_IN_USE}: {error}"))
}

/// The OPFS root directory of this origin.
async fn opfs_root() -> Result<web_sys::FileSystemDirectoryHandle, JsValue> {
    let global: web_sys::WorkerGlobalScope = js_sys::global().unchecked_into();
    // Engines without OPFS (WebKitGTK, Ladybird) have no `navigator.storage`,
    // or no `getDirectory` on it. Calling through the binding would throw a
    // TypeError ("undefined is not an object (evaluating 'arg0.getDirectory')")
    // from the wasm-bindgen glue; return an error the caller can classify as
    // blocked storage instead.
    let storage = js_sys::Reflect::get(&global.navigator(), &JsValue::from_str("storage"))
        .ok()
        .filter(|s| !s.is_undefined() && !s.is_null());
    let has_get_directory = storage.as_ref().is_some_and(|s| {
        js_sys::Reflect::get(s, &JsValue::from_str("getDirectory")).is_ok_and(|f| f.is_function())
    });
    if !has_get_directory {
        return Err(JsValue::from_str(
            "NotAllowedError: this browser has no OPFS (navigator.storage.getDirectory is missing)",
        ));
    }
    let storage = global.navigator().storage();
    Ok(JsFuture::from(storage.get_directory())
        .await?
        .unchecked_into())
}

/// Whether a file exists in the OPFS root. Errors other than NotFound
/// propagate.
pub async fn file_exists(filename: &str) -> Result<bool, JsValue> {
    let root = opfs_root().await?;
    match JsFuture::from(root.get_file_handle(filename)).await {
        Ok(_) => Ok(true),
        Err(e) => {
            if e.clone()
                .dyn_into::<web_sys::DomException>()
                .is_ok_and(|ex| ex.name() == "NotFoundError")
            {
                Ok(false)
            } else {
                Err(e)
            }
        }
    }
}

/// Delete a file from the OPFS root.
pub async fn remove_file(filename: &str) -> Result<(), JsValue> {
    let root = opfs_root().await?;
    JsFuture::from(root.remove_entry(filename)).await?;
    Ok(())
}

/// One-time migration of the pre-split single database file into a per-agent
/// database. Copies `legacy` into `target` (encrypting when `key` is given),
/// then deletes `legacy`. Returns whether a migration happened.
///
/// No-ops when `legacy` is missing or `target` already exists — the copy must
/// never clobber an existing per-agent database. Both files' sync-access
/// handles are closed before returning so the caller can open `target`
/// normally afterwards (OPFS handles are exclusive per file).
pub async fn migrate_legacy_db(
    legacy: &str,
    target: &str,
    key: Option<&[u8; 32]>,
) -> Result<bool, String> {
    let err = |m: &str, e: JsValue| format!("{m}: {e:?}");

    if !file_exists(legacy)
        .await
        .map_err(|e| err("check legacy", e))?
    {
        return Ok(false);
    }
    if file_exists(target)
        .await
        .map_err(|e| err("check target", e))?
    {
        return Ok(false);
    }

    let src = OpfsBackend::open(legacy)
        .await
        .map_err(|e| err("open legacy", e))?;
    let len = redb::StorageBackend::len(&src).map_err(|e| e.to_string())?;
    if len == 0 {
        redb::StorageBackend::close(&src).map_err(|e| e.to_string())?;
        remove_file(legacy)
            .await
            .map_err(|e| err("remove legacy", e))?;
        return Ok(false);
    }

    let dst_raw = OpfsBackend::open(target)
        .await
        .map_err(|e| err("open target", e))?;
    let copy_result = match key {
        Some(key) => {
            let dst = super::encrypted_backend::EncryptedBackend::new(dst_raw, key)
                .map_err(|e| e.to_string())?;
            copy_backend(&src, &dst, len).and_then(|_| {
                redb::StorageBackend::sync_data(&dst)?;
                redb::StorageBackend::close(&dst)
            })
        }
        None => copy_backend(&src, &dst_raw, len).and_then(|_| {
            redb::StorageBackend::sync_data(&dst_raw)?;
            redb::StorageBackend::close(&dst_raw)
        }),
    };
    let _ = redb::StorageBackend::close(&src);
    copy_result.map_err(|e| format!("copy legacy db: {e}"))?;

    remove_file(legacy)
        .await
        .map_err(|e| err("remove legacy", e))?;
    Ok(true)
}

/// Copy `len` bytes between two storage backends in chunks.
fn copy_backend(
    src: &impl redb::StorageBackend,
    dst: &impl redb::StorageBackend,
    len: u64,
) -> std::io::Result<()> {
    const CHUNK: usize = 1 << 20;
    let mut buf = vec![0u8; CHUNK];
    let mut offset = 0u64;
    while offset < len {
        let n = CHUNK.min((len - offset) as usize);
        src.read(offset, &mut buf[..n])?;
        dst.write(offset, &buf[..n])?;
        offset += n as u64;
    }
    Ok(())
}

impl OpfsBackend {
    /// Open (or create) a file in OPFS and return a synchronous access handle.
    /// This is async because getting the directory/file handle requires promises,
    /// but once created, all subsequent I/O is synchronous.
    pub async fn open(filename: &str) -> Result<Self, JsValue> {
        let root_dir = opfs_root().await?;

        let opts = web_sys::FileSystemGetFileOptions::new();
        opts.set_create(true);
        let file_handle: web_sys::FileSystemFileHandle =
            JsFuture::from(root_dir.get_file_handle_with_options(filename, &opts))
                .await?
                .unchecked_into();

        // Only one sync access handle may exist for a file at a time, and the
        // previous holder's is released when its worker is torn down — not
        // when we take the Web Lock. Stealing the lock (`client-db.ts`) makes
        // us the leader; it does not close anyone's handle. So a reload races
        // the old worker's teardown and we have to wait it out.
        //
        // Chromium usually frees it within a few hundred ms. Safari routinely
        // takes longer, and reports the conflict as a bare `UnknownError`
        // whose message claims "an unknown transient reason (e.g. out of
        // memory)" — misleading, but "transient" is the accurate part.
        //
        // The old budget was 4 waits of 200ms: comfortable for Chromium, and
        // consistently short for Safari, where every load then fell back to
        // server-only with a stack trace in the console. Back off instead, up
        // to a few seconds. Nothing is blocked while we wait — the app is
        // already usable without the cache, and this runs in the worker.
        const BACKOFF_MS: [i32; 6] = [100, 200, 400, 800, 1_500, 2_000];

        let mut last_err = JsValue::NULL;

        for attempt in 0..=BACKOFF_MS.len() {
            match JsFuture::from(file_handle.create_sync_access_handle()).await {
                Ok(handle) => {
                    let handle: web_sys::FileSystemSyncAccessHandle = handle.unchecked_into();
                    let size = handle.get_size()? as u64;

                    return Ok(OpfsBackend {
                        handle,
                        size: std::cell::Cell::new(size),
                    });
                }
                Err(e) => {
                    last_err = e;

                    let Some(delay) = BACKOFF_MS.get(attempt) else {
                        break;
                    };

                    let promise = js_sys::Promise::new(&mut |resolve, _| {
                        let global: web_sys::WorkerGlobalScope = js_sys::global().unchecked_into();
                        global
                            .set_timeout_with_callback_and_timeout_and_arguments_0(&resolve, *delay)
                            .unwrap();
                    });
                    JsFuture::from(promise).await.unwrap();
                }
            }
        }

        let in_use = last_err
            .dyn_ref::<web_sys::DomException>()
            .and_then(|e| file_in_use_message(&e.name(), &format!("{last_err:?}")));

        Err(in_use.map_or(last_err, |message| JsValue::from_str(&message)))
    }
}

fn js_err(msg: &str, e: JsValue) -> io::Error {
    io::Error::other(format!("{}: {:?}", msg, e))
}

impl redb::StorageBackend for OpfsBackend {
    fn len(&self) -> io::Result<u64> {
        Ok(self.size.get())
    }

    fn read(&self, offset: u64, out: &mut [u8]) -> io::Result<()> {
        let opts = web_sys::FileSystemReadWriteOptions::new();
        opts.set_at(offset as f64);

        let bytes_read = self
            .handle
            .read_with_u8_array_and_options(out, &opts)
            .map_err(|e| js_err("OPFS read", e))?;

        if (bytes_read as usize) < out.len() {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                format!(
                    "OPFS read: requested {} bytes at offset {}, got {}",
                    out.len(),
                    offset,
                    bytes_read
                ),
            ));
        }

        Ok(())
    }

    fn write(&self, offset: u64, data: &[u8]) -> io::Result<()> {
        let opts = web_sys::FileSystemReadWriteOptions::new();
        opts.set_at(offset as f64);

        self.handle
            .write_with_u8_array_and_options(data, &opts)
            .map_err(|e| js_err("OPFS write", e))?;
        self.size
            .set(self.size.get().max(offset + data.len() as u64));

        Ok(())
    }

    fn set_len(&self, len: u64) -> io::Result<()> {
        self.handle
            .truncate_with_u32(len as u32)
            .map_err(|e| js_err("OPFS truncate", e))?;
        self.size.set(len);

        Ok(())
    }

    fn sync_data(&self) -> io::Result<()> {
        self.handle.flush().map_err(|e| js_err("OPFS flush", e))
    }

    fn close(&self) -> io::Result<()> {
        self.handle.close();
        Ok(())
    }
}
