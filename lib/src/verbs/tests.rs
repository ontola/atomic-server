//! The verbs in-process, through the shell: a `Db`, three agents and the
//! rights between them.

use super::{Backend, DbBackend, ShellHost};
use crate::{
    agents::Agent,
    shell::{Limits, Shell, ShellResult},
    urls, Db, Resource, Value,
};

struct World {
    db: Db,
    owner: Agent,
    reader: Agent,
    stranger: Agent,
    drive: String,
}

const ORIGIN: &str = "http://localhost";

/// Runs a script as `agent`; `write` gives the connection its signing key.
async fn sh(world: &World, agent: &Agent, write: bool, script: &str) -> ShellResult {
    let mut backend = DbBackend::new(&world.db, agent.subject.as_str(), ORIGIN)
        .with_drive(Some(world.drive.clone()));
    if write {
        backend = backend.with_signer(agent.clone());
    }
    Shell::new(ShellHost { backend }, Limits::default())
        .with_variable("DRIVE", &world.drive)
        .run(script)
        .await
}

async fn ok(world: &World, agent: &Agent, script: &str) -> String {
    let result = sh(world, agent, true, script).await;
    assert_eq!(result.exit_code, 0, "`{script}` failed: {}", result.stderr);
    result.stdout
}

fn rows(text: &str) -> Vec<serde_json::Value> {
    text.lines()
        .map(|line| serde_json::from_str(line).expect(line))
        .collect()
}

/// A drive owned by `owner` with a folder `Plans` holding three folders, and
/// `reader` given read on the drive.
async fn world(name: &str) -> World {
    let db = Db::init_temp(name).await.unwrap();
    crate::test_utils::setup_test_env(&db).await.unwrap();
    let owner = Agent::new(Some("owner")).unwrap();
    let reader = Agent::new(Some("reader")).unwrap();
    let stranger = Agent::new(Some("stranger")).unwrap();

    let mut drive = Resource::new_instance(urls::DRIVE, &db).await.unwrap();
    drive
        .set(urls::NAME.into(), Value::String("Work".into()), &db)
        .await
        .unwrap();
    let commit = drive.sign_genesis_pending(&owner, &db).await.unwrap();
    let subject = commit.subject.to_string();
    DbBackend::new(&db, owner.subject.as_str(), ORIGIN)
        .post_commit(&commit, "the drive")
        .await
        .unwrap();

    let world = World {
        db,
        owner,
        reader,
        stranger,
        drive: subject,
    };
    ok(
        &world,
        &world.owner,
        &format!("share {} --read {}", world.drive, world.reader.subject),
    )
    .await;
    ok(
        &world,
        &world.owner,
        "plans=$(create --class folder name=Plans | jq -r '.[\"@id\"]')
printf '%s\\n' '{\"name\":\"Alpha\",\"description\":\"first quarter budget\"}' '{\"name\":\"Beta\",\"description\":\"second quarter\"}' '{\"name\":\"Gamma\"}' | create --class folder --parent \"$plans\" --json - > /dev/null",
    )
    .await;
    world
}

#[tokio::test]
async fn reads_writes_and_history_as_the_owner() {
    let w = world("verbs_owner").await;

    let listing = rows(&ok(&w, &w.owner, "ls").await);
    assert_eq!(listing.len(), 1);
    assert_eq!(listing[0]["name"], "Plans");
    assert_eq!(listing[0]["class"][0], "folder");
    let plans = listing[0]["@id"].as_str().unwrap().to_string();

    let names = ok(&w, &w.owner, &format!("ls {plans} | jq -r .name")).await;
    assert_eq!(names, "Alpha\nBeta\nGamma\n");

    let found = ok(
        &w,
        &w.owner,
        "query --class folder --where name=Beta | jq -r '.name + \":\" + .description'",
    )
    .await;
    assert_eq!(found, "Beta:second quarter\n");
    let count = ok(
        &w,
        &w.owner,
        "query --class folder --where 'name~a' --sort name --desc | jq -r .name",
    )
    .await;
    assert_eq!(count, "Plans\nGamma\nBeta\nAlpha\n");

    // set, cat, remove, in one script with a variable.
    let after = ok(
        &w,
        &w.owner,
        "id=$(query --class folder --where name=Gamma | jq -r '.[\"@id\"]')
set \"$id\" description='third quarter' name=Gamma2 > /dev/null
cat \"$id\" | jq -r '.name, .description, .class[0]'
remove \"$id\" description | jq -c .removed
cat \"$id\" | jq 'has(\"description\")'",
    )
    .await;
    assert_eq!(
        after,
        "Gamma2\nthird quarter\nfolder\n[\"description\"]\nfalse\n"
    );

    // log lists the versions; revert brings the old name back.
    let reverted = ok(
        &w,
        &w.owner,
        "id=$(query --class folder --where name=Gamma2 | jq -r '.[\"@id\"]')
first=$(log \"$id\" | tail -1 | jq -r .version)
revert \"$id\" \"$first\" > /dev/null
cat \"$id\" | jq -r .name",
    )
    .await;
    assert_eq!(reverted, "Gamma\n");

    // destroy, and what errors look like.
    let gone = ok(
        &w,
        &w.owner,
        "id=$(query --class folder --where name=Gamma | jq -r '.[\"@id\"]')
destroy \"$id\" | jq -c .destroyed
query --class folder --where name=Gamma | wc -l | tr -d ' '",
    )
    .await;
    assert_eq!(gone, "true\n0\n");

    let wrong = sh(&w, &w.owner, true, "query --class foldr").await;
    assert_eq!(wrong.exit_code, 1);
    assert!(
        wrong.stderr.contains("Did you mean 'folder'?"),
        "{}",
        wrong.stderr
    );
    assert!(
        wrong.stderr.contains("query --class class"),
        "{}",
        wrong.stderr
    );
    assert!(!wrong.stderr.contains("atomic-cli"), "{}", wrong.stderr);
    let usage = sh(&w, &w.owner, true, "query").await;
    assert!(
        usage.stderr.contains("query needs --class"),
        "{}",
        usage.stderr
    );
    assert!(ok(&w, &w.owner, "query --help")
        .await
        .starts_with("query --class CLASS"));
    assert!(ok(&w, &w.owner, "help").await.contains("ls [SUBJECT]"));
}

#[tokio::test]
async fn search_finds_text_in_the_drive() {
    let w = world("verbs_search").await;
    let hits = ok(&w, &w.owner, "search budget | jq -r .name").await;
    assert_eq!(hits, "Alpha\n");
    let none = ok(&w, &w.stranger, "search budget | wc -l | tr -d ' '").await;
    assert_eq!(none, "0\n");
}

#[tokio::test]
async fn a_reader_reads_but_cannot_write() {
    let w = world("verbs_reader").await;
    let plans = ok(&w, &w.reader, "ls | jq -r '.[\"@id\"]'")
        .await
        .trim()
        .to_string();
    assert!(!plans.is_empty());
    assert_eq!(
        ok(&w, &w.reader, &format!("ls {plans} | wc -l | tr -d ' '")).await,
        "3\n"
    );

    // Even with its own signing key the store refuses the commit.
    for script in [
        format!("set {plans} name=Hacked"),
        format!("remove {plans} name"),
        format!("destroy {plans}"),
        format!("share {plans} --write {}", w.reader.subject),
        format!("create --class folder --parent {plans} name=Mine"),
        format!("revert {plans} 0@1"),
    ] {
        let result = sh(&w, &w.reader, true, &script).await;
        assert_ne!(
            result.exit_code, 0,
            "`{script}` was allowed: {}",
            result.stdout
        );
        assert!(
            result.stdout.is_empty(),
            "`{script}` printed {}",
            result.stdout
        );
    }
    let refused = sh(&w, &w.reader, true, &format!("set {plans} name=Hacked")).await;
    assert!(
        refused.stderr.contains("may not write"),
        "{}",
        refused.stderr
    );
    assert!(
        refused.stderr.contains(w.reader.subject.as_str()),
        "{}",
        refused.stderr
    );
    assert_eq!(
        ok(&w, &w.owner, &format!("cat {plans} | jq -r .name")).await,
        "Plans\n"
    );
    assert_eq!(
        ok(&w, &w.owner, &format!("ls {plans} | wc -l | tr -d ' '")).await,
        "3\n"
    );
}

#[tokio::test]
async fn a_read_only_connection_cannot_write_even_as_the_owner() {
    let w = world("verbs_read_only").await;
    let plans = ok(&w, &w.owner, "ls | jq -r '.[\"@id\"]'")
        .await
        .trim()
        .to_string();
    let result = sh(
        &w,
        &w.owner,
        false,
        &format!("set {plans} name=Changed; echo status=$?"),
    )
    .await;
    assert!(result.stderr.contains("read-only"), "{}", result.stderr);
    assert_eq!(result.stdout, "status=1\n");
    let result = sh(&w, &w.owner, false, "create --class folder name=New").await;
    assert_eq!(result.exit_code, 1);
    let read = sh(&w, &w.owner, false, &format!("cat {plans} | jq -r .name")).await;
    assert_eq!(read.stdout, "Plans\n");
}

#[tokio::test]
async fn a_stranger_sees_nothing() {
    let w = world("verbs_stranger").await;
    let plans = ok(&w, &w.owner, "ls | jq -r '.[\"@id\"]'")
        .await
        .trim()
        .to_string();
    let alpha = ok(
        &w,
        &w.owner,
        "query --class folder --where name=Alpha | jq -r '.[\"@id\"]'",
    )
    .await
    .trim()
    .to_string();

    for script in [
        "ls".to_string(),
        format!("ls {plans}"),
        format!("cat {plans}"),
        format!("cat {alpha}"),
        format!("cat --text {alpha}"),
        format!("log {alpha}"),
        "query --class folder".to_string(),
        format!("query --class folder --parent {plans}"),
        "search quarter".to_string(),
        format!("search Alpha --parent {plans}"),
        format!("set {alpha} name=Mine"),
        format!("destroy {alpha}"),
        format!("share {alpha} --public"),
    ] {
        let result = sh(&w, &w.stranger, true, &script).await;
        for secret in ["Alpha", "Beta", "Plans", "quarter", "budget"] {
            assert!(
                !result.output.contains(secret),
                "`{script}` leaked {secret}: {}",
                result.output
            );
        }
        assert!(
            result.stdout.is_empty(),
            "`{script}` printed {}",
            result.stdout
        );
    }
    let refused = sh(&w, &w.stranger, true, &format!("cat {alpha}")).await;
    assert_eq!(refused.exit_code, 1);
    assert!(
        refused.stderr.contains("may not read"),
        "{}",
        refused.stderr
    );
    // Still there for the owner.
    assert_eq!(
        ok(&w, &w.owner, &format!("cat {alpha} | jq -r .name")).await,
        "Alpha\n"
    );
}

#[tokio::test]
async fn nothing_is_fetched_from_another_host() {
    let w = world("verbs_no_fetch").await;
    let started = std::time::Instant::now();
    for script in [
        "cat https://example.com/some/resource",
        "ls https://example.com/folder",
        "log https://example.com/x",
        "set https://example.com/x name=y",
        "create --class folder https://example.com/properties/unknown=1",
    ] {
        let result = sh(&w, &w.owner, true, script).await;
        assert_ne!(result.exit_code, 0, "`{script}`: {}", result.output);
    }
    // No request went out: a refused lookup is immediate.
    assert!(
        started.elapsed().as_secs() < 5,
        "took {:?}",
        started.elapsed()
    );
    // An unknown class or property URL is not looked up elsewhere either.
    let result = sh(
        &w,
        &w.owner,
        true,
        "query --class https://example.com/classes/Thing",
    )
    .await;
    assert!(result.stdout.is_empty());
}

/// Writes a document's body the way the MCP `edit_resource` tool does.
async fn write_body(world: &World, subject: &str, text: &str) {
    let backend = DbBackend::new(&world.db, world.owner.subject.as_str(), ORIGIN);
    let mut resource = backend.fetch(subject).await.unwrap();
    crate::document_markdown::write_document_text(resource.live_doc().unwrap().doc(), text)
        .unwrap();
    let commit = resource
        .sign_pending(&world.owner, &world.db)
        .await
        .unwrap()
        .unwrap();
    backend.post_commit(&commit, subject).await.unwrap();
}

/// The agent benchmark's two history tasks: undo only the last edit of a
/// document's body, and say what changed. Both need every edit in `log`,
/// with what it changed.
#[tokio::test]
async fn log_lists_every_edit_with_what_it_changed() {
    let w = world("verbs_history").await;
    let doc = ok(
        &w,
        &w.owner,
        "create --class document name=Notes | jq -r '.[\"@id\"]'",
    )
    .await
    .trim()
    .to_string();
    write_body(&w, &doc, "First draft").await;
    write_body(&w, &doc, "Second draft").await;
    ok(&w, &w.owner, &format!("set {doc} name='Meeting notes'")).await;
    write_body(&w, &doc, "Third draft").await;

    let log = rows(&ok(&w, &w.owner, &format!("log {doc}")).await);
    let changed: Vec<String> = log
        .iter()
        .map(|row| {
            let mut keys: Vec<&str> = row["changed"]
                .as_object()
                .expect("changed")
                .keys()
                .map(String::as_str)
                .collect();
            keys.sort();
            keys.join(",")
        })
        .collect();
    assert_eq!(
        &changed[..4],
        ["text", "name", "text", "text"],
        "newest first: {log:?}"
    );
    assert_eq!(log[0]["changed"]["text"]["to"], "Third draft");
    assert_eq!(log[0]["changed"]["text"]["from"], "Second draft");
    assert_eq!(
        log[1]["changed"]["name"],
        serde_json::json!({"from": "Notes", "to": "Meeting notes"})
    );
    // Every edit made through a commit names who signed it.
    assert_eq!(log[0]["signer"], w.owner.subject.as_str());

    // An old version can be read without changing anything.
    let before_last = log[1]["version"].as_str().unwrap();
    assert_eq!(
        ok(
            &w,
            &w.owner,
            &format!("cat --text --at {before_last} {doc}")
        )
        .await,
        "Second draft\n"
    );
    assert_eq!(
        ok(
            &w,
            &w.owner,
            &format!(
                "cat --at {} {doc} | jq -r .name",
                log[2]["version"].as_str().unwrap()
            )
        )
        .await,
        "Notes\n"
    );
    assert_eq!(
        ok(&w, &w.owner, &format!("cat --text {doc}")).await,
        "Third draft\n"
    );

    // Undo only the last edit.
    ok(&w, &w.owner, &format!("revert {doc} {before_last}")).await;
    assert_eq!(
        ok(&w, &w.owner, &format!("cat --text {doc}")).await,
        "Second draft\n"
    );
    assert_eq!(
        ok(&w, &w.owner, &format!("cat {doc} | jq -r .name")).await,
        "Meeting notes\n"
    );
    let after = rows(&ok(&w, &w.owner, &format!("log {doc}")).await);
    assert_eq!(after.len(), log.len() + 1);
    assert_eq!(after[0]["changed"]["text"]["to"], "Second draft");

    // A stranger gets neither the log nor an old version.
    let refused = sh(
        &w,
        &w.stranger,
        true,
        &format!("log {doc}; cat --at {before_last} {doc}"),
    )
    .await;
    assert!(refused.stdout.is_empty(), "{}", refused.stdout);
}

/// The check-ins of a repeating task are kept, in whatever version it is put
/// back: also in one from before its first check-in. So are its open
/// invitations: an accepted one must not come back.
#[tokio::test]
async fn revert_keeps_the_check_ins_of_a_routine() {
    const LOG: &str = urls::ROUTINE_LOG;
    let w = world("verbs_routine").await;
    let task = ok(
        &w,
        &w.owner,
        "create --class folder name=Dishes | jq -r '.[\"@id\"]'",
    )
    .await
    .trim()
    .to_string();
    let backend = DbBackend::new(&w.db, w.owner.subject.as_str(), ORIGIN);
    let stored = || async {
        let mut resource = backend.fetch(&task).await.unwrap();
        let state = resource.live_doc().unwrap().doc().get_deep_value();
        let ::loro::LoroValue::Map(root) = state else {
            panic!()
        };
        let ::loro::LoroValue::Map(properties) = root["properties"].clone() else {
            panic!()
        };
        (
            properties[LOG].clone(),
            properties.get(urls::TASK_INVITED).cloned(),
        )
    };
    for (at, name) in [(1_797_940_800_000_i64, "Wash up"), (1_797_940_900_000, "x")] {
        let mut resource = backend.fetch(&task).await.unwrap();
        resource
            .push_list_item(
                LOG,
                serde_json::json!({
                    "kind": "check", "id": name, "plan": "goal", "agent": "atomic:agent:jo",
                    "at": at, "recordedAt": at, "amount": 0.25,
                }),
            )
            .unwrap();
        resource
            .set_unsafe(urls::NAME.into(), Value::String(name.into()))
            .unwrap();
        if name == "x" {
            resource
                .set_unsafe(
                    urls::TASK_INVITED.into(),
                    Value::Json(
                        serde_json::json!([{"id": "ab", "by": "atomic:agent:jo", "at": at}]),
                    ),
                )
                .unwrap();
        }
        let commit = resource
            .sign_pending(&w.owner, &w.db)
            .await
            .unwrap()
            .unwrap();
        backend.post_commit(&commit, &task).await.unwrap();
    }

    let log = stored().await;
    assert_eq!(log.0.as_list().unwrap().len(), 2);
    assert!(log.1.is_some());
    let versions = rows(&ok(&w, &w.owner, &format!("log {task}")).await);
    for name in ["Wash up", "Dishes"] {
        let version = versions
            .iter()
            .find(|v| v["changed"]["name"]["to"] == name)
            .unwrap()["version"]
            .as_str()
            .unwrap();
        ok(&w, &w.owner, &format!("revert {task} {version}")).await;
        assert_eq!(
            ok(&w, &w.owner, &format!("cat {task} | jq -r .name")).await,
            format!("{name}\n")
        );
        assert_eq!(stored().await, log);
    }
}

/// While the task repeats, the check-ins decide whether it is done, so a
/// revert leaves the status alone. Without a repeat the status goes back.
#[tokio::test]
async fn revert_keeps_the_status_of_a_repeating_task_only() {
    for repeats in [true, false] {
        let w = world(&format!("verbs_routine_status_{repeats}")).await;
        let create = "create --class folder name=Dishes | jq -r '.[\"@id\"]'";
        let task = ok(&w, &w.owner, create).await.trim().to_string();
        let backend = DbBackend::new(&w.db, w.owner.subject.as_str(), ORIGIN);
        let tag = |tag: &str| {
            Value::ResourceArray(vec![format!("https://atomicdata.dev/task/v1/{tag}").into()])
        };
        for (name, status, at) in [("a", "done", Some(1_797_940_800_000)), ("b", "todo", None)] {
            let mut r = backend.fetch(&task).await.unwrap();
            r.set_unsafe(urls::NAME.into(), Value::String(name.into()))
                .unwrap();
            r.set_unsafe(urls::TASK_STATUS.into(), tag(status)).unwrap();
            if repeats {
                r.set_unsafe(urls::TASK_REPEAT.into(), tag("weekly"))
                    .unwrap();
            }
            match at {
                Some(at) => r
                    .set_unsafe(urls::TASK_COMPLETED_AT.into(), Value::Timestamp(at))
                    .map(|_| ())
                    .unwrap(),
                None => {
                    r.remove_propval(urls::TASK_COMPLETED_AT).unwrap();
                }
            }
            let commit = r.sign_pending(&w.owner, &w.db).await.unwrap().unwrap();
            backend.post_commit(&commit, &task).await.unwrap();
        }
        let versions = rows(&ok(&w, &w.owner, &format!("log {task}")).await);
        let done = versions
            .iter()
            .find(|v| v["changed"]["name"]["to"] == "a")
            .unwrap()["version"]
            .as_str()
            .unwrap();
        ok(&w, &w.owner, &format!("revert {task} {done}")).await;
        let r = backend.fetch(&task).await.unwrap();
        assert_eq!(r.get(urls::NAME).unwrap().to_string(), "a");
        let status = r.get_subjects(urls::TASK_STATUS);
        assert_eq!(status[0].ends_with("/todo"), repeats);
        assert_eq!(r.get(urls::TASK_COMPLETED_AT).is_err(), repeats);
    }
}

/// How long a script takes in-process. Prints, asserts nothing: run it in a
/// release build to see the numbers.
///
/// `cargo test --release -p atomic_lib --features db-redb,shell --lib verbs::tests::timings -- --ignored --nocapture`
#[tokio::test]
#[ignore]
async fn timings() {
    let world = world("verbs_timings").await;
    ok(
        &world,
        &world.owner,
        "for i in {1..50}; do create --class folder name=F$i > /dev/null; done",
    )
    .await;
    for script in [
        "true",
        "echo hi | tr a-z A-Z",
        "echo '{\"a\":1}' | jq .a",
        "ls --limit 1",
        "ls --limit 5",
        "ls --limit 50",
        "ls --limit 50 --as json",
        "query --class folder --limit 1",
        "query --class folder --limit 50",
        "query --class folder --limit 50 --full-urls",
        "cat $DRIVE",
        "cat $(ls --limit 1 | jq -r '.[\"@id\"]')",
        "query --class folder --limit 50 | jq -r .name | sort | head -3",
    ] {
        let mut times = Vec::new();
        for _ in 0..21 {
            let started = std::time::Instant::now();
            ok(&world, &world.owner, script).await;
            times.push(started.elapsed());
        }
        times.sort();
        println!("{:>10.3?} median  {script}", times[10]);
    }
}

/// A data command reads the script's clock before every row: a query over
/// many rows does not run on past the deadline, and `--limit` has a most.
#[tokio::test]
async fn a_data_command_stops_at_the_deadline() {
    use std::sync::atomic::{AtomicI64, Ordering};
    // Every look at the clock is a millisecond later.
    static NOW: AtomicI64 = AtomicI64::new(0);
    fn now() -> i64 {
        NOW.fetch_add(1, Ordering::Relaxed)
    }

    let w = world("verbs_deadline").await;
    ok(
        &w,
        &w.owner,
        "for i in {1..60}; do echo \"{\\\"name\\\":\\\"n$i\\\"}\"; done | create --class folder --json - > /dev/null",
    )
    .await;
    let all = ok(&w, &w.owner, "query --class folder --limit 999999").await;
    assert_eq!(rows(&all).len(), 64);

    let late = |script: &'static str| {
        let backend = DbBackend::new(&w.db, w.owner.subject.as_str(), ORIGIN)
            .with_drive(Some(w.drive.clone()))
            .with_signer(w.owner.clone());
        let limits = Limits {
            max_millis: 30,
            ..Limits::default()
        };
        let mut shell = Shell::new(ShellHost { backend }, limits).with_variable("DRIVE", &w.drive);
        shell.set_clock(now);
        async move { shell.run(script).await }
    };
    for script in [
        "query --class folder --limit 100",
        "ls $(query --class folder --where name=Plans | jq -r '.[\"@id\"]'); query --class folder | jq -r '.[\"@id\"]' | xargs cat",
        "jq -nc 'range(60) | {name: \"m\\(.)\"}' | create --class folder --json -",
    ] {
        let result = late(script).await;
        assert_eq!(result.exit_code, 124, "{script}: {}", result.output);
        assert!(
            result.stderr.contains("stopped: the script's time is up"),
            "{script}: {}",
            result.stderr
        );
        assert!(rows(&result.stdout).len() < 30, "{script}: {}", result.stdout);
    }
    // Nothing was created after the time was up.
    let after = ok(&w, &w.owner, "query --class folder --limit 999999 | wc -l").await;
    assert!(after.trim().parse::<usize>().unwrap() < 64 + 30, "{after}");

    let capped = sh(&w, &w.owner, false, "query --class folder --limit 999999").await;
    assert!(
        capped.stderr.contains("at most 2000 rows"),
        "{}",
        capped.stderr
    );
    assert_eq!(capped.exit_code, 0);
}

/// The verbs name classes and properties by reading them. A term defined in
/// a drive is read as the agent, like everything else: who cannot read the
/// drive does not learn the term's name or type through a lookup.
#[tokio::test]
async fn schema_terms_are_read_as_the_agent() {
    use crate::Storelike;
    let world = world("verbs_schema_terms").await;

    let mut property = Resource::new_instance(urls::PROPERTY, &world.db)
        .await
        .unwrap();
    for (key, value) in [
        (urls::SHORTNAME, Value::Slug("budget".into())),
        (urls::DESCRIPTION, Value::Markdown("A budget".into())),
        (urls::DATATYPE_PROP, Value::AtomicUrl(urls::STRING.into())),
        (urls::PARENT, Value::AtomicUrl(world.drive.clone().into())),
    ] {
        property.set_unsafe(key.into(), value).unwrap();
    }
    let commit = property
        .sign_genesis_pending(&world.owner, &world.db)
        .await
        .unwrap();
    let subject = commit.subject.to_string();
    DbBackend::new(&world.db, world.owner.subject.as_str(), ORIGIN)
        .post_commit(&commit, "the property")
        .await
        .unwrap();

    let lookup = |agent: &Agent| {
        let backend = DbBackend::new(&world.db, agent.subject.as_str(), ORIGIN);
        let subject = subject.clone();
        async move { backend.store().get_property(&subject).await }
    };
    assert_eq!(lookup(&world.owner).await.unwrap().shortname, "budget");
    assert_eq!(lookup(&world.reader).await.unwrap().shortname, "budget");
    assert!(lookup(&world.stranger).await.is_err());

    // Built-in terms stay readable by anyone.
    let backend = DbBackend::new(&world.db, world.stranger.subject.as_str(), ORIGIN);
    assert_eq!(
        backend
            .store()
            .get_property(urls::NAME)
            .await
            .unwrap()
            .shortname,
        "name"
    );
    assert_eq!(
        backend
            .store()
            .get_class(urls::FOLDER)
            .await
            .unwrap()
            .shortname,
        "folder"
    );
}

/// A select column allows only its tags, which are resources. A script names
/// a tag as a person does, by its name; the subject still works.
#[tokio::test]
async fn a_tag_is_set_and_queried_by_its_name() {
    let world = world("verbs_tag_names").await;
    let tags = ok(
        &world,
        &world.owner,
        "printf '%s\\n' '{\"name\":\"Lead\"}' '{\"name\":\"Won\"}' | create --class folder --json - | jq -r '.[\"@id\"]'",
    )
    .await;
    let tags: Vec<&str> = tags.lines().collect();

    let mut property = Resource::new_instance(urls::PROPERTY, &world.db)
        .await
        .unwrap();
    for (key, value) in [
        (urls::SHORTNAME, Value::Slug("stage".into())),
        (urls::DESCRIPTION, Value::Markdown("Where a deal is".into())),
        (
            urls::DATATYPE_PROP,
            Value::AtomicUrl(urls::ATOMIC_URL.into()),
        ),
        (urls::PARENT, Value::AtomicUrl(world.drive.clone().into())),
        (
            urls::ALLOWS_ONLY,
            Value::ResourceArray(tags.iter().map(|t| (*t).into()).collect()),
        ),
    ] {
        property.set_unsafe(key.into(), value).unwrap();
    }
    let commit = property
        .sign_genesis_pending(&world.owner, &world.db)
        .await
        .unwrap();
    let stage = commit.subject.to_string();
    DbBackend::new(&world.db, world.owner.subject.as_str(), ORIGIN)
        .post_commit(&commit, "the property")
        .await
        .unwrap();

    let deal = ok(
        &world,
        &world.owner,
        &format!("create --class folder name=Deal {stage}=lead | jq -r '.[\"@id\"]'"),
    )
    .await;
    let deal = deal.trim();
    let read = ok(&world, &world.owner, &format!("cat {deal}")).await;
    assert_eq!(rows(&read)[0]["stage"], tags[0], "{read}");

    ok(&world, &world.owner, &format!("set {deal} {stage}=Won")).await;
    let found = ok(
        &world,
        &world.owner,
        &format!("query --class folder --where {stage}=won | jq -r .name"),
    )
    .await;
    assert_eq!(found, "Deal\n");

    // A name that is no tag is refused, as before.
    let refused = sh(
        &world,
        &world.owner,
        true,
        &format!("set {deal} {stage}=Lost"),
    )
    .await;
    assert_ne!(refused.exit_code, 0);
    assert!(
        refused
            .output
            .contains("stage does not allow 'Lost'. Allowed: Lead, Won."),
        "{}",
        refused.output
    );
}

/// The assistant is given short refs for subjects; a script may use them.
#[tokio::test]
async fn a_short_ref_in_a_script_is_the_subject_it_stands_for() {
    let world = world("verbs_refs").await;
    let drive = &world.drive;
    let body = drive.split(':').next_back().unwrap();
    let short = &body[..8];
    let script = format!("cat #{short} | jq -r .name # the drive, #nosuchref1\necho a#{short}");
    let expanded = super::expand_refs(&world.db, &script);
    assert_eq!(
        expanded,
        format!("cat {drive} | jq -r .name # the drive, #nosuchref1\necho a#{short}")
    );
    assert_eq!(
        ok(&world, &world.owner, &expanded).await,
        format!("Work\na#{short}\n")
    );
}
