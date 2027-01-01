//! The `sh` tool: one script in the agent shell of `atomic_lib`
//! (`planning/agent-shell.md`).
//!
//! The script runs as the issued agent behind the token, through the same
//! rights checks as the other tools: reads are the agent's, and a commit is
//! signed as that agent only when the person allowed editing. The shell has
//! no files, processes or network of its own; what a script can reach is the
//! store, as that agent, and a scratch space in memory.
//!
//! A script is CPU work, so it runs on a thread of its own, a few at a time
//! on this node and one at a time per connection. A thread cannot be
//! stopped from outside, so what ends a script is the shell itself: its
//! budgets (steps, loops, time, output, memory) are checked between commands
//! and inside them, and a script that runs out stops within about a second
//! of its deadline (`planning/agent-shell.md` has the numbers). A caller
//! is answered after [`WAIT`] + [`MAX_MILLIS`] + [`GRACE`] at the latest.
//!
//! What a script holds in memory is measured, not estimated: the binary's
//! allocator counts per thread (`atomic_lib::shell::Counted`, installed in
//! `bin.rs`), and a script that holds more than
//! `atomic_lib::shell::MAX_HELD_BYTES` is stopped.

use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use atomic_lib::{
    agents::ForAgent,
    errors::AtomicResult,
    shell::{Files, Limits, Shell},
    verbs::{tool_description, CommitGate, DbBackend, ShellHost},
    Subject,
};
use serde_json::{json, Value};
use tokio::sync::{Semaphore, SemaphorePermit};

use super::tokens::Grant;
use crate::appstate::AppState;

pub const NAME: &str = "sh";

/// Scripts running at once, on this node. More wait their turn.
const AT_ONCE: usize = 4;
/// How long a call waits for its turn.
const WAIT: Duration = Duration::from_secs(20);
/// One script's time, `jq` included. Shorter than the shell's default: this
/// is a server.
const MAX_MILLIS: i64 = 10_000;
/// How long past its time a script is waited for. The shell stops within
/// about a second; a script that has not come back by then is left to
/// finish by itself, and keeps its place until it does.
const GRACE: Duration = Duration::from_secs(5);
/// The longest script. Most have one or two KB, but the source of an app
/// comes in one (`app create`): a written one has 10 to 30 KB, a bundled one
/// up to 180 KB. Longer ones go in parts, through a scratch file.
const SCRIPT_BYTES: usize = 256 * 1024;
/// The scratch files of one connection, and how many connections have some.
/// A connection is its issued agent: one per grant. Only one script of an
/// agent runs at a time (see [`Turn`]), so the files are taken out, used and
/// put back by one script, never by two.
const SCRATCH_BYTES: usize = 512 * 1024;
const SCRATCH_FILES: usize = 32;
const SCRATCH_CONNECTIONS: usize = 128;
/// Scratch files are dropped this long after the connection's last script.
const SCRATCH_KEPT: Duration = Duration::from_secs(30 * 60);

static RUNNING: Semaphore = Semaphore::const_new(AT_ONCE);

/// The agents with a script running or waiting for its turn.
static BUSY: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// One agent's turn: no second script of the same agent starts, or waits,
/// while this lives. It moves into the thread that runs the script, so the
/// turn ends when the script does, not when the caller stops listening.
struct Turn {
    agent: String,
    /// The place among the scripts of this node, once the turn has one.
    permit: Option<SemaphorePermit<'static>>,
}

impl Turn {
    fn take(agent: &str) -> Result<Self, String> {
        let mut busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        if !busy.insert(agent.to_string()) {
            return Err(
                "This connection is still running a script. One script runs at a time: wait for it to finish, then try again."
                    .into(),
            );
        }
        Ok(Self {
            agent: agent.to_string(),
            permit: None,
        })
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        self.permit.take();
        BUSY.lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.agent);
    }
}

type Scratch = HashMap<String, (Files, Instant)>;
static SCRATCH: LazyLock<Mutex<Scratch>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn limits() -> Limits {
    Limits {
        max_script_bytes: SCRIPT_BYTES,
        max_millis: MAX_MILLIS,
        max_files_bytes: SCRATCH_BYTES,
        max_files: SCRATCH_FILES,
        ..Limits::default()
    }
}

fn take_scratch(agent: &str) -> Files {
    let mut scratch = SCRATCH.lock().unwrap_or_else(|e| e.into_inner());
    scratch.retain(|_, (_, used)| used.elapsed() < SCRATCH_KEPT);
    scratch
        .remove(agent)
        .map(|(files, _)| files)
        .unwrap_or_else(|| Files::new(SCRATCH_BYTES, SCRATCH_FILES))
}

fn keep_scratch(agent: &str, files: Files) {
    let mut scratch = SCRATCH.lock().unwrap_or_else(|e| e.into_inner());
    if files.is_empty() {
        return;
    }
    if scratch.len() >= SCRATCH_CONNECTIONS {
        // The one that was used longest ago makes room.
        let oldest = scratch
            .iter()
            .min_by_key(|(_, (_, used))| *used)
            .map(|(agent, _)| agent.clone());
        if let Some(oldest) = oldest {
            scratch.remove(&oldest);
        }
    }
    scratch.insert(agent.to_string(), (files, Instant::now()));
}

/// The tool as `tools/list` shows it. The description is read by a model and
/// holds the whole command overview, so no other call is needed to start.
pub fn spec(write: bool) -> Value {
    let rights = if write {
        "Changes are made as this connection's own identity, within what the person approved. Who has access is changed in the app, not here: share is refused."
    } else {
        "This connection is read-only: the commands that change data are refused."
    };
    let description = tool_description(
        "Atomic Data",
        rights,
        "$DRIVES every drive shared with this connection, $AGENT who you are, $PERSON who you act for. Listings print the start of a subject (atomic:us_FswwqxZ), which every command and value takes; --full-ids prints whole ones.",
        true,
    )
    .replacen("\nText:", &format!(
            "\n{}\n{}\nText:",
            super::app::OVERVIEW,
            super::website::OVERVIEW
        ), 1);
    json!({
        "name": NAME,
        "title": "Shell",
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": {
                "script": {"type": "string", "description": "The bash script to run."}
            },
            "required": ["script"],
            "additionalProperties": false
        },
        "annotations": {
            "readOnlyHint": !write,
            "destructiveHint": write,
            "openWorldHint": false
        },
    })
}

/// What a script printed and how it ended.
pub struct Ran {
    /// The two streams apart. The tool answers with `output`; the tests
    /// read these.
    #[cfg_attr(not(test), allow(dead_code))]
    pub stdout: String,
    #[cfg_attr(not(test), allow(dead_code))]
    pub stderr: String,
    /// Both, in the order they were written, cut to the output limit.
    pub output: String,
    pub exit_code: i32,
}

impl Ran {
    /// The tool result as text: the output as a terminal shows it, and the
    /// exit code when the script failed.
    pub fn text(&self) -> String {
        let mut text = self.output.clone();
        if self.exit_code != 0 {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str(&format!("[exit code: {}]", self.exit_code));
        }
        if text.is_empty() {
            text.push_str("(no output)");
        }
        text
    }
}

/// Counts every commit of a script against the agent's write rate limit, and
/// holds it to what any commit of a connection may change.
struct Gate {
    appstate: AppState,
    agent: String,
}

#[async_trait::async_trait(?Send)]
impl CommitGate for Gate {
    async fn before(&self, commit: &atomic_lib::Commit) -> AtomicResult<()> {
        self.appstate
            .write_rate_limiter
            .check(&self.agent, false)
            .map_err(|limited| atomic_lib::errors::AtomicError::from(limited.to_string()))?;
        super::write::check_change(&self.appstate.store, commit).await?;
        super::write::check_is_hosted(&self.appstate.store, commit)
            .await
            .map_err(Into::into)
    }

    fn applied(&self, _response: &atomic_lib::commit::CommitResponse) {
        crate::metrics::commit_applied();
    }
}

/// The exports of the drives' apps, for `call`: the ones the connection is
/// offered as tools, with the same checks.
#[cfg(feature = "wasm-plugins")]
struct AppExports {
    appstate: AppState,
    grant: Grant,
}

#[cfg(feature = "wasm-plugins")]
#[async_trait::async_trait(?Send)]
impl atomic_lib::verbs::Exports for AppExports {
    async fn call(
        &self,
        drive: &str,
        interface: &str,
        function: &str,
        args: serde_json::Map<String, Value>,
    ) -> AtomicResult<Value> {
        super::exports::call_in_drive(
            &self.appstate,
            &self.grant,
            drive,
            interface,
            function,
            &Value::Object(args),
        )
        .await
        .map_err(Into::into)
    }

    async fn list(&self, drive: &str) -> AtomicResult<Vec<Value>> {
        Ok(super::exports::in_drive(&self.appstate, &self.grant, drive).await)
    }
}

/// Whether this process can hold a script to its memory limit. That needs
/// the counting allocator (`atomic_lib::shell::Counted`) as the global
/// allocator, which the `atomic-server` binary installs. A binary that embeds
/// the server without it does not offer the tool, rather than run scripts
/// with no memory limit.
pub fn available() -> bool {
    static COUNTED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *COUNTED.get_or_init(atomic_lib::shell::counted)
}

/// Runs the tool. `Err` is a tool error: the script did not run.
pub async fn call(
    appstate: &AppState,
    origin: &str,
    grant: &Grant,
    args: &Value,
) -> Result<Ran, String> {
    let script = args
        .get("script")
        .and_then(Value::as_str)
        .ok_or("script must be a string: the bash script to run")?
        .to_string();
    if !available() {
        return Err(
            "sh is not available on this server: it cannot limit the memory of a script.".into(),
        );
    }

    // One script per connection: a second one is refused at once, so an
    // agent holds one place here and one in the queue at most.
    let mut turn = Turn::take(&grant.agent)?;
    let permit = tokio::time::timeout(WAIT, RUNNING.acquire())
        .await
        .map_err(|_| "The server is busy running other scripts. Try again in a moment.")?
        .map_err(|e| e.to_string())?;
    turn.permit = Some(permit);

    let appstate = appstate.clone();
    let origin = origin.to_string();
    let grant = grant.clone();
    let handle = tokio::runtime::Handle::current();
    let ran = tokio::task::spawn_blocking(move || {
        // The turn ends with the script, also when nobody waits for it.
        let _turn = turn;
        // On a stack sized for the shell's depth limit, not on what a
        // blocking thread happens to have.
        atomic_lib::shell::on_stack(|| handle.block_on(run(&appstate, &origin, &grant, &script)))
    });
    let most = Duration::from_millis(MAX_MILLIS.unsigned_abs()).saturating_add(GRACE);
    match tokio::time::timeout(most, ran).await {
        Ok(joined) => joined.map_err(|_| "The script stopped unexpectedly.".to_string())??,
        // The thread goes on by itself and keeps its turn: nothing can stop
        // it from here. It should not happen; the shell reads its deadline
        // inside every command.
        Err(_) => Err("The script did not stop in time and was left behind. Try again in a moment, with a smaller script.".into()),
    }
}

async fn run(
    appstate: &AppState,
    origin: &str,
    grant: &Grant,
    script: &str,
) -> Result<Ran, String> {
    let agent = grant.agent.as_str();
    let for_agent = ForAgent::AgentSubject(Subject::from_raw(agent, None));
    // Every shared drive, the ones the connection may edit first: a script
    // that names no drive should work where it can also write.
    let drives = super::tools::drive_subjects(appstate, &for_agent, agent)
        .await
        .unwrap_or_default();
    let drive = drives.first().cloned();

    let gate = Gate {
        appstate: appstate.clone(),
        agent: agent.to_string(),
    };
    #[cfg(feature = "wasm-plugins")]
    let exports = AppExports {
        appstate: appstate.clone(),
        grant: grant.clone(),
    };

    let mut backend = DbBackend::new(&appstate.store, agent, origin)
        .with_drive(drive.clone())
        .with_drives(drives.clone())
        .with_person(&grant.person)
        .with_short_ids()
        .with_commit_gate(&gate);
    #[cfg(feature = "wasm-plugins")]
    {
        backend = backend.with_exports(&exports);
    }
    // Only a connection the person allowed to edit gets a key to sign with.
    if grant.write {
        backend = backend.with_signer(grant.agent_key(appstate)?);
    }

    let host = super::app::AppHost {
        verbs: ShellHost { backend },
        appstate,
        origin,
        grant,
        drive: drive.clone(),
    };
    let mut shell = Shell::new(host, limits())
        .with_files(take_scratch(agent))
        .with_variable("DRIVE", drive.as_deref().unwrap_or_default())
        .with_variable("DRIVES", &drives.join(" "))
        .with_variable("AGENT", agent)
        .with_variable("PERSON", &grant.person);
    let result = shell.run(script).await;
    keep_scratch(agent, shell.into_files());

    Ok(Ran {
        stdout: result.stdout,
        stderr: result.stderr,
        output: result.output,
        exit_code: result.exit_code,
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use atomic_lib::{urls, Storelike};

    use crate::{
        config::{self, Opts},
        mcp::{tokens::issued_agent, tools},
    };

    const ORIGIN: &str = "http://localhost";

    pub(in crate::mcp) async fn appstate() -> AppState {
        use clap::Parser;
        let unique = atomic_lib::utils::random_string(10);
        let opts = Opts::parse_from([
            "atomic-server",
            "--initialize",
            "--data-dir",
            &format!("./.temp/{unique}/db"),
            "--config-dir",
            &format!("./.temp/{unique}/config"),
        ]);
        let mut config = config::build_config(opts).expect("failed init config");
        config.search_index_path = format!("./.temp/{unique}/search_index").into();
        config.vector_search_index_path = format!("./.temp/{unique}/vector_search_index").into();

        AppState::init(config).await.expect("failed init appstate")
    }

    /// A connection of its own: each test gets another issued agent.
    pub(in crate::mcp) fn grant(appstate: &AppState, write: bool) -> Grant {
        let nonce = atomic_lib::utils::random_string(8);
        let agent = issued_agent(appstate, "did:ad:person", "client", &nonce, None).unwrap();

        Grant {
            agent: agent.subject.to_string(),
            client_id: "client".into(),
            person: "did:ad:person".into(),
            nonce,
            write,
        }
    }

    /// A drive the agent may read, and write when `write`.
    pub(in crate::mcp) async fn shared_drive(
        appstate: &AppState,
        agent: &str,
        write: bool,
    ) -> String {
        let drive = atomic_lib::test_utils::create_test_drive(&appstate.store)
            .await
            .unwrap();
        let mut resource = appstate.store.get_resource(&drive).await.unwrap();
        let owner = appstate.store.get_default_agent().unwrap().subject;
        for (property, add) in [(urls::READ, true), (urls::WRITE, write)] {
            let mut agents: Vec<String> = resource
                .get(property)
                .ok()
                .and_then(|v| v.to_subjects(None).ok())
                .unwrap_or_else(|| vec![owner.to_string()]);
            if add {
                agents.push(agent.to_string());
            }
            resource
                .set(property.into(), agents.into(), &appstate.store)
                .await
                .unwrap();
        }
        resource.save(&appstate.store).await.unwrap();

        drive.to_string()
    }

    pub(in crate::mcp) async fn sh(appstate: &AppState, grant: &Grant, script: &str) -> Ran {
        call(appstate, ORIGIN, grant, &json!({ "script": script }))
            .await
            .expect("the script runs")
    }

    #[test]
    fn the_description_has_the_commands_and_follows_the_rights() {
        let read = spec(false);
        let write = spec(true);
        for spec in [&read, &write] {
            let description = spec["description"].as_str().unwrap();
            for word in [
                "query --class",
                "log SUBJECT",
                "tasks [--mine",
                "jq",
                "$DRIVE",
                "$PERSON",
                "--full-ids",
            ] {
                assert!(description.contains(word), "{word}");
            }
            // A model reads this on every request.
            assert!(description.len() < 2600, "{}", description.len());
            assert_eq!(spec["inputSchema"]["required"], json!(["script"]));
        }
        assert!(read["description"].as_str().unwrap().contains("read-only"));
        assert_eq!(read["annotations"]["readOnlyHint"], json!(true));
        assert_eq!(write["annotations"]["readOnlyHint"], json!(false));
    }

    #[actix_rt::test]
    async fn a_script_reads_writes_and_keeps_files_as_the_agent() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        let drive = shared_drive(&appstate, &grant.agent, true).await;

        let ran = sh(&appstate, &grant, "echo $DRIVE; echo $AGENT; echo $PERSON").await;
        assert_eq!(
            ran.stdout,
            format!("{drive}\n{}\n{}\n", grant.agent, grant.person)
        );

        let ran = sh(
            &appstate,
            &grant,
            "create --class folder name=Plans --full-ids | jq -r '.[\"@id\"]' > /tmp/id; cat /tmp/id",
        )
        .await;
        assert_eq!(ran.exit_code, 0, "{}", ran.output);
        let folder = ran.stdout.trim().to_string();
        assert!(
            folder.contains(':') && !folder.contains(' '),
            "{}",
            ran.output
        );

        // The file is still there in the next call; the variables are not.
        let ran = sh(
            &appstate,
            &grant,
            "id=$(cat /tmp/id); set $id name=Roadmap >/dev/null; cat $id | jq -r .name; ls | jq -r .name",
        )
        .await;
        assert_eq!(ran.exit_code, 0, "{}", ran.output);
        assert_eq!(ran.stdout, "Roadmap\nRoadmap\n");

        // Conditions and sorting go through the query index.
        let ran = sh(
            &appstate,
            &grant,
            "create --class folder name=Archive >/dev/null; query --class folder --where name=Roadmap | jq -r .name; query --class folder --sort name --desc | jq -r .name",
        )
        .await;
        assert_eq!(ran.stdout, "Roadmap\nRoadmap\nArchive\n", "{}", ran.output);

        // The commit is the issued agent's.
        let saved = appstate
            .store
            .get_resource(&folder.as_str().into())
            .await
            .unwrap();
        assert_eq!(saved.get(urls::NAME).unwrap().to_string(), "Roadmap");
        let ran = sh(
            &appstate,
            &grant,
            &format!("log {folder} | jq -r .signer | head -1"),
        )
        .await;
        assert_eq!(ran.stdout.trim(), grant.agent, "{}", ran.output);

        // A second drive that is only readable does not become the default.
        for _ in 0..3 {
            shared_drive(&appstate, &grant.agent, false).await;
        }
        let ran = sh(&appstate, &grant, "echo $DRIVE; echo $DRIVES | wc -w").await;
        assert_eq!(ran.stdout, format!("{drive}\n4\n"), "{}", ran.output);

        // A failing script says how it ended.
        let ran = sh(&appstate, &grant, "cat did:ad:nothing-here; exit 3").await;
        assert_eq!(ran.exit_code, 3);
        assert!(ran.text().ends_with("[exit code: 3]"), "{}", ran.text());
        assert!(!ran.stderr.is_empty());
    }

    #[actix_rt::test]
    async fn a_read_only_connection_cannot_change_anything() {
        let appstate = appstate().await;
        // The agent has write rights on the drive, but the person did not
        // allow this connection to edit.
        let grant = grant(&appstate, false);
        let drive = shared_drive(&appstate, &grant.agent, true).await;

        let ran = sh(&appstate, &grant, "ls >/dev/null && echo readable").await;
        assert_eq!(ran.stdout, "readable\n", "{}", ran.output);
        for script in [
            "set $DRIVE name=Taken".to_string(),
            "create --class folder name=New".to_string(),
            "destroy $DRIVE".to_string(),
            "share $DRIVE --public".to_string(),
        ] {
            let ran = sh(&appstate, &grant, &script).await;
            assert_ne!(ran.exit_code, 0, "{script}");
            assert!(ran.stderr.contains("read-only"), "{script}: {}", ran.stderr);
        }
        let saved = appstate
            .store
            .get_resource(&drive.as_str().into())
            .await
            .unwrap();
        assert_ne!(saved.get(urls::NAME).unwrap().to_string(), "Taken");
    }

    /// A connection edits inside what was shared with it. Who has access is
    /// the person's to change, in the app: neither tool changes it.
    #[actix_rt::test]
    async fn a_connection_cannot_change_who_has_access() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        let drive = shared_drive(&appstate, &grant.agent, true).await;
        let rights = |resource: &atomic_lib::Resource| {
            [urls::READ, urls::WRITE, urls::APPEND]
                .map(|p| resource.get(p).ok().and_then(|v| v.to_subjects(None).ok()))
        };
        let before = rights(
            &appstate
                .store
                .get_resource(&drive.as_str().into())
                .await
                .unwrap(),
        );
        let owner = appstate.store.get_default_agent().unwrap().subject;

        // The shell: `share`, and the same change spelled as a property.
        for script in [
            "share $DRIVE --public".to_string(),
            format!("share $DRIVE --revoke {owner}"),
            "share $DRIVE --write public".to_string(),
        ] {
            let ran = sh(&appstate, &grant, &script).await;
            assert_ne!(ran.exit_code, 0, "{script}");
            assert!(
                ran.stderr.contains("from the app"),
                "{script}: {}",
                ran.stderr
            );
        }

        // The edit tool, with a rights property named in full.
        let writer = crate::mcp::write::Writer::new(&appstate, ORIGIN, &grant).unwrap();
        for property in [urls::READ, urls::WRITE, urls::APPEND] {
            let err = writer
                .edit(&json!({
                    "subject": drive,
                    "property": property,
                    "value": [urls::PUBLIC_AGENT],
                }))
                .await
                .expect_err("a rights property is not editable by a connection");
            assert!(err.contains("from the app"), "{property}: {err}");
        }
        // A new resource cannot bring grants of its own either.
        let err = writer
            .create(&json!({"resources": [{
                "@class": "folder",
                "@parent": drive,
                "name": "Open",
                urls::READ: [urls::PUBLIC_AGENT],
            }]}))
            .await
            .expect_err("a new resource takes its rights from its parent");
        assert!(err.contains("from the app"), "{err}");

        let saved = appstate
            .store
            .get_resource(&drive.as_str().into())
            .await
            .unwrap();
        assert_eq!(rights(&saved), before);

        // Ordinary edits are untouched.
        writer
            .edit(&json!({"subject": drive, "property": "name", "value": "Renamed"}))
            .await
            .expect("an ordinary edit");
        let ran = sh(&appstate, &grant, "create --class folder name=New").await;
        assert_eq!(ran.exit_code, 0, "{}", ran.output);
    }

    #[actix_rt::test]
    async fn rights_are_the_agents() {
        let appstate = appstate().await;
        let reader = grant(&appstate, true);
        let drive = shared_drive(&appstate, &reader.agent, false).await;
        let stranger = grant(&appstate, true);

        // May read, may not write: the commit is refused by the store.
        let ran = sh(&appstate, &reader, "cat $DRIVE | jq -r '.[\"@id\"]'").await;
        assert_eq!(ran.stdout.trim(), drive, "{}", ran.output);
        let ran = sh(&appstate, &reader, "set $DRIVE name=Taken").await;
        assert_ne!(ran.exit_code, 0);
        let ran = sh(&appstate, &reader, "create --class folder name=New").await;
        assert_ne!(ran.exit_code, 0);
        let saved = appstate
            .store
            .get_resource(&drive.as_str().into())
            .await
            .unwrap();
        assert_ne!(saved.get(urls::NAME).unwrap().to_string(), "Taken");

        // Nothing is shared with the stranger: no drive, and the subject
        // itself is not readable either.
        let ran = sh(&appstate, &stranger, "echo \"[$DRIVE]\"").await;
        assert_eq!(ran.stdout, "[]\n");
        for script in [
            format!("cat {drive}"),
            format!("ls {drive}"),
            format!("log {drive}"),
            format!("query --class drive --drive {drive}"),
            format!("search test --drive {drive}"),
        ] {
            let ran = sh(&appstate, &stranger, &script).await;
            assert!(
                !ran.stdout.contains(&drive) && !ran.stdout.contains("\"name\""),
                "{script}: {}",
                ran.stdout
            );
        }
    }

    #[actix_rt::test]
    async fn a_script_cannot_reach_the_server_or_run_forever() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        shared_drive(&appstate, &grant.agent, true).await;

        // The server's environment and files do not exist in the shell.
        std::env::set_var("ATOMIC_SH_PROBE", "leaks");
        let ran = sh(
            &appstate,
            &grant,
            "echo \"[$ATOMIC_SH_PROBE][$HOME][$PATH]\"; env; printenv; jq -n env; cat /etc/passwd; cat ./.temp; ls /; curl http://localhost; bash -c id",
        )
        .await;
        assert!(ran.stdout.starts_with("[][][]\n"), "{}", ran.stdout);
        assert!(!ran.output.contains("leaks"), "{}", ran.output);
        assert!(!ran.output.contains("root:"), "{}", ran.output);
        assert_ne!(ran.exit_code, 0);

        // Loops and output end at their budgets.
        let started = Instant::now();
        let ran = sh(&appstate, &grant, "while true; do :; done").await;
        assert_eq!(ran.exit_code, 124, "{}", ran.output);
        let ran = sh(&appstate, &grant, "jq -n 'repeat(1)'").await;
        assert_ne!(ran.exit_code, 0);
        let ran = sh(&appstate, &grant, "printf '%s\\n' {1..10000}").await;
        assert!(ran.output.len() < 20_000, "{}", ran.output.len());
        assert!(started.elapsed() < Duration::from_secs(30));

        // A script that is too long is refused before it is read.
        let ran = sh(
            &appstate,
            &grant,
            &format!(": {}", "x".repeat(SCRIPT_BYTES)),
        )
        .await;
        assert_eq!(ran.exit_code, 2, "{}", ran.output);

        // Scripts written to crash the process or to outlive their budget.
        let started = Instant::now();
        for script in [
            format!("echo {}", "${a:-".repeat(20_000) + &"}".repeat(20_000)),
            format!("[[ {} a ]]", "! ".repeat(20_000)),
            format!("echo $(({}1))", "-".repeat(20_000)),
            "printf '%100000000000000d' 1".to_string(),
            "printf '%.1000000000f' 1".to_string(),
            "echo {9223372036854775807..-9223372036854775808}".to_string(),
            "echo x | sed 's/x/y/99999999999999999999'".to_string(),
            "date -d '@9223372036854775807 +1 days'".to_string(),
            "[[ a | b ]]".to_string(),
        ] {
            let ran = sh(&appstate, &grant, &script).await;
            assert!(!ran.output.contains("unexpectedly"), "{}", ran.output);
        }
        assert!(started.elapsed() < Duration::from_secs(20));

        // The scratch space is small and per connection.
        let ran = sh(&appstate, &grant, "printf '%0600000d' 1 > /tmp/big").await;
        assert_ne!(ran.exit_code, 0);
        sh(&appstate, &grant, "echo mine > /tmp/note").await;
        let other = super::tests::grant(&appstate, true);
        let ran = sh(&appstate, &other, "cat /tmp/note").await;
        assert_ne!(ran.exit_code, 0);
        assert!(!ran.stdout.contains("mine"));
    }

    #[actix_rt::test]
    async fn one_script_at_a_time_per_connection() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        let other = super::tests::grant(&appstate, true);
        let script = json!({ "script": "echo hi" });

        // While one script of a connection runs, its next one is refused
        // at once, with a reason; another connection is not held up.
        let turn = Turn::take(&grant.agent).expect("the first script gets its turn");
        let started = Instant::now();
        let refused = call(&appstate, ORIGIN, &grant, &script)
            .await
            .err()
            .expect("a second script of the same connection is refused");
        assert!(refused.contains("One script runs at a time"), "{refused}");
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(sh(&appstate, &other, "echo hi").await.stdout, "hi\n");
        drop(turn);
        assert_eq!(sh(&appstate, &grant, "echo hi").await.stdout, "hi\n");

        // Many calls at once: each either runs or is refused as busy, the
        // scratch file is written by one script at a time, and afterwards
        // the connection is free again.
        sh(&appstate, &grant, "echo 0 > /tmp/count").await;
        let calls = (0..8).map(|_| {
            let (appstate, grant) = (appstate.clone(), grant.clone());
            async move {
                let script = json!({
                    "script": "n=$(cat /tmp/count); echo $((n + 1)) > /tmp/count; cat /tmp/count"
                });
                call(&appstate, ORIGIN, &grant, &script).await
            }
        });
        let results = futures::future::join_all(calls).await;
        let ran = results.iter().filter(|result| result.is_ok()).count();
        for result in &results {
            if let Err(why) = result {
                assert!(why.contains("One script runs at a time"), "{why}");
            }
        }
        assert!(ran >= 1);
        let count = sh(&appstate, &grant, "cat /tmp/count").await;
        assert_eq!(count.stdout.trim(), ran.to_string(), "no update was lost");
        assert!(BUSY.lock().unwrap().is_empty() || !BUSY.lock().unwrap().contains(&grant.agent));
    }

    #[actix_rt::test]
    async fn a_script_stops_at_its_deadline() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        // One command that would take minutes: a pattern that reads the
        // rest of the text for every match. The script has ten seconds.
        let started = Instant::now();
        let ran = sh(
            &appstate,
            &grant,
            "x=$(printf '%04000000d' 0); echo $x | grep -oE '.*x|0' | wc -l; jq -n '[range(1e9)] | length'",
        )
        .await;
        let took = started.elapsed();
        assert_eq!(ran.exit_code, 124, "{}", ran.output);
        assert!(ran.output.contains("ran longer than"), "{}", ran.output);
        assert!(
            took < Duration::from_millis(MAX_MILLIS.unsigned_abs()) + Duration::from_secs(3),
            "{took:?}"
        );
    }

    #[actix_rt::test]
    async fn a_script_that_holds_too_much_is_stopped() {
        // The server counts what each thread holds (`bin.rs`, and `lib.rs`
        // for these tests): without that, this limit is not there.
        assert!(atomic_lib::shell::counted());
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        // Three thousand texts of a megabyte, each within jq's limit for
        // one value, kept as sort keys: 3 GiB before this was measured.
        let ran = sh(
            &appstate,
            &grant,
            "jq -n '[range(3000)] | sort_by(\"x\" * 1000000) | length'",
        )
        .await;
        assert_ne!(ran.exit_code, 0, "{}", ran.output);
        assert!(
            ran.output.contains("holds more than 256 MiB"),
            "{}",
            ran.output
        );
        // This is a memory-cap assertion, not a ten-second benchmark of the
        // whole call (which also waits for a slot and prepares the backend).
        // The separate deadline test checks the shell's execution time limit.
        // A refusal must release the connection's turn, not leave it busy.
        let next = sh(&appstate, &grant, "echo still available").await;
        assert_eq!(next.exit_code, 0, "{}", next.output);
        assert_eq!(next.stdout, "still available\n");
    }

    #[actix_rt::test]
    async fn the_tool_is_listed_and_called_like_the_others() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        shared_drive(&appstate, &grant.agent, true).await;

        for write in [false, true] {
            let list = tools::list(write);
            let last = list.as_array().unwrap().last().unwrap();
            assert_eq!(last["name"], json!(NAME));
        }
        let req = actix_web::test::TestRequest::default().to_http_request();
        let error = tools::call(&appstate, ORIGIN, &req, &grant, NAME, &json!({}))
            .await
            .unwrap_err();
        assert!(error.contains("script"), "{error}");
        let result = tools::call(
            &appstate,
            ORIGIN,
            &req,
            &grant,
            NAME,
            &json!({"script": "echo hi; echo oops >&2; false"}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!("hi\noops\n[exit code: 1]"));
    }

    /// The history tasks of the benchmark: a document edited twice through
    /// the typed tool shows both edits, with what each changed.
    #[actix_rt::test]
    async fn log_shows_each_edit_of_a_document() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        let drive = shared_drive(&appstate, &grant.agent, true).await;
        let req = actix_web::test::TestRequest::default().to_http_request();

        let created = tools::call(
            &appstate,
            ORIGIN,
            &req,
            &grant,
            "create_resource",
            &json!({"resources": [{
                "@class": "document",
                "@parent": drive,
                "name": "Notes",
                "_documentText": "First line"
            }]}),
        )
        .await
        .unwrap();
        let subject = created["created"][0]
            .as_str()
            .or_else(|| created["created"][0]["subject"].as_str())
            .unwrap_or_else(|| panic!("no subject in {created}"))
            .to_string();
        for text in ["Second line", "Third line"] {
            tools::call(
                &appstate,
                ORIGIN,
                &req,
                &grant,
                "edit_resource",
                &json!({"subject": subject, "property": "_documentText", "value": text}),
            )
            .await
            .unwrap();
        }

        let ran = sh(
            &appstate,
            &grant,
            &format!("log {subject} | jq -r '.changed.text.to // empty'"),
        )
        .await;
        assert_eq!(ran.exit_code, 0, "{}", ran.output);
        let texts: Vec<&str> = ran.stdout.lines().collect();
        assert_eq!(
            texts,
            ["Third line", "Second line", "First line"],
            "{}",
            ran.output
        );

        let ran = sh(
            &appstate,
            &grant,
            &format!(
                "v=$(log {subject} | jq -r 'select(.changed.text.to == \"Second line\") | .version'); cat --at $v --text {subject}"
            ),
        )
        .await;
        assert_eq!(ran.stdout.trim(), "Second line", "{}", ran.output);
    }

    /// Hosts only the drives named, like a managed node.
    pub(in crate::mcp) fn host_only(appstate: &AppState, drives: &[&str]) {
        let policy = atomic_lib::sync::policy::AllowlistPolicy::new();
        policy.set_drive_policies(drives.iter().map(|d| (d.to_string(), None)));
        appstate.store.set_sync_policy(std::sync::Arc::new(policy));
    }

    async fn tool(
        appstate: &AppState,
        grant: &Grant,
        name: &str,
        args: Value,
    ) -> Result<Value, String> {
        let req = actix_web::test::TestRequest::default().to_http_request();
        tools::call(appstate, ORIGIN, &req, grant, name, &args).await
    }

    /// A drive this server holds a copy of but does not host: said so in the
    /// list, never the default, and refused in the same words everywhere.
    #[actix_rt::test]
    async fn a_drive_that_is_not_hosted_here_is_not_editable() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        let stale = shared_drive(&appstate, &grant.agent, true).await;
        let folder = appstate
            .store
            .create_resource(urls::FOLDER, &stale, "Old", None)
            .await
            .unwrap()
            .to_string();
        let hosted = shared_drive(&appstate, &grant.agent, true).await;
        host_only(&appstate, &[&hosted]);

        let drives = tool(&appstate, &grant, "list_drives", json!({}))
            .await
            .unwrap();
        assert_eq!(drives[0]["subject"], hosted.as_str());
        assert_eq!(drives[0]["canEdit"], true);
        assert!(drives[0].get("note").is_none(), "{drives}");
        assert_eq!(drives[1]["subject"], stale.as_str());
        assert_eq!(drives[1]["canEdit"], false);
        let note = drives[1]["note"].as_str().unwrap();
        for part in ["does not host", "out of date", "Turning on hosting"] {
            assert!(note.contains(part), "{note}");
        }
        assert!(
            drives[1]["lastChange"].as_str().unwrap().contains('T'),
            "{drives}"
        );
        let ran = sh(&appstate, &grant, "echo $DRIVE").await;
        assert_eq!(ran.stdout.trim(), hosted);

        let schema = json!({"title": "Shop", "$defs": {"item": {"type": "object"}}});
        for (name, args) in [
            (
                "edit_resource",
                json!({"subject": folder, "property": "name", "value": "New"}),
            ),
            (
                "create_resource",
                json!({"resources": [{"@class": "folder", "@parent": folder, "name": "New"}]}),
            ),
            ("delete_resource", json!({"subject": folder})),
            ("ensure_ontology", json!({"drive": stale, "schema": schema})),
        ] {
            let error = tool(&appstate, &grant, name, args).await.unwrap_err();
            assert!(
                error.contains("does not host this drive"),
                "{name}: {error}"
            );
            assert!(error.contains(&stale), "{name}: {error}");
        }
        for script in [
            format!("set {folder} name=New"),
            format!("create --class folder --parent {folder} name=New"),
            format!("destroy {folder}"),
        ] {
            let ran = sh(&appstate, &grant, &script).await;
            assert!(
                ran.stderr.contains("does not host this drive"),
                "{script}: {}",
                ran.stderr
            );
        }
        // Reading the copy still works, and the hosted drive is untouched.
        let ran = sh(&appstate, &grant, &format!("cat {folder} | jq -r .name")).await;
        assert_eq!(ran.stdout, "Old\n");
        let ran = sh(&appstate, &grant, "create --class folder name=New").await;
        assert_eq!(ran.exit_code, 0, "{}", ran.output);
    }

    /// A folder that was shared by itself goes by the drive it is in.
    #[actix_rt::test]
    async fn a_shared_folder_goes_by_its_drive() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        let drive = atomic_lib::test_utils::create_test_drive(&appstate.store)
            .await
            .unwrap()
            .to_string();
        let folder = appstate
            .store
            .create_resource(urls::FOLDER, &drive, "Shared", None)
            .await
            .unwrap();
        let mut resource = appstate
            .store
            .get_resource(&folder.as_str().into())
            .await
            .unwrap();
        for property in [urls::READ, urls::WRITE] {
            resource
                .set(
                    property.into(),
                    vec![grant.agent.clone()].into(),
                    &appstate.store,
                )
                .await
                .unwrap();
        }
        resource.save(&appstate.store).await.unwrap();

        for hosted in [true, false] {
            let drives = [drive.as_str()];
            host_only(&appstate, if hosted { &drives } else { &[] });
            let drives = tool(&appstate, &grant, "list_drives", json!({}))
                .await
                .unwrap();
            assert_eq!(drives[0]["name"], "Shared");
            assert_eq!(drives[0]["canEdit"], hosted, "{drives}");
            assert_eq!(drives[0]["note"].is_string(), !hosted, "{drives}");
            let ran = sh(&appstate, &grant, "create --class folder name=In").await;
            assert_eq!(ran.exit_code == 0, hosted, "{}", ran.output);
        }
    }

    /// The typed tools take what `sh` prints and look names up as it does.
    #[actix_rt::test]
    async fn typed_tools_and_sh_agree_on_refs_classes_and_rows() {
        let appstate = appstate().await;
        let mut grant = grant(&appstate, true);
        let person = atomic_lib::agents::Agent::new(Some("Anna")).unwrap();
        grant.person = person.subject.to_string();
        grant.agent = issued_agent(&appstate, &grant.person, "client", &grant.nonce, None)
            .unwrap()
            .subject
            .to_string();
        let mut profile = person.to_resource().unwrap();
        profile
            .set_unsafe(
                urls::NAME.into(),
                atomic_lib::Value::String("Anna de Vries".into()),
            )
            .unwrap();
        appstate
            .store
            .add_resource_opts(&profile, false, true, true)
            .await
            .unwrap();
        let drive = shared_drive(&appstate, &grant.agent, true).await;
        let v = "https://atomicdata.dev/task/v1";
        let ran = sh(
            &appstate,
            &grant,
            &format!(
                "o=$(create --class ontology shortname=work description=x name=Work | jq -r '.[\"@id\"]')
c=$(create --class class --parent $o shortname=task description=x 'recommends=[\"{}\",\"{v}/status\",\"{v}/assignees\"]' | jq -r '.[\"@id\"]')
create --class table --json \"{{\\\"name\\\":\\\"Chores\\\",\\\"classtype\\\":\\\"$c\\\",\\\"{}\\\":{{\\\"{v}/status\\\":[\\\"{v}/todo\\\"]}}}}\" | jq -r '.[\"@id\"]'",
                urls::NAME,
                atomic_lib::verbs::ROW_DEFAULTS
            ),
        )
        .await;
        assert_eq!(ran.exit_code, 0, "{}", ran.output);
        let table = ran.stdout.trim().to_string();
        assert_eq!(table.len(), 17, "a short ref: {}", ran.output);

        // By name, as find_schema shows it, without naming the drive.
        let found = tool(&appstate, &grant, "find_schema", json!({"query": "task"}))
            .await
            .unwrap();
        assert_eq!(found["matches"][0]["drive"], drive.as_str());
        let schema = tool(&appstate, &grant, "get_schema", json!({"subject": "task"}))
            .await
            .unwrap();
        assert_eq!(schema["subject"], found["matches"][0]["class"]);

        // A row: the table's class and defaults, a person by name, the table
        // by its short ref.
        let created = tool(
            &appstate,
            &grant,
            "create_resource",
            json!({"resources": [{"@parent": table, "name": "Sweep", "assignees": "Anna"}]}),
        )
        .await
        .unwrap();
        let row = created["created"][0].as_str().unwrap();
        assert!(row.len() > 80, "{created}");
        let saved = appstate.store.get_resource(&row.into()).await.unwrap();
        assert!(saved.get(urls::PARENT).unwrap().to_string().len() > 80);
        assert_eq!(
            saved.get_subjects(&format!("{v}/status")),
            [format!("{v}/todo")]
        );
        assert_eq!(
            saved.get_subjects(&format!("{v}/assignees")),
            [grant.person.clone()]
        );
        assert!(saved.get(urls::GENESIS).is_ok());
        assert!(saved.get(urls::CREATED_AT).is_ok());
        let ran = sh(
            &appstate,
            &grant,
            "tasks --mine --open | jq -r .name; echo $PERSON",
        )
        .await;
        assert_eq!(
            ran.stdout,
            format!("Sweep\n{}\n", grant.person),
            "{}",
            ran.output
        );

        let error = tool(
            &appstate,
            &grant,
            "edit_resource",
            json!({"subject": row, "property": "assignees", "value": ["Zed"]}),
        )
        .await
        .unwrap_err();
        assert!(
            error.contains("Nobody called 'Zed'") && error.contains("Anna de Vries"),
            "{error}"
        );
        let error = tool(
            &appstate,
            &grant,
            "create_resource",
            json!({"resources": [{"@parent": drive, "name": "x"}]}),
        )
        .await
        .unwrap_err();
        assert!(error.contains("Missing @class"), "{error}");

        // An unknown ref is an error, and never a stored value.
        let error = tool(
            &appstate,
            &grant,
            "edit_resource",
            json!({"subject": row, "property": "parent", "value": "atomic:AAAAAAAAAA"}),
        )
        .await
        .unwrap_err();
        assert!(error.contains("was not found"), "{error}");

        // Another connection cannot tell a ref it may not read from none.
        let stranger = super::tests::grant(&appstate, true);
        let error = tool(
            &appstate,
            &stranger,
            "get_resource",
            json!({"subjects": [table]}),
        )
        .await
        .unwrap_err();
        assert!(error.contains("was not found"), "{error}");
        let error = tool(
            &appstate,
            &stranger,
            "get_schema",
            json!({"subject": schema["subject"]}),
        )
        .await
        .unwrap_err();
        assert!(!error.contains("task"), "{error}");
    }

    /// Two classes with one title used to hide the schema of every class in
    /// their ontology.
    #[actix_rt::test]
    async fn find_schema_shows_classes_that_share_a_name() {
        let appstate = appstate().await;
        let grant = grant(&appstate, true);
        shared_drive(&appstate, &grant.agent, true).await;
        let ran = sh(
            &appstate,
            &grant,
            "o=$(create --class ontology shortname=stock description=x name=Stock | jq -r '.[\"@id\"]')
for d in one two; do create --class class --parent $o shortname=item name=Item description=$d --full-ids | jq -r '.[\"@id\"]'; done > /tmp/ids
set $o \"classes=[\\\"$(head -1 /tmp/ids)\\\",\\\"$(tail -1 /tmp/ids)\\\"]\" >/dev/null",
        )
        .await;
        assert_eq!(ran.exit_code, 0, "{}", ran.output);
        let found = tool(&appstate, &grant, "find_schema", json!({"query": "item"}))
            .await
            .unwrap();
        let mut described: Vec<&str> = found["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["jsonSchema"]["description"].as_str().unwrap_or("none"))
            .collect();
        described.sort();
        assert_eq!(described, ["one", "two"], "{found}");
        let error = tool(&appstate, &grant, "get_schema", json!({"subject": "item"}))
            .await
            .unwrap_err();
        assert!(
            error.contains("2 classes") && error.contains("'Stock'"),
            "{error}"
        );
    }
}
