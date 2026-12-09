use base64::Engine as _;
mod model;
use atomic_lib::{
    agents::{Agent, ForAgent},
    db::{compaction::CompactionPolicy, trees::Tree},
    envelopes,
    storelike::Query,
    sync::{
        engine,
        experimental_batch::{self, BatchEntry},
        protocol,
    },
    urls, Db, Storelike, Subject, Value,
};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value as Json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    accept_async_with_config, client_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.
}
fn wire_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(64 * 1024 * 1024))
        .max_frame_size(Some(64 * 1024 * 1024))
}
fn pure(s: &str) -> String {
    Subject::from_raw(s, None).pure_id()
}
async fn open(path: &Path) -> Result<Db> {
    Ok(Db::init_redb_file_with_policy(
        path,
        None,
        &path.join("uploads"),
        &CompactionPolicy::disabled(),
    )
    .await?)
}
async fn binary<S>(socket: &mut tokio_tungstenite::WebSocketStream<S>) -> Result<Vec<u8>>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    loop {
        match tokio::time::timeout(Duration::from_secs(600), socket.next())
            .await?
            .ok_or("Socket closed")??
        {
            Message::Binary(bytes) => return Ok(bytes.to_vec()),
            Message::Ping(bytes) => socket.send(Message::Pong(bytes)).await?,
            Message::Close(_) => return Err("Peer closed connection".into()),
            _ => {}
        }
    }
}
fn checked(frame: &[u8]) -> Result<()> {
    if frame.first() == Some(&protocol::tag::ERROR) {
        let error = protocol::decode_error(&frame[1..]).ok_or("Malformed ERROR")?;
        return Err(format!("Peer refused frame with error code {}", error.code).into());
    }
    Ok(())
}
fn unpack(frame: &[u8]) -> Result<(Vec<u8>, Vec<experimental_batch::SignedBatch>)> {
    if frame.first() != Some(&0x7f) {
        return Ok((frame.to_vec(), Vec::new()));
    }
    let mut pos = 1usize;
    fn take<'a>(data: &'a [u8], pos: &mut usize, n: usize) -> Result<&'a [u8]> {
        let end = pos.checked_add(n).ok_or("wrapper overflow")?;
        let out = data.get(*pos..end).ok_or("truncated wrapper")?;
        *pos = end;
        Ok(out)
    }
    let n = u32::from_be_bytes(take(frame, &mut pos, 4)?.try_into()?) as usize;
    let native = take(frame, &mut pos, n)?.to_vec();
    if native.first() != Some(&protocol::tag::SYNC_PUSH) {
        return Err("wrapper missing push".into());
    }
    let count = u16::from_be_bytes(take(frame, &mut pos, 2)?.try_into()?) as usize;
    let mut proofs = Vec::new();
    for _ in 0..count {
        let n = u32::from_be_bytes(take(frame, &mut pos, 4)?.try_into()?) as usize;
        proofs.push(experimental_batch::decode_batch(take(frame, &mut pos, n)?)?);
    }
    if pos != frame.len() {
        return Err("trailing wrapper bytes".into());
    }
    Ok((native, proofs))
}
async fn summary(db: &Db, drive: &str) -> Result<Json> {
    let subjects = engine::collect_drive_subjects(db, &drive.into()).await;
    let mut ordered: Vec<_> = subjects.iter().collect();
    ordered.sort();
    let mut hash = Sha256::new();
    let mut crdt_state_hash = Sha256::new();
    let mut semantic_crdt_hash = Sha256::new();
    let mut projection_hash = Sha256::new();
    let mut search_hash = Sha256::new();
    let mut search_ids = HashSet::new();
    let mut tables = BTreeMap::<String, Vec<String>>::new();
    let mut envelope_signatures = BTreeMap::<String, Vec<String>>::new();
    for subject in ordered {
        let resource = db.get_resource(&subject.as_str().into()).await?;
        let mut value: Json = serde_json::from_str(&resource.to_json_ad(None)?)?;
        // Loro may encode an equivalent imported snapshot with different
        // bytes. Compare its full deep state and causal hash independently,
        // rather than treating its base64 transport representation as data.
        value
            .as_object_mut()
            .ok_or("Resource is not an object")?
            .remove(urls::LORO_UPDATE);
        let snapshot = db
            .kv
            .get(Tree::LoroSnapshots, subject.as_bytes())?
            .ok_or("Missing snapshot")?;
        let doc = atomic_lib::loro::AtomicLoroDoc::from_snapshot(&snapshot)?;
        let state = serde_jcs::to_vec(&serde_json::to_value(doc.doc().get_deep_value())?)?;
        crdt_state_hash.update((state.len() as u64).to_be_bytes());
        crdt_state_hash.update(state);
        // A read-created empty top-level chat entries root carries no Loro operations.
        // Normalize only this exact empty root in the verification copy; never alter stored state.
        let mut semantic = serde_json::to_value(doc.doc().get_deep_value())?;
        if semantic
            .get("entries")
            .and_then(Json::as_object)
            .is_some_and(|m| m.is_empty())
        {
            semantic.as_object_mut().unwrap().remove("entries");
        }
        let canonical_state = serde_jcs::to_vec(&semantic)?;
        semantic_crdt_hash.update((canonical_state.len() as u64).to_be_bytes());
        semantic_crdt_hash.update(canonical_state);
        let canonical = serde_jcs::to_vec(&value)?;
        hash.update((canonical.len() as u64).to_be_bytes());
        hash.update(canonical);
        value.as_object_mut().unwrap().remove(urls::LAST_COMMIT);
        let projected = serde_jcs::to_vec(&value)?;
        projection_hash.update((projected.len() as u64).to_be_bytes());
        projection_hash.update(projected);
        let digest = blake3::hash(subject.as_bytes());
        search_ids.insert(digest.as_bytes()[..8].to_vec());
        let search_doc = db
            .kv
            .get(Tree::SearchDocs, &digest.as_bytes()[..8])?
            .unwrap_or_default();
        search_hash.update(subject.as_bytes());
        search_hash.update((search_doc.len() as u64).to_be_bytes());
        search_hash.update(search_doc);
        let mut signatures: Vec<_> = envelopes::envelopes(db, subject)
            .into_iter()
            .map(|e| e.signature)
            .collect();
        signatures.sort();
        envelope_signatures.insert(subject.clone(), signatures);
        if resource.has_class(urls::TABLE) {
            let class = resource.get(urls::CLASSTYPE_PROP)?.to_string();
            let mut query = Query::new_class(&class)
                .filter(urls::PARENT, Value::AtomicUrl(subject.as_str().into()));
            query.drive = Some(drive.into());
            query.include_nested = false;
            let result = db.query(&query).await?;
            let mut rows: Vec<_> = result.subjects.iter().map(|s| s.pure_id()).collect();
            rows.sort();
            tables.insert(subject.clone(), rows);
        }
    }
    // Postings carry their document id as the final eight bytes. Compare the
    // drive's complete posting set, not just its stored document metadata.
    let mut postings_hash = Sha256::new();
    for pair in db.kv.iter_tree(Tree::SearchPostings) {
        let (key, value) = pair?;
        if key.len() >= 8 && search_ids.contains(&key[key.len() - 8..]) {
            postings_hash.update((key.len() as u64).to_be_bytes());
            postings_hash.update(key);
            postings_hash.update((value.len() as u64).to_be_bytes());
            postings_hash.update(value);
        }
    }
    let vvs = engine::build_drive_vvs(db, &subjects);
    Ok(
        json!({"resources":subjects.len(), "rows":tables.values().map(Vec::len).sum::<usize>(),
        "tables":tables, "propertiesSha256":hex::encode(hash.finalize()),"projectionWithoutDerivedLastCommitSha256":hex::encode(projection_hash.finalize()),
        "searchDocsSha256":hex::encode(search_hash.finalize()),
        "searchPostingsSha256":hex::encode(postings_hash.finalize()),
        "crdtStateSha256":hex::encode(crdt_state_hash.finalize()),"crdtStateWithoutEmptyEntriesSha256":hex::encode(semantic_crdt_hash.finalize()),
        "versionVectorsSha256":hex::encode(Sha256::digest(serde_jcs::to_vec(&vvs)?)),"crdtHash":engine::compute_drive_hash_v2(&vvs), "envelopes":envelope_signatures}),
    )
}
async fn verify_genesis_certificates(
    db: &Db,
    drive: &str,
    config: &Json,
) -> Result<BTreeMap<String, String>> {
    let owner_key = atomic_lib::agents::decode_base64(
        config["ownerPublicKey"]
            .as_str()
            .ok_or("missing owner key")?,
    )?;
    let records: HashSet<String> = config["records"]
        .as_object()
        .ok_or("missing record map")?
        .values()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    let mut verified = BTreeMap::new();
    for subject in engine::collect_drive_subjects(db, &drive.into()).await {
        let resource = db.get_resource(&subject.as_str().into()).await?;
        if let Ok(value) = resource.get(urls::GENESIS) {
            let bytes = atomic_lib::agents::decode_base64(&value.to_string())?;
            let cert = atomic_lib::genesis::GenesisCert::decode(&bytes)?;
            let signature = atomic_lib::identifiers::identifier_body(&subject)
                .filter(|v| !v.contains(':'))
                .ok_or("genesis subject lacks signature")?;
            cert.verify_signed_bytes(&bytes, signature)?;
            if records.contains(&subject) && cert.signer_pubkey.as_slice() != owner_key.as_slice() {
                return Err("Fixture genesis signer differs from source owner".into());
            }
            verified.insert(subject, hex::encode(Sha256::digest(&bytes)));
        } else if records.contains(&subject) {
            return Err("Fixture record lacks genesis certificate".into());
        }
    }
    if records
        .iter()
        .any(|subject| !verified.contains_key(subject))
    {
        return Err("Fixture genesis certificate missing from drive".into());
    }
    Ok(verified)
}
fn comparable(summary: &Json, mode: &str) -> Json {
    let mut v = json!({"resources":summary["resources"], "rows":summary["rows"], "tables":summary["tables"],
        "propertiesSha256":summary["propertiesSha256"],"projectionWithoutDerivedLastCommitSha256":summary["projectionWithoutDerivedLastCommitSha256"], "searchDocsSha256":summary["searchDocsSha256"],
        "searchPostingsSha256":summary["searchPostingsSha256"],
        "crdtStateSha256":summary["crdtStateSha256"],"crdtStateWithoutEmptyEntriesSha256":summary["crdtStateWithoutEmptyEntriesSha256"],
        "versionVectorsSha256":summary["versionVectorsSha256"],"crdtHash":summary["crdtHash"], "envelopes":summary["envelopes"]});
    if mode != "legacy" {
        v.as_object_mut().unwrap().remove("propertiesSha256");
        v.as_object_mut().unwrap().remove("envelopes");
    }
    v
}
#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.len() < 4 {
        return Err(
            "Usage: FIXTURE_DIRECTORY NEW_RUN_DIRECTORY INITIAL_RUNS MODE [CLOSED_SOURCE_RUN]"
                .into(),
        );
    }
    let mode = args[3].as_str();
    if !["legacy", "batch1", "batch50"].contains(&mode) {
        return Err("MODE must be legacy, batch1 or batch50".into());
    }
    if args[0] == "--diagnose" {
        let run = Path::new(&args[1]);
        let source = open(&run.join("source")).await?;
        let receiver = open(&run.join("replica-2")).await?;
        let config: Json = serde_json::from_slice(&fs::read(run.join("model-h-config.json"))?)?;
        let drive = config["drive"].as_str().unwrap();
        let mut differences = Vec::new();
        for subject in engine::collect_drive_subjects(&receiver, &drive.into()).await {
            let l = source
                .kv
                .get(Tree::LoroSnapshots, subject.as_bytes())?
                .ok_or("Missing source snapshot")?;
            let r = receiver
                .kv
                .get(Tree::LoroSnapshots, subject.as_bytes())?
                .ok_or("Missing receiver snapshot")?;
            let ld = atomic_lib::loro::AtomicLoroDoc::from_snapshot(&l)?;
            let rd = atomic_lib::loro::AtomicLoroDoc::from_snapshot(&r)?;
            let lv = serde_json::to_value(ld.doc().get_deep_value())?;
            let rv = serde_json::to_value(rd.doc().get_deep_value())?;
            if lv != rv {
                differences.push(json!({"subject":subject,"source":lv,"receiver":rv,"sourceVv":format!("{:?}",ld.oplog_vv()),"receiverVv":format!("{:?}",rd.oplog_vv())}));
            }
        }
        fs::write(
            run.join("diagnostic-crdt-differences.json"),
            serde_json::to_vec_pretty(&differences)?,
        )?;
        println!(
            "{}",
            json!({"differences":differences.len(),"file":run.join("diagnostic-crdt-differences.json")})
        );
        return Ok(());
    }
    let fixture_dir = Path::new(&args[0]);
    let fixture_bytes = fs::read(fixture_dir.join("fixture.json"))?;
    let fixture: Json = serde_json::from_slice(&fixture_bytes)?;
    let manifest: Json = serde_json::from_slice(&fs::read(fixture_dir.join("manifest.json"))?)?;
    let updates: Json = serde_json::from_slice(&fs::read(fixture_dir.join("updates.json"))?)?;
    let fixture_hash = hex::encode(Sha256::digest(&fixture_bytes));
    if manifest["sha256"] != fixture_hash
        || manifest["bytes"].as_u64() != Some(fixture_bytes.len() as u64)
    {
        return Err("Fixture manifest mismatch".into());
    }
    if hex::encode(Sha256::digest(serde_jcs::to_vec(&fixture)?)) != fixture_hash {
        return Err("Fixture is not expected canonical encoding".into());
    }
    let rows =
        fixture["issues"].as_array().unwrap().len() + fixture["notes"].as_array().unwrap().len();
    if manifest["records"].as_u64() != Some(rows as u64) {
        return Err("Record count mismatch".into());
    }
    let search_spec: Json = serde_json::from_slice(&fs::read(fixture_dir.join("search.json"))?)?;
    if search_spec["source_fixture_sha256"] != fixture_hash {
        return Err("Search fixture hash mismatch".into());
    }
    let update_steps = updates["sequence"].as_array().ok_or("Missing updates")?;
    if update_steps.len() != 20 {
        return Err("Expected twenty mutations".into());
    }
    // Initial-only probe: no mutation trace is executed; validate only the initial fixture.
    drop(fixture_bytes);
    let output = Path::new(&args[1]);
    fs::create_dir(output)?;
    let initial_runs: usize = args.get(2).map(|v| v.parse()).transpose()?.unwrap_or(13);
    let runs = initial_runs; // Bounded initial-only probe; no incremental receiver.
    println!("{}", json!({"stage":"source-preparation","rows":rows}));
    let preparing = Instant::now();
    let resume_from = args.get(4).map(Path::new);
    if let Some(previous) = resume_from {
        println!(
            "{}",
            json!({"stage":"source-preparation-clone","preparedSourceRun":previous,"receiverStoreCopied":false})
        );
        copy_closed_source(&previous.join("source"), &output.join("source"))?;
        fs::copy(
            previous.join("model-h-config.json"),
            output.join("model-h-config.json"),
        )?;
        fs::copy(
            previous.join("synthetic-owner-for-resume.secret"),
            output.join("temporary-owner.secret"),
        )?;
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            output.join("temporary-owner.secret"),
            fs::Permissions::from_mode(0o600),
        )?;
    }
    let source = open(&output.join("source")).await?;
    source.flush()?;
    let mut source_baseline = disk(&output.join("source"))?;
    let resumed_prepared_source_disk = if resume_from.is_some() {
        Some(source_baseline.clone())
    } else {
        None
    };
    let config = if resume_from.is_some() {
        source_baseline = Json::Null; // Original initialized-empty sender inventory unavailable for this reused source.
        let config: Json = serde_json::from_slice(&fs::read(output.join("model-h-config.json"))?)?;
        if config["fixtureSha256"] != fixture_hash {
            return Err("Resumed source fixture identity mismatch".into());
        }
        config
    } else {
        model::prepare(&source, &fixture, output).await?
    };
    fs::write(
        output.join("source-resume-provenance.json"),
        serde_json::to_vec_pretty(
            &json!({"resumedPreparedSource":resume_from,"clone":"untimed closed prepared sender store only; never a receiver","initialNativeEmptySourceBaselineAvailable":resume_from.is_none(),"resumedPreparedSenderDisk":resumed_prepared_source_disk,"logicalBreakdown":null,"logicalBreakdownOmissionReason":"optional eager whole-tree inventory caused demonstrated harness memory/time artifact at100k; physical storage and ALL fixture/native/offline verification retained"}),
        )?,
    )?;
    let drive = config["drive"].as_str().unwrap().to_owned();
    let owner = Agent::new_from_public_key(config["ownerPublicKey"].as_str().unwrap())?;
    let reader =
        Agent::from_secret(fs::read_to_string(output.join("temporary-owner.secret"))?.trim())?;
    let edit_source = source.clone();
    if model::reconstruct(&source, &config, &fixture).await? != fixture {
        return Err("Prepared source fixture differs".into());
    }
    let root = source.get_resource(&drive.as_str().into()).await?;
    atomic_lib::hierarchy::check_read(&source, &root, &ForAgent::from(reader.subject.clone()))
        .await?;
    let expected = summary(&source, &drive).await?;
    let source_certificates = verify_genesis_certificates(&source, &drive, &config).await?;
    if expected["rows"] != rows {
        return Err("Source is not the complete dataset".into());
    }
    // The sender may fully prepare before the timer: cache the real engine's
    // complete binary response, including every retained signed envelope.
    let original_frames = engine::handle_sync_vv_reconcile(
        &drive,
        "",
        2,
        HashMap::new,
        None,
        &source,
        &ForAgent::from(reader.subject.clone()),
        engine::WireScheme::CANONICAL,
        false,
    )
    .await;
    let signing_started = Instant::now();
    let mut all_entries = Vec::new();
    let mut all_envelopes = Vec::new();
    let mut controls = Vec::new();
    let mut last_seen = false;
    let mut pushes_started = false;
    for frame in original_frames {
        checked(&frame)?;
        if frame.first() == Some(&protocol::tag::SYNC_PUSH) {
            pushes_started = true;
            let push = protocol::decode_sync_push(&frame[1..]).ok_or("Invalid original push")?;
            if push.drive != drive || last_seen {
                return Err("Unexpected original push order or drive".into());
            }
            last_seen = push.last;
            all_entries.extend(push.entries);
            all_envelopes.extend(push.envelopes);
        } else {
            if pushes_started {
                return Err("Control frame after push would change ordering".into());
            }
            controls.push(frame);
        }
    }
    if !last_seen || all_entries.is_empty() {
        return Err("Missing final original push".into());
    }
    // Keep the first closed source run's native order across later processes,
    // whose hash-map iteration can otherwise change chunk and proof boundaries.
    let mut by_subject = HashMap::new();
    let mut prepared_snapshots = BTreeMap::new();
    let mut native_order = Vec::new();
    for entry in all_entries {
        let normalized = pure(&entry.subject);
        if prepared_snapshots
            .insert(normalized, hex::encode(Sha256::digest(&entry.loro_bytes)))
            .is_some()
        {
            return Err("Duplicate normalized source subject".into());
        }
        native_order.push(entry.subject.clone());
        if by_subject.insert(entry.subject.clone(), entry).is_some() {
            return Err("Duplicate source subject".into());
        }
    }
    let order: Vec<String> = if let Some(previous) = resume_from {
        let expected_snapshots: BTreeMap<String, String> =
            serde_json::from_slice(&fs::read(previous.join("wire-snapshots.json"))?)?;
        if prepared_snapshots != expected_snapshots {
            return Err("Resumed source snapshot hashes differ from original source run".into());
        }
        serde_json::from_slice(&fs::read(previous.join("wire-entry-order.json"))?)?
    } else {
        native_order
    };
    let mut all_entries = Vec::with_capacity(order.len());
    for subject in &order {
        all_entries.push(
            by_subject
                .remove(subject)
                .ok_or("Saved source order has duplicate or missing subject")?,
        );
    }
    if !by_subject.is_empty() {
        return Err("Saved source order omits subjects".into());
    }
    fs::write(
        output.join("wire-entry-order.json"),
        serde_json::to_vec_pretty(&order)?,
    )?;
    let mut stream_hash = Sha256::new();
    for e in &all_entries {
        stream_hash.update((e.subject.len() as u64).to_be_bytes());
        stream_hash.update(e.subject.as_bytes());
        stream_hash.update((e.loro_bytes.len() as u64).to_be_bytes());
        stream_hash.update(&e.loro_bytes);
    }
    let payload_stream_sha256 = hex::encode(stream_hash.finalize());
    let mut frames = controls;
    let mut proof_bytes = 0usize;
    let mut proof_count = 0usize;
    let mut expected_proof_ids = HashSet::new();
    let mut assigned_envelopes = 0usize;
    let chunk_count = all_entries.len().div_ceil(50);
    for (index, chunk) in all_entries.chunks(50).enumerate() {
        let subjects: HashSet<_> = chunk.iter().map(|e| pure(&e.subject)).collect();
        let envs: Vec<_> = all_envelopes
            .iter()
            .filter(|e| subjects.contains(&pure(&e.subject)))
            .map(|e| (e.subject.as_str(), e.json.as_str()))
            .collect();
        assigned_envelopes += envs.len();
        let entries: Vec<_> = chunk
            .iter()
            .map(|e| (e.subject.as_str(), e.loro_bytes.as_slice()))
            .collect();
        let push = protocol::encode_sync_push_with_envelopes(
            &drive,
            &entries,
            if mode == "legacy" { &envs } else { &[] },
            index + 1 == chunk_count,
        );
        if mode == "legacy" {
            frames.push(push);
            continue;
        }
        let group_size = if mode == "batch1" { 1 } else { 50 };
        let mut encoded = Vec::new();
        for group in chunk.chunks(group_size) {
            let batch = experimental_batch::sign_batch(
                &drive,
                &reader,
                1767268800000,
                group
                    .iter()
                    .map(|e| BatchEntry {
                        subject: e.subject.clone(),
                        loro_bytes: e.loro_bytes.clone(),
                    })
                    .collect(),
            )?;
            if batch.signer != owner.subject.to_string() {
                return Err("Batch signer is not source owner".into());
            }
            let proof = experimental_batch::encode_batch(&batch)?;
            expected_proof_ids.insert(blake3::hash(&proof).as_bytes().to_vec());
            proof_bytes += proof.len();
            proof_count += 1;
            encoded.push(proof);
        }
        let mut wrapper = vec![0x7f];
        wrapper.extend_from_slice(&(push.len() as u32).to_be_bytes());
        wrapper.extend_from_slice(&push);
        wrapper.extend_from_slice(&(encoded.len() as u16).to_be_bytes());
        for proof in encoded {
            wrapper.extend_from_slice(&(proof.len() as u32).to_be_bytes());
            wrapper.extend_from_slice(&proof);
        }
        frames.push(wrapper);
    }
    if assigned_envelopes != all_envelopes.len() {
        return Err("Original envelopes not assigned exactly once".into());
    }
    let signing_ms = ms(signing_started);
    let mut wire_snapshots = BTreeMap::new();
    let (
        mut snapshot_bytes,
        mut envelope_bytes,
        mut update_base64_bytes,
        mut update_raw_bytes,
        mut duplicate_updates,
    ) = (0usize, 0usize, 0usize, 0usize, 0usize);
    let mut update_hashes = Vec::new();
    let mut entries = 0;
    let mut signed_envelopes = 0;
    let mut wire_bytes = 0;
    let mut delivered = HashSet::new();
    for frame in &frames {
        checked(frame)?;
        wire_bytes += frame.len();
        if frame.first() == Some(&protocol::tag::SYNC_PUSH) || frame.first() == Some(&0x7f) {
            let (native, _) = unpack(frame)?;
            let push =
                protocol::decode_sync_push(&native[1..]).ok_or("Invalid prepared SYNC_PUSH")?;
            entries += push.entries.len();
            signed_envelopes += push.envelopes.len();
            for envelope in &push.envelopes {
                envelope_bytes += envelope.json.len();
                let doc: Json = serde_json::from_str(&envelope.json)?;
                let update = doc["https://atomicdata.dev/properties/loroUpdate"]
                    .as_str()
                    .ok_or("Missing envelope update")?;
                update_base64_bytes += update.len();
                let raw = base64::engine::general_purpose::STANDARD.decode(update)?;
                update_raw_bytes += raw.len();
                update_hashes.push((pure(&envelope.subject), hex::encode(Sha256::digest(&raw))));
            }
            for entry in push.entries {
                snapshot_bytes += entry.loro_bytes.len();
                wire_snapshots.insert(
                    pure(&entry.subject),
                    hex::encode(Sha256::digest(&entry.loro_bytes)),
                );
                delivered.insert(pure(&entry.subject));
            }
        }
    }
    if delivered.len() as u64 != expected["resources"].as_u64().unwrap() {
        return Err("Source response omits drive resources".into());
    }
    fs::write(
        output.join("wire-snapshots.json"),
        serde_json::to_vec_pretty(&wire_snapshots)?,
    )?;
    for (subject, hash) in &update_hashes {
        if wire_snapshots.get(subject) == Some(hash) {
            duplicate_updates += 1;
        }
    }
    fs::write(
        output.join("wire-breakdown.json"),
        serde_json::to_vec_pretty(
            &json!({"applicationFrameBytes":wire_bytes,"snapshotBytes":snapshot_bytes,"envelopeJsonBytes":envelope_bytes,"envelopeBase64UpdateBytes":update_base64_bytes,"envelopeDecodedUpdateBytes":update_raw_bytes,"base64ExpansionBytes":update_base64_bytes-update_raw_bytes,"envelopeOtherJsonBytes":envelope_bytes-update_base64_bytes,"framingSubjectsControlBytes":wire_bytes-snapshot_bytes-envelope_bytes-proof_bytes,"envelopes":signed_envelopes,"snapshots":entries,"updatesByteIdenticalToSnapshot":duplicate_updates,"proofBytes":proof_bytes,"proofs":proof_count,"payloadStreamSha256":payload_stream_sha256,"mode":mode,"signingAndFramingMs":signing_ms,"measurement":"source preparation outside request timer"}),
        )?,
    )?;
    // Cache the selected proof format and native frames outside the request timer.
    let messages: Arc<Vec<Message>> = Arc::new(
        frames
            .into_iter()
            .map(|f| Message::Binary(f.into()))
            .collect(),
    );
    source.flush()?;
    fs::write(
        output.join("source-logical-storage.json"),
        serde_json::to_vec_pretty(&logical_storage(&source)?)?,
    )?;
    let source_disk = disk(&output.join("source"))?;
    let source_preparation_ms = ms(preparing) - signing_ms;
    println!(
        "{}",
        json!({"stage":"source-ready", "resources":entries, "rows":rows,
        "wireBytes":wire_bytes, "signedEnvelopes":signed_envelopes, "preparationMs":source_preparation_ms})
    );
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let origin = format!("http://{}", listener.local_addr()?);
    let url = format!("ws://{}/ws", listener.local_addr()?);
    let server_drive = drive.clone();
    let server_origin = origin.clone();
    let reader_id = reader.subject.pure_id();
    let server = tokio::spawn(async move {
        for _server_run in 1..=runs {
            let (stream, _) = listener.accept().await?;
            stream.set_nodelay(true)?;
            let mut socket = accept_async_with_config(stream, Some(wire_config())).await?;
            let nonce = Agent::new(None)?.public_key;
            socket
                .send(Message::Binary(protocol::encode_challenge(&nonce).into()))
                .await?;
            let auth = binary(&mut socket).await?;
            if auth.first() != Some(&protocol::tag::AUTH) {
                return Err("Expected AUTH".into());
            }
            let mut agent = ForAgent::Public;
            let answers = engine::handle_auth_frame(
                &auth[1..],
                &source,
                &mut agent,
                engine::AuthBinding::Origin(&server_origin),
                engine::AuthChallenge::Required(&nonce),
            )
            .await;
            for answer in &answers {
                checked(answer)?;
            }
            if !matches!(&agent, ForAgent::AgentSubject(s) if s.pure_id() == reader_id) {
                return Err("Unexpected authenticated reader".into());
            }
            let root = source.get_resource(&server_drive.as_str().into()).await?;
            atomic_lib::hierarchy::check_read(&source, &root, &agent).await?;
            socket
                .send(Message::Binary(
                    protocol::encode_auth_ok_with_caps(&[
                        "auth-nonce",
                        "sparse-sync",
                        "canonical-scheme",
                    ])
                    .into(),
                ))
                .await?;
            loop {
                let frame = binary(&mut socket).await?;
                if frame.first() == Some(&protocol::tag::HELLO) {
                    continue;
                }
                if frame.first() != Some(&protocol::tag::SYNC) {
                    return Err("Expected initial SYNC".into());
                }
                let sync = protocol::decode_sync(&frame[1..]).ok_or("Malformed initial SYNC")?;
                if pure(&sync.drive) != pure(&server_drive) || !sync.drive_hash.is_empty() {
                    return Err("Benchmark requires empty-state whole-drive SYNC".into());
                }
                break;
            }
            for frame in messages.iter() {
                socket.send(frame.clone()).await?;
            }

            let _ = socket.close(None).await;
        }
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
    });
    let mut results = Vec::new();
    for run in 1..=runs {
        println!(
            "{}",
            json!({"stage":"initial-start","run":run,"dedicatedUpdateReceiver":false})
        );
        let directory = output.join(format!("replica-{run}"));
        let startup = Instant::now();
        let db = open(&directory).await?;
        db.add_resource(&owner.to_resource()?).await?;
        // Register empty native table queries before timing so replication maintains their indexes.
        for collection in ["issues", "notes"] {
            let Some(class) = config["classes"][collection].as_str() else {
                continue;
            };
            let table = config["tables"][collection].as_str().unwrap();
            let mut q =
                Query::new_class(class).filter(urls::PARENT, Value::AtomicUrl(table.into()));
            q.drive = Some(drive.as_str().into());
            q.include_nested = false;
            if !db.query(&q).await?.subjects.is_empty() {
                return Err("Fresh table unexpectedly has rows".into());
            }
        }
        // Startup/builtin model population and agent setup are outside timing.
        db.flush()?;
        if db.has_resource_locally(&drive) {
            return Err("Receiver already holds the drive".into());
        }
        drop(db);
        let baseline_disk = disk(&directory)?;
        let db = open(&directory).await?;
        let startup_ms = ms(startup);
        if run == 1 {
            fs::write(
                output.join("receiver-baseline-logical-storage.json"),
                serde_json::to_vec_pretty(&logical_storage(&db)?)?,
            )?;
        }
        let transport = Instant::now();
        let stream =
            tokio::net::TcpStream::connect(url.trim_start_matches("ws://").trim_end_matches("/ws"))
                .await?;
        stream.set_nodelay(true)?;
        let traffic = Arc::new([
            std::sync::atomic::AtomicU64::new(0),
            std::sync::atomic::AtomicU64::new(0),
        ]);
        let (mut socket, _) = client_async_with_config(
            &url,
            CountIo {
                inner: stream,
                traffic: traffic.clone(),
            },
            Some(wire_config()),
        )
        .await?;
        let frame = binary(&mut socket).await?;
        let nonce = protocol::decode_challenge(&frame[1..]).ok_or("Missing CHALLENGE")?;
        socket
            .send(Message::Binary(
                protocol::encode_auth(&reader, &format!("{origin}#{nonce}"))?.into(),
            ))
            .await?;
        let auth = binary(&mut socket).await?;
        checked(&auth)?;
        if auth.first() != Some(&protocol::tag::AUTH_OK) {
            return Err("Missing AUTH_OK".into());
        }
        socket
            .send(Message::Binary(
                protocol::encode_hello_with_caps(
                    "syncd-bulk-benchmark",
                    &["canonical-scheme", "sparse-sync"],
                )
                .into(),
            ))
            .await?;
        let connection_auth_ms = ms(transport);
        let wire_before = traffic_snapshot(&traffic);
        let syncing = Instant::now();
        socket
            .send(Message::Binary(
                protocol::encode_sync_sparse(&drive, "", &HashMap::new()).into(),
            ))
            .await?;
        let (mut imported, mut bytes, mut chunks, mut received_envelopes, mut received_proofs) =
            (0, 0, 0, 0, 0);
        #[cfg(feature = "diagnostic")]
        atomic_lib::diagnostic_profile::reset();
        let mut chunk_timings = Vec::new();
        let (mut socket_wait_ms, mut import_ms) = (0., 0.);
        let final_chunk_ms = loop {
            let waiting = Instant::now();
            let frame = binary(&mut socket).await?;
            socket_wait_ms += ms(waiting);
            bytes += frame.len();
            checked(&frame)?;
            match frame[0] {
                protocol::tag::SYNC_DIFF => {
                    let diff =
                        protocol::decode_sync_diff(&frame[1..]).ok_or("Malformed SYNC_DIFF")?;
                    if !diff.pull.is_empty() || !diff.remove.is_empty() {
                        return Err("Fresh receiver has an unexpected diff".into());
                    }
                }
                protocol::tag::SYNC_PUSH | 0x7f => {
                    let (native, batches) = unpack(&frame)?;
                    if (mode == "legacy") != batches.is_empty() {
                        return Err("Frame proof mode mismatch".into());
                    }
                    let push =
                        protocol::decode_sync_push(&native[1..]).ok_or("Malformed SYNC_PUSH")?;
                    if pure(&push.drive) != pure(&drive) {
                        return Err("Wrong drive".into());
                    }
                    chunks += 1;
                    received_envelopes += push.envelopes.len();
                    received_proofs += batches.len();
                    let importing = Instant::now();
                    let for_agent = ForAgent::from(owner.subject.clone());
                    let future = async {
                        if mode == "legacy" {
                            engine::import_sync_push(&push, &db, &for_agent, false).await
                        } else {
                            experimental_batch::import_sync_push_with_batches(
                                &push, &batches, &db, &for_agent, false,
                            )
                            .await
                        }
                    };
                    #[cfg(feature = "diagnostic")]
                    let imported_result = atomic_lib::diagnostic_profile::scope(future).await;
                    #[cfg(not(feature = "diagnostic"))]
                    let imported_result = future.await;
                    let (count, blobs) =
                        imported_result.map_err(|e| format!("Import refused: {e:?}"))?;
                    let elapsed = ms(importing);
                    chunk_timings.push(json!({"chunk":chunks,"entries":push.entries.len(),"envelopes":push.envelopes.len(),"batches":batches.len(),"last":push.last,"importMs":elapsed,"requestElapsedMs":ms(syncing)}));
                    import_ms += elapsed;
                    imported += count;
                    if count != push.entries.len() || !blobs.is_empty() {
                        return Err("Incomplete resource/blob import".into());
                    }
                    if push.last {
                        break elapsed;
                    }
                }
                protocol::tag::SYNC_OK => {
                    return Err("Empty receiver unexpectedly already in sync".into())
                }
                _ => return Err("Unexpected frame".into()),
            }
        };
        // Native LAST import invokes flush.
        // This records API return, not independently observed fsync completion.
        let sync_ms = ms(syncing);
        let total_ms = ms(transport);
        println!(
            "{}",
            json!({"stage":"transfer-complete", "run":run,
            "transportAndPersistenceMs":total_ms, "nativePersistenceReturnMs":sync_ms,
            "socketWaitMs":socket_wait_ms, "importMs":import_ms, "imported":imported})
        );
        let initial_wire = traffic_snapshot(&traffic);
        let search_result = title_search_suite(&db, &config, &search_spec, syncing).await?;
        println!(
            "{}",
            json!({"stage":"title-search-ready","run":run,"title_search_ready_ms":search_result["title_search_ready_ms"],"native_fulltext_ready_ms":search_result["native_fulltext_ready_ms"]})
        );
        if imported != entries
            || received_envelopes != signed_envelopes
            || received_proofs != proof_count
        {
            return Err("Transfer omitted resources or signatures".into());
        }
        let mut query_rows = 0;
        for collection in ["issues", "notes"] {
            let Some(class) = config["classes"][collection].as_str() else {
                continue;
            };
            let table = config["tables"][collection].as_str().unwrap();
            let mut q =
                Query::new_class(class).filter(urls::PARENT, Value::AtomicUrl(table.into()));
            q.drive = Some(drive.as_str().into());
            q.include_nested = false;
            query_rows += db.query(&q).await?.subjects.len();
        }
        if query_rows != rows {
            return Err("Application table rows missing".into());
        }
        let readable_ms = ms(syncing);
        let verify_start = Instant::now();
        let reconstructed = model::reconstruct(&db, &config, &fixture).await?;
        if reconstructed != fixture {
            return Err("Live fixture differs".into());
        }
        let full_hash = hex::encode(Sha256::digest(serde_jcs::to_vec(&reconstructed)?));
        if full_hash != fixture_hash {
            return Err("Live fixture hash differs".into());
        }
        drop(reconstructed);
        let hash_confirmed_ms = ms(syncing);
        let got = summary(&db, &drive).await?;
        if comparable(&got, mode) != comparable(&expected, mode) {
            return Err("Live native state/index/envelope differs".into());
        }
        let _initial_disk = disk(&directory)?;

        let _ = socket.close(None).await;
        drop(db);
        let reopened = open(&directory).await?;
        let reopened_summary = summary(&reopened, &drive).await?;
        if comparable(&reopened_summary, mode) != comparable(&expected, mode) {
            return Err("Reopened native state/index/envelope differs".into());
        }
        let mut offline_proof_subjects = 0usize;
        let mut offline_proof_batches = 0usize;
        if mode != "legacy" {
            for subject in engine::collect_drive_subjects(&reopened, &drive.as_str().into()).await {
                experimental_batch::verify_retained_subject(&reopened, &subject)?;
                offline_proof_subjects += 1;
            }
            let mut actual_proof_ids = HashSet::new();
            for item in reopened.kv.iter_tree(Tree::PluginMeta) {
                let (key, value) = item?;
                if let Some(id) = key.strip_prefix(b"experimental-signed-batch/proof/") {
                    if blake3::hash(&value).as_bytes() != id {
                        return Err("Retained proof hash mismatch".into());
                    }
                    actual_proof_ids.insert(id.to_vec());
                }
            }
            offline_proof_batches = actual_proof_ids.len();
            if actual_proof_ids != expected_proof_ids {
                return Err("Retained proof set differs from transmitted proofs".into());
            }
            if offline_proof_subjects != entries {
                return Err("Offline proof coverage mismatch".into());
            }
            if reopened_summary["envelopes"]
                .as_object()
                .unwrap()
                .values()
                .any(|v| !v.as_array().unwrap().is_empty())
            {
                return Err("Unexpected legacy envelopes in batch mode".into());
            }
        }
        let offline_certificates = verify_genesis_certificates(&reopened, &drive, &config).await?;
        if offline_certificates != source_certificates {
            return Err("Offline genesis certificate set differs".into());
        }
        let reconstructed = model::reconstruct(&reopened, &config, &fixture).await?;
        if reconstructed != fixture {
            return Err("Reopened fixture differs".into());
        }
        let reopened_hash = hex::encode(Sha256::digest(serde_jcs::to_vec(&reconstructed)?));
        if reopened_hash != fixture_hash {
            return Err("Reopened canonical hash differs".into());
        }
        if run == 1 {
            fs::write(
                output.join("receiver-initial-logical-storage.json"),
                serde_json::to_vec_pretty(&logical_storage(&reopened)?)?,
            )?;
        }
        drop(reopened);
        let receiver_disk = disk(&directory)?;
        fs::write(
            output.join(format!("verification-{run}.json")),
            serde_json::to_vec_pretty(
                &json!({"expected":expected,"actual":reopened_summary,"fixtureSha256":reopened_hash,"completeFixtureEqual":true,"offlineGenesisCertificatesVerified":offline_certificates.len(),"offlineProofSubjects":offline_proof_subjects,"offlineProofBatches":offline_proof_batches,"legacyEnvelopesAbsent":mode != "legacy","offline":true,"processAndSourceStayedAlive":true}),
            )?,
        )?;
        #[cfg(feature = "diagnostic")]
        fs::write(
            output.join(format!("profile-{run}.json")),
            serde_json::to_vec_pretty(&atomic_lib::diagnostic_profile::snapshot())?,
        )?;
        fs::write(
            output.join(format!("chunks-{run}.json")),
            serde_json::to_vec_pretty(&chunk_timings)?,
        )?;
        let result = json!({"run":run,"warmup":initial_runs==13&&run<=3,"smoke":initial_runs!=13,"rows":rows,
                "search":search_result,"datasetBytes":manifest["bytes"],"datasetMB":manifest["bytes"].as_f64().unwrap()/1_000_000.0,
                "startupMsExcluded":startup_ms,"connectionAuthMs":connection_auth_ms,"nativePersistenceReturnMs":sync_ms,
                "engineReadyObservedMs":readable_ms,"readinessPredicate":"native LAST import returned and complete table-query row counts observed; not earliest visibility",
                "fullHashConfirmedMs":hash_confirmed_ms,"earlierReadableMs":Json::Null,"fsyncConfirmedMs":Json::Null,
                "transportAndPersistenceReturnMs":total_ms,"socketWaitMs":socket_wait_ms,"importMs":import_ms,"lastChunkIncludingFlushMs":final_chunk_ms,
                "applicationBytesReceived":bytes,"applicationBytesSent":protocol::encode_sync_sparse(&drive,"",&HashMap::new()).len(),
                "receivedWebSocketBytes":initial_wire[0]-wire_before[0],"sentWebSocketBytes":initial_wire[1]-wire_before[1],
                "setupReceivedWebSocketBytes":wire_before[0],"setupSentWebSocketBytes":wire_before[1],
                "chunks":chunks,"imported":imported,"signedEnvelopes":received_envelopes,"batchProofs":received_proofs,"verifiedAfterOfflineReopen":true,
                "fixtureSha256":reopened_hash,"verificationMsExcluded":ms(verify_start),"receiverBaselineDisk":baseline_disk,"receiverTotalDisk":receiver_disk,
                "receiverNetDisk":{"apparentBytes":receiver_disk["apparentBytes"].as_u64().unwrap()-baseline_disk["apparentBytes"].as_u64().unwrap(),"allocatedBytes":receiver_disk["allocatedBytes"].as_u64().unwrap()-baseline_disk["allocatedBytes"].as_u64().unwrap()}});
        println!(
            "{}",
            json!({"stage":"initial-complete","run":run,"nativePersistenceReturnMs":sync_ms,"fullHashConfirmedMs":hash_confirmed_ms,"applicationBytesReceived":bytes,"fixtureSha256":reopened_hash})
        );
        results.push(result);
        fs::write(
            output.join("results.json"),
            serde_json::to_vec_pretty(
                &json!({"mode":mode,"payloadStreamSha256":payload_stream_sha256,"signingAndFramingMs":signing_ms,"sourceGenesisCertificatesVerified":source_certificates.len(),"batchProofCount":proof_count,"batchProofBytes":proof_bytes,"projectionComparisonExcludes":"derived LAST_COMMIT in batch modes because proof formats differ; full CRDT state, vectors, fixture, queries and search checked","profile":manifest["profile"],"fixture":manifest,"model":"H","runs":results,"sourceBaselineDisk":source_baseline,"sourcePreparedDisk":source_disk,"sourceSummary":expected,"sourcePreparationMsExcluded":source_preparation_ms,"sender":"cached authorized native response, unchanged through all initial transfers","persistence":"native LAST import/flush return; not an independent physical fsync measurement","transport":"uncompressed binary WebSocket over loopback TCP; framed counts exclude TCP/IP overhead","offlineVerification":"socket closed, Db dropped/reopened in same process; source/key remain alive"}),
            )?,
        )?;

        fs::remove_dir_all(&directory)?;
        println!(
            "{}",
            json!({"stage":"scratch-cleanup","path":directory,"verifiedAndInventoried":true})
        );
    }
    server.await??;
    edit_source.flush()?;
    fs::write(
        output.join("source-final-storage.json"),
        serde_json::to_vec_pretty(&disk(&output.join("source"))?)?,
    )?;
    fs::write(
        output.join("source-final-logical-storage.json"),
        serde_json::to_vec_pretty(&logical_storage(&edit_source)?)?,
    )?;
    drop(edit_source);
    if resume_from.is_none() {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            output.join("temporary-owner.secret"),
            fs::Permissions::from_mode(0o600),
        )?;
        fs::rename(
            output.join("temporary-owner.secret"),
            output.join("synthetic-owner-for-resume.secret"),
        )?;
    } else {
        fs::remove_file(output.join("temporary-owner.secret"))?;
        fs::remove_dir_all(output.join("source"))?;
    }
    println!(
        "{}",
        json!({"stage":"complete","initialTransfers":initial_runs,"updates":0,"initialOnlyProbe":true,"sourceScratchRemoved":resume_from.is_some()})
    );
    Ok(())
}

fn disk(path: &Path) -> Result<Json> {
    use std::os::unix::fs::MetadataExt;
    let mut apparent = 0u64;
    let mut allocated = 0u64;
    let mut files = Vec::new();
    fn walk(
        path: &Path,
        root: &Path,
        a: &mut u64,
        b: &mut u64,
        files: &mut Vec<Json>,
    ) -> Result<()> {
        if !path.exists() {
            return Ok(());
        }
        for item in fs::read_dir(path)? {
            let p = item?.path();
            let m = fs::symlink_metadata(&p)?;
            if m.is_dir() {
                walk(&p, root, a, b, files)?;
            } else if m.is_file() {
                *a += m.len();
                *b += m.blocks() * 512;
                files.push(json!({"path":p.strip_prefix(root)?.to_string_lossy(),"apparentBytes":m.len(),"allocatedBytes":m.blocks()*512}));
            }
        }
        Ok(())
    }
    walk(path, path, &mut apparent, &mut allocated, &mut files)?;
    Ok(json!({"apparentBytes":apparent,"allocatedBytes":allocated,"files":files}))
}
fn logical_storage(_db: &Db) -> Result<Json> {
    Ok(
        json!({"logicalBreakdown":Json::Null,"reason":"Optional eager whole-tree logical inventory omitted in repaired100k harness after demonstrated memory/time artifact; physical file accounting and all native/fullfixture/offline checks retained"}),
    )
}
fn copy_closed_source(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_closed_source(&entry.path(), &target)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), target)?;
        } else {
            return Err("Unexpected non-file in owned closed source store".into());
        }
    }
    Ok(())
}

struct CountIo {
    inner: tokio::net::TcpStream,
    traffic: Arc<[std::sync::atomic::AtomicU64; 2]>,
}
fn traffic_snapshot(t: &Arc<[std::sync::atomic::AtomicU64; 2]>) -> [u64; 2] {
    [
        t[0].load(std::sync::atomic::Ordering::Relaxed),
        t[1].load(std::sync::atomic::Ordering::Relaxed),
    ]
}
impl tokio::io::AsyncRead for CountIo {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let result = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        self.traffic[0].fetch_add(
            (buf.filled().len() - before) as u64,
            std::sync::atomic::Ordering::Relaxed,
        );
        result
    }
}
impl tokio::io::AsyncWrite for CountIo {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let result = std::pin::Pin::new(&mut self.inner).poll_write(cx, buf);
        if let std::task::Poll::Ready(Ok(n)) = &result {
            self.traffic[1].fetch_add(*n as u64, std::sync::atomic::Ordering::Relaxed);
        }
        result
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

async fn title_search_suite(
    db: &Db,
    config: &Json,
    spec: &Json,
    sync_start: Instant,
) -> Result<Json> {
    let class = config["classes"]["issues"]
        .as_str()
        .ok_or("Issue class missing")?;
    let table = config["tables"]["issues"]
        .as_str()
        .ok_or("Issue table missing")?;
    let id_prop = config["properties"]["id"].as_str().unwrap();
    let expected = spec["atomic_fulltext"]["expected_count"]
        .as_u64()
        .ok_or("Search count")?;
    let limit = u32::try_from(expected + 1)?;
    let opts = atomic_lib::client::search::SearchOpts {
        limit: Some(limit),
        parents: Some(vec![table.into()]),
        filter_pairs: Some(vec![(urls::IS_A.into(), class.into())]),
        ..Default::default()
    };
    let began = Instant::now();
    let hits = db.search_hits(spec["atomic_fulltext"]["token"].as_str().unwrap(), &opts)?;
    let query_ms = ms(began);
    let mut native_ids = Vec::new();
    for hit in hits {
        let r = db.get_resource(&hit.subject).await?;
        native_ids.push(r.get(id_prop)?.to_string());
    }
    native_ids.sort();
    let native_hash = hex::encode(Sha256::digest(serde_jcs::to_vec(&native_ids)?));
    if native_ids.len() as u64 != expected
        || native_hash
            != spec["atomic_fulltext"]["sorted_ids_sha256"]
                .as_str()
                .unwrap()
    {
        return Err(format!(
            "Native tracker search incomplete: {} results, hash {}",
            native_ids.len(),
            native_hash
        )
        .into());
    }
    let native_ready = ms(sync_start);
    let native_total = ms(began);
    let suite_start = Instant::now();
    let mut q = Query::new_class(class).filter(urls::PARENT, Value::AtomicUrl(table.into()));
    q.drive = Some(config["drive"].as_str().unwrap().into());
    q.include_nested = false;
    let subjects = db.query(&q).await?.subjects;
    let mut titles = Vec::new();
    for subject in subjects {
        let r = db.get_resource(&subject).await?;
        titles.push((r.get(id_prop)?.to_string(), r.get(urls::NAME)?.to_string()));
    }
    if titles.len() as u64 != expected {
        return Err("Title scan does not contain all issues".into());
    }
    let projection_ms = ms(suite_start);
    let mut cases = Vec::new();
    for case in spec["cases"].as_array().ok_or("Search cases")? {
        let started = Instant::now();
        let needle = case["query"].as_str().unwrap().to_ascii_lowercase();
        let mut ids: Vec<String> = titles
            .iter()
            .filter(|(_, title)| title.to_ascii_lowercase().contains(&needle))
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        let hash = hex::encode(Sha256::digest(serde_jcs::to_vec(&ids)?));
        if ids.len() as u64 != case["expected_count"].as_u64().unwrap()
            || hash != case["sorted_ids_sha256"].as_str().unwrap()
        {
            return Err(format!("Substring case {} incomplete", case["name"]).into());
        }
        cases.push(json!({"name":case["name"],"query":case["query"],"matchedCount":ids.len(),"sortedIdsSha256":hash,"executionAndIdVerificationMs":ms(started),"completeResultSet":true}));
    }
    Ok(
        json!({"title_search_ready_ms":ms(sync_start),"title_search_cold_suite_ms":ms(suite_start),"title_projection_ms":projection_ms,"mode":"application_scan","cases":cases,
 "native_fulltext_ready_ms":native_ready,"native_fulltext_query_ms":query_ms,"native_fulltext_query_and_id_verification_ms":native_total,
 "nativeMode":"native_indexed_query","nativeToken":spec["atomic_fulltext"]["token"],"nativeLimit":limit,"nativeMatchedCount":native_ids.len(),"nativeSortedIdsSha256":native_hash,
 "observer":"first native full-text query, then receiver-only title projection and substring suite immediately after LAST import return, before full fixture hashing",
 "bound":"post-completion confirmed upper bound; earliest pre-flush readiness not observed","sourceQueries":false}),
    )
}
