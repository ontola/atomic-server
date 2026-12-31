//! What restoring a drive from its vault costs, for a made-up drive of a
//! realistic shape: table rows, documents, a checkpoint and later packs.
//!
//! `#[ignore]`: a measurement to re-run when the import path changes. Run with
//! `cargo test --features db-redb --release --test vault_restore_cost -- --ignored --nocapture`.
use atomic_lib::db::Db;
use atomic_lib::storelike::Storelike;
use atomic_lib::vault::dek::DriveVaultKey;
use atomic_lib::vault::store::MemoryVaultStore;
use atomic_lib::vault::sync::{
    commit_lane_state, drive_prefix, export_vault_segment, import_vault_batch_into,
    CheckpointPolicy, HistoryKeep,
};
use atomic_lib::{urls, Subject, Value};
use std::collections::BTreeMap;
use std::time::Instant;

const FOLDER: &str = "https://atomicdata.dev/classes/Folder";
const PSEUDONYM: &str = "benchpseudonym";
const DEVICE: &str = "aa";
const WORDS: &[&str] = &[
    "planning", "budget", "meeting", "customer", "invoice", "design", "review", "server", "backup",
    "release", "schedule", "contract", "garden", "research", "summary", "travel",
];

fn prose(seed: usize, words: usize) -> String {
    let mut x = seed as u64 * 7919 + 13;
    (0..words)
        .map(|i| {
            x = x
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let word = WORDS[(x >> 33) as usize % WORDS.len()];
            if i % 5 == 0 {
                format!("{word}{}", (x >> 40) % 900)
            } else {
                word.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

async fn edit(store: &Db, raw: &str, text: String) {
    let subject = Subject::from_raw(raw, store.get_base_domain().as_deref());
    let mut resource = store.get_resource(&subject).await.unwrap();
    let doc = resource.build_state_doc().unwrap();
    doc.set_property(urls::DESCRIPTION, &Value::Markdown(text))
        .unwrap();
    doc.commit_with_message("edit");
    resource.apply_state_doc(doc).unwrap();
    store
        .add_resource_opts(&resource, false, true, true)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore]
async fn vault_restore_cost() {
    let sizes = std::env::var("RESTORE_SIZES").unwrap_or_else(|_| "300,1000,3000".into());
    println!("\n| resources | packs | sealed bytes | import, no drive named ms | import, drive named ms |");
    println!("| --- | --- | --- | --- | --- |");
    for n in sizes.split(',').map(|s| s.parse::<usize>().unwrap()) {
        let store = Db::init_temp(&format!("restore_src_{n}")).await.unwrap();
        let (_agent, drive) = store.setup("alice").await.unwrap();
        let drive_subject = Subject::from_raw(&drive, store.get_base_domain().as_deref());
        let mut subjects = Vec::new();
        for i in 0..n {
            let s = store
                .create_resource(FOLDER, &drive, &format!("{} {i}", prose(i, 3)), None)
                .await
                .unwrap();
            // One in ten is a document of about 5 KB, the rest a short row.
            edit(&store, &s, prose(i, if i % 10 == 0 { 700 } else { 12 })).await;
            subjects.push(s);
        }
        let key = DriveVaultKey::from_bytes([5u8; 32], 1);
        let vault = MemoryVaultStore::new();
        let policy = CheckpointPolicy {
            max_segments: 1000,
            bytes_ratio: 1e9,
            history: HistoryKeep::Full,
        };
        let mut bytes = 0;
        // The checkpoint, then 40 packs of 10 edits each.
        for pass in 0..=40usize {
            if pass > 0 {
                for e in 0..10 {
                    let i = (pass * 31 + e * 7) % n;
                    edit(&store, &subjects[i], prose(pass * 1000 + e, 40)).await;
                }
            }
            let segment = pass.max(1) as u32;
            let summary = export_vault_segment(
                &store,
                &drive_subject,
                &key,
                &vault,
                PSEUDONYM,
                DEVICE,
                segment,
                1,
                pass > 0,
                &BTreeMap::new(),
                policy,
            )
            .await
            .unwrap()
            .unwrap();
            commit_lane_state(&store, PSEUDONYM, DEVICE, segment).unwrap();
            bytes += summary.sealed_bytes;
        }
        let mut ms = Vec::new();
        for named in [false, true] {
            let sink = Db::init_temp(&format!("restore_sink_{n}_{named}"))
                .await
                .unwrap();
            let t = Instant::now();
            let summary = import_vault_batch_into(
                &sink,
                &key,
                &vault,
                &drive_prefix(PSEUDONYM),
                Some((PSEUDONYM, "bb")),
                named.then_some(&drive_subject),
            )
            .await
            .unwrap();
            ms.push(t.elapsed().as_millis());
            assert_eq!(summary.objects_unreadable, 0);
            assert!(summary.resources_restored >= n);
            assert!(sink
                .get_resource(&Subject::from_raw(&subjects[n - 1], None))
                .await
                .is_ok());
        }
        println!("| {n} | 41 | {bytes} | {} | {} |", ms[0], ms[1]);
    }
}
