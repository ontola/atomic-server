use super::*;
use crate::host::{test_support::Device, NoPush};
use serde_json::json;

async fn thing(d: &Device, name: &str) -> String {
    d.store
        .create_resource(urls::CLASS, &d.drive, name, None)
        .await
        .unwrap()
}

#[tokio::test]
async fn entries_on_named_pages_are_added_changed_removed_and_put_back() {
    let d = Device::new().await;
    let baby = thing(&d, "Baby").await;
    let feed = json!({"t": "Feed", "kind": "feed", "start": 1000, "ml": 90});
    let a = append_log_entry(&d.node, &NoPush, &baby, &feed, Some("2026-12-06"), None)
        .await
        .unwrap();
    let b = append_log_entry(
        &d.node,
        &NoPush,
        &baby,
        &json!({"kind": "sleep", "start": 2000}),
        Some("2026-12-06"),
        None,
    )
    .await
    .unwrap();
    let c = append_log_entry(
        &d.node,
        &NoPush,
        &baby,
        &json!({"kind": "diaper", "start": 3000}),
        Some("2026-12-07"),
        None,
    )
    .await
    .unwrap();
    // Same day, same page; the next day a page of its own.
    assert_eq!(split_id(&a).unwrap().0, split_id(&b).unwrap().0);
    assert_ne!(split_id(&a).unwrap().0, split_id(&c).unwrap().0);

    let all = recent_log_entries(&d.store, &baby, 10).await.unwrap();
    assert_eq!(all.len(), 3);
    let first = all.iter().find(|e| e["id"] == json!(a)).unwrap();
    assert_eq!(first["kind"], json!("feed"));
    assert_eq!(first["ml"], json!(90));
    assert_eq!(first["t"], json!("Feed"));
    let me = d.store.get_default_agent().unwrap().subject.to_string();
    assert_eq!(first["a"], json!(me));

    // Change: the fields are replaced, author and createdAt stay.
    let before_c = first["c"].clone();
    put_log_entry(
        &d.node,
        &NoPush,
        &b,
        &json!({"kind": "sleep", "start": 2000, "end": 2500}),
    )
    .await
    .unwrap();
    let all = recent_log_entries(&d.store, &baby, 10).await.unwrap();
    let sleep = all.iter().find(|e| e["id"] == json!(b)).unwrap();
    assert_eq!(sleep["end"], json!(2500));
    assert_eq!(sleep["a"], json!(me));
    assert_eq!(
        all.iter().find(|e| e["id"] == json!(a)).unwrap()["c"],
        before_c
    );

    // Remove, and put back under the same id (undo).
    remove_log_entry(&d.node, &NoPush, &a).await.unwrap();
    remove_log_entry(&d.node, &NoPush, &a).await.unwrap();
    assert_eq!(
        recent_log_entries(&d.store, &baby, 10).await.unwrap().len(),
        2
    );
    put_log_entry(&d.node, &NoPush, &a, &feed).await.unwrap();
    let all = recent_log_entries(&d.store, &baby, 10).await.unwrap();
    assert_eq!(all.len(), 3);
    assert!(all.iter().any(|e| e["id"] == json!(a)));

    // The window: the newest two.
    assert_eq!(
        recent_log_entries(&d.store, &baby, 2).await.unwrap().len(),
        2
    );
}

#[tokio::test]
async fn a_given_key_is_kept_so_two_devices_migrating_agree() {
    let d = Device::new().await;
    let baby = thing(&d, "Baby").await;
    let id = append_log_entry(
        &d.node,
        &NoPush,
        &baby,
        &json!({"kind": "feed"}),
        None,
        Some("19aa-0001"),
    )
    .await
    .unwrap();
    assert!(id.ends_with("#19aa-0001"), "{id}");
    // The same key again replaces, it does not add.
    append_log_entry(
        &d.node,
        &NoPush,
        &baby,
        &json!({"kind": "feed", "ml": 5}),
        None,
        Some("19aa-0001"),
    )
    .await
    .unwrap();
    let all = recent_log_entries(&d.store, &baby, 10).await.unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(all[0]["ml"], json!(5));
}

#[tokio::test]
async fn bad_input_is_refused() {
    let d = Device::new().await;
    let baby = thing(&d, "Baby").await;
    assert!(
        append_log_entry(&d.node, &NoPush, &baby, &json!([1]), None, None)
            .await
            .is_err()
    );
    assert!(put_log_entry(&d.node, &NoPush, "no-hash", &json!({}))
        .await
        .is_err());
}

/// What an entry costs, against a resource of its own (`planning/chat-log.md`
/// measured about 7.6 KB per small resource). Run with `--nocapture`.
async fn loro_bytes(d: &Device) -> u64 {
    crate::host::store_stats::store_stats(&d.store, None)
        .await
        .unwrap()["loro_bytes"]
        .as_u64()
        .unwrap()
}

#[tokio::test]
async fn an_entry_costs_tens_of_bytes() {
    for per_page in [15i64] {
        let d = Device::new().await;
        let baby = thing(&d, "Baby").await;
        let me = d.store.get_default_agent().unwrap().subject.to_string();
        let before = loro_bytes(&d).await;
        let n = 300;
        for i in 0..n {
            let day = format!("2026-12-{:02}", 1 + i / per_page);
            append_log_entry(
            &d.node,
            &NoPush,
            &baby,
            &json!({"t": "Feed", "kind": "feed", "start": 1_780_000_000_000i64 + i * 3_600_000, "end": 1_780_000_000_000i64 + i * 3_600_000 + 1_200_000, "a": me}),
            Some(&day),
            None,
        )
        .await
        .unwrap();
        }
        let per = (loro_bytes(&d).await - before) / n as u64;
        println!("{per_page} per page: snapshot bytes per entry: {per}");
        assert!(per < 400, "{per} bytes per entry");
    }
}
