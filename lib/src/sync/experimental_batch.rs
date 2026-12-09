//! Local experiment: signed full-state attestations, not commit history or a wire protocol.
use super::{
    engine::{self, SyncPushRejected},
    protocol::DecodedSyncPush,
};
use crate::{
    agents::{Agent, ForAgent},
    db::{
        trees::{Method, Operation, Tree},
        Db,
    },
    errors::AtomicResult,
    loro::AtomicLoroDoc,
    Storelike,
};
use std::collections::HashSet;

const DOMAIN: &[u8] = b"atomic-experimental-signed-batch\0\x01";
const PROOF: &[u8] = b"experimental-signed-batch/proof/";
const REF: &[u8] = b"experimental-signed-batch/ref/";
const MAX_BYTES: usize = 128 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct BatchEntry {
    pub subject: String,
    pub loro_bytes: Vec<u8>,
}
#[derive(Clone, Debug)]
pub struct SignedBatch {
    pub drive: String,
    pub signer: String,
    pub created_at: u64,
    pub entries: Vec<BatchEntry>,
    pub signature: String,
}

fn field(out: &mut Vec<u8>, bytes: &[u8]) -> AtomicResult<()> {
    let n = u32::try_from(bytes.len()).map_err(|_| "field too long")?;
    out.extend(n.to_be_bytes());
    out.extend(bytes);
    Ok(())
}
fn body(batch: &SignedBatch) -> AtomicResult<Vec<u8>> {
    if batch.entries.is_empty() || batch.entries.len() > 50 {
        return Err("batch must contain 1 to 50 entries".into());
    }
    let mut seen = HashSet::new();
    let mut out = DOMAIN.to_vec();
    field(&mut out, batch.drive.as_bytes())?;
    field(&mut out, batch.signer.as_bytes())?;
    out.extend(batch.created_at.to_be_bytes());
    out.push(batch.entries.len() as u8);
    for e in &batch.entries {
        if e.subject.is_empty() || !seen.insert(&e.subject) {
            return Err("duplicate or empty subject".into());
        }
        field(&mut out, e.subject.as_bytes())?;
        field(&mut out, &e.loro_bytes)?;
        if out.len() > MAX_BYTES {
            return Err("batch too large".into());
        }
    }
    Ok(out)
}
pub fn sign_batch(
    drive: &str,
    signer: &Agent,
    created_at: u64,
    entries: Vec<BatchEntry>,
) -> AtomicResult<SignedBatch> {
    let mut batch = SignedBatch {
        drive: drive.into(),
        signer: signer.subject.to_string(),
        created_at,
        entries,
        signature: String::new(),
    };
    batch.signature = crate::agents::sign_message(
        &body(&batch)?,
        signer.private_key.as_deref().ok_or("missing private key")?,
    )?;
    Ok(batch)
}
pub fn verify_batch(batch: &SignedBatch) -> AtomicResult<()> {
    let key = crate::identifiers::agent_public_key(&batch.signer)
        .ok_or("signer must be an agent identifier")?;
    let key: [u8; 32] = crate::agents::decode_base64(key)?
        .try_into()
        .map_err(|_| "invalid public key length")?;
    let sig: [u8; 64] = crate::agents::decode_base64(&batch.signature)?
        .try_into()
        .map_err(|_| "invalid signature length")?;
    let key = ed25519_dalek::VerifyingKey::from_bytes(&key).map_err(|_| "invalid public key")?;
    key.verify_strict(&body(batch)?, &ed25519_dalek::Signature::from_bytes(&sig))
        .map_err(|_| "invalid batch signature")?;
    Ok(())
}
pub fn encode_batch(batch: &SignedBatch) -> AtomicResult<Vec<u8>> {
    let mut out = body(batch)?;
    field(&mut out, batch.signature.as_bytes())?;
    Ok(out)
}
struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> AtomicResult<&'a [u8]> {
        let end = self.pos.checked_add(n).ok_or("length overflow")?;
        let b = self.bytes.get(self.pos..end).ok_or("truncated batch")?;
        self.pos = end;
        Ok(b)
    }
    fn field(&mut self) -> AtomicResult<&'a [u8]> {
        let n = u32::from_be_bytes(self.take(4)?.try_into().unwrap()) as usize;
        self.take(n)
    }
    fn text(&mut self) -> AtomicResult<String> {
        Ok(std::str::from_utf8(self.field()?)
            .map_err(|_| "invalid UTF-8")?
            .to_string())
    }
}
pub fn decode_batch(bytes: &[u8]) -> AtomicResult<SignedBatch> {
    if bytes.len() > MAX_BYTES || !bytes.starts_with(DOMAIN) {
        return Err("invalid batch header or size".into());
    }
    let mut r = Reader {
        bytes,
        pos: DOMAIN.len(),
    };
    let drive = r.text()?;
    let signer = r.text()?;
    let created_at = u64::from_be_bytes(r.take(8)?.try_into().unwrap());
    let count = r.take(1)?[0] as usize;
    if count == 0 || count > 50 {
        return Err("invalid batch count".into());
    }
    let mut entries = Vec::with_capacity(count);
    for _ in 0..count {
        entries.push(BatchEntry {
            subject: r.text()?,
            loro_bytes: r.field()?.to_vec(),
        });
    }
    let signature = r.text()?;
    if r.pos != bytes.len() {
        return Err("trailing batch bytes".into());
    }
    let batch = SignedBatch {
        drive,
        signer,
        created_at,
        entries,
        signature,
    };
    body(&batch)?;
    Ok(batch)
}
fn key(prefix: &[u8], suffix: &[u8]) -> Vec<u8> {
    [prefix, suffix].concat()
}
fn reject(push: &DecodedSyncPush, reason: impl ToString) -> SyncPushRejected {
    SyncPushRejected {
        drive: push.drive.clone(),
        reason: reason.to_string(),
    }
}
/// Verify complete coverage before invoking the native transactional importer.
pub async fn import_sync_push_with_batches(
    push: &DecodedSyncPush,
    batches: &[SignedBatch],
    db: &Db,
    for_agent: &ForAgent,
    trust_owned: bool,
) -> Result<(usize, Vec<Vec<u8>>), SyncPushRejected> {
    if !push.envelopes.is_empty() {
        return Err(reject(push, "legacy envelopes are not allowed"));
    }
    let mut expected = std::collections::HashMap::new();
    for e in &push.entries {
        if expected
            .insert(e.subject.as_str(), e.loro_bytes.as_slice())
            .is_some()
        {
            return Err(reject(push, "duplicate push subject"));
        }
    }
    let mut seen = HashSet::new();
    let mut normalized_seen = HashSet::new();
    let mut ops = Vec::new();
    for batch in batches {
        verify_batch(batch).map_err(|e| reject(push, e))?;
        if batch.drive != push.drive {
            return Err(reject(push, "drive mismatch"));
        }
        if let ForAgent::AgentSubject(subject) = for_agent {
            if batch.signer != subject.to_string() {
                return Err(reject(push, "signer mismatch"));
            }
        }
        let encoded = encode_batch(batch).map_err(|e| reject(push, e))?;
        let id = blake3::hash(&encoded);
        let proof_key = key(PROOF, id.as_bytes());
        ops.push(Operation {
            tree: Tree::PluginMeta,
            method: Method::Insert,
            key: proof_key,
            val: Some(encoded),
        });
        for (i, e) in batch.entries.iter().enumerate() {
            if !seen.insert(e.subject.as_str())
                || expected.get(e.subject.as_str()) != Some(&e.loro_bytes.as_slice())
            {
                return Err(reject(push, "batch coverage mismatch"));
            }
            let meta = loro::LoroDoc::decode_import_blob_meta(&e.loro_bytes, true)
                .map_err(|error| reject(push, format!("invalid snapshot: {error}")))?;
            if !matches!(
                meta.mode,
                loro::EncodedBlobMode::Snapshot | loro::EncodedBlobMode::OutdatedSnapshot
            ) {
                return Err(reject(push, "attestation requires a full snapshot"));
            }
            let normalized =
                crate::Subject::from_raw(&e.subject, db.get_base_domain().as_deref()).pure_id();
            if !normalized_seen.insert(normalized.clone()) {
                return Err(reject(push, "duplicate normalized subject"));
            }
            let mut reference = id.as_bytes().to_vec();
            reference.push(i as u8);
            ops.push(Operation {
                tree: Tree::PluginMeta,
                method: Method::Insert,
                key: key(REF, normalized.as_bytes()),
                val: Some(reference),
            });
        }
    }
    if seen.len() != expected.len() {
        return Err(reject(push, "incomplete batch coverage"));
    }
    engine::import_sync_push_inner(push, db, for_agent, trust_owned, Some(ops)).await
}
/// Verify retained proof, subject position and the complete local document state.
pub fn verify_retained_subject(db: &Db, subject: &str) -> AtomicResult<()> {
    let normalized = crate::Subject::from_raw(subject, db.get_base_domain().as_deref()).pure_id();
    let reference = db
        .kv
        .get(Tree::PluginMeta, &key(REF, normalized.as_bytes()))?
        .ok_or("missing batch reference")?;
    if reference.len() != 33 {
        return Err("invalid batch reference".into());
    }
    let proof = db
        .kv
        .get(Tree::PluginMeta, &key(PROOF, &reference[..32]))?
        .ok_or("missing batch proof")?;
    if blake3::hash(&proof).as_bytes() != &reference[..32] {
        return Err("corrupt batch proof".into());
    }
    let batch = decode_batch(&proof)?;
    verify_batch(&batch)?;
    let entry = batch
        .entries
        .get(reference[32] as usize)
        .ok_or("invalid batch index")?;
    if crate::Subject::from_raw(&entry.subject, db.get_base_domain().as_deref()).pure_id()
        != normalized
    {
        return Err("batch subject mismatch".into());
    }
    let signed = AtomicLoroDoc::from_snapshot(&entry.loro_bytes)?;
    let stored = db
        .kv
        .get(Tree::LoroSnapshots, normalized.as_bytes())?
        .ok_or("missing stored snapshot")?;
    let stored = AtomicLoroDoc::from_snapshot(&stored)?;
    if signed.oplog_vv_map() != stored.oplog_vv_map()
        || signed.doc().get_deep_value() != stored.doc().get_deep_value()
    {
        return Err("stored state differs from attestation".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn entry(name: &str) -> BatchEntry {
        BatchEntry {
            subject: name.into(),
            loro_bytes: vec![1, 2, 3],
        }
    }
    #[test]
    fn signature_and_binary_validation() {
        let agent = Agent::new(Some("batch test")).unwrap();
        let batch = sign_batch(
            "did:ad:drive",
            &agent,
            123,
            vec![entry("did:ad:a"), entry("did:ad:b")],
        )
        .unwrap();
        let bytes = encode_batch(&batch).unwrap();
        assert!(decode_batch(&bytes).is_ok());
        assert!(decode_batch(&bytes[..bytes.len() - 1]).is_err());
        let mut trailing = bytes.clone();
        trailing.push(0);
        assert!(decode_batch(&trailing).is_err());
        let mut changed = batch.clone();
        changed.drive.push('x');
        assert!(verify_batch(&changed).is_err());
        changed = batch.clone();
        changed.entries[0].subject.push('x');
        assert!(verify_batch(&changed).is_err());
        changed = batch.clone();
        changed.entries[0].loro_bytes[0] ^= 1;
        assert!(verify_batch(&changed).is_err());
        changed = batch.clone();
        changed.signature.replace_range(0..1, "!");
        assert!(verify_batch(&changed).is_err());
        assert!(sign_batch("drive", &agent, 0, vec![entry("a"), entry("a")]).is_err());
        assert!(sign_batch(
            "drive",
            &agent,
            0,
            (0..51).map(|i| entry(&i.to_string())).collect()
        )
        .is_err());
    }
    #[tokio::test]
    async fn admission_is_atomic_and_retained_proofs_verify() {
        use crate::sync::protocol::{DecodedSyncPush, SyncPushEntry};
        let source = Db::init_temp("signed_batch_source").await.unwrap();
        let (signer, drive) = source.setup("Alice").await.unwrap();
        let note = source
            .create_resource(crate::urls::FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let snapshot = |subject: &str| {
            source
                .kv
                .get(Tree::LoroSnapshots, subject.as_bytes())
                .unwrap()
                .unwrap()
        };
        let entries = vec![
            BatchEntry {
                subject: drive.clone(),
                loro_bytes: snapshot(&drive),
            },
            BatchEntry {
                subject: note.clone(),
                loro_bytes: snapshot(&note),
            },
        ];
        let batch = sign_batch(&drive, &signer, 1, entries.clone()).unwrap();
        let push = DecodedSyncPush {
            drive: drive.clone(),
            entries: entries
                .iter()
                .map(|e| SyncPushEntry {
                    subject: e.subject.clone(),
                    loro_bytes: e.loro_bytes.clone(),
                })
                .collect(),
            last: true,
            envelopes: vec![],
        };
        let rejected_sink = Db::init_temp("signed_batch_rejected_sink").await.unwrap();
        let bogus = BatchEntry {
            subject: "atomic:out-of-drive".into(),
            loro_bytes: AtomicLoroDoc::new().export_snapshot(),
        };
        let invalid_entries = vec![entries[0].clone(), bogus.clone()];
        let invalid_batch = sign_batch(&drive, &signer, 2, invalid_entries.clone()).unwrap();
        let invalid_push = DecodedSyncPush {
            drive: drive.clone(),
            entries: invalid_entries
                .iter()
                .map(|e| SyncPushEntry {
                    subject: e.subject.clone(),
                    loro_bytes: e.loro_bytes.clone(),
                })
                .collect(),
            last: true,
            envelopes: vec![],
        };
        assert!(import_sync_push_with_batches(
            &invalid_push,
            &[invalid_batch],
            &rejected_sink,
            &ForAgent::Sudo,
            false
        )
        .await
        .is_err());
        assert!(rejected_sink
            .kv
            .get(Tree::LoroSnapshots, drive.as_bytes())
            .unwrap()
            .is_none());
        assert!(verify_retained_subject(&rejected_sink, &drive).is_err());
        let unauthorized_sink = Db::init_temp("signed_batch_unauthorized_sink")
            .await
            .unwrap();
        let wrong_agent = Agent::new(Some("wrong agent")).unwrap();
        assert!(import_sync_push_with_batches(
            &push,
            std::slice::from_ref(&batch),
            &unauthorized_sink,
            &ForAgent::from(wrong_agent),
            false
        )
        .await
        .is_err());
        let mut tampered = batch.clone();
        tampered.entries[0].loro_bytes.push(1);
        assert!(import_sync_push_with_batches(
            &push,
            &[tampered],
            &unauthorized_sink,
            &ForAgent::from(signer.clone()),
            false
        )
        .await
        .is_err());
        let mut tampered = batch.clone();
        tampered.signature.replace_range(0..1, "!");
        assert!(import_sync_push_with_batches(
            &push,
            &[tampered],
            &unauthorized_sink,
            &ForAgent::from(signer.clone()),
            false
        )
        .await
        .is_err());
        assert!(unauthorized_sink
            .kv
            .get(Tree::LoroSnapshots, drive.as_bytes())
            .unwrap()
            .is_none());
        assert!(verify_retained_subject(&unauthorized_sink, &drive).is_err());
        let sink = Db::init_temp("signed_batch_sink").await.unwrap();
        assert!(import_sync_push_with_batches(
            &push,
            &[],
            &sink,
            &ForAgent::from(signer.clone()),
            false
        )
        .await
        .is_err());
        assert!(sink
            .kv
            .get(Tree::LoroSnapshots, drive.as_bytes())
            .unwrap()
            .is_none());
        assert_eq!(
            import_sync_push_with_batches(
                &push,
                std::slice::from_ref(&batch),
                &sink,
                &ForAgent::from(signer.clone()),
                false
            )
            .await
            .unwrap()
            .0,
            2
        );
        verify_retained_subject(&sink, &drive).unwrap();
        verify_retained_subject(&sink, &note).unwrap();
        assert_eq!(
            import_sync_push_with_batches(
                &push,
                &[batch],
                &sink,
                &ForAgent::from(signer.clone()),
                false
            )
            .await
            .unwrap()
            .0,
            2
        );
        let reference = sink
            .kv
            .get(Tree::PluginMeta, &key(REF, drive.as_bytes()))
            .unwrap()
            .unwrap();
        let proof_key = key(PROOF, &reference[..32]);
        sink.kv
            .insert(Tree::PluginMeta, &proof_key, b"corrupt")
            .unwrap();
        assert!(verify_retained_subject(&sink, &drive).is_err());
        sink.kv
            .remove(Tree::PluginMeta, &key(REF, note.as_bytes()))
            .unwrap();
        assert!(verify_retained_subject(&sink, &note).is_err());
    }
}
