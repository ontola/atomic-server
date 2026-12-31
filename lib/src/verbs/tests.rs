//! The verbs in-process, through the shell: a `Db`, three agents and the
//! rights between them.

use super::{Backend, DbBackend, ShellHost};
use crate::{
    agents::Agent,
    genesis::GenesisCert,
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

/// A drive of its own: not inside another, as `create --class drive` makes it.
async fn new_drive(db: &Db, owner: &Agent, name: &str) -> String {
    let mut drive = Resource::new_instance(urls::DRIVE, db).await.unwrap();
    drive
        .set(urls::NAME.into(), Value::String(name.into()), db)
        .await
        .unwrap();
    let commit = drive.sign_genesis_pending(owner, db).await.unwrap();
    DbBackend::new(db, owner.subject.as_str(), ORIGIN)
        .post_commit(&commit, "the drive")
        .await
        .unwrap();
    commit.subject.to_string()
}

/// A drive owned by `owner` with a folder `Plans` holding three folders, and
/// `reader` given read on the drive.
async fn world(name: &str) -> World {
    let db = Db::init_temp(name).await.unwrap();
    crate::test_utils::setup_test_env(&db).await.unwrap();
    let owner = Agent::new(Some("owner")).unwrap();
    let reader = Agent::new(Some("reader")).unwrap();
    let stranger = Agent::new(Some("stranger")).unwrap();

    let subject = new_drive(&db, &owner, "Work").await;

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
    assert!(ok(&w, &w.owner, "help").await.contains("ls [-l] [SUBJECT]"));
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

/// Makes a class with this shortname in an ontology with this name; returns
/// the class.
async fn class_in(world: &World, drive: &str, ontology: &str, shortname: &str) -> String {
    ok(
        world,
        &world.owner,
        &format!(
            "o=$(create --class ontology --parent {drive} shortname={} description=x 'name={ontology}' | jq -r '.[\"@id\"]')
create --class class --parent $o shortname={shortname} description=x | jq -r '.[\"@id\"]'",
            ontology.to_lowercase()
        ),
    )
    .await
    .trim()
    .to_string()
}

/// Every place that takes a class name finds the class that a search of the
/// drive finds, also one the query index files under another drive.
#[tokio::test]
async fn a_class_name_finds_the_class_a_search_shows() {
    use super::resolve_class;
    use crate::Storelike;
    let w = world("verbs_class_names").await;
    let task = class_in(&w, &w.drive, "Work", "task").await;

    // Its `drive` says it lives elsewhere, and this device had no row of it
    // that says better: as with an item of a moved folder that a device first
    // gets through a live update.
    let mut stale = w.db.get_resource(&task.as_str().into()).await.unwrap();
    stale
        .set(
            urls::DRIVE_PROP.into(),
            Value::AtomicUrl("atomic:another-drive".into()),
            &w.db,
        )
        .await
        .unwrap();
    w.db.remove_resource(&task.as_str().into()).await.unwrap();
    w.db.add_resource_opts(&stale, false, true, true)
        .await
        .unwrap();
    assert!(
        !ok(&w, &w.owner, "query --class class")
            .await
            .contains(&task),
        "the query index files it elsewhere"
    );
    let made = ok(
        &w,
        &w.owner,
        "create --class task name=One && query --class Task",
    )
    .await;
    assert!(made.contains("One"), "{made}");

    // Two of them: the error tells them apart.
    let other = class_in(&w, &w.drive, "Home", "task").await;
    ok(
        &w,
        &w.owner,
        &format!("create --class table name=Chores classtype={other}"),
    )
    .await;
    let failed = sh(&w, &w.owner, true, "query --class task").await;
    assert_ne!(failed.exit_code, 0);
    for part in [
        "2 classes are called 'task'",
        &format!("{task} in the ontology 'Work'"),
        &format!("{other} in the ontology 'Home', used by the table 'Chores'"),
    ] {
        assert!(failed.stderr.contains(part), "{part}: {}", failed.stderr);
    }

    // A class in another drive of the same connection is pointed at, and one
    // the agent may not read is not mentioned.
    let second = new_drive(&w.db, &w.owner, "Second").await;
    let recipe = class_in(&w, &second, "Food", "recipe").await;
    let backend = |agent: &Agent| {
        DbBackend::new(&w.db, agent.subject.as_str(), ORIGIN)
            .with_drives(vec![w.drive.clone(), second.clone()])
    };
    let error = resolve_class(&backend(&w.owner), &w.drive, "recipe")
        .await
        .unwrap_err()
        .to_string();
    for part in ["'Second'", &second, &recipe] {
        assert!(error.contains(part), "{part}: {error}");
    }
    let error = resolve_class(&backend(&w.stranger), &w.drive, "recipe")
        .await
        .unwrap_err()
        .to_string();
    assert!(!error.contains(&recipe), "{error}");
}

/// The connection an assistant gets: its own agent, acting for `person`, in
/// `drives`, printing short refs.
async fn connected(
    world: &World,
    agent: &Agent,
    person: &Agent,
    drives: &[&str],
    script: &str,
) -> ShellResult {
    let backend = DbBackend::new(&world.db, agent.subject.as_str(), ORIGIN)
        .with_drive(drives.first().map(|d| d.to_string()))
        .with_drives(drives.iter().map(|d| d.to_string()).collect())
        .with_person(person.subject.as_str())
        .with_signer(agent.clone())
        .with_short_ids();
    Shell::new(ShellHost { backend }, Limits::default())
        .with_variable("DRIVE", drives.first().copied().unwrap_or_default())
        .run(script)
        .await
}

/// A world with a second drive that only the owner may read, a table of tasks
/// in the first one, and profiles for the agents.
async fn world_with_tasks(name: &str) -> (World, String, String) {
    use crate::Storelike;
    let w = world(name).await;
    for (agent, name) in [
        (&w.owner, "Anna de Vries"),
        (&w.reader, "Bram Smit"),
        (&w.stranger, "Carla Moon"),
    ] {
        let mut profile = agent.to_resource().unwrap();
        profile
            .set_unsafe(urls::NAME.into(), Value::String(name.into()))
            .unwrap();
        w.db.add_resource_opts(&profile, false, true, true)
            .await
            .unwrap();
    }
    ok(
        &w,
        &w.owner,
        &format!("share {} --write {}", w.drive, w.reader.subject),
    )
    .await;
    let class = class_in(&w, &w.drive, "Work", "task").await;
    ok(
        &w,
        &w.owner,
        &format!(
            "set {class} 'recommends=[\"{}\",\"https://atomicdata.dev/task/v1/status\",\"https://atomicdata.dev/task/v1/assignees\",\"https://atomicdata.dev/task/v1/due-date\",\"https://atomicdata.dev/task/v1/repeat\"]'",
            urls::NAME
        ),
    )
    .await;
    let table = ok(
        &w,
        &w.owner,
        &format!(
            "create --class table --json '{{\"name\":\"Chores\",\"classtype\":\"{class}\",\"{}\":{{\"https://atomicdata.dev/task/v1/status\":[\"https://atomicdata.dev/task/v1/todo\"]}}}}' | jq -r '.[\"@id\"]'",
            super::ROW_DEFAULTS
        ),
    )
    .await
    .trim()
    .to_string();
    (w, class, table)
}

#[tokio::test]
async fn a_row_of_a_table_needs_no_class_and_takes_people_by_name() {
    let (w, class, table) = world_with_tasks("verbs_rows").await;

    let row = ok(
        &w,
        &w.owner,
        &format!("id=$(create --parent {table} name=Sweep assignees=bram due-date=2026-03-01 | jq -r '.[\"@id\"]'); cat $id"),
    )
    .await;
    let row = &rows(&row)[0];
    assert_eq!(row["is-a"][0], class.as_str(), "{row}");
    assert_eq!(row["status"][0], "https://atomicdata.dev/task/v1/todo");
    assert_eq!(row["assignees"][0], w.reader.subject.to_string());
    let made =
        w.db.get_resource(&row["@id"].as_str().unwrap().into())
            .await
            .unwrap();
    let cert = made.get(urls::GENESIS).unwrap().to_string();
    let cert = GenesisCert::decode(&crate::agents::decode_base64(&cert).unwrap()).unwrap();
    assert_eq!(row["created-at"], cert.created_at, "{row}");

    // What is given wins over the default, also when it is nothing.
    let status = ok(
        &w,
        &w.owner,
        &format!(
            "for json in '{{\"name\":\"a\",\"status\":\"done\"}}' '{{\"name\":\"b\",\"status\":null}}'; do
  cat $(create --parent {table} --json \"$json\" | jq -r '.[\"@id\"]') | jq -c '[.name, .status]'
done"
        ),
    )
    .await;
    assert_eq!(
        status,
        "[\"a\",[\"https://atomicdata.dev/task/v1/done\"]]\n[\"b\",null]\n"
    );

    // Someone without access, and a parent that is no table.
    for (script, parts) in [
        (
            format!("create --parent {table} name=x assignees=Carla"),
            vec!["Nobody called 'Carla'", "Anna de Vries", "Bram Smit"],
        ),
        (
            "create --parent $DRIVE name=x".to_string(),
            vec!["--class", "not a table"],
        ),
    ] {
        let failed = sh(&w, &w.owner, true, &script).await;
        assert_ne!(failed.exit_code, 0, "{script}");
        for part in parts {
            assert!(failed.stderr.contains(part), "{part}: {}", failed.stderr);
        }
        assert!(!failed.stderr.contains("Carla Moon"), "{}", failed.stderr);
    }

    // Two people with one name: both are listed.
    use crate::Storelike;
    let mut profile = w.reader.to_resource().unwrap();
    profile
        .set_unsafe(urls::NAME.into(), Value::String("Anna Smit".into()))
        .unwrap();
    w.db.add_resource_opts(&profile, false, true, true)
        .await
        .unwrap();
    let failed = sh(
        &w,
        &w.owner,
        true,
        &format!("create --parent {table} name=x assignees=Anna"),
    )
    .await;
    for part in ["2 people", "Anna de Vries", "Anna Smit"] {
        assert!(failed.stderr.contains(part), "{part}: {}", failed.stderr);
    }
}

#[tokio::test]
async fn tasks_are_listed_over_drives_and_ticked_off() {
    let (w, _class, table) = world_with_tasks("verbs_tasks").await;
    let private = new_drive(&w.db, &w.owner, "Private").await;
    ok(
        &w,
        &w.owner,
        &format!(
            "create --parent {table} name=Sweep assignees=Anna due-date=2026-03-02 >/dev/null
create --parent {table} name=Mop assignees=Bram due-date=2026-03-01 >/dev/null
create --parent {table} name=Dust >/dev/null
create --parent {table} --json '{{\"name\":\"Water\",\"assignees\":\"Anna\",\"status\":null,\"repeat\":[\"https://atomicdata.dev/task/v1/daily\"]}}' >/dev/null
create --parent {private} --class folder name=Secret 'https://atomicdata.dev/task/v1/assignees={}' >/dev/null",
            w.owner.subject
        ),
    )
    .await;
    let both = [w.drive.as_str(), private.as_str()];
    let names = |text: &str| {
        rows(text)
            .iter()
            .map(|row| row["name"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };

    let all = connected(&w, &w.owner, &w.owner, &both, "tasks").await;
    assert_eq!(all.exit_code, 0, "{}", all.stderr);
    // By due date, undated last. Those two are made in the same second, which
    // is all a resource outside a table says of its creation.
    let mut listed = names(&all.stdout);
    listed[3..].sort();
    assert_eq!(listed, ["Mop", "Sweep", "Water", "Dust", "Secret"]);
    let mop = &rows(&all.stdout)[0];
    assert_eq!(mop["status"], "Todo");
    assert_eq!(mop["assignees"][0], "Bram Smit");
    assert_eq!(mop["due"], "2026-03-01");
    assert_eq!(mop["table"], "Chores");
    assert_eq!(mop["drive"], "Work");
    assert!(mop.get("done").is_none(), "{mop}");

    // The reader, acting for the owner: hers, but not what it cannot read.
    for (args, expected) in [
        ("--mine", vec!["Sweep", "Water"]),
        ("--assignee Bram", vec!["Mop"]),
        ("--assignee 'anna de vries' --due 2026-03-02", vec!["Sweep"]),
        ("--status todo", vec!["Mop", "Sweep", "Dust"]),
        ("--table chores --limit 1", vec!["Mop"]),
        ("--drive Work --open --due 2026-03-01", vec!["Mop"]),
        ("--done", vec![]),
    ] {
        let ran = connected(&w, &w.reader, &w.owner, &both, &format!("tasks {args}")).await;
        assert_eq!(ran.exit_code, 0, "{args}: {}", ran.stderr);
        assert_eq!(names(&ran.stdout), expected, "{args}");
    }
    let all = connected(
        &w,
        &w.reader,
        &w.owner,
        &both,
        "tasks; tasks --drive Private",
    )
    .await;
    assert!(!all.output.contains("Secret"), "{}", all.output);
    let nothing = connected(&w, &w.stranger, &w.owner, &both, "tasks; tasks --mine").await;
    assert_eq!(nothing.stdout, "", "{}", nothing.output);
    for (args, part) in [
        ("--status later", "The statuses here: Todo"),
        ("--due soon", "YYYY-MM-DD"),
        ("--assignee Zed", "Nobody called 'Zed'"),
        ("--table nope", "No table 'nope'"),
    ] {
        let ran = connected(&w, &w.reader, &w.owner, &both, &format!("tasks {args}")).await;
        assert_ne!(ran.exit_code, 0, "{args}");
        assert!(ran.stderr.contains(part), "{args}: {}", ran.stderr);
    }

    // finish and reopen, by the short ref of the listing, signed as the reader.
    let ran = connected(
        &w,
        &w.reader,
        &w.owner,
        &both,
        "tasks --mine | jq -r '.[\"@id\"]' | xargs finish | jq -c '[.name, .done]'
tasks --mine --open
tasks --done | jq -c '[.name, .status, .done]'",
    )
    .await;
    assert_eq!(ran.exit_code, 0, "{}", ran.stderr);
    assert_eq!(
        ran.stdout,
        "[\"Sweep\",true]\n[\"Water\",true]\n[\"Sweep\",\"Done\",true]\n[\"Water\",\"Done\",true]\n"
    );
    // The repeating one was checked in, for today only, by the agent itself.
    let water = ok(
        &w,
        &w.owner,
        "id=$(query --class task --where name=Water | jq -r '.[\"@id\"]'); cat $id; log $id | head -1",
    )
    .await;
    let water = rows(&water);
    assert!(water[0].get("status").is_none(), "{}", water[0]);
    assert!(water[0]["completed-at"].is_i64(), "{}", water[0]);
    assert_eq!(water[1]["signer"], w.reader.subject.to_string());

    let ran = connected(
        &w,
        &w.reader,
        &w.owner,
        &both,
        "id=$(tasks --done | jq -r 'select(.name == \"Sweep\") | .[\"@id\"]'); reopen $id >/dev/null; tasks --mine --open | jq -r .name; reopen $id",
    )
    .await;
    assert_eq!(ran.exit_code, 0, "{}", ran.stderr);
    assert!(ran.stdout.starts_with("Sweep\n"), "{}", ran.stdout);
    assert!(ran.stderr.contains("already open"), "{}", ran.stderr);

    // Not a task, and no right to change it.
    let ran = connected(&w, &w.owner, &w.owner, &both, "finish $DRIVE").await;
    assert!(ran.stderr.contains("is not a task"), "{}", ran.stderr);
    let mop = ok(
        &w,
        &w.owner,
        "query --class task --where name=Mop | jq -r '.[\"@id\"]'",
    )
    .await;
    let ran = connected(
        &w,
        &w.stranger,
        &w.owner,
        &both,
        &format!("finish {}", mop.trim()),
    )
    .await;
    assert!(ran.stderr.contains("may not read"), "{}", ran.stderr);
}

#[tokio::test]
async fn subtasks_are_counted_and_a_table_may_have_its_own_status() {
    let (w, class, table) = world_with_tasks("verbs_subtasks").await;
    let made = ok(
        &w,
        &w.owner,
        &format!(
            "p=$(create --parent {table} name=Move | jq -r '.[\"@id\"]')
create --class {class} --parent $p name=Pack completed-at=2026-01-01 >/dev/null
create --class {class} --parent $p name=Carry assignees=Bram >/dev/null
o=$(create --class ontology shortname=board description=x name=Board | jq -r '.[\"@id\"]')
for tag in later now shipped; do create --class tag --parent $o shortname=$tag name=$tag | jq -r '.[\"@id\"]'; done",
        ),
    )
    .await;
    let tags: Vec<&str> = made.lines().collect();
    let list = rows(&ok(&w, &w.owner, "tasks").await);
    assert_eq!(list.len(), 2, "{list:?}");
    let of = |name: &str| list.iter().find(|row| row["name"] == name).unwrap();
    assert_eq!(of("Move")["subtasks"], "1/2");
    assert_eq!(of("Carry")["subtaskOf"], of("Move")["@id"]);
    assert_eq!(of("Carry")["table"], "Chores");

    // Done moves a row to the option its table says means done.
    let ran = ok(
        &w,
        &w.owner,
        &format!(
            "p=$(create --class property --parent $DRIVE shortname=stage description=x datatype=https://atomicdata.dev/datatypes/resourceArray | jq -r '.[\"@id\"]')
v=https://atomicdata.dev/task/v1
set {table} $v/status-property=$p $v/todo-status={} $v/doing-status={} $v/done-status={} >/dev/null
r=$(create --parent {table} --json \"{{\\\"name\\\":\\\"Ship\\\",\\\"status\\\":null,\\\"$p\\\":[\\\"{}\\\"]}}\" | jq -r '.[\"@id\"]')
tasks --status now | jq -r .name
finish $r >/dev/null
tasks --done | jq -c '[.name, .status]'",
            tags[0], tags[1], tags[2], tags[1]
        ),
    )
    .await;
    assert_eq!(ran, "Ship\n[\"Ship\",\"shipped\"]\n");
}

#[tokio::test]
async fn ls_puts_views_last_and_can_say_more() {
    let (w, _, table) = world_with_tasks("verbs_ls").await;
    ok(
        &w,
        &w.owner,
        &format!(
            "create --class https://atomicdata.dev/classes/View --parent {table} name=Board view-kind=table >/dev/null || exit 1
create --parent {table} name=Sweep >/dev/null; create --parent {table} name=Wash >/dev/null"
        ),
    )
    .await;
    let names = ok(&w, &w.owner, &format!("ls {table} | jq -r .name")).await;
    assert_eq!(names, "Sweep\nWash\nBoard\n");

    let long = rows(&ok(&w, &w.owner, "ls -l").await);
    let of = |name: &str| {
        let found = long.iter().find(|row| row["name"] == name);
        found.unwrap_or_else(|| panic!("no {name} in {long:?}"))
    };
    assert_eq!(of("Chores")["items"], 3);
    assert_eq!(of("Plans")["items"], 3);
    let modified = of("Chores")["modified"].as_str().unwrap();
    assert!(
        modified.starts_with("20") && modified.contains('T'),
        "{modified}"
    );
    let short = rows(&ok(&w, &w.owner, "ls").await);
    assert!(short[0].get("modified").is_none() && short[0].get("items").is_none());
}

/// A listing prints the start of each subject, and that works wherever a
/// subject does: unquoted, from a file, through a pipe and in a value.
#[tokio::test]
async fn a_printed_ref_works_everywhere_and_is_never_stored() {
    let w = world("verbs_script_refs").await;
    let drives = [w.drive.as_str()];
    let me = |script: &'static str| connected(&w, &w.owner, &w.owner, &drives, script);

    let ran = me("ls | jq -r '.[\"@id\"]'; ls --full-ids | jq -r '.[\"@id\"]'").await;
    let ids: Vec<&str> = ran.stdout.lines().collect();
    assert_eq!(ids[0].len(), "atomic:".len() + 10, "{ids:?}");
    assert!(ids[1].starts_with(ids[0]) && ids[1].len() > 80, "{ids:?}");

    let ran = me("id=$(ls | jq -r '.[\"@id\"]')
ls $id | jq -r .name
echo $id > /tmp/id; cat $(cat /tmp/id) | jq -r .name
ls $id | jq -r '.[\"@id\"]' | xargs cat | jq -r .name
search Alpha --parent $id | jq -r '.[\"@id\"] | length'
query --class folder --parent $id --where name=Beta | jq -r '.[\"@id\"] | length'
new=$(create --class folder --parent $id name=Delta description=\"next to $id\" | jq -r '.[\"@id\"]')
echo $new | wc -c
echo \"{\\\"name\\\":\\\"Echo\\\",\\\"parent\\\":\\\"$new\\\"}\" | create --class folder --json - >/dev/null
ls $new | jq -r .name
set $new parent=$id > /dev/null
cat $new | jq -r '.parent, .description, .[\"@id\"]'")
    .await;
    assert_eq!(ran.exit_code, 0, "{}", ran.stderr);
    let whole = ids[1];
    let lines: Vec<&str> = ran.stdout.lines().collect();
    assert_eq!(
        lines[..11],
        ["Alpha", "Beta", "Gamma", "Plans", "Alpha", "Beta", "Gamma", "17", "17", "18", "Echo"]
    );
    assert_eq!(lines[11], whole, "a stored link is whole");
    assert_eq!(lines[12], format!("next to {whole}"));
    assert!(lines[13].len() > 80, "cat prints whole subjects");

    // Unknown, and there but not readable: the same answer, and no write.
    let hidden = ids[0].to_string();
    let unknown = "atomic:AAAAAAAAAA";
    let errors = [(&w.owner, unknown), (&w.stranger, hidden.as_str())].map(|(agent, id)| {
        let (w, id) = (&w, id.to_string());
        async move {
            let ran = connected(w, agent, agent, &[w.drive.as_str()], &format!("cat {id}")).await;
            assert_ne!(ran.exit_code, 0);
            ran.stderr.replace(&id, "REF")
        }
    });
    let [first, second] = errors;
    let first = first.await;
    assert!(first.contains("REF was not found"), "{first}");
    assert_eq!(first, second.await);
    let ran =
        me("create --class folder name=Bad description=atomic:AAAAAAAAAA; ls | jq -r .name").await;
    assert_eq!(ran.stdout, "Plans\n", "{}", ran.output);

    // More than one resource: say which.
    use crate::Storelike;
    let mut twin = w.db.get_resource(&whole.into()).await.unwrap();
    let other = format!("{}x{}", &whole[..20], &whole[21..]);
    twin.set_subject(other.clone());
    w.db.add_resource_opts(&twin, false, true, true)
        .await
        .unwrap();
    let ran = connected(
        &w,
        &w.owner,
        &w.owner,
        &[w.drive.as_str()],
        &format!("cat {hidden}"),
    )
    .await;
    assert!(
        ran.stderr.contains("is the start of 2 subjects") && ran.stderr.contains(&other),
        "{}",
        ran.stderr
    );
}
