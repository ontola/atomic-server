//! The vault bindings, exercised from a JS runtime.
//!
//! `atomic_lib` already proves the format round-trips in native Rust. What is
//! unproven until here is the *boundary*: that a `Uint8Array` key survives the
//! crossing, that a JS array of objects deserializes into the shape the
//! importer wants, and that a caller gets `null` rather than an exception when
//! there is nothing to back up.
//!
//! Run with `wasm-pack test --node --test vault`.

#![cfg(target_arch = "wasm32")]

use atomic_wasm::{vault_generate_key, ClientDb};
use wasm_bindgen::JsValue;
use wasm_bindgen_test::*;

wasm_bindgen_test_configure!(run_in_node_experimental);

const DEVICE: &str = "0303030303030303030303030303030303030303030303030303030303030303";
const PSEUDONYM: &str = "testpseudonym";

#[wasm_bindgen_test]
fn generated_keys_are_the_right_size_and_not_constant() {
    let a = vault_generate_key();
    let b = vault_generate_key();
    assert_eq!(a.len(), 32, "a drive vault key is 32 bytes");
    assert_ne!(a, b, "two generated keys must differ");
}

/// A wrong-length key must be refused at the boundary rather than panicking
/// inside the wasm module, which in a browser surfaces as an unrecoverable
/// abort instead of a catchable error.
#[wasm_bindgen_test]
async fn a_bad_key_length_is_an_error_not_a_panic() {
    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let result = db
        .vault_export(
            "did:ad:whatever",
            &[0u8; 31],
            1,
            PSEUDONYM,
            DEVICE,
            1,
            1,
            false,
            JsValue::UNDEFINED,
            None,
            JsValue::UNDEFINED,
        )
        .await;
    assert!(result.is_err(), "a 31-byte key must be rejected");
}

/// An empty drive returns `null`, so a periodic backup tick can skip the
/// upload instead of storing an empty object every time it runs.
#[wasm_bindgen_test]
async fn an_empty_drive_exports_nothing() {
    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let key = vault_generate_key();
    let out = db
        .vault_export(
            "did:ad:nonexistent",
            &key,
            1,
            PSEUDONYM,
            DEVICE,
            1,
            1,
            false,
            JsValue::UNDEFINED,
            None,
            JsValue::UNDEFINED,
        )
        .await
        .expect("export should succeed, not throw");
    assert!(out.is_null(), "nothing to back up means null");
}

/// Importing nothing is a no-op rather than an error — a restore that finds an
/// empty vault should report zero, not fail.
#[wasm_bindgen_test]
async fn importing_no_objects_is_a_no_op() {
    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let key = vault_generate_key();
    let empty = serde_wasm_bindgen::to_value(&Vec::<u8>::new()).unwrap();
    let summary = db
        .vault_import(&key, 1, PSEUDONYM, DEVICE, empty, None)
        .await
        .expect("import of nothing should succeed");
    assert!(!summary.is_null());
}

/// The property the whole demo rests on: a key wrapped on one device is
/// recoverable on another that holds only the agent secret. This is what makes
/// "clear site data, sign in, restore" possible without a second secret.
#[wasm_bindgen_test]
fn a_wrapped_key_survives_a_wiped_device() {
    let agent_secret = &[9u8; 64];
    let key = vault_generate_key();

    let envelope = atomic_wasm::vault_wrap_key(&key, agent_secret).expect("wrap");

    // The wiped device has nothing but the envelope and the agent secret.
    let recovered = atomic_wasm::vault_unwrap_key(&envelope, agent_secret).expect("unwrap");
    assert_eq!(recovered, key, "the same key must come back");
}

/// A wrong agent secret must fail loudly. Proceeding with a bad key would fill
/// the drive with objects nobody can open — much harder to diagnose than a
/// refusal at unwrap time.
#[wasm_bindgen_test]
fn the_wrong_agent_secret_is_refused() {
    let key = vault_generate_key();
    let envelope = atomic_wasm::vault_wrap_key(&key, &[1u8; 64]).expect("wrap");
    assert!(atomic_wasm::vault_unwrap_key(&envelope, &[2u8; 64]).is_err());
}

/// The wrapped form is what gets handed to the control plane, so it must not
/// contain the key.
#[wasm_bindgen_test]
fn the_wrapped_form_does_not_contain_the_key() {
    let key = vault_generate_key();
    let envelope = atomic_wasm::vault_wrap_key(&key, &[3u8; 64]).expect("wrap");
    let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
    assert!(!envelope.contains(&hex), "raw key leaked into the envelope");
}

/// The agent secret has several representations in this codebase — a base64
/// JSON blob, the `privateKey` inside it, the decoded seed. Wrapping under one
/// and unwrapping with another would both "succeed" while leaving the envelope
/// permanently unopenable with the real seed, so anything but the raw seed is
/// refused.
#[wasm_bindgen_test]
fn only_a_64_byte_agent_signature_is_accepted() {
    let key = vault_generate_key();
    assert!(
        atomic_wasm::vault_wrap_key(&key, b"a base64 secret string").is_err(),
        "anything but the signature must be refused, not silently wrapped"
    );
    assert!(
        atomic_wasm::vault_wrap_key(&key, &[0u8; 32]).is_err(),
        "the private key is not the proof"
    );
    assert!(atomic_wasm::vault_wrap_key(&key, &[0u8; 64]).is_ok());
}

/// An envelope that opens but holds something other than a drive key means the
/// wrong envelope was fetched. Saying so beats failing later at decrypt time,
/// which reads like corrupted backups.
#[wasm_bindgen_test]
fn an_envelope_holding_something_else_is_refused() {
    use atomic_lib::vault::secret_envelope::{NewWrapper, SecretEnvelope};

    let agent_secret = [5u8; 64];
    let not_a_key = SecretEnvelope::create(
        b"this is an agent secret, not a drive key",
        &[NewWrapper::AgentSecret {
            agent_secret: &agent_secret,
        }],
    )
    .unwrap()
    .to_json()
    .unwrap();

    assert!(atomic_wasm::vault_unwrap_key(&not_a_key, &agent_secret).is_err());
}

/// A non-empty export must hand JS a `Uint8Array`, not an array of numbers.
///
/// This is the test that was missing, and its absence let a corrupt vault ship
/// past every other layer. `serde_wasm_bindgen` renders a `Vec<u8>` as a JS
/// array of numbers; `fetch` has no binary meaning for an array, so it
/// stringifies it, and every object reached the bucket as the ASCII text
/// "1,1,0,0,..." instead of the envelope. The count went up, quota accrued,
/// the UI reported success, and every restore failed with "unsupported vault
/// envelope version 49" — 49 being the character '1'.
///
/// The two export/import tests above both cover the *empty* case, so the byte
/// representation of a real export was never observed on the JS side at all.
#[wasm_bindgen_test]
async fn a_real_export_hands_js_binary_not_a_number_array() {
    use wasm_bindgen::JsCast;

    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let drive = "did:ad:vaultexporttest";

    db.put_resource(&format!(
        r#"{{"@id":"{drive}","https://atomicdata.dev/properties/name":"Export test"}}"#
    ))
    .await
    .expect("seed a resource to back up");

    let key = vault_generate_key();
    let out = db
        .vault_export(
            drive,
            &key,
            1,
            PSEUDONYM,
            DEVICE,
            1,
            1,
            false,
            JsValue::UNDEFINED,
            None,
            JsValue::UNDEFINED,
        )
        .await
        .expect("export should succeed");

    assert!(
        !out.is_null(),
        "a drive with a resource has something to back up"
    );

    let sealed = js_sys::Reflect::get(&out, &wasm_bindgen::JsValue::from_str("sealed"))
        .expect("the export result carries the sealed bytes");

    assert!(
        sealed.is_instance_of::<js_sys::Uint8Array>(),
        "sealed must be a Uint8Array; an Array uploads as text and is unrestorable",
    );

    let bytes = sealed.unchecked_into::<js_sys::Uint8Array>().to_vec();
    assert!(!bytes.is_empty(), "a sealed pack is not empty");
    // The envelope's own header, which is what a restore reads first. Asserting
    // it here means a future change to the boundary fails on the byte that
    // actually matters rather than on a type name.
    assert_eq!(
        bytes[0], 1,
        "first byte is the envelope version, not '1' (49)"
    );
}

/// A current-state checkpoint crosses the boundary as binary and is smaller
/// than the full one for a resource with edit history, and restores the
/// current name into a fresh store.
#[wasm_bindgen_test]
async fn a_current_state_checkpoint_is_smaller_and_restores() {
    use wasm_bindgen::JsCast;

    let drive = "did:ad:vaultshallowtest";
    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    // The edits have to be in the document's history, the way a tab writes
    // them: one Loro document that took every edit, stored as its snapshot.
    // `putResource` is not that. It stores a document seeded from the row's
    // current values, so twenty calls leave one change and no history, and a
    // shallow snapshot of a document without history is larger than its
    // updates (the snapshot's fixed part), not smaller.
    let doc = atomic_lib::loro::AtomicLoroDoc::new();
    for i in 0..20 {
        doc.set_property(
            atomic_lib::urls::NAME,
            &atomic_lib::Value::String(format!("edit {i}")),
        )
        .expect("edit");
        doc.set_property(
            atomic_lib::urls::DESCRIPTION,
            &atomic_lib::Value::String(format!("{i}: {}", "lorem ipsum ".repeat(40))),
        )
        .expect("edit");
        doc.commit();
    }
    db.put_loro_snapshot(drive, doc.export_snapshot(), None, None)
        .await
        .expect("store the edited document");
    let key = vault_generate_key();

    let mut sizes = Vec::new();
    let mut sealed_current = None;
    for current_state_only in [false, true] {
        let out = db
            .vault_export(
                drive,
                &key,
                1,
                PSEUDONYM,
                DEVICE,
                1,
                1,
                false,
                JsValue::UNDEFINED,
                Some(current_state_only),
                JsValue::UNDEFINED,
            )
            .await
            .expect("export");
        let sealed = js_sys::Reflect::get(&out, &JsValue::from_str("sealed"))
            .expect("sealed bytes")
            .unchecked_into::<js_sys::Uint8Array>()
            .to_vec();
        sizes.push(sealed.len());
        if current_state_only {
            sealed_current = Some(sealed);
        }
    }
    assert!(
        sizes[1] < sizes[0],
        "current-state checkpoint ({}) must be smaller than the full one ({})",
        sizes[1],
        sizes[0]
    );

    let fresh = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let object = js_sys::Object::new();
    js_sys::Reflect::set(
        &object,
        &JsValue::from_str("objectKey"),
        &JsValue::from_str(&format!("vault/{PSEUDONYM}/checkpoints/ckpt-000001.loro")),
    )
    .unwrap();
    js_sys::Reflect::set(
        &object,
        &JsValue::from_str("sealed"),
        &js_sys::Uint8Array::from(sealed_current.unwrap().as_slice()),
    )
    .unwrap();
    let objects = js_sys::Array::of1(&object).into();
    fresh
        .vault_import(&key, 1, PSEUDONYM, DEVICE, objects, None)
        .await
        .expect("a shallow checkpoint restores");

    let restored = fresh
        .get_resource(drive)
        .await
        .expect("lookup")
        .as_string()
        .unwrap_or_default();
    assert!(
        restored.contains("edit 19") && !restored.contains("edit 18"),
        "the current name, and only that, comes back: {restored}"
    );
}

/// The person's profile travels with their drive.
///
/// An agent resource has no parent, so a drive walk never reaches it; the
/// export adds the agents the drive grants `read`/`write` to. This runs it the
/// way the browser does: rows written with `putResource` in the new `atomic:`
/// spelling, exported through the wasm boundary, imported into an empty store.
/// The sidebar's name row reads that profile on a restored device.
#[wasm_bindgen_test]
async fn the_drive_owners_profile_is_restored_with_the_drive() {
    use wasm_bindgen::JsCast;

    let agent = "atomic:agent:0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a";
    let drive = "did:ad:vaultprofiletest";
    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");

    db.put_resource(&format!(
        r#"{{"@id":"{agent}","https://atomicdata.dev/properties/isA":["https://atomicdata.dev/classes/Agent"],"https://atomicdata.dev/properties/publicKey":"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a","https://atomicdata.dev/properties/name":"Alice Returning"}}"#
    ))
    .await
    .expect("seed the profile");
    db.put_resource(&format!(
        r#"{{"@id":"{drive}","https://atomicdata.dev/properties/name":"Mine","https://atomicdata.dev/properties/read":["{agent}"],"https://atomicdata.dev/properties/write":["{agent}"]}}"#
    ))
    .await
    .expect("seed the drive");

    let key = vault_generate_key();
    let out = db
        .vault_export(
            drive,
            &key,
            1,
            PSEUDONYM,
            DEVICE,
            1,
            1,
            false,
            JsValue::UNDEFINED,
            None,
            JsValue::UNDEFINED,
        )
        .await
        .expect("export");
    let sealed = js_sys::Reflect::get(&out, &JsValue::from_str("sealed"))
        .expect("sealed bytes")
        .unchecked_into::<js_sys::Uint8Array>();
    let object_key = js_sys::Reflect::get(&out, &JsValue::from_str("objectKey"))
        .expect("object key")
        .as_string()
        .expect("object key is a string");

    let fresh = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let object = js_sys::Object::new();
    js_sys::Reflect::set(
        &object,
        &JsValue::from_str("objectKey"),
        &JsValue::from_str(&object_key),
    )
    .unwrap();
    js_sys::Reflect::set(&object, &JsValue::from_str("sealed"), &sealed).unwrap();
    let objects = js_sys::Array::of1(&object).into();
    fresh
        .vault_import(&key, 1, PSEUDONYM, DEVICE, objects, None)
        .await
        .expect("restore");

    let restored = fresh.get_resource(agent).await.expect("lookup");
    let json = restored.as_string().unwrap_or_default();
    assert!(
        json.contains("Alice Returning"),
        "the restored store must hold the owner's profile, got: {json}"
    );
}

/// A Release the browser fetched from the drive's server goes into its database
/// as a sealed object, the only way in for the worker, and is then what a
/// backup of the drive carries (`vaultReleases`).
#[wasm_bindgen_test]
async fn a_fetched_plugin_release_is_taken_in() {
    use atomic_lib::db::plugin_release::PluginRelease;

    let drive = "did:ad:vaultreleasetest";
    let release = PluginRelease::js(
        "export function view() {}".into(),
        serde_json::json!({ "name": "example" }),
        Default::default(),
    );
    let id = release.id().unwrap();
    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    for row in [
        format!(r#"{{"@id":"{drive}","https://atomicdata.dev/properties/name":"Mine"}}"#),
        format!(
            r#"{{"@id":"did:ad:vaultreleaseinstall","https://atomicdata.dev/properties/isA":["https://atomicdata.dev/classes/Installation"],"https://atomicdata.dev/properties/parent":"{drive}","https://atomicdata.dev/properties/releaseId":"{id}"}}"#
        ),
    ] {
        db.put_resource(&row).await.expect("seed the drive");
    }
    let held = |releases: JsValue| js_sys::Map::from(releases).get(&JsValue::from_str(&id));
    assert!(held(db.vault_releases(drive).await.expect("read")).is_undefined());

    let json = serde_json::to_string(&release).unwrap();
    let releases = js_sys::Map::new();
    releases.set(&JsValue::from_str(&id), &JsValue::from_str(&json));
    let key = vault_generate_key();
    let sealed = atomic_wasm::vault_seal_releases(&key, 1, releases.into()).expect("seal");
    let object = import_object(
        "vault/fetched/lanes/releases/seg-000001.pack",
        &js_sys::Uint8Array::from(sealed.as_slice()),
    );
    db.vault_import(
        &key,
        1,
        "fetched",
        "releases",
        js_sys::Array::of1(&object).into(),
        None,
    )
    .await
    .expect("import");

    assert_eq!(
        held(db.vault_releases(drive).await.expect("read")).as_string(),
        Some(json)
    );
}

/// A file that the desktop app's virtual drive stored in chunks, as the browser
/// reads it: a `Map`, with the chunks of that file only.
#[wasm_bindgen_test]
async fn the_chunks_of_a_file_cross_as_a_map() {
    let drive = "did:ad:vaultchunktest";
    let (whole, chunk, other) = ("aa".repeat(32), "bb".repeat(32), "cc".repeat(32));
    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let file = |name: &str, hash: &str, rest: &str| {
        format!(
            r#"{{"@id":"did:ad:vault{name}","https://atomicdata.dev/properties/isA":["https://atomicdata.dev/classes/File"],"https://atomicdata.dev/properties/parent":"{drive}","https://atomicdata.dev/properties/internalId":"{hash}","https://atomicdata.dev/properties/blob":"atomic:blob:{hash}"{rest}}}"#
        )
    };
    let chunks = format!(
        r#","https://atomicdata.dev/properties/chunks":["atomic:blob:{chunk}","did:ad:blob:{other}"]"#
    );
    for row in [
        format!(r#"{{"@id":"{drive}","https://atomicdata.dev/properties/name":"Mine"}}"#),
        file("large", &whole, &chunks),
        file("small", &chunk, ""),
    ] {
        db.put_resource(&row).await.expect("seed the drive");
    }

    let files = js_sys::Map::from(db.vault_file_chunks(drive).await.expect("read"));
    assert_eq!(files.size(), 2);
    let chunks_of = |file: &str| -> Vec<_> {
        let chunks = files.get(&JsValue::from_str(file));
        assert!(js_sys::Array::is_array(&chunks));
        js_sys::Array::from(&chunks)
            .iter()
            .filter_map(|hash| hash.as_string())
            .collect()
    };
    assert_eq!(chunks_of(&chunk), Vec::<String>::new());
    assert_eq!(chunks_of(&whole), [chunk, other]);
}

/// One sealed object as JS hands it to `vaultImport`.
fn sealed_object(out: &JsValue) -> (String, JsValue) {
    use wasm_bindgen::JsCast;

    let sealed = js_sys::Reflect::get(out, &JsValue::from_str("sealed"))
        .expect("sealed bytes")
        .unchecked_into::<js_sys::Uint8Array>();
    let object_key = js_sys::Reflect::get(out, &JsValue::from_str("objectKey"))
        .expect("object key")
        .as_string()
        .expect("object key is a string");
    let object = js_sys::Object::new();
    js_sys::Reflect::set(
        &object,
        &JsValue::from_str("objectKey"),
        &JsValue::from_str(&object_key),
    )
    .unwrap();
    js_sys::Reflect::set(&object, &JsValue::from_str("sealed"), &sealed).unwrap();
    (object_key, object.into())
}

fn strings(value: &JsValue, field: &str) -> Vec<String> {
    js_sys::Array::from(&js_sys::Reflect::get(value, &JsValue::from_str(field)).unwrap())
        .iter()
        .filter_map(|item| item.as_string())
        .collect()
}

/// A pull through the boundary, the way the browser drives it: the plan is
/// asked with the control plane's lane heads as a plain JS object, names only
/// the new segment, and the import reports which subjects it wrote. Then the
/// part only this layer can show: a tab that still holds the older document
/// writes its snapshot back, and the pulled edit must survive that write.
#[wasm_bindgen_test]
async fn a_pull_names_the_new_segment_and_survives_a_stale_write() {
    use atomic_lib::loro::AtomicLoroDoc;
    use wasm_bindgen::JsCast;

    const OTHER: &str = "0404040404040404040404040404040404040404040404040404040404040404";
    const NAME: &str = "https://atomicdata.dev/properties/name";
    let drive = "did:ad:vaultpulltest";
    let key = vault_generate_key();

    // Device A makes the drive and backs it up.
    let a = ClientDb::new_in_memory(None).await.expect("in-memory db");
    a.put_resource(&format!(r#"{{"@id":"{drive}","{NAME}":"First name"}}"#))
        .await
        .expect("seed the drive");
    let checkpoint = a
        .vault_export(
            drive,
            &key,
            1,
            PSEUDONYM,
            DEVICE,
            1,
            1,
            false,
            JsValue::UNDEFINED,
            None,
            JsValue::UNDEFINED,
        )
        .await
        .expect("export");
    a.vault_commit_segment(PSEUDONYM, DEVICE, 1)
        .expect("commit");
    let (checkpoint_key, checkpoint_object) = sealed_object(&checkpoint);

    // Device B restores it. This is the copy its tab keeps open.
    let b = ClientDb::new_in_memory(None).await.expect("in-memory db");
    b.vault_import(
        &key,
        1,
        PSEUDONYM,
        OTHER,
        js_sys::Array::of1(&checkpoint_object).into(),
        None,
    )
    .await
    .expect("restore");
    let open_in_tab = b
        .get_loro_snapshot(drive)
        .expect("snapshot")
        .unchecked_into::<js_sys::Uint8Array>()
        .to_vec();

    // A renames the drive, on top of the history both share, and backs up.
    let doc = AtomicLoroDoc::from_snapshot(
        &a.get_loro_snapshot(drive)
            .expect("snapshot")
            .unchecked_into::<js_sys::Uint8Array>()
            .to_vec(),
    )
    .expect("doc");
    doc.set_property(NAME, &atomic_lib::Value::String("Renamed on A".into()))
        .expect("rename");
    doc.commit();
    a.put_loro_snapshot(drive, doc.export_snapshot(), None, None)
        .await
        .expect("store the rename");
    let delta = a
        .vault_export(
            drive,
            &key,
            1,
            PSEUDONYM,
            DEVICE,
            1,
            2,
            true,
            JsValue::UNDEFINED,
            None,
            JsValue::UNDEFINED,
        )
        .await
        .expect("export");
    assert_eq!(
        js_sys::Reflect::get(&delta, &JsValue::from_str("kind"))
            .unwrap()
            .as_string()
            .as_deref(),
        Some("pack")
    );
    let (segment_key, segment_object) = sealed_object(&delta);

    // The lane heads as `GET /state` gives them: a plain object.
    let heads = js_sys::Object::new();
    js_sys::Reflect::set(&heads, &JsValue::from_str(DEVICE), &JsValue::from_f64(1.0)).unwrap();
    let heads: JsValue = heads.into();
    let listing = vec![checkpoint_key.clone(), segment_key.clone()];

    let first = b
        .vault_pull_plan(PSEUDONYM, OTHER, heads.clone(), Vec::new(), Some(1.0), None)
        .expect("plan without a listing");
    assert_eq!(
        js_sys::Reflect::get(&first, &JsValue::from_str("behind"))
            .unwrap()
            .as_bool(),
        Some(true),
        "A wrote a segment B has not imported"
    );
    let plan = b
        .vault_pull_plan(PSEUDONYM, OTHER, heads.clone(), listing.clone(), None, None)
        .expect("plan");
    assert_eq!(
        strings(&plan, "objects"),
        vec![segment_key.clone()],
        "the new segment, not the checkpoint B restored from"
    );

    let summary = b
        .vault_import(
            &key,
            1,
            PSEUDONYM,
            OTHER,
            js_sys::Array::of1(&segment_object).into(),
            None,
        )
        .await
        .expect("pull");
    assert_eq!(strings(&summary, "changedSubjects").len(), 1);

    let done = b
        .vault_pull_plan(PSEUDONYM, OTHER, heads, listing, None, None)
        .expect("plan");
    assert_eq!(
        js_sys::Reflect::get(&done, &JsValue::from_str("behind"))
            .unwrap()
            .as_bool(),
        Some(false)
    );
    assert!(strings(&done, "objects").is_empty());

    // The tab saves the copy it had open before the pull.
    b.put_loro_snapshot(drive, open_in_tab, None, None)
        .await
        .expect("stale write");
    let stored = b
        .get_resource(drive)
        .await
        .expect("lookup")
        .as_string()
        .unwrap_or_default();
    assert!(
        stored.contains("Renamed on A"),
        "a write of the older document must not drop the pulled edit, got: {stored}"
    );

    // And B has nothing to upload: what it holds came out of the vault.
    let nothing = b
        .vault_export(
            drive,
            &key,
            1,
            PSEUDONYM,
            OTHER,
            1,
            2,
            true,
            JsValue::UNDEFINED,
            None,
            JsValue::UNDEFINED,
        )
        .await
        .expect("export");
    assert!(nothing.is_null(), "B re-uploaded what it pulled");
}

const TAB_NAME: &str = "https://atomicdata.dev/properties/name";
const TAB_DESCRIPTION: &str = "https://atomicdata.dev/properties/description";

/// A stored resource, and the document a tab would have open for it.
async fn stored_with_open_copy(subject: &str) -> (ClientDb, atomic_lib::loro::AtomicLoroDoc) {
    use wasm_bindgen::JsCast;

    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    db.put_resource(&format!(
        r#"{{"@id":"{subject}","{TAB_NAME}":"First name"}}"#
    ))
    .await
    .expect("seed");
    let open = atomic_lib::loro::AtomicLoroDoc::from_snapshot(
        &db.get_loro_snapshot(subject)
            .expect("snapshot")
            .unchecked_into::<js_sys::Uint8Array>()
            .to_vec(),
    )
    .expect("doc");
    (db, open)
}

async fn stored_row(db: &ClientDb, subject: &str) -> String {
    db.get_resource(subject)
        .await
        .expect("lookup")
        .as_string()
        .unwrap_or_default()
}

/// The write itself notices that the stored document is ahead: nothing has to
/// remember that something else wrote there. Here the other writer is a second
/// tab, which no import bookkeeping ever saw; a worker that started after a
/// pull is in the same position. Both edits survive, whichever tab saves last,
/// one at a time and in a batch.
#[wasm_bindgen_test]
async fn a_tab_that_is_behind_does_not_undo_what_is_stored() {
    let subject = "did:ad:twotabstest";
    let (db, first_tab) = stored_with_open_copy(subject).await;
    let second_tab =
        atomic_lib::loro::AtomicLoroDoc::from_snapshot(&first_tab.export_snapshot()).expect("doc");

    first_tab
        .set_property(TAB_NAME, &atomic_lib::Value::String("Renamed".into()))
        .expect("rename");
    first_tab.commit();
    db.put_loro_snapshot(subject, first_tab.export_snapshot(), None, None)
        .await
        .expect("first tab saves");

    // The second tab never saw the rename and saves its own edit.
    second_tab
        .set_property(
            TAB_DESCRIPTION,
            &atomic_lib::Value::String("Typed in the other tab".into()),
        )
        .expect("describe");
    second_tab.commit();
    db.put_loro_snapshot(subject, second_tab.export_snapshot(), None, None)
        .await
        .expect("second tab saves");

    let stored = stored_row(&db, subject).await;
    assert!(
        stored.contains("Renamed"),
        "the rename was dropped: {stored}"
    );
    assert!(
        stored.contains("Typed in the other tab"),
        "the second tab's edit was dropped: {stored}"
    );

    // The same in a batch, behind an earlier write to the same subject.
    first_tab
        .set_property(TAB_NAME, &atomic_lib::Value::String("Renamed again".into()))
        .expect("rename");
    first_tab.commit();
    let snapshots = js_sys::Array::new();
    for doc in [&first_tab, &second_tab] {
        snapshots.push(&js_sys::Uint8Array::from(doc.export_snapshot().as_slice()));
    }
    db.put_loro_snapshots(
        vec![subject.to_string(), subject.to_string()],
        snapshots,
        js_sys::Array::new(),
        None,
    )
    .await
    .expect("batch");
    let stored = stored_row(&db, subject).await;
    assert!(
        stored.contains("Renamed again") && stored.contains("Typed in the other tab"),
        "the batch dropped an edit: {stored}"
    );
}

/// A document that is meant to take the stored one's place still does: one
/// with a history of its own (a query answered again, a forced refresh) is
/// stored as given, and what the stored document held is gone.
#[wasm_bindgen_test]
async fn an_explicit_replace_still_replaces() {
    let subject = "did:ad:replacetest";
    let (db, open) = stored_with_open_copy(subject).await;
    open.set_property(
        TAB_DESCRIPTION,
        &atomic_lib::Value::String("Only in the old document".into()),
    )
    .expect("describe");
    open.commit();
    db.put_loro_snapshot(subject, open.export_snapshot(), None, None)
        .await
        .expect("save");

    let fresh = atomic_lib::loro::AtomicLoroDoc::new();
    fresh
        .set_property(TAB_NAME, &atomic_lib::Value::String("Fresh answer".into()))
        .expect("name");
    fresh.commit();

    db.put_loro_snapshot(subject, fresh.export_snapshot(), None, Some(true))
        .await
        .expect("replace");
    let stored = stored_row(&db, subject).await;
    assert!(stored.contains("Fresh answer"), "got: {stored}");
    assert!(
        !stored.contains("Only in the old document"),
        "a replace kept the old document's value: {stored}"
    );

    // In a batch too, and only for the entry that says so.
    open.set_property(TAB_NAME, &atomic_lib::Value::String("Old again".into()))
        .expect("rename");
    open.commit();
    let snapshots =
        js_sys::Array::of1(&js_sys::Uint8Array::from(open.export_snapshot().as_slice()));
    db.put_loro_snapshots(
        vec![subject.to_string()],
        snapshots,
        js_sys::Array::new(),
        Some(js_sys::Array::of1(&JsValue::TRUE)),
    )
    .await
    .expect("batch replace");
    let stored = stored_row(&db, subject).await;
    assert!(
        stored.contains("Old again") && stored.contains("Only in the old document"),
        "got: {stored}"
    );
    assert!(!stored.contains("Fresh answer"), "got: {stored}");
}

/// A deletes a note and makes it again as a new document; C, which still holds
/// the deleted note, pulls both. The import reports the note as replaced, so
/// the tab drops its open copy and reads the stored document
/// (`Store.mergeFromLocalDatabase`). The tab's next write then descends from
/// the re-creation, and what is stored holds it and the tab's new edit, and
/// nothing of the deleted note.
#[wasm_bindgen_test]
async fn a_pull_reports_a_recreated_subject_as_replaced() {
    use atomic_lib::loro::AtomicLoroDoc;
    use wasm_bindgen::JsCast;

    const THIRD: &str = "0505050505050505050505050505050505050505050505050505050505050505";
    let drive = "did:ad:vaultrecreatetest";
    let note = "did:ad:vaultrecreatenote";
    let key = vault_generate_key();
    async fn export(
        db: &ClientDb,
        drive: &str,
        key: &[u8],
        segment: u32,
        has_checkpoint: bool,
    ) -> JsValue {
        let out = db
            .vault_export(
                drive,
                key,
                1,
                PSEUDONYM,
                DEVICE,
                segment,
                1,
                has_checkpoint,
                JsValue::UNDEFINED,
                None,
                JsValue::UNDEFINED,
            )
            .await
            .expect("export");
        assert!(!out.is_null(), "segment {segment} exported nothing");
        db.vault_commit_segment(PSEUDONYM, DEVICE, segment)
            .expect("commit");
        sealed_object(&out).1
    }

    let a = ClientDb::new_in_memory(None).await.expect("in-memory db");
    a.put_resource(&format!(r#"{{"@id":"{drive}","{TAB_NAME}":"Drive"}}"#))
        .await
        .expect("seed the drive");
    a.put_resource(&format!(
        r#"{{"@id":"{note}","{parent}":"{drive}","{TAB_NAME}":"Shared note","{TAB_DESCRIPTION}":"Only in the deleted note"}}"#,
        parent = atomic_lib::urls::PARENT,
    ))
    .await
    .expect("seed the note");
    let checkpoint = export(&a, drive, &key, 1, false).await;

    let c = ClientDb::new_in_memory(None).await.expect("in-memory db");
    c.vault_import(
        &key,
        1,
        PSEUDONYM,
        THIRD,
        js_sys::Array::of1(&checkpoint).into(),
        None,
    )
    .await
    .expect("restore");
    assert!(stored_row(&c, note)
        .await
        .contains("Only in the deleted note"));

    a.remove_resource(note, None).await.expect("delete");
    let deletion = export(&a, drive, &key, 2, true).await;
    let again = AtomicLoroDoc::new();
    again
        .set_property(
            atomic_lib::urls::PARENT,
            &atomic_lib::Value::AtomicUrl(drive.into()),
        )
        .expect("parent");
    again
        .set_property(TAB_NAME, &atomic_lib::Value::String("Made again".into()))
        .expect("name");
    again.commit();
    a.put_loro_snapshot(note, again.export_snapshot(), None, Some(true))
        .await
        .expect("re-create");
    let recreation = export(&a, drive, &key, 3, true).await;

    let summary = c
        .vault_import(
            &key,
            1,
            PSEUDONYM,
            THIRD,
            js_sys::Array::of2(&deletion, &recreation).into(),
            None,
        )
        .await
        .expect("pull");
    // Reported in the store's own spelling, as `changedSubjects` is.
    let replaced = strings(&summary, "replacedSubjects");
    assert!(
        replaced.len() == 1 && replaced[0].ends_with(":vaultrecreatenote"),
        "got: {replaced:?}"
    );
    assert!(strings(&summary, "changedSubjects").contains(&replaced[0]));
    assert!(strings(&summary, "removedSubjects").is_empty());

    // What the tab holds after it read the stored document, plus its edit.
    let open = AtomicLoroDoc::from_snapshot(
        &c.get_loro_snapshot(note)
            .expect("snapshot")
            .unchecked_into::<js_sys::Uint8Array>()
            .to_vec(),
    )
    .expect("doc");
    open.set_property(
        TAB_DESCRIPTION,
        &atomic_lib::Value::String("Edited on c".into()),
    )
    .expect("describe");
    open.commit();
    c.put_loro_snapshot(note, open.export_snapshot(), None, None)
        .await
        .expect("save");
    let stored = stored_row(&c, note).await;
    assert!(
        stored.contains("Made again") && stored.contains("Edited on c"),
        "got: {stored}"
    );
    assert!(
        !stored.contains("Only in the deleted note") && !stored.contains("Shared note"),
        "the deleted note leaked into its re-creation: {stored}"
    );
}

/// A checkpoint larger than one object crosses the boundary as a head plus
/// parts that JS fetches one by one, each handed over once, and the head and
/// parts import into a fresh store. Ceilings are tiny so a test drive splits.
#[wasm_bindgen_test]
async fn a_checkpoint_in_parts_crosses_the_boundary_part_by_part() {
    use wasm_bindgen::JsCast;

    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let drive = "did:ad:vaultpartstest";
    let long = "spans parts ".repeat(800);
    db.put_resource(&format!(
        r#"{{"@id":"{drive}","https://atomicdata.dev/properties/description":"{long}"}}"#
    ))
    .await
    .expect("seed a resource larger than a part");

    let get = |value: &JsValue, name: &str| {
        js_sys::Reflect::get(value, &JsValue::from_str(name)).expect(name)
    };
    let split_of = |max_parts: f64| -> JsValue {
        let split = js_sys::Object::new();
        for (name, value) in [
            ("maxObjectBytes", 2048.0),
            ("partBytes", 1024.0),
            ("maxParts", max_parts),
        ] {
            js_sys::Reflect::set(&split, &JsValue::from_str(name), &value.into()).unwrap();
        }
        split.into()
    };
    let split = split_of(64.0);
    let key = vault_generate_key();
    let out = db
        .vault_export(
            drive,
            &key,
            1,
            PSEUDONYM,
            DEVICE,
            1,
            1,
            false,
            JsValue::UNDEFINED,
            None,
            split,
        )
        .await
        .expect("export");
    assert_eq!(get(&out, "tooLarge").as_bool(), Some(false));
    let head = get(&out, "sealed")
        .unchecked_into::<js_sys::Uint8Array>()
        .to_vec();
    assert_eq!(head[0], 2, "a head is sealed under envelope version 2");
    let parts = js_sys::Array::from(&get(&out, "parts"));
    assert!(parts.length() > 3, "{} parts", parts.length());

    let objects = js_sys::Array::new();
    let mut total = head.len() as f64;
    for part in parts.iter() {
        let object_key = get(&part, "objectKey").as_string().unwrap();
        assert!(object_key.contains("/checkpoints/ckpt-000001.image/"));
        let sealed = db.vault_export_part(&object_key).expect("a part");
        assert_eq!(
            sealed.length() as f64,
            get(&part, "sealedLength").as_f64().unwrap()
        );
        assert!(sealed.length() <= 2048);
        total += sealed.length() as f64;
        assert!(
            db.vault_export_part(&object_key).is_err(),
            "a part is handed over once"
        );
        let object = js_sys::Object::new();
        js_sys::Reflect::set(&object, &JsValue::from_str("objectKey"), &object_key.into()).unwrap();
        js_sys::Reflect::set(&object, &JsValue::from_str("sealed"), &sealed).unwrap();
        objects.push(&object);
    }
    assert_eq!(get(&out, "bytes").as_f64(), Some(total));
    assert_eq!(get(&out, "maxBytes").as_f64(), Some(64.0 * 1024.0));
    db.vault_export_close(&get(&out, "objectKey").as_string().unwrap());

    let head_object = js_sys::Object::new();
    js_sys::Reflect::set(
        &head_object,
        &JsValue::from_str("objectKey"),
        &JsValue::from_str(&format!("vault/{PSEUDONYM}/checkpoints/ckpt-000001.loro")),
    )
    .unwrap();
    js_sys::Reflect::set(
        &head_object,
        &JsValue::from_str("sealed"),
        &js_sys::Uint8Array::from(head.as_slice()),
    )
    .unwrap();
    objects.push(&head_object);

    let fresh = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let summary = fresh
        .vault_import(&key, 1, PSEUDONYM, DEVICE, objects.into(), None)
        .await
        .expect("a checkpoint in parts restores");
    assert_eq!(get(&summary, "objectsUnreadable").as_f64(), Some(0.0));
    let restored = fresh
        .get_resource(drive)
        .await
        .expect("lookup")
        .as_string()
        .unwrap_or_default();
    assert!(restored.contains(&long), "the whole value comes back");

    // Beyond the parts allowed: nothing sealed, nothing handed over.
    let tight = split_of(2.0);
    let refused = db
        .vault_export(
            drive,
            &key,
            1,
            PSEUDONYM,
            DEVICE,
            1,
            1,
            false,
            JsValue::UNDEFINED,
            None,
            tight,
        )
        .await
        .expect("export");
    assert_eq!(get(&refused, "tooLarge").as_bool(), Some(true));
    assert!(get(&refused, "bytes").as_f64().unwrap() > 2048.0);
    assert_eq!(
        get(&refused, "sealed")
            .unchecked_into::<js_sys::Uint8Array>()
            .length(),
        0
    );
}

/// Tiny ceilings, so a test drive is cut into several parts.
fn tiny_split() -> JsValue {
    let split = js_sys::Object::new();
    for (name, value) in [
        ("maxObjectBytes", 2048.0),
        ("partBytes", 1024.0),
        ("maxParts", 64.0),
    ] {
        js_sys::Reflect::set(&split, &JsValue::from_str(name), &value.into()).unwrap();
    }
    split.into()
}

fn field(value: &JsValue, name: &str) -> JsValue {
    js_sys::Reflect::get(value, &JsValue::from_str(name)).expect(name)
}

fn import_object(object_key: &str, sealed: &js_sys::Uint8Array) -> js_sys::Object {
    let object = js_sys::Object::new();
    js_sys::Reflect::set(&object, &JsValue::from_str("objectKey"), &object_key.into()).unwrap();
    js_sys::Reflect::set(&object, &JsValue::from_str("sealed"), sealed).unwrap();
    object
}

/// Two drives backing up at once on one database (the backup lock is per
/// drive): each export keeps its own parts. Fetching them interleaved, and
/// closing one export, leaves the other's parts in place, and both restore.
#[wasm_bindgen_test]
async fn two_drives_exporting_in_parts_at_once_keep_their_own_parts() {
    use wasm_bindgen::JsCast;

    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let key = vault_generate_key();
    let drives = [
        ("did:ad:vaultpartsfirst", "pseudonymfirst", "first drive "),
        (
            "did:ad:vaultpartssecond",
            "pseudonymsecond",
            "second drive ",
        ),
    ];
    let mut exports = Vec::new();
    for (drive, pseudonym, text) in drives {
        let long = text.repeat(700);
        db.put_resource(&format!(
            r#"{{"@id":"{drive}","https://atomicdata.dev/properties/description":"{long}"}}"#
        ))
        .await
        .expect("seed a resource larger than a part");
        // Both exported before either hands a part over.
        let out = db
            .vault_export(
                drive,
                &key,
                1,
                pseudonym,
                DEVICE,
                1,
                1,
                false,
                JsValue::UNDEFINED,
                None,
                tiny_split(),
            )
            .await
            .expect("export");
        let parts: Vec<(String, f64)> = js_sys::Array::from(&field(&out, "parts"))
            .iter()
            .map(|part| {
                (
                    field(&part, "objectKey").as_string().unwrap(),
                    field(&part, "sealedLength").as_f64().unwrap(),
                )
            })
            .collect();
        assert!(parts.len() > 3, "{} parts", parts.len());
        let head_key = field(&out, "objectKey").as_string().unwrap();
        assert!(head_key.starts_with(&format!("vault/{pseudonym}/")));
        let head = field(&out, "sealed").unchecked_into::<js_sys::Uint8Array>();
        exports.push((
            drive,
            pseudonym,
            long,
            head_key,
            head,
            parts,
            js_sys::Array::new(),
        ));
    }

    // Interleaved: a part of one, then a part of the other.
    for (_, _, _, _, _, parts, objects) in &exports {
        let (object_key, length) = &parts[0];
        let sealed = db.vault_export_part(object_key).expect("its own part");
        assert_eq!(sealed.length() as f64, *length);
        objects.push(&import_object(object_key, &sealed));
    }
    // A new pass of the first drive drops what that drive's last pass left,
    // and nothing of the second drive's.
    let (drive, pseudonym, ..) = exports[0];
    db.vault_export(
        drive,
        &key,
        1,
        pseudonym,
        DEVICE,
        1,
        1,
        false,
        JsValue::UNDEFINED,
        None,
        tiny_split(),
    )
    .await
    .expect("export again");
    // Closing the first drive's export leaves the second's parts.
    db.vault_export_close(&exports[0].3);
    assert!(db.vault_export_part(&exports[0].5[1].0).is_err());
    let (_, _, _, head_key, _, parts, objects) = &exports[1];
    for (object_key, length) in &parts[1..] {
        let sealed = db.vault_export_part(object_key).expect("its own part");
        assert_eq!(sealed.length() as f64, *length);
        objects.push(&import_object(object_key, &sealed));
    }
    db.vault_export_close(head_key);

    // The second drive, whose parts were all handed over, restores whole.
    let (drive, pseudonym, long, head_key, head, _, objects) = &exports[1];
    objects.push(&import_object(head_key, head));
    let fresh = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let summary = fresh
        .vault_import(&key, 1, pseudonym, DEVICE, objects.into(), None)
        .await
        .expect("restores");
    assert_eq!(field(&summary, "objectsUnreadable").as_f64(), Some(0.0));
    let restored = fresh
        .get_resource(drive)
        .await
        .expect("lookup")
        .as_string()
        .unwrap_or_default();
    assert!(
        restored.contains(long.as_str()),
        "the whole value comes back"
    );
}

/// Two drives exporting at once, each completing: every part of each comes
/// back from its own export, and both restore.
#[wasm_bindgen_test]
async fn two_drives_interleaved_both_complete() {
    use wasm_bindgen::JsCast;

    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let key = vault_generate_key();
    let mut exports = Vec::new();
    for (drive, pseudonym, text) in [
        ("did:ad:vaultbotha", "pseudonymbotha", "drive a "),
        ("did:ad:vaultbothb", "pseudonymbothb", "drive b "),
    ] {
        let long = text.repeat(700);
        db.put_resource(&format!(
            r#"{{"@id":"{drive}","https://atomicdata.dev/properties/description":"{long}"}}"#
        ))
        .await
        .expect("seed");
        let out = db
            .vault_export(
                drive,
                &key,
                1,
                pseudonym,
                DEVICE,
                1,
                1,
                false,
                JsValue::UNDEFINED,
                None,
                tiny_split(),
            )
            .await
            .expect("export");
        let parts: Vec<(String, f64)> = js_sys::Array::from(&field(&out, "parts"))
            .iter()
            .map(|part| {
                (
                    field(&part, "objectKey").as_string().unwrap(),
                    field(&part, "sealedLength").as_f64().unwrap(),
                )
            })
            .collect();
        let head_key = field(&out, "objectKey").as_string().unwrap();
        let head = field(&out, "sealed").unchecked_into::<js_sys::Uint8Array>();
        exports.push((
            drive,
            pseudonym,
            long,
            head_key,
            head,
            parts,
            js_sys::Array::new(),
        ));
    }
    let most = exports.iter().map(|e| e.5.len()).max().unwrap();
    for index in 0..most {
        for (_, _, _, _, _, parts, objects) in &exports {
            if let Some((object_key, length)) = parts.get(index) {
                let sealed = db.vault_export_part(object_key).expect("its own part");
                assert_eq!(sealed.length() as f64, *length);
                objects.push(&import_object(object_key, &sealed));
            }
        }
    }
    for (drive, pseudonym, long, head_key, head, _, objects) in &exports {
        db.vault_export_close(head_key);
        objects.push(&import_object(head_key, head));
        let fresh = ClientDb::new_in_memory(None).await.expect("in-memory db");
        let summary = fresh
            .vault_import(&key, 1, pseudonym, DEVICE, objects.into(), None)
            .await
            .expect("restores");
        assert_eq!(field(&summary, "objectsUnreadable").as_f64(), Some(0.0));
        let restored = fresh
            .get_resource(drive)
            .await
            .expect("lookup")
            .as_string()
            .unwrap_or_default();
        assert!(restored.contains(long.as_str()), "{drive} comes back whole");
    }
}

/// A browser writes at most 8 parts of 32 MiB, whatever the control plane
/// allows, and says so: `maxBytes` is what JS shows as the limit.
#[wasm_bindgen_test]
async fn a_browser_writes_at_most_eight_parts() {
    use atomic_lib::vault::parts::{ObjectSplit, MAX_PARTS, PART_BYTES, READ_MAX_BYTES};

    assert_eq!(MAX_PARTS, 8);
    assert_eq!(ObjectSplit::hosted(32).max_parts, 8);
    assert_eq!(ObjectSplit::hosted(4).max_parts, 4);
    assert!(READ_MAX_BYTES >= u64::from(MAX_PARTS) * PART_BYTES as u64);

    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let drive = "did:ad:vaultlimittest";
    db.put_resource(&format!(
        r#"{{"@id":"{drive}","https://atomicdata.dev/properties/name":"Limit"}}"#
    ))
    .await
    .expect("seed");
    let out = db
        .vault_export(
            drive,
            &vault_generate_key(),
            1,
            PSEUDONYM,
            DEVICE,
            1,
            1,
            false,
            JsValue::UNDEFINED,
            None,
            JsValue::from_f64(32.0),
        )
        .await
        .expect("export");
    assert_eq!(
        field(&out, "maxBytes").as_f64(),
        Some(8.0 * 32.0 * 1024.0 * 1024.0)
    );
}

/// The database chooses the lane, keeps it while nobody else writes it, and
/// takes another one when the vault holds a segment this database never sent.
#[wasm_bindgen_test]
async fn a_database_keeps_its_lane_until_somebody_else_writes_it() {
    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    let ask = |heads: &[(&str, f64)]| {
        let map = js_sys::Object::new();
        for (lane, segment) in heads {
            js_sys::Reflect::set(&map, &(*lane).into(), &(*segment).into()).unwrap();
        }
        let own = db.vault_lane(PSEUDONYM, map.into()).expect("lane");
        js_sys::Reflect::get(&own, &"lane".into())
            .unwrap()
            .as_string()
            .expect("a lane")
    };

    let lane = ask(&[(DEVICE, 4.0)]);
    assert_eq!(lane.len(), 64);
    assert_eq!(ask(&[(DEVICE, 5.0)]), lane);
    assert_ne!(ask(&[(DEVICE, 5.0), (&lane, 1.0)]), lane);
}
