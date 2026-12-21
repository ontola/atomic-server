//! How much a class collection with many members costs to page.
//!
//! The `commits` collection on a long-running server (atomicdata.dev) has
//! hundreds of thousands of rows, and its first page took about 20 s: every
//! row outside the page was still loaded and rights-checked to produce
//! `totalMembers`. These tests pin the work a page does to the page, not to
//! the collection.

use super::*;
use crate::{agents::ForAgent, urls, Value};

/// A public parent, `targets` resources under it and `commits` legacy commit
/// rows about them, the shape of atomicdata.dev's `/commits`. Written in one
/// transaction, with indexes, so a large fixture builds in seconds.
async fn commits_fixture(id: &str, targets: usize, commits: usize) -> Db {
    let store = Db::init_temp(id).await.unwrap();
    let base = "https://localhost";
    let public_parent = format!("{base}/public-things");
    let mut transaction = Transaction::new();

    let mut parent = Resource::new(public_parent.clone());
    parent
        .set_unsafe(
            urls::READ.into(),
            Value::ResourceArray(vec![urls::PUBLIC_AGENT.into()]),
        )
        .unwrap();
    parent
        .set_unsafe(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::FOLDER.into()]),
        )
        .unwrap();
    let mut rows = vec![parent];

    for i in 0..targets {
        let mut target = Resource::new(format!("{base}/things/{i}"));
        target
            .set_unsafe(
                urls::PARENT.into(),
                Value::AtomicUrl(public_parent.clone().into()),
            )
            .unwrap();
        target
            .set_unsafe(urls::NAME.into(), Value::String(format!("thing {i}")))
            .unwrap();
        rows.push(target);
    }

    for i in 0..commits {
        let mut commit = Resource::new(format!("{base}/commits/sig{i:08}"));
        commit
            .set_unsafe(
                urls::IS_A.into(),
                Value::ResourceArray(vec![urls::COMMIT.into()]),
            )
            .unwrap();
        commit
            .set_unsafe(
                urls::SUBJECT.into(),
                Value::AtomicUrl(format!("{base}/things/{}", i % targets.max(1)).into()),
            )
            .unwrap();
        commit
            .set_unsafe(
                urls::CREATED_AT.into(),
                Value::Timestamp(1_600_000_000_000 + i as i64),
            )
            .unwrap();
        commit
            .set_unsafe(urls::SIGNATURE.into(), Value::String(format!("sig{i:08}")))
            .unwrap();
        commit
            .set_unsafe(
                urls::SIGNER.into(),
                Value::AtomicUrl("did:ad:agent:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into()),
            )
            .unwrap();
        rows.push(commit);
    }

    for row in &rows {
        store.add_resource_tx(row, &mut transaction).unwrap();
        for atom in row.to_atoms() {
            store
                .add_atom_to_index(&atom, row, &mut transaction)
                .unwrap();
        }
    }
    store.apply_transaction(&mut transaction).unwrap();
    store
}

fn commits_page(
    store: &Db,
    page_size: usize,
    current_page: usize,
) -> crate::collections::CollectionBuilder {
    let mut builder =
        crate::collections::CollectionBuilder::class_collection(urls::COMMIT, "commits", store)
            .unwrap();
    builder.page_size = page_size;
    builder.current_page = current_page;
    builder
}

/// Wall-clock numbers for the commit message, not a gate:
/// `COMMITS=200000 cargo test -p atomic_lib --features db-redb --release --lib
/// collection_perf_test::bench_commits_collection -- --ignored --nocapture`
#[tokio::test]
#[ignore]
async fn bench_commits_collection() {
    let commits: usize = std::env::var("COMMITS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(20_000);
    let started = std::time::Instant::now();
    let store = commits_fixture("bench_commits_collection", 2_000, commits).await;
    println!("fixture: {commits} commits in {:?}", started.elapsed());

    for (label, agent) in [("public", ForAgent::Public), ("sudo", ForAgent::Sudo)] {
        // Page 0 twice: the second one is served with the count already known.
        for current_page in [0, 0, 1] {
            store.reset_fetch_counters();
            let started = std::time::Instant::now();
            let collection = crate::collections::Collection::collect_members(
                &store,
                commits_page(&store, 30, current_page),
                &agent,
            )
            .await
            .unwrap();
            println!(
                "{label} page {current_page}: {:?}, {} members, total {}, {} shallow loads",
                started.elapsed(),
                collection.members.len(),
                collection.total_items,
                store.get_resource_shallow_call_count(),
            );
        }
    }
}

async fn first_page(store: &Db, agent: &ForAgent) -> (crate::collections::Collection, usize) {
    store.reset_fetch_counters();
    let collection =
        crate::collections::Collection::collect_members(store, commits_page(store, 30, 0), agent)
            .await
            .unwrap();
    (collection, store.get_resource_shallow_call_count())
}

/// A repeated first page costs the page, not the collection, until a write.
#[tokio::test]
async fn first_page_of_a_large_collection_loads_only_the_page() {
    let commits = 2_000;
    let targets = 50;
    let store = commits_fixture("commits_page_loads", targets, commits).await;

    // Cold: every commit is still checked, so the total stays exact, but a
    // commit target is read once, not once per commit about it.
    let (cold, loads) = first_page(&store, &ForAgent::Public).await;
    assert_eq!(cold.members.len(), 30);
    assert_eq!(cold.total_items, commits, "every commit is public");
    assert!(
        loads <= commits + 2 * targets + 30,
        "cold page loaded {loads} resources for {commits} commits about {targets} resources"
    );

    // Warm: nothing was written, so the count stands and only the page is read.
    let (warm, loads) = first_page(&store, &ForAgent::Public).await;
    assert_eq!(warm.members, cold.members);
    assert_eq!(warm.total_items, commits);
    assert!(
        loads <= 3 * 30,
        "a repeated page of 30 out of {commits} loaded {loads} resources: the page's cost must not grow with the collection"
    );

    // Other pages and agents have their own count.
    let (sudo, _) = first_page(&store, &ForAgent::Sudo).await;
    assert_eq!(sudo.total_items, commits);

    // The sorted index path, newest first, the same way.
    let newest = || {
        let mut builder = commits_page(&store, 30, 0);
        builder.sort_by = Some(urls::CREATED_AT.into());
        builder.sort_desc = true;
        // What the server scopes `/commits` to (`drive_prefix_from_subject`).
        builder.drive = Some("https://localhost".into());
        builder
    };
    let cold = crate::collections::Collection::collect_members(&store, newest(), &ForAgent::Public)
        .await
        .unwrap();
    assert_eq!(cold.total_items, commits);
    assert_eq!(
        cold.members.first().map(String::as_str),
        Some(format!("internal:/commits/sig{:08}", commits - 1).as_str())
    );
    store.reset_fetch_counters();
    let warm = crate::collections::Collection::collect_members(&store, newest(), &ForAgent::Public)
        .await
        .unwrap();
    let loads = store.get_resource_shallow_call_count();
    assert_eq!(warm.members, cold.members);
    assert_eq!(warm.total_items, commits);
    assert!(
        loads <= 3 * 30,
        "a repeated sorted page loaded {loads} resources"
    );
}

/// A write that changes who may read members changes the count right away.
#[tokio::test]
async fn a_rights_change_recounts() {
    let commits = 300;
    let targets = 3;
    let store = commits_fixture("commits_page_recount", targets, commits).await;
    let (before, _) = first_page(&store, &ForAgent::Public).await;
    assert_eq!(before.total_items, commits);
    // Cached now.
    let (cached, loads) = first_page(&store, &ForAgent::Public).await;
    assert_eq!(cached.total_items, commits);
    assert!(loads <= 3 * 30, "warm page loaded {loads}");

    // Move one target out of the public folder: its commits become private.
    let private_parent = Resource::new("https://localhost/private-things".to_string());
    store
        .add_resource_opts(&private_parent, false, true, true)
        .await
        .unwrap();
    let mut target = store
        .get_resource_shallow(&"https://localhost/things/0".into())
        .unwrap();
    target
        .set_unsafe(
            urls::PARENT.into(),
            Value::AtomicUrl("https://localhost/private-things".into()),
        )
        .unwrap();
    store
        .add_resource_opts(&target, false, true, true)
        .await
        .unwrap();

    let (after, _) = first_page(&store, &ForAgent::Public).await;
    assert_eq!(
        after.total_items,
        commits - commits / targets,
        "commits about the now-private resource no longer count"
    );
    assert!(after.members.iter().all(|m| {
        let row = store.get_resource_shallow(&m.as_str().into()).unwrap();
        row.get(urls::SUBJECT).unwrap().to_string() != "https://localhost/things/0"
    }));
}
