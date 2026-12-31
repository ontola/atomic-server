//! Which blobs the stored resources name, and what those blobs weigh.
use super::{blob_gc::BlobHash, Db};
use crate::{
    errors::AtomicResult, resources::PropVals, storelike::Query, urls, values::SubResource,
    Resource, Storelike, Value,
};
use futures::StreamExt;
use std::collections::{HashMap, HashSet};

/// What a resource names a blob with: all of its bytes, and the parts they are
/// cut into.
const BLOB_PROPERTIES: [&str; 2] = [urls::BLOB, urls::CHUNKS];

/// Object storage answers one request per size.
const LOOKUPS_AT_ONCE: usize = 16;

/// Sizes per generation of [`BlobSizes`], which keeps two: about 15 MB at most.
const GENERATION: usize = 100_000;

/// Every distinct blob that `propvals` names. Each entry counts by itself, also
/// next to one that is no blob reference. Takes everything
/// [`Db::resources_naming_blob`] can find, which goes by
/// [`Value::to_reference_index_strings`].
pub(crate) fn named_blobs(propvals: &PropVals) -> HashSet<BlobHash> {
    let mut found = HashSet::new();
    let mut add = |reference: &str| found.extend(blob_hash(reference));
    for property in BLOB_PROPERTIES {
        match propvals.get(property) {
            // The same strings, without copying each of thousands of chunks.
            Some(Value::ResourceArray(entries)) => {
                for entry in entries {
                    if let SubResource::Subject(subject) = entry {
                        add(subject.as_str());
                    }
                }
            }
            Some(Value::NestedResource(SubResource::Subject(subject))) => add(subject.as_str()),
            Some(other) => {
                let references = other.to_reference_index_strings().unwrap_or_default();
                references.iter().for_each(|reference| add(reference));
            }
            None => {}
        }
    }
    found
}

fn blob_hash(reference: &str) -> Option<BlobHash> {
    let hex = crate::identifiers::blob_hash_hex(reference)?;
    hex::decode(hex).ok()?.try_into().ok()
}

/// Sizes of blobs that were looked up. A blob never changes, so its size stays
/// right for as long as it is here. Only sizes are kept, never that a blob is
/// not here. When a generation is full, the one before it goes.
#[derive(Default)]
pub(crate) struct BlobSizes {
    new: HashMap<BlobHash, u64>,
    old: HashMap<BlobHash, u64>,
    /// Goes up when a blob is deleted, so a lookup from before that is not
    /// remembered after it.
    deletions: u64,
}

impl BlobSizes {
    fn get(&mut self, hash: &BlobHash) -> Option<u64> {
        if let Some(size) = self.new.get(hash) {
            return Some(*size);
        }
        let size = *self.old.get(hash)?;
        self.insert(*hash, size);
        Some(size)
    }

    fn insert(&mut self, hash: BlobHash, size: u64) {
        if self.new.len() >= GENERATION {
            self.old = std::mem::take(&mut self.new);
        }
        self.new.insert(hash, size);
    }

    fn forget(&mut self, key: &[u8]) {
        self.deletions += 1;
        self.new.remove(key);
        self.old.remove(key);
    }
}

impl Db {
    fn blob_sizes<T>(&self, f: impl FnOnce(&mut BlobSizes) -> T) -> T {
        f(&mut self
            .blob_sizes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()))
    }

    /// The stored resources that name this blob, as a whole or as a chunk.
    pub async fn resources_naming_blob(&self, hash_hex: &str) -> AtomicResult<Vec<Resource>> {
        // Stored values are canonical (`atomic:blob:`): writes canonicalize
        // them and opening a store rewrites older `did:ad:blob:` values.
        let blob = crate::identifiers::blob_subject(hash_hex);
        let mut resources = Vec::new();
        // An array is indexed per value, so one chunk finds its Files.
        for property in BLOB_PROPERTIES {
            let mut q = Query::new();
            q.property = Some(property.to_string());
            q.value = Some(Value::AtomicUrl(blob.as_str().into()));
            resources.extend(self.query(&q).await?.resources);
        }
        Ok(resources)
    }

    /// Delete a blob from the backend in use. Goes through here and not through
    /// the backend, so its size is forgotten too.
    pub(crate) async fn delete_blob(&self, key: &[u8]) -> AtomicResult<()> {
        let deleted = self.blob_store().delete(key).await;
        self.blob_sizes(|sizes| sizes.forget(key));
        deleted
    }

    /// The sizes of those of `hashes` that are here, for storage figures. One
    /// whose size cannot be read (object storage answering 403 to one HEAD)
    /// counts as unknown instead of failing the whole report; that is logged,
    /// so it is still seen.
    pub(super) async fn sizes_of_blobs(
        &self,
        hashes: impl IntoIterator<Item = BlobHash>,
    ) -> HashMap<BlobHash, u64> {
        let (mut found, unknown, deletions) = self.blob_sizes(|sizes| {
            let (mut found, mut unknown) = (HashMap::new(), Vec::new());
            for hash in hashes {
                match sizes.get(&hash) {
                    Some(size) => {
                        found.insert(hash, size);
                    }
                    None => unknown.push(hash),
                }
            }
            (found, unknown, sizes.deletions)
        });

        let backend = self.blob_store();
        let mut lookups = futures::stream::iter(unknown)
            .map(|hash| {
                let backend = backend.clone();
                async move { (hash, backend.size(&hash).await) }
            })
            .buffer_unordered(LOOKUPS_AT_ONCE);
        let (mut looked_up, mut failed, mut why) = (0u64, 0u64, None);
        while let Some((hash, size)) = lookups.next().await {
            match size {
                Ok(Some(size)) => {
                    found.insert(hash, size);
                    self.blob_sizes(|sizes| {
                        if sizes.deletions == deletions {
                            sizes.insert(hash, size);
                        }
                    });
                }
                Ok(None) => {}
                Err(e) => {
                    failed += 1;
                    why.get_or_insert((hash, e));
                }
            }
            // Local lookups never wait, and there can be many.
            looked_up += 1;
            if looked_up % 1024 == 0 {
                tokio::task::yield_now().await;
            }
        }
        if let Some((hash, e)) = why {
            tracing::error!(
                blob = %hex::encode(hash),
                "Could not read the size of {failed} blobs, not counting them. The first: {e}"
            );
        }
        found
    }
}

#[cfg(test)]
#[path = "blob_refs_tests.rs"]
mod tests;
