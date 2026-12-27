//! Cloud Vault file bytes for the embedded node. As with Vault history, only
//! sealed bytes cross the WebView boundary on their way to object storage.
use crate::{vault_ipc, EmbeddedNode};
use atomic_lib::vault::sync::{
  blob_chunks, blob_id_hex, drive_file_chunks, drive_file_hashes, read_verified_blob,
  restore_blob_group, seal_blob_chunk, BlobGroupOutcome, FileChunks, BLOB_SEAL_OVERHEAD,
};
use atomic_lib::{Db, Storelike, Subject};
use base64::Engine as _;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use vault_ipc::STANDARD;

struct OpenBlob {
  hash: String,
  bytes: Arc<[u8]>,
}

#[derive(Default)]
pub(crate) struct BlobCache(Mutex<Option<OpenBlob>>);

impl BlobCache {
  fn clear(&self) {
    *self.0.lock().unwrap() = None;
  }

  async fn load(&self, store: &Db, hash: &str) -> Result<Option<Arc<[u8]>>, String> {
    let hash = hash.to_ascii_lowercase();
    if let Some(blob) = self.0.lock().unwrap().as_ref() {
      if blob.hash == hash {
        return Ok(Some(blob.bytes.clone()));
      }
    }

    // A cache miss reads the verified file from the store. The JS side runs
    // one file backup per database at a time (`fileBackupQueues`), so another
    // file evicting this one mid-seal should not happen; if it does, this read
    // is the second line of defence and returns the requested bytes, never
    // the other file's.
    let bytes = read_verified_blob(store, &hash)
      .await
      .map_err(|error| error.to_string())?
      .map(Arc::<[u8]>::from);
    *self.0.lock().unwrap() = bytes.as_ref().map(|bytes| OpenBlob {
      hash,
      bytes: bytes.clone(),
    });
    Ok(bytes)
  }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChunkInfo {
  index: u32,
  offset: u64,
  length: u64,
  sealed_length: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BlobPlan {
  status: &'static str,
  size: u64,
  blob_id: String,
  chunks: Vec<ChunkInfo>,
}

#[derive(serde::Serialize)]
pub(crate) struct BlobRestoreResult {
  status: &'static str,
  hash: Option<String>,
}

#[tauri::command]
pub(crate) async fn vault_file_hashes(
  drive_subject: String,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
) -> Result<Vec<String>, String> {
  let store = vault_ipc::store_of(&node)?;
  let subject = Subject::from_raw(&drive_subject, store.get_base_domain().as_deref());

  Ok(drive_file_hashes(&store, &subject).await)
}

/// The files among `vault_file_hashes` that are stored in chunks, with the
/// hashes of those. The vault holds each chunk as a file of its own.
#[tauri::command]
pub(crate) async fn vault_file_chunks(
  drive_subject: String,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
) -> Result<FileChunks, String> {
  let store = vault_ipc::store_of(&node)?;
  let subject = Subject::from_raw(&drive_subject, store.get_base_domain().as_deref());
  let mut files = drive_file_chunks(&store, &subject).await;
  files.retain(|_, chunks| !chunks.is_empty());

  Ok(files)
}

#[tauri::command]
pub(crate) async fn vault_blob_present(
  hash: String,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
) -> Result<bool, String> {
  let store = vault_ipc::store_of(&node)?;
  let hash = blake3::Hash::from_hex(&hash).map_err(|error| error.to_string())?;

  store
    .has_blob(hash.as_bytes())
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn vault_blob_open(
  hash: String,
  key: String,
  key_epoch: u32,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
  cache: tauri::State<'_, BlobCache>,
) -> Result<BlobPlan, String> {
  let store = vault_ipc::store_of(&node)?;
  let key = vault_ipc::decode_key(&key, key_epoch)?;
  let Some(bytes) = cache.load(&store, &hash).await? else {
    return Ok(BlobPlan {
      status: "missing",
      size: 0,
      blob_id: String::new(),
      chunks: vec![],
    });
  };
  let size = bytes.len() as u64;
  let Some(chunks) = blob_chunks(size) else {
    cache.clear();
    return Ok(BlobPlan {
      status: "tooLarge",
      size,
      blob_id: String::new(),
      chunks: vec![],
    });
  };

  Ok(BlobPlan {
    status: "ready",
    size,
    blob_id: blob_id_hex(&key, &bytes),
    chunks: chunks
      .into_iter()
      .map(|chunk| ChunkInfo {
        index: chunk.index,
        offset: chunk.offset,
        length: chunk.length,
        sealed_length: chunk.length + BLOB_SEAL_OVERHEAD as u64,
      })
      .collect(),
  })
}

#[tauri::command]
pub(crate) async fn vault_blob_chunk(
  hash: String,
  key: String,
  key_epoch: u32,
  index: u32,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
  cache: tauri::State<'_, BlobCache>,
) -> Result<String, String> {
  let store = vault_ipc::store_of(&node)?;
  let key = vault_ipc::decode_key(&key, key_epoch)?;
  let bytes = cache
    .load(&store, &hash)
    .await?
    .ok_or("The Vault file is no longer available")?;
  let chunk = blob_chunks(bytes.len() as u64)
    .and_then(|chunks| chunks.get(index as usize).copied())
    .ok_or("This file has no such chunk")?;
  let start = chunk.offset as usize;

  vault_ipc::on_worker_thread(move || {
    seal_blob_chunk(&key, &bytes[start..start + chunk.length as usize])
      .map(|sealed| STANDARD.encode(sealed))
      .map_err(|error| error.to_string())
  })
  .await
}

#[tauri::command]
pub(crate) fn vault_blob_close(cache: tauri::State<'_, BlobCache>) {
  cache.clear();
}

#[tauri::command]
pub(crate) async fn vault_blob_restore(
  key: String,
  key_epoch: u32,
  blob_id: String,
  chunks: Vec<String>,
  wanted: Vec<String>,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
) -> Result<BlobRestoreResult, String> {
  let store = vault_ipc::store_of(&node)?;
  let key = vault_ipc::decode_key(&key, key_epoch)?;

  vault_ipc::on_worker_thread(move || {
    let chunks = chunks
      .iter()
      .map(|chunk| STANDARD.decode(chunk))
      .collect::<Result<Vec<_>, _>>()
      .map_err(|error| error.to_string())?;
    let refs: Vec<_> = chunks.iter().map(Vec::as_slice).collect();
    let wanted: HashSet<_> = wanted
      .into_iter()
      .map(|hash| hash.to_ascii_lowercase())
      .collect();
    let outcome = vault_ipc::block_on(restore_blob_group(&store, &key, &blob_id, &refs, &wanted))?
      .map_err(|error| error.to_string())?;
    let (status, hash) = match outcome {
      BlobGroupOutcome::Restored(hash) => ("restored", Some(hash)),
      BlobGroupOutcome::Unreferenced(hash) => ("unreferenced", Some(hash)),
      BlobGroupOutcome::Unreadable => ("unreadable", None),
    };
    Ok(BlobRestoreResult { status, hash })
  })
  .await
}

#[cfg(test)]
mod tests {
  use super::*;

  #[actix_rt::test]
  async fn reloads_verified_bytes_after_another_file_evicts_the_cache() {
    let source = Db::init_temp("native_vault_files").await.unwrap();
    let cache = BlobCache::default();
    for bytes in [b"first".as_slice(), b"second"] {
      let hash = blake3::hash(bytes);
      source.put_blob(hash.as_bytes(), bytes).await.unwrap();
      assert_eq!(
        cache
          .load(&source, &hash.to_hex().to_string())
          .await
          .unwrap()
          .unwrap()
          .as_ref(),
        bytes
      );
    }
    let hash = blake3::hash(b"first").to_hex().to_string();
    assert_eq!(
      cache.load(&source, &hash).await.unwrap().unwrap().as_ref(),
      b"first"
    );
  }
}
