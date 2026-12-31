//! Files as the web app stores them: the bytes are a content-addressed blob
//! (`atomic:blob:<blake3-hex>`) in the store, described by a `File` resource
//! (filename, filesize, mimetype, `internalId` = the hash, `blob`, and a
//! `downloadURL` at `<server>/download/files/<hash>`, a path when the
//! server is not known). The File is an ordinary child of its parent, so the data browser
//! shows and opens it; the server asks for the blob on the next sync.

use super::{create, LocalWritePusher};
use crate::{
    commit::CommitBuilder, errors::AtomicResult, runtime::AtomicNode, urls, Db, Storelike, Value,
};

/// The largest file [`upload_file`] takes and [`file_blob`] hands out.
pub const MAX_UPLOAD_BYTES: usize = 64 * 1024 * 1024;

/// Keep `bytes` as a blob and create a `File` for them under `parent`, as a
/// commit by this device's agent, queued in the outbox and handed to
/// `pusher`. `origin` is the server the File will be downloadable from, when
/// known. Returns the File's subject.
pub async fn upload_file(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    parent: &str,
    origin: Option<&str>,
    filename: &str,
    mimetype: &str,
    bytes: &[u8],
) -> AtomicResult<String> {
    let store = node.db();
    let agent = store.get_default_agent()?;
    let builder = file_builder(store, parent, origin, filename, mimetype, bytes).await?;
    create::create_and_push(node, pusher, &agent, builder).await
}

/// The first half of [`upload_file`]: keeps `bytes` as a blob and prepares the
/// `File` for them. The caller may add to it before creating it.
pub(super) async fn file_builder(
    store: &Db,
    parent: &str,
    origin: Option<&str>,
    filename: &str,
    mimetype: &str,
    bytes: &[u8],
) -> AtomicResult<CommitBuilder> {
    if parent.trim().is_empty() {
        return Err("No parent to keep the file under".into());
    }
    if bytes.is_empty() {
        return Err("The file is empty".into());
    }
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Err(format!(
            "The file is larger than {} MB",
            MAX_UPLOAD_BYTES / 1024 / 1024
        )
        .into());
    }
    let mimetype = match mimetype.trim().to_ascii_lowercase() {
        m if m.is_empty() => "application/octet-stream".to_string(),
        m => m,
    };
    let filename = match filename.trim() {
        "" => "file",
        f => f,
    };
    let hash = blake3::hash(bytes);
    let hex = hash.to_hex().to_string();
    store.put_blob(hash.as_bytes(), bytes).await?;

    let mut builder = create::child_builder(parent, urls::FILE);
    builder.set(urls::FILENAME.into(), Value::String(filename.into()));
    builder.set(urls::FILESIZE.into(), Value::Integer(bytes.len() as i64));
    builder.set(urls::MIMETYPE.into(), Value::String(mimetype));
    builder.set(urls::INTERNAL_ID.into(), Value::String(hex.clone()));
    builder.set(
        urls::BLOB.into(),
        Value::AtomicUrl(crate::identifiers::blob_subject(&hex).into()),
    );
    // `File` requires a `downloadURL`, and peers refuse a File without one.
    // Without a known server it is the path every server serves the blob
    // at, which the web app resolves against its own origin.
    let origin = origin
        .filter(|o| o.starts_with("http"))
        .map(|o| o.trim_end_matches('/'))
        .unwrap_or("");
    builder.set(
        urls::DOWNLOAD_URL.into(),
        Value::String(format!("{origin}/download/files/{hex}")),
    );
    Ok(builder)
}

/// The bytes of a File resource's blob when this store holds both the File
/// and its bytes, checked against the blob's hash. `None` when either is not
/// here (yet) or the file is larger than [`MAX_UPLOAD_BYTES`].
pub async fn file_blob(store: &Db, file: &str) -> AtomicResult<Option<Vec<u8>>> {
    let Ok(resource) = store.get_resource_shallow(&file.into()) else {
        return Ok(None);
    };
    stored_bytes(store, &resource, MAX_UPLOAD_BYTES).await
}

/// The bytes of the File `resource`, from one blob or from its chunks, when they
/// are all in this store, have the hash the File gives and are not more than
/// `max`. `None` otherwise, and for an empty file.
pub(crate) async fn stored_bytes(
    store: &Db,
    resource: &crate::Resource,
    max: usize,
) -> AtomicResult<Option<Vec<u8>>> {
    let Some(whole) = resource.blob_hash() else {
        return Ok(None);
    };
    let bytes = match store.get_blob(&whole).await? {
        Some(bytes) => bytes,
        None => {
            let mut bytes = Vec::new();
            for chunk in resource.chunk_hashes() {
                match store.get_blob(&chunk).await? {
                    Some(chunk) if bytes.len() + chunk.len() <= max => {
                        bytes.extend_from_slice(&chunk)
                    }
                    _ => return Ok(None),
                }
            }
            bytes
        }
    };
    let right =
        !bytes.is_empty() && bytes.len() <= max && blake3::hash(&bytes).as_bytes() == &whole;
    Ok(right.then_some(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{test_support::Device, NoPush};

    /// The desktop app's virtual drive stores a large file like this.
    #[tokio::test]
    async fn a_file_in_chunks_is_read_when_all_of_it_is_here() {
        let d = Device::new().await;
        let parts: [&[u8]; 2] = [b"the first half, ", b"and the second"];
        let whole = parts.concat();
        let blob =
            |bytes: &[u8]| crate::identifiers::blob_subject(blake3::hash(bytes).to_hex().as_str());
        let refs = parts.map(|part| blob(part).into()).to_vec();
        let props = vec![
            (urls::BLOB, Value::AtomicUrl(blob(&whole).into())),
            (urls::CHUNKS, Value::ResourceArray(refs)),
        ];
        let file = d
            .store
            .create_resource(urls::FILE, &d.drive, "large", Some(props))
            .await
            .unwrap();

        for part in parts {
            assert_eq!(file_blob(&d.store, &file).await.unwrap(), None);
            let hash = blake3::hash(part);
            d.store.put_blob(hash.as_bytes(), part).await.unwrap();
        }
        assert_eq!(file_blob(&d.store, &file).await.unwrap(), Some(whole));
        let resource = d.store.get_resource(&file.as_str().into()).await.unwrap();
        let too_large = stored_bytes(&d.store, &resource, 20).await.unwrap();
        assert_eq!(too_large, None);
    }

    #[tokio::test]
    async fn an_uploaded_file_is_a_child_with_its_blob() {
        let d = Device::new().await;
        let bytes = b"%PDF-1.4 report".to_vec();
        let file = upload_file(
            &d.node,
            &NoPush,
            &d.drive,
            Some("https://example.org/"),
            "voorstel.pdf",
            "application/pdf",
            &bytes,
        )
        .await
        .unwrap();
        let r = d.store.get_resource(&file.as_str().into()).await.unwrap();
        let hex = blake3::hash(&bytes).to_hex().to_string();
        assert_eq!(r.get(urls::PARENT).unwrap().to_string(), d.drive);
        assert_eq!(r.get(urls::FILENAME).unwrap().to_string(), "voorstel.pdf");
        assert_eq!(
            r.get(urls::MIMETYPE).unwrap().to_string(),
            "application/pdf"
        );
        assert_eq!(r.get(urls::INTERNAL_ID).unwrap().to_string(), hex);
        assert_eq!(
            r.get(urls::DOWNLOAD_URL).unwrap().to_string(),
            format!("https://example.org/download/files/{hex}")
        );
        assert_eq!(file_blob(&d.store, &file).await.unwrap(), Some(bytes));
        assert!(upload_file(&d.node, &NoPush, &d.drive, None, "x", "", b"")
            .await
            .is_err());
    }

    /// Without a server, a File still has every property its class requires,
    /// or other devices refuse the commit (and the bytes never arrive).
    #[tokio::test]
    async fn a_file_uploaded_without_a_server_is_complete() {
        let d = Device::new().await;
        let bytes = b"%PDF-1.4 zonder server".to_vec();
        let file = upload_file(
            &d.node,
            &NoPush,
            &d.drive,
            None,
            "a.pdf",
            "application/pdf",
            &bytes,
        )
        .await
        .unwrap();
        let r = d.store.get_resource(&file.as_str().into()).await.unwrap();
        let hex = blake3::hash(&bytes).to_hex().to_string();
        assert_eq!(
            r.get(urls::DOWNLOAD_URL).unwrap().to_string(),
            format!("/download/files/{hex}")
        );
        r.check_required_props(&d.store).await.unwrap();
    }
}
