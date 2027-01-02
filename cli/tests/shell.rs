//! The shell-oriented commands (`ls`, `cat`, `query`, `call`, `log`,
//! `revert`) against a real AtomicServer, started in this process. Each test
//! gets its own server, agent, drive and `$HOME` with a config pointing at them.

use std::time::Duration;

use assert_cmd::Command;
use atomic_lib::{agents::Agent, client::connected::Client, urls, Resource, Storelike, Value};
use serde_json::Value as Json;

struct Setup {
    home: std::path::PathBuf,
    server: String,
    drive: String,
    folder: String,
    task_class: String,
    tasks: Vec<String>,
    document: String,
    agent: Agent,
    client: Client,
}

fn pick_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .expect("no free port")
}

/// Starts a server on a free port, data under ./.temp/<name>.
fn start_server(name: &str) -> String {
    use atomic_server_lib as server;
    use clap::Parser;

    let unique = format!("{}_{}", name, atomic_lib::utils::random_string(8));
    let port = pick_port().to_string();
    let data_dir = format!("./.temp/{unique}/db");
    let config_dir = format!("./.temp/{unique}/config");
    let opts = server::config::Opts::parse_from([
        "atomic-server",
        "--initialize",
        "--ip",
        "127.0.0.1",
        "--port",
        &port,
        "--data-dir",
        &data_dir,
        "--config-dir",
        &config_dir,
    ]);
    let mut config = server::config::build_config(opts).expect("server config");
    config.search_index_path = format!("./.temp/{unique}/search").into();
    // The tests' own HTTP clients need it too, maybe before the server is up.
    atomic_lib::client::install_default_crypto_provider();
    std::thread::spawn(move || {
        actix_rt::System::new().block_on(async {
            server::serve::serve(config).await.unwrap();
        });
    });
    format!("http://localhost:{port}")
}

async fn wait_for(url: &str) {
    for _ in 0..600 {
        #[allow(clippy::disallowed_methods)] // the test's own local server
        if reqwest::get(url)
            .await
            .is_ok_and(|r| r.status().is_success())
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("the server at {url} did not start");
}

async fn create(client: &Client, parent: &str, props: Vec<(&str, Value)>) -> String {
    let mut resource = client.new_resource(parent).unwrap();
    for (property, value) in props {
        resource.set_unsafe(property.into(), value).unwrap();
    }
    resource.save_remote(client.store()).await.unwrap()
}

/// A drive with a folder, a `task` class with a `status` property, three
/// tasks in the folder and a document with a body.
async fn setup(name: &str) -> Setup {
    let server = start_server(name);
    wait_for(&server).await;

    let client = Client::new(&server).await.unwrap();
    let agent = client.new_agent("cli test").await.unwrap();
    let drive = client.new_drive(&agent, "Test drive").await.unwrap();

    let folder = create(
        &client,
        &drive,
        vec![
            (urls::IS_A, vec![urls::FOLDER.to_string()].into()),
            (urls::NAME, Value::String("Projects".into())),
        ],
    )
    .await;
    let status = create(
        &client,
        &drive,
        vec![
            (urls::IS_A, vec![urls::PROPERTY.to_string()].into()),
            (urls::SHORTNAME, Value::Slug("status".into())),
            (urls::DESCRIPTION, Value::Markdown("Where a task is".into())),
            (urls::DATATYPE_PROP, Value::AtomicUrl(urls::STRING.into())),
        ],
    )
    .await;
    let task_class = create(
        &client,
        &drive,
        vec![
            (urls::IS_A, vec![urls::CLASS.to_string()].into()),
            (urls::SHORTNAME, Value::Slug("task".into())),
            (urls::DESCRIPTION, Value::Markdown("Something to do".into())),
            (
                urls::RECOMMENDS,
                vec![urls::NAME.to_string(), status.clone()].into(),
            ),
        ],
    )
    .await;
    let mut tasks = Vec::new();
    for (task, state) in [
        ("Write docs", "done"),
        ("Fix bug", "open"),
        ("Ship it", "done"),
    ] {
        tasks.push(
            create(
                &client,
                &folder,
                vec![
                    (urls::IS_A, vec![task_class.clone()].into()),
                    (urls::NAME, Value::String(task.into())),
                    (&status, Value::String(state.into())),
                ],
            )
            .await,
        );
    }

    let mut document = client.new_resource(&drive).unwrap();
    document
        .set_unsafe(
            urls::IS_A.into(),
            vec![urls::DOCUMENT_V2.to_string()].into(),
        )
        .unwrap();
    document
        .set_unsafe(urls::NAME.into(), Value::String("Plan".into()))
        .unwrap();
    atomic_lib::document_markdown::write_document_text(
        document.live_doc().unwrap().doc(),
        "## Goals\n\n- ship the cli\n- measure it",
    )
    .unwrap();
    let document = document.save_remote(client.store()).await.unwrap();

    let home = std::env::temp_dir().join(format!(
        "atomic-cli-{name}-{}",
        atomic_lib::utils::random_string(8)
    ));
    write_config(&home, &agent, &server, &drive);

    Setup {
        home,
        server,
        drive,
        folder,
        task_class,
        tasks,
        document,
        agent,
        client,
    }
}

/// A `$HOME` whose CLI config signs in as `agent`.
fn write_config(home: &std::path::Path, agent: &Agent, server: &str, drive: &str) {
    let config = atomic_lib::config::Config {
        shared: atomic_lib::config::SharedConfig {
            agent_secret: agent.build_secret().unwrap(),
            initial_drive: Some(drive.to_string()),
        },
        client: Some(atomic_lib::config::ClientConfig {
            server_url: server.to_string(),
        }),
    };
    config
        .save(&home.join(".config/atomic/config.toml"))
        .unwrap();
}

impl Setup {
    fn cli(&self) -> Command {
        let mut cmd = Command::cargo_bin("atomic-cli").unwrap();
        cmd.env("HOME", &self.home).env_remove("NO_COLOR");
        cmd
    }

    /// The CLI signed in as another agent.
    fn cli_as(&self, agent: &Agent) -> Command {
        let home = std::env::temp_dir().join(format!(
            "atomic-cli-other-{}",
            atomic_lib::utils::random_string(8)
        ));
        write_config(&home, agent, &self.server, &self.drive);
        let mut cmd = Command::cargo_bin("atomic-cli").unwrap();
        cmd.env("HOME", &home).env_remove("NO_COLOR");
        cmd
    }

    /// Runs the CLI, expects failure, and returns stderr.
    fn fails(&self, cmd: &mut Command, args: &[&str]) -> String {
        let output = cmd.args(args).output().unwrap();
        assert_eq!(
            output.status.code(),
            Some(1),
            "atomic-cli {args:?} should fail: {}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert!(output.stdout.is_empty(), "{args:?} printed to stdout");
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(!stderr.contains("panicked"), "{stderr}");
        stderr
    }

    /// One resource, read through the CLI.
    fn cat(&self, subject: &str) -> Json {
        self.lines(&["cat", subject]).remove(0)
    }

    /// Runs the CLI, expects success, and parses stdout as NDJSON.
    fn lines(&self, args: &[&str]) -> Vec<Json> {
        let output = self.cli().args(args).output().unwrap();
        assert!(
            output.status.success(),
            "atomic-cli {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap_or_else(|e| panic!("{e}: {line}")))
            .collect()
    }
}

impl Setup {
    /// Like `lines`, with `input` on stdin.
    fn lines_in(&self, args: &[&str], input: &str) -> Vec<Json> {
        let output = self.cli().args(args).write_stdin(input).output().unwrap();
        assert!(
            output.status.success(),
            "atomic-cli {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap_or_else(|e| panic!("{e}: {line}")))
            .collect()
    }

    /// An `invoice` class in the drive, with a property of each datatype;
    /// `number` is required. Returns the class.
    async fn invoice_class(&self) -> String {
        let mut properties = Vec::new();
        for (shortname, datatype) in [
            ("number", urls::STRING),
            ("paid", urls::BOOLEAN),
            ("lines", urls::INTEGER),
            ("amount", urls::FLOAT),
            ("date", urls::DATE),
            ("customer", urls::ATOMIC_URL),
            ("watchers", urls::RESOURCE_ARRAY),
        ] {
            properties.push(
                create(
                    &self.client,
                    &self.drive,
                    vec![
                        (urls::IS_A, vec![urls::PROPERTY.to_string()].into()),
                        (urls::SHORTNAME, Value::Slug(shortname.into())),
                        (urls::DESCRIPTION, Value::Markdown(shortname.into())),
                        (urls::DATATYPE_PROP, Value::AtomicUrl(datatype.into())),
                    ],
                )
                .await,
            );
        }
        create(
            &self.client,
            &self.drive,
            vec![
                (urls::IS_A, vec![urls::CLASS.to_string()].into()),
                (urls::SHORTNAME, Value::Slug("invoice".into())),
                (urls::DESCRIPTION, Value::Markdown("A bill".into())),
                (urls::REQUIRES, vec![properties[0].clone()].into()),
                (urls::RECOMMENDS, properties[1..].to_vec().into()),
            ],
        )
        .await
    }
}

fn names(rows: &[Json]) -> Vec<&str> {
    rows.iter().filter_map(|r| r["name"].as_str()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn ls_cat_and_query_round_trip() {
    let s = setup("roundtrip").await;

    // ls: the drive's children, then the folder's.
    let top = s.lines(&["ls"]);
    let folder = top
        .iter()
        .find(|r| r["@id"] == s.folder.as_str())
        .expect("the folder is listed");
    assert_eq!(folder["name"], "Projects");
    assert_eq!(folder["class"], serde_json::json!(["folder"]));
    let inside = s.lines(&["ls", &s.folder]);
    assert_eq!(names(&inside), vec!["Fix bug", "Ship it", "Write docs"]);
    assert!(inside
        .iter()
        .all(|r| r["class"] == serde_json::json!(["task"])));

    // cat: keyed by shortname, the Loro state left out; several subjects.
    let cat = s.lines(&["cat", &s.tasks[0], &s.tasks[1]]);
    assert_eq!(cat.len(), 2);
    assert_eq!(cat[0]["@id"], s.tasks[0].as_str());
    assert_eq!(cat[0]["name"], "Write docs");
    assert_eq!(cat[0]["status"], "done");
    assert_eq!(cat[0]["parent"], s.folder.as_str());
    assert!(cat[0].get("loroUpdate").is_none());
    let full = s.lines(&["cat", "--full-urls", &s.tasks[0]]);
    assert_eq!(full[0][urls::NAME], "Write docs");

    // cat --text: the document's body as Markdown.
    let text = s
        .cli()
        .args(["cat", "--text", &s.document])
        .output()
        .unwrap();
    assert!(text.status.success());
    assert_eq!(
        String::from_utf8(text.stdout).unwrap().trim(),
        "## Goals\n\n- ship the cli\n- measure it"
    );

    // query: by class shortname, conditions on a class property, sort, limit.
    let all = s.lines(&["query", "--class", "task", "--sort", "name"]);
    assert_eq!(names(&all), vec!["Fix bug", "Ship it", "Write docs"]);
    let done = s.lines(&[
        "query",
        "--class",
        "task",
        "--where",
        "status=done",
        "--sort",
        "name",
        "--desc",
    ]);
    assert_eq!(names(&done), vec!["Write docs", "Ship it"]);
    let one = s.lines(&["query", "--class", &s.task_class, "--limit", "1"]);
    assert_eq!(one.len(), 1);
    let in_folder = s.lines(&["query", "--class", "folder", "--parent", &s.drive]);
    assert_eq!(names(&in_folder), vec!["Projects"]);

    // --as json prints one value; pretty prints no JSON.
    let json = s
        .cli()
        .args(["cat", &s.tasks[0], "--as", "json"])
        .output()
        .unwrap();
    let parsed: Json = serde_json::from_slice(&json.stdout).unwrap();
    assert_eq!(parsed["name"], "Write docs");
    let pretty = s
        .cli()
        .args(["ls", &s.folder, "--as", "pretty"])
        .output()
        .unwrap();
    let pretty = String::from_utf8(pretty.stdout).unwrap();
    assert!(
        pretty.contains("Fix bug") && !pretty.contains('{'),
        "{pretty}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_are_short_and_say_what_to_do() {
    let s = setup("errors").await;

    let typo = s.cli().args(["query", "--class", "taks"]).output().unwrap();
    assert_eq!(typo.status.code(), Some(1));
    let stderr = String::from_utf8(typo.stderr).unwrap();
    assert!(
        stderr.contains("No class 'taks'. Did you mean 'task'?"),
        "{stderr}"
    );
    assert!(
        stderr.contains("atomic-cli query --class class"),
        "{stderr}"
    );
    assert!(stderr.lines().count() <= 2, "{stderr}");
    assert!(typo.stdout.is_empty());

    let property = s
        .cli()
        .args(["query", "--class", "task", "--where", "stauts=done"])
        .output()
        .unwrap();
    assert_eq!(property.status.code(), Some(1));
    let stderr = String::from_utf8(property.stderr).unwrap();
    assert!(stderr.contains("Did you mean 'status'?"), "{stderr}");

    // Another agent's private drive: the error names the agent and the subject.
    let other = Agent::new(Some("other")).unwrap();
    let private = s.client.new_drive(&other, "Not yours").await.unwrap();
    s.client.store().set_default_agent(s.agent.clone());
    let denied = s.cli().args(["cat", &private]).output().unwrap();
    assert_eq!(denied.status.code(), Some(1));
    let stderr = String::from_utf8(denied.stderr).unwrap();
    assert!(stderr.contains(&s.agent.subject.to_string()), "{stderr}");
    assert!(stderr.contains(&private), "{stderr}");
    assert!(stderr.contains("may not read"), "{stderr}");
    assert!(!stderr.contains("panicked"), "{stderr}");

    // No config: a message, not a prompt or a panic.
    let empty = std::env::temp_dir().join(format!(
        "atomic-cli-empty-{}",
        atomic_lib::utils::random_string(6)
    ));
    let mut cmd = Command::cargo_bin("atomic-cli").unwrap();
    let none = cmd.env("HOME", &empty).args(["ls"]).output().unwrap();
    assert_eq!(none.status.code(), Some(1));
    let stderr = String::from_utf8(none.stderr).unwrap();
    assert!(stderr.contains("atomic-cli connect"), "{stderr}");
}

#[tokio::test(flavor = "multi_thread")]
async fn log_and_revert() {
    let s = setup("history").await;
    let task = &s.tasks[1];

    let mut resource: Resource = s.client.get_resource(task).await.unwrap();
    resource
        .set_unsafe(urls::NAME.into(), Value::String("Fix the bug".into()))
        .unwrap();
    resource.save_remote(s.client.store()).await.unwrap();

    let log = s.lines(&["log", task]);
    assert!(log.len() >= 2, "{log:?}");
    assert!(log
        .iter()
        .all(|v| v["version"].as_str().unwrap().contains('@')));
    assert!(log[0]["time"].as_str().unwrap().ends_with('Z'));
    // The newest version says what it changed.
    assert_eq!(
        log[0]["changed"]["name"],
        serde_json::json!({"from": "Fix bug", "to": "Fix the bug"})
    );
    let older = log[1]["version"].as_str().unwrap().to_string();
    assert_eq!(s.lines(&["log", task, "--limit", "1"]).len(), 1);
    // An old version can be read without reverting to it.
    assert_eq!(
        s.lines(&["cat", task, "--at", &older])[0]["name"],
        "Fix bug"
    );
    assert_eq!(s.lines(&["cat", task])[0]["name"], "Fix the bug");

    let reverted = s.lines(&["revert", task, &older]);
    assert_eq!(reverted[0]["revertedTo"], older.as_str());
    let now = s.lines(&["cat", task]);
    assert_eq!(now[0]["name"], "Fix bug");
    // Rights are not reverted: the creator's write, added after the first
    // version, stays.
    assert_eq!(
        now[0]["write"],
        serde_json::json!([s.agent.subject.to_string()])
    );
    // History is kept: the revert is one more version.
    assert_eq!(s.lines(&["log", task]).len(), log.len() + 1);

    let bad = s.cli().args(["revert", task, "999@1"]).output().unwrap();
    assert_eq!(bad.status.code(), Some(1));
    assert!(String::from_utf8(bad.stderr)
        .unwrap()
        .contains("atomic-cli log"));
}

#[tokio::test(flavor = "multi_thread")]
async fn call_is_signed_and_reports_a_missing_app() {
    let s = setup("call").await;

    // No app is installed: the server checked the signature and the drive,
    // then found no provider.
    let missing = s
        .cli()
        .args([
            "call",
            "atomic:example/counter@1",
            "increment",
            "--arg",
            "by=2",
        ])
        .output()
        .unwrap();
    assert_eq!(missing.status.code(), Some(1));
    let stderr = String::from_utf8(missing.stderr).unwrap();
    assert!(stderr.contains("not found"), "{stderr}");
    assert!(stderr.contains("atomic-cli call --list"), "{stderr}");

    assert!(s.lines(&["call", "--list"]).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn set_and_remove_by_datatype() {
    let s = setup("set").await;
    s.invoice_class().await;
    let created = s.lines(&[
        "create",
        "--class",
        "invoice",
        "--parent",
        &s.folder,
        "number=INV-1",
    ]);
    let invoice = created[0]["@id"].as_str().unwrap().to_string();

    // The three-argument form, with a drive-ontology shortname.
    let set = s.lines(&["set", &invoice, "paid", "true"]);
    assert_eq!(set[0], serde_json::json!({"@id": invoice, "paid": true}));
    let versions = s.lines(&["log", &invoice]).len();

    // Several pairs: one commit, each value read as its datatype.
    let watchers = format!("[\"{}\",\"{}\"]", s.tasks[0], s.tasks[1]);
    s.lines(&[
        "set",
        &invoice,
        "lines=3",
        "amount=-12.5",
        "date=2026-11-16",
        &format!("customer={}", s.folder),
        &format!("watchers={watchers}"),
        "name=First invoice",
    ]);
    let now = s.cat(&invoice);
    assert_eq!(now["paid"], true);
    assert_eq!(now["lines"], 3);
    assert_eq!(now["amount"], -12.5);
    assert_eq!(now["date"], "2026-11-16");
    assert_eq!(now["customer"], s.folder.as_str());
    assert_eq!(now["watchers"], serde_json::json!([s.tasks[0], s.tasks[1]]));
    assert_eq!(now["name"], "First invoice");
    assert_eq!(now["class"], serde_json::json!(["invoice"]));
    assert_eq!(s.lines(&["log", &invoice]).len(), versions + 1);

    // The server has it, not only this process.
    let fetched: Resource = s.client.get_resource(&invoice).await.unwrap();
    assert_eq!(
        fetched.get(urls::NAME).unwrap().to_string(),
        "First invoice"
    );

    // Wrong values and names fail, say why, and change nothing.
    let stderr = s.fails(&mut s.cli(), &["set", &invoice, "amount", "lots"]);
    assert!(stderr.contains("amount, which is a float"), "{stderr}");
    let stderr = s.fails(&mut s.cli(), &["set", &invoice, "paid=yes", "lines=4"]);
    assert!(stderr.contains("true or false"), "{stderr}");
    let stderr = s.fails(&mut s.cli(), &["set", &invoice, "lines", "1.5"]);
    assert!(stderr.contains("whole number"), "{stderr}");
    let stderr = s.fails(&mut s.cli(), &["set", &invoice, "piad", "true"]);
    assert!(stderr.contains("Did you mean 'paid'?"), "{stderr}");
    let stderr = s.fails(&mut s.cli(), &["set", &invoice, "date", "16-11-2026"]);
    assert!(stderr.contains("YYYY-MM-DD"), "{stderr}");
    assert_eq!(s.cat(&invoice)["lines"], 3);
    assert_eq!(s.lines(&["log", &invoice]).len(), versions + 1);

    // remove: one or more properties; a required one is refused.
    let removed = s.lines(&["remove", &invoice, "amount", "watchers"]);
    assert_eq!(
        removed[0]["removed"],
        serde_json::json!(["amount", "watchers"])
    );
    let now = s.cat(&invoice);
    assert!(now.get("amount").is_none() && now.get("watchers").is_none());
    let stderr = s.fails(&mut s.cli(), &["remove", &invoice, "number"]);
    assert!(stderr.contains("required"), "{stderr}");
    let stderr = s.fails(&mut s.cli(), &["remove", &invoice, "amount"]);
    assert!(stderr.contains("has no amount"), "{stderr}");
}

#[tokio::test(flavor = "multi_thread")]
async fn create_and_destroy() {
    let s = setup("create").await;
    s.invoice_class().await;

    // From arguments, in the configured drive by default.
    let folder = s.lines(&["create", "--class", "folder", "name=Archive"]);
    assert_eq!(folder[0]["name"], "Archive");
    let archive = folder[0]["@id"].as_str().unwrap();
    assert_eq!(s.cat(archive)["parent"], s.drive.as_str());

    // One JSON object.
    let one = s.lines(&[
        "create",
        "--class",
        "invoice",
        "--parent",
        archive,
        "--json",
        r#"{"number": "INV-1", "paid": true, "amount": 1840, "date": "2026-11-15"}"#,
    ]);
    let first = s.cat(one[0]["@id"].as_str().unwrap());
    assert_eq!(first["amount"], 1840.0);
    assert_eq!(first["paid"], true);

    // NDJSON on stdin: one line out per line in, in order. Strings like a
    // CSV gives them are read as the datatype.
    let input = "{\"number\": \"INV-2\", \"amount\": \"612.50\", \"paid\": \"false\", \"name\": \"Second\"}\n\
                 \n\
                 {\"number\": \"INV-3\", \"https://atomicdata.dev/properties/name\": \"Third\"}\n";
    let created = s.lines_in(
        &[
            "create", "--class", "invoice", "--parent", archive, "--json", "-",
        ],
        input,
    );
    assert_eq!(names(&created), vec!["Second", "Third"]);
    let second = s.cat(created[0]["@id"].as_str().unwrap());
    assert_eq!(second["amount"], 612.5);
    assert_eq!(second["paid"], false);
    assert_eq!(second["parent"], archive);
    assert_eq!(s.lines(&["query", "--class", "invoice"]).len(), 3);

    // A missing required property, anywhere in the input: nothing is created.
    let mut cmd = s.cli();
    cmd.write_stdin("{\"number\": \"INV-4\"}\n{\"paid\": true}\n");
    let stderr = s.fails(
        &mut cmd,
        &[
            "create", "--class", "invoice", "--parent", archive, "--json", "-",
        ],
    );
    assert!(stderr.contains("Line 2: missing number"), "{stderr}");
    let stderr = s.fails(
        &mut s.cli(),
        &[
            "create", "--class", "invoice", "--parent", archive, "amount=3",
        ],
    );
    assert!(stderr.contains("missing number"), "{stderr}");
    let stderr = s.fails(&mut s.cli(), &["create", "--class", "invocie", "number=1"]);
    assert!(stderr.contains("Did you mean 'invoice'?"), "{stderr}");
    assert_eq!(s.lines(&["query", "--class", "invoice"]).len(), 3);

    // destroy: several at once, one line each.
    let gone: Vec<String> = created
        .iter()
        .map(|r| r["@id"].as_str().unwrap().to_string())
        .collect();
    let destroyed = s.lines(&["destroy", &gone[0], &gone[1]]);
    assert_eq!(destroyed.len(), 2);
    assert_eq!(destroyed[1]["@id"], gone[1].as_str());
    let stderr = s.fails(&mut s.cli(), &["cat", &gone[0]]);
    assert!(stderr.contains("was not found"), "{stderr}");
    assert_eq!(s.lines(&["query", "--class", "invoice"]).len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn share_and_revoke() {
    let s = setup("share").await;
    let other = Agent::new(Some("other")).unwrap();
    let other_id = other.subject.to_string();
    let task = &s.tasks[0];

    // Before: the other agent cannot read inside the folder.
    s.fails(&mut s.cli_as(&other), &["cat", task]);

    let shared = s.lines(&["share", &s.folder, "--read", &other_id]);
    assert_eq!(shared[0]["read"], serde_json::json!([other_id]));
    let seen = s.cli_as(&other).args(["cat", task]).output().unwrap();
    assert!(
        seen.status.success(),
        "{}",
        String::from_utf8_lossy(&seen.stderr)
    );

    // Read is not write: the other agent's edit is refused and changes nothing.
    let stderr = s.fails(&mut s.cli_as(&other), &["set", task, "name", "Mine now"]);
    assert!(stderr.contains(&other_id), "{stderr}");
    assert!(stderr.contains("may not write"), "{stderr}");
    let stderr = s.fails(&mut s.cli_as(&other), &["destroy", task]);
    assert!(stderr.contains("may not write"), "{stderr}");
    let stderr = s.fails(
        &mut s.cli_as(&other),
        &[
            "create", "--class", "folder", "--parent", &s.folder, "name=x",
        ],
    );
    assert!(stderr.contains("may not write"), "{stderr}");
    assert_eq!(s.cat(task)["name"], "Write docs");

    // Write, then revoke both; --public adds the public agent to read.
    let both = s.lines(&["share", &s.folder, "--write", &other_id, "--public"]);
    assert_eq!(
        both[0]["read"],
        serde_json::json!([other_id, urls::PUBLIC_AGENT])
    );
    let me = s.agent.subject.to_string();
    assert_eq!(both[0]["write"], serde_json::json!([me, other_id]));
    // The task's `status` property lives at the drive root, which the other
    // agent cannot read; editing the task works all the same.
    s.cli_as(&other)
        .args(["set", task, "name", "Edited by other"])
        .assert()
        .success();
    assert_eq!(s.cat(task)["name"], "Edited by other");
    assert_eq!(s.cat(task)["status"], "done");
    let revoked = s.lines(&[
        "share", &s.folder, "--revoke", &other_id, "--revoke", "public",
    ]);
    assert_eq!(revoked[0]["read"], serde_json::json!([]));
    assert_eq!(revoked[0]["write"], serde_json::json!([me]));
    s.fails(&mut s.cli_as(&other), &["cat", task]);

    let stderr = s.fails(&mut s.cli(), &["share", &s.folder, "--read", "bram"]);
    assert!(stderr.contains("not an agent"), "{stderr}");
    // Sharing needs write too.
    let stderr = s.fails(
        &mut s.cli_as(&other),
        &["share", &s.folder, "--read", &other_id],
    );
    assert!(stderr.contains("may not"), "{stderr}");
}

#[tokio::test(flavor = "multi_thread")]
async fn search_lists_hits_in_the_drive() {
    let s = setup("search").await;

    // One line per hit, like `ls`: subject, name and class.
    let hits = s.lines(&["search", "bug"]);
    assert_eq!(
        hits,
        vec![serde_json::json!({"@id": s.tasks[1], "name": "Fix bug", "class": ["task"]})]
    );

    // Words in a document's body count; --parent narrows to a folder.
    let ship = s.lines(&["search", "ship"]);
    let mut found: Vec<&str> = names(&ship);
    found.sort();
    assert_eq!(found, vec!["Plan", "Ship it"]);
    assert_eq!(
        names(&s.lines(&["search", "ship", "--parent", &s.folder])),
        vec!["Ship it"]
    );

    // The configured drive is the default scope; --drive searches another.
    let other = s.client.new_drive(&s.agent, "Other drive").await.unwrap();
    create(
        &s.client,
        &other,
        vec![
            (urls::IS_A, vec![urls::FOLDER.to_string()].into()),
            (urls::NAME, Value::String("Bug reports".into())),
        ],
    )
    .await;
    assert_eq!(names(&s.lines(&["search", "bug"])), vec!["Fix bug"]);
    assert_eq!(
        names(&s.lines(&["search", "bug", "--drive", &other])),
        vec!["Bug reports"]
    );

    // No hits: no lines, and success.
    assert!(s.lines(&["search", "zeppelin"]).is_empty());
}
