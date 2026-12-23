//! How much a class collection with many members costs to page.
//!
//! The `commits` collection on a long-running server (atomicdata.dev) has
//! hundreds of thousands of rows, and its first page took about 20 s: every
//! row outside the page was still loaded and rights-checked to produce
//! `totalMembers`. A collection now stops counting at
//! [`COLLECTION_COUNT_LIMIT`] once its page is full. These tests pin the work
//! a page does to the page plus that limit, not to the collection.

use super::*;
use crate::{
    agents::ForAgent,
    collections::{Collection, CollectionBuilder, COLLECTION_COUNT_LIMIT},
    urls, Value,
};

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

fn commits_page(store: &Db, page_size: usize, current_page: usize) -> CollectionBuilder {
    let mut builder = CollectionBuilder::class_collection(urls::COMMIT, "commits", store).unwrap();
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
        for current_page in [0, 0, 1, 40] {
            store.reset_fetch_counters();
            let started = std::time::Instant::now();
            let collection =
                Collection::collect_members(&store, commits_page(&store, 30, current_page), &agent)
                    .await
                    .unwrap();
            println!(
                "{label} page {current_page}: {:?}, {} members, total {}{}, {} shallow loads",
                started.elapsed(),
                collection.members.len(),
                collection.total_items,
                if collection.total_items_is_lower_bound {
                    "+"
                } else {
                    ""
                },
                store.get_resource_shallow_call_count(),
            );
        }
    }
}

async fn page(store: &Db, builder: CollectionBuilder, agent: &ForAgent) -> (Collection, usize) {
    store.reset_fetch_counters();
    let collection = Collection::collect_members(store, builder, agent)
        .await
        .unwrap();
    (collection, store.get_resource_shallow_call_count())
}

async fn first_page(store: &Db, agent: &ForAgent) -> (Collection, usize) {
    page(store, commits_page(store, 30, 0), agent).await
}

/// The newest commits first, the way the server scopes `/commits`
/// (`drive_prefix_from_subject`): the sorted index path.
fn newest_commits(store: &Db, current_page: usize) -> CollectionBuilder {
    let mut builder = commits_page(store, 30, current_page);
    builder.sort_by = Some(urls::CREATED_AT.into());
    builder.sort_desc = true;
    builder.drive = Some("https://localhost".into());
    builder
}

/// What the resource a client receives says about the count.
async fn lower_bound_flag(store: &Db, collection: &Collection) -> Option<bool> {
    let response = collection.to_resource(store).await.unwrap();
    match response
        .to_single()
        .get(urls::COLLECTION_TOTAL_MEMBERS_IS_LOWER_BOUND)
    {
        Ok(Value::Boolean(flag)) => Some(*flag),
        Ok(other) => panic!("expected a boolean, got {other:?}"),
        Err(_) => None,
    }
}

/// A first page of a large collection counts up to the limit, not every
/// member, and says the count is a lower bound.
#[tokio::test]
async fn first_page_of_a_large_collection_counts_up_to_the_limit() {
    let commits = 2_000;
    let targets = 50;
    let store = commits_fixture("commits_page_loads", targets, commits).await;
    // A commit row, plus its target once (the rights memo), plus the page.
    let bound = COLLECTION_COUNT_LIMIT + 2 * targets + 3 * 30;
    // The first sorted query builds its index, a full pass once per filter
    // (not per page): build it before measuring.
    page(&store, newest_commits(&store, 1), &ForAgent::Sudo).await;

    for (label, builder) in [
        ("unsorted", commits_page(&store, 30, 0)),
        ("sorted", newest_commits(&store, 0)),
    ] {
        let (first, loads) = page(&store, builder, &ForAgent::Public).await;
        assert_eq!(first.members.len(), 30, "{label}");
        assert_eq!(first.total_items, COLLECTION_COUNT_LIMIT, "{label}");
        assert!(first.total_items_is_lower_bound, "{label}");
        assert_eq!(first.total_pages, COLLECTION_COUNT_LIMIT.div_ceil(30));
        assert!(
            loads <= bound,
            "{label}: a first page loaded {loads} resources for {commits} commits; \
             it must stop counting at {COLLECTION_COUNT_LIMIT}"
        );
        assert_eq!(
            lower_bound_flag(&store, &first).await,
            Some(true),
            "{label}"
        );
    }

    let (newest, _) = page(&store, newest_commits(&store, 0), &ForAgent::Public).await;
    assert_eq!(
        newest.members.first().map(String::as_str),
        Some(format!("internal:/commits/sig{:08}", commits - 1).as_str())
    );

    // Sudo reads no rows to count, but stops at the limit just the same.
    let (sudo, _) = first_page(&store, &ForAgent::Sudo).await;
    assert_eq!(sudo.total_items, COLLECTION_COUNT_LIMIT);
    assert!(sudo.total_items_is_lower_bound);
}

/// A page past the limit still has its members, and is no error.
#[tokio::test]
async fn a_page_past_the_limit_still_lists_its_members() {
    let commits = 2_000;
    let store = commits_fixture("commits_deep_page", 50, commits).await;

    for (label, builder) in [
        ("unsorted", commits_page(&store, 30, 40)),
        ("sorted", newest_commits(&store, 40)),
    ] {
        let (deep, _) = page(&store, builder, &ForAgent::Public).await;
        assert_eq!(deep.members.len(), 30, "{label}: page 40 has members");
        assert_eq!(deep.total_items, COLLECTION_COUNT_LIMIT, "{label}");
        assert!(deep.total_items_is_lower_bound, "{label}");
        assert_eq!(
            deep.total_pages, 42,
            "{label}: the page itself, and a next one since it is full"
        );
    }
    // The unsorted path pages in index order, here the commits' order.
    let (deep, _) = page(&store, commits_page(&store, 30, 40), &ForAgent::Public).await;
    assert_eq!(deep.members[0], "internal:/commits/sig00001200");

    // Past the last member: an empty page, not "Page number out of bounds".
    let (past, _) = page(&store, commits_page(&store, 30, 70), &ForAgent::Public).await;
    assert!(past.members.is_empty());
    assert_eq!(past.total_items, COLLECTION_COUNT_LIMIT);
}

/// Below the limit the count stays exact, and the flag stays off the
/// resource, so clients that don't know it read what they always did.
#[tokio::test]
async fn a_collection_below_the_limit_counts_exactly() {
    let store = commits_fixture("commits_page_exact", 3, 300).await;
    let (small, _) = first_page(&store, &ForAgent::Public).await;
    assert_eq!(small.total_items, 300);
    assert!(!small.total_items_is_lower_bound);
    assert_eq!(small.total_pages, 10);
    assert_eq!(lower_bound_flag(&store, &small).await, None);

    // Exactly the limit is still exact: nothing was left uncounted.
    let store = commits_fixture("commits_page_at_limit", 3, COLLECTION_COUNT_LIMIT).await;
    for builder in [commits_page(&store, 30, 0), newest_commits(&store, 0)] {
        let (at_limit, _) = page(&store, builder, &ForAgent::Public).await;
        assert_eq!(at_limit.total_items, COLLECTION_COUNT_LIMIT);
        assert!(!at_limit.total_items_is_lower_bound);
    }
}

/// Members the agent may not read never count, also on the way to the
/// limit, and a rights change shows in the next count.
#[tokio::test]
async fn private_members_never_count() {
    let commits = 1_200;
    let targets = 3;
    let store = commits_fixture("commits_page_private", targets, commits).await;
    let (before, _) = first_page(&store, &ForAgent::Public).await;
    assert_eq!(before.total_items, COLLECTION_COUNT_LIMIT);
    assert!(before.total_items_is_lower_bound);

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

    for builder in [commits_page(&store, 30, 0), newest_commits(&store, 0)] {
        let (after, _) = page(&store, builder, &ForAgent::Public).await;
        assert_eq!(
            after.total_items,
            commits - commits / targets,
            "commits about the now-private resource no longer count"
        );
        assert!(!after.total_items_is_lower_bound);
        assert!(after.members.iter().all(|m| {
            let row = store.get_resource_shallow(&m.as_str().into()).unwrap();
            row.get(urls::SUBJECT).unwrap().to_string() != "https://localhost/things/0"
        }));
    }

    // Sudo may read them all: capped again.
    let (sudo, _) = first_page(&store, &ForAgent::Sudo).await;
    assert_eq!(sudo.total_items, COLLECTION_COUNT_LIMIT);
    assert!(sudo.total_items_is_lower_bound);
}

/// Exactly the limit readable, with unreadable members after them, is an
/// exact count: a lower-bound flag would tell the reader that rows it may
/// not read exist.
#[tokio::test]
async fn an_exact_count_at_the_limit_is_not_a_lower_bound_when_private_rows_follow() {
    let targets = 3;
    let commits = COLLECTION_COUNT_LIMIT * targets / (targets - 1);
    let store = commits_fixture("commits_page_exact_private", targets, commits).await;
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

    for builder in [commits_page(&store, 30, 0), newest_commits(&store, 0)] {
        let (exact, _) = page(&store, builder, &ForAgent::Public).await;
        assert_eq!(exact.total_items, COLLECTION_COUNT_LIMIT);
        assert!(!exact.total_items_is_lower_bound);
    }
}
