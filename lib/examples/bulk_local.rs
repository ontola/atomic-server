//! Signed local folder creates on fresh redb files (issue #3423).
//! See bulk_local.md for storage semantics and the shared-batch probe.
//! Run from the workspace root with TMPDIR on the filesystem under test:
//! cargo run --locked -p atomic_lib --example bulk_local --no-default-features --features db-redb,iroh
//! Repeat the process for independent samples. Pass e.g. `-- 1000` for one size.

use atomic_lib::{
    agents::Agent,
    commit::{Commit, CommitBuilder, CommitOpts},
    runtime::AtomicNode,
    storelike::Query,
    urls, Db, Storelike, Subject, Value,
};
use std::{
    collections::HashSet,
    path::Path,
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

async fn open(path: &Path) -> Result<AtomicNode> {
    let db = Db::init_redb_file(path, None, &path.join("uploads")).await?;
    Ok(AtomicNode::from_db(db))
}

fn options() -> CommitOpts {
    CommitOpts {
        validate_signature: true,
        validate_timestamp: false, // Match the local workload in #3423.
        validate_rights: true,
        validate_schema: true,
        validate_constraints: true,
        update_index: true,
        ..CommitOpts::no_validations_no_index()
    }
}

async fn folder(db: &Db, agent: &Agent, drive: &str, i: usize) -> Result<Commit> {
    let mut b = CommitBuilder::new("placeholder".into());
    b.set(urls::PARENT.into(), Value::AtomicUrl(drive.into()));
    b.set(
        urls::IS_A.into(),
        Value::ResourceArray(vec![urls::FOLDER.into()]),
    );
    b.set(urls::NAME.into(), Value::String(format!("Item {i}")));
    Ok(Commit::create_did(b, agent, db).await?)
}

async fn child_ids(node: &AtomicNode, drive: &str) -> Result<HashSet<String>> {
    let mut query = Query::new();
    query.property = Some(urls::PARENT.into());
    query.value = Some(Value::AtomicUrl(drive.into()));
    Ok(node
        .db()
        .query(&query)
        .await?
        .subjects
        .iter()
        .map(Subject::pure_id)
        .collect())
}

async fn verify(node: &AtomicNode, drive: &str, subjects: &[Subject]) -> Result<()> {
    let children = child_ids(node, drive).await?;
    let signer = node.db().get_default_agent()?.subject.pure_id();
    let entries = node.outbox().entries()?;
    assert_eq!(
        entries.len(),
        subjects.len(),
        "unexpected signer outbox size"
    );
    let mut queued = HashSet::new();
    for entry in entries {
        assert!(!entry.blocked && !entry.destroy);
        assert_eq!(entry.generation, 1);
        let json = entry
            .envelope_json
            .as_deref()
            .expect("missing genesis envelope");
        let genesis = Commit::from_json_ad(json)?;
        assert_eq!(genesis.is_genesis, Some(true));
        assert_eq!(genesis.subject.pure_id(), entry.subject);
        assert_eq!(genesis.signer.pure_id(), signer);
        assert!(queued.insert(entry.subject), "duplicate outbox subject");
    }
    for (i, subject) in subjects.iter().enumerate() {
        let id = subject.pure_id();
        assert!(
            children.contains(&id),
            "missing parent index entry for {id}"
        );
        assert!(
            queued.remove(&id),
            "missing genesis or repeated input for {id}"
        );
        let resource = node.db().get_resource_shallow(subject)?;
        assert!(resource.has_class(urls::FOLDER));
        assert_eq!(
            resource.get(urls::NAME)?.to_string(),
            format!("Item {}", i + 1)
        );
        assert!(node.db().get_loro_snapshot(subject).is_some());
    }
    Ok(())
}

async fn measure(count: usize) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let node = open(dir.path()).await?;
    let (agent, drive) = node.db().setup("Benchmark").await?;
    let opts = options();
    let mut subjects = Vec::with_capacity(count);
    let mut latencies = Vec::with_capacity(count);
    node.db().flush()?;

    let mut sign = Duration::ZERO;
    let start = Instant::now();
    for i in 1..=count {
        let t = Instant::now();
        let commit = folder(node.db(), &agent, &drive, i).await?;
        sign += t.elapsed();
        let t = Instant::now();
        let response = node.apply_local_commit(commit, &opts).await?;
        latencies.push(t.elapsed());
        subjects.push(response.commit.subject);
    }
    let t = Instant::now();
    node.db().flush()?;
    let flush = t.elapsed();
    let total = start.elapsed();

    verify(&node, &drive, &subjects).await?;
    drop(node);
    let reopened = open(dir.path()).await?;
    reopened.set_agent(agent);
    verify(&reopened, &drive, &subjects).await?;
    latencies.sort_unstable();
    let apply: Duration = latencies.iter().sum();
    println!("n={count} sign={sign:?} apply={apply:?} p50={:?} p95={:?} flush={flush:?} total={total:?} verified_live_and_reopened",
        latencies[count.div_ceil(2)-1], latencies[(95*count).div_ceil(100)-1]);
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut sizes = std::env::args()
        .skip(1)
        .map(|s| s.parse::<std::num::NonZeroUsize>())
        .peekable();
    if sizes.peek().is_none() {
        measure(1000).await?;
        measure(10000).await?;
    }
    for size in sizes {
        measure(size?.get()).await?;
    }
    Ok(())
}

// Diagnostic only. If the storage contract changes, revisit the comparison.
#[tokio::test]
async fn shared_batch_rejects_both_writers_and_preserves_the_prefix() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let node = open(dir.path()).await?;
    let db = node.db();
    let (agent, drive) = db.setup("Batch probe").await?;
    let other = AtomicNode::from_db(db.clone());
    let opts = options();
    let first = folder(db, &agent, &drive, 1).await?;
    let second = folder(db, &agent, &drive, 2).await?;
    let unrelated = folder(db, &agent, &drive, 3).await?;
    let mut subjects = vec![first.subject.clone()];
    node.apply_local_commit(first, &opts).await?;

    db.begin_batch();
    for (writer, commit) in [(&node, &second), (&other, &unrelated)] {
        let result = writer.apply_local_commit(commit.clone(), &opts).await;
        let err = result
            .err()
            .expect("expected a buffered durable write rejection");
        assert!(
            err.to_string()
                .contains("cannot commit a durable write during a buffered batch"),
            "{err}"
        );
    }
    db.commit_batch()?;
    db.flush()?;
    drop(other);
    drop(node);

    let node = open(dir.path()).await?;
    node.set_agent(agent.clone());
    verify(&node, &drive, &subjects).await?;
    let children = child_ids(&node, &drive).await?;
    for commit in [second, unrelated] {
        let id = commit.subject.pure_id();
        assert!(!node.db().has_resource_locally(&id));
        assert!(node.db().get_loro_snapshot(&commit.subject).is_none());
        assert!(
            !children.contains(&id),
            "rejected child still indexed: {id}"
        );
        subjects.push(commit.subject.clone());
        node.apply_local_commit(commit, &opts).await?;
    }
    drop(node);
    let reopened = open(dir.path()).await?;
    reopened.set_agent(agent);
    verify(&reopened, &drive, &subjects).await
}
