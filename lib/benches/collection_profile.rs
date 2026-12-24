//! Run with cargo bench -p atomic_lib --features db-redb --bench collection_profile
//! Set ATOMIC_BENCH_ROWS to scale the fixture. Times exclude setup and result drops.
use atomic_lib::{agents::ForAgent, storelike::Query, urls, Db, Storelike, Subject, Value};
use std::time::Instant;

fn report(label: &str, start: Instant, n: usize) {
    let ms = start.elapsed().as_secs_f64() * 1000.;
    println!("{label}: {ms:.2} ms ({:.2} us/row)", ms * 1000. / n as f64);
}

#[tokio::main(worker_threads = 4)]
async fn main() {
    let n: usize = std::env::var("ATOMIC_BENCH_ROWS")
        .map(|v| v.parse().unwrap())
        .unwrap_or(1000);
    assert!(n > 0);
    std::fs::create_dir_all(".temp/db").unwrap();
    let dir = tempfile::tempdir_in(".temp/db").unwrap();
    let name = dir.path().file_name().unwrap().to_str().unwrap();
    let db = Db::init_temp(&format!("{name}/store")).await.unwrap();
    let (agent, drive) = db.setup("Profile").await.unwrap();
    let mut ids = Vec::with_capacity(n);
    let start = Instant::now();
    for i in 0..n {
        let props = vec![(urls::SHORTNAME, Value::Slug(format!("profile-{i}")))];
        ids.push(Subject::from(
            db.create_resource(urls::CLASS, &drive, &format!("item {i}"), Some(props))
                .await
                .unwrap(),
        ));
    }
    report("create", start, n);
    let mut q = Query::new_class(urls::CLASS);
    q.drive = Some(drive.into());
    q.for_agent = ForAgent::AgentSubject(agent.subject);
    for (label, nested, limit) in [
        ("page", true, n.min(25)),
        ("subjects", false, n),
        ("nested", true, n),
        ("repeat", true, n),
    ] {
        q.include_nested = nested;
        q.limit = Some(limit);
        let start = Instant::now();
        let result = db.query(&q).await.unwrap();
        report(label, start, n);
        assert_eq!(result.count, n);
        assert_eq!(result.subjects.len(), limit);
        assert_eq!(result.resources.len(), if nested { limit } else { 0 });
    }
    let start = Instant::now();
    for id in &ids {
        std::hint::black_box(db.get_resource_shallow(id).unwrap());
    }
    report("shallow", start, n);
    let start = Instant::now();
    for id in &ids {
        std::hint::black_box(db.get_loro_snapshot(id).unwrap());
    }
    report("snapshot", start, n);
    let q = std::sync::Arc::new(q);
    let mut tasks = Vec::new();
    let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(5));
    for _ in 0..4 {
        let (db, q, barrier) = (db.clone(), q.clone(), barrier.clone());
        tasks.push(tokio::spawn(async move {
            barrier.wait().await;
            let result = db.query(&q).await.unwrap();
            assert_eq!(result.resources.len(), n);
        }));
    }
    let start = Instant::now();
    barrier.wait().await;
    for task in tasks {
        task.await.unwrap();
    }
    report("four concurrent queries including drops", start, 4 * n);
    let start = Instant::now();
    for id in &ids {
        let mut r = db.get_resource(id).await.unwrap();
        r.set(
            urls::DESCRIPTION.into(),
            Value::Markdown("edited".into()),
            &db,
        )
        .await
        .unwrap();
        r.save_locally(&db).await.unwrap();
    }
    report("edit", start, n);
}
