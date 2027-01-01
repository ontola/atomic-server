//! The agent shell for an app's assistant (`planning/agent-shell.md`): one
//! script, run in `atomic_lib`'s shell against this device's store as its
//! agent.
//!
//! The device holds the agent's key, so a script signs its own commits. A
//! commit a script made is a local write like any other: it is queued in the
//! outbox and handed to the host's [`LocalWritePusher`], and the store's
//! change events tell the open screens.
//!
//! Rights. A device's store lets its own agent read and write everything in
//! it (it holds only what was synced to that agent, and the hub checks every
//! commit it is sent). For a script that is not enough: an edit the hub will
//! refuse would stay on the device as if it were saved. So before a script's
//! commit is applied, the grants in the data must give the agent the right
//! to write (`Gate::before`); reads are the store's, as for the app itself.
//!
//! A script is written by a model, so it may not delete and may not change
//! a grant (`verbs::changes_sharing`): both stay with the person, in the app.
//!
//! The desktop app uses this too ([`run_for_page`]). There the store is a
//! server and the web app its client: nothing is queued or pushed, the page
//! gets the commits back, and only the drives it names are in reach.
//!
//! One script runs at a time, on a thread of its own, so the caller's thread
//! (the UI's) is never held. There is no counting allocator in an app, so the
//! shell's memory limit does not apply; its per-value limits and the deadline
//! do.

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use super::LocalWritePusher;
use crate::{
    agents::ForAgent,
    commit::CommitResponse,
    errors::{AtomicError, AtomicResult},
    hierarchy::check_write,
    runtime::AtomicNode,
    shell::{Files, Limits, Shell},
    verbs::{
        change_of, expand_refs, tool_description, CommitGate, DbBackend, LocalStore, ShellHost,
        WEBSITE_REFUSED, WEB_SHARING_REFUSED,
    },
    Commit, Db, Resource, Storelike,
};

/// One script's time, `jq` included.
const MAX_MILLIS: i64 = 10_000;
/// How long past its time a script is waited for before the caller is told
/// it did not stop. The shell stops within about a second.
const GRACE: Duration = Duration::from_secs(5);
const SCRIPT_BYTES: usize = 64 * 1024;
const SCRATCH_BYTES: usize = 512 * 1024;
const SCRATCH_FILES: usize = 32;

const DESTROY_REFUSED: &str =
    "A script cannot delete. Tell the person, who can delete it in the app.";

const SHARING_REFUSED: &str = "A script cannot change the grants of a resource \
     (read, write, append) or move a drive. \
     Tell the person, who can change it in the app's share settings.";

/// Whether a script runs now.
static BUSY: AtomicBool = AtomicBool::new(false);

/// The scratch files of the last agent that ran a script, kept between
/// calls. Another agent starts empty.
static SCRATCH: Mutex<Option<(String, Files)>> = Mutex::new(None);

/// The turn of the one script that runs; ends when it is dropped.
struct Turn;

impl Turn {
    fn take() -> Result<Self, String> {
        if BUSY.swap(true, Ordering::SeqCst) {
            return Err("A script is still running. One script runs at a time: wait for it to finish, then try again.".into());
        }
        Ok(Turn)
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::SeqCst);
    }
}

/// What a model is told about the tool. `write`: whether scripts may change
/// data.
pub fn description(write: bool) -> String {
    let rights = if write {
        "Changes are made as the person and saved at once; log and revert undo one. A script cannot delete, change the read, write or append grants of a resource, or move a drive: tell the person, who does that in the app. It can move a resource to another folder, which then decides who can read it."
    } else {
        "Scripts here only read: the commands that change data are refused."
    };
    tool_description(
        "the person's data",
        rights,
        "$DRIVES every drive of the person, $AGENT who they are. Scripts see what is saved on this device.",
        false,
    )
}

/// One call of the tool.
pub struct Script {
    pub script: String,
    /// `$DRIVE`: where commands work unless told otherwise.
    pub drive: Option<String>,
    /// `$DRIVES`: every drive the script may name.
    pub drives: Vec<String>,
    /// Whether the script may write. Without it every write is refused.
    pub write: bool,
}

/// What a script printed and how it ended.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ran {
    pub stdout: String,
    pub stderr: String,
    /// Stdout and stderr in the order they were written, cut to the output
    /// limit with a notice.
    pub output: String,
    pub exit_code: i32,
    pub truncated: bool,
    /// The resources the script created or changed.
    pub changed: Vec<String>,
    /// The commits the script made, in order, as JSON-AD. Only for a page
    /// ([`run_for_page`]).
    pub commits: Vec<String>,
    /// What the script asked to delete. Nothing of it is deleted: the page
    /// does that, after asking the person. Only for a page.
    pub deletes: Vec<String>,
}

impl Ran {
    /// The result as a model reads it: the output as a terminal shows it,
    /// and the exit code when the script failed.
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

/// Refuses a delete and a commit that changes a grant, and keeps what
/// applying each commit returned, for the outbox and the pusher. For a page a
/// delete is not refused but handed back: the page asks the person.
struct Gate<'a> {
    db: &'a Db,
    for_page: bool,
    deletes: Mutex<Vec<String>>,
    applied: Arc<Mutex<Vec<CommitResponse>>>,
}

#[async_trait::async_trait(?Send)]
impl CommitGate for Gate<'_> {
    fn deletes_later(&self, subject: &str) -> bool {
        if self.for_page {
            self.deletes
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(subject.to_string());
        }
        self.for_page
    }

    async fn before(&self, commit: &Commit) -> AtomicResult<()> {
        if commit.destroy == Some(true) {
            return Err(DESTROY_REFUSED.into());
        }
        let change = change_of(self.db, commit).await?;
        if change.shares {
            return Err(if self.for_page {
                WEB_SHARING_REFUSED.into()
            } else {
                SHARING_REFUSED.into()
            });
        }
        if change.touches(crate::website::DESIGN) {
            return Err(WEBSITE_REFUSED.into());
        }
        // Checked against a view of the store that has no agent of its own,
        // so the grants in the data decide, not "this is my device".
        let agent = ForAgent::AgentSubject(commit.signer.clone());
        let target = match self.db.get_resource(&commit.subject).await {
            Ok(resource) => resource,
            // A new resource: its parent decides.
            Err(_) => {
                let new = Resource::new(self.db.normalize_subject(&commit.subject).to_string());
                commit.apply_changes(new).await?.resource_new
            }
        };
        check_write(&LocalStore(self.db, agent.clone()), &target, &agent)
            .await
            .map_err(|_| {
                AtomicError::unauthorized(format!(
                    "Agent {} may not write {}. Ask the owner to share it with this agent.",
                    commit.signer, commit.subject
                ))
            })?;
        Ok(())
    }

    fn applied(&self, response: &CommitResponse) {
        self.applied
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(response.clone());
    }
}

/// Runs `call.script` as the node's agent. `Err`: the script did not run, or
/// did not stop in time. Needs a tokio runtime.
pub async fn run(
    node: &AtomicNode,
    pusher: Arc<dyn LocalWritePusher>,
    call: Script,
) -> Result<Ran, String> {
    start(node, pusher, call, false).await
}

/// One call of the tool by the web app in the desktop app's window.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageScript {
    pub script: String,
    /// Who is signed in on the page.
    pub agent: String,
    /// `$DRIVE`.
    pub drive: String,
    /// `$DRIVES`. The script reaches these and `drive`, and nothing else:
    /// the page names the drives it shows from this node.
    pub drives: Vec<String>,
    pub write: bool,
}

/// Runs a script for the page of an app that has this store as its server,
/// as [`run`] does, with these differences:
///
/// - Only for the agent this node acts as. The page and the node are signed
///   in separately, and a script must not write as somebody else.
/// - Only in the drives the page names. The node can hold an older copy of a
///   drive that the page shows from another server.
/// - What it wrote is stored and announced by this server like a commit the
///   page sends, so it is not queued here. The commits are returned.
pub async fn run_for_page(db: &Db, call: PageScript) -> Result<Ran, String> {
    let key = |agent: &str| crate::identifiers::agent_public_key(agent).map(str::to_string);
    let own = db
        .get_default_agent()
        .ok()
        .filter(|own| key(&call.agent).is_some_and(|key| key == own.public_key))
        .ok_or(
            "Scripts cannot run: this computer's node is not signed in as the person using the app. \
             Sign out and in again with the secret to fix that.",
        )?;
    // Frozen: another sign-in while the script runs does not change who it is.
    let node = AtomicNode::from_db(db.with_own_agent(Some(own)));
    let mut drives = call.drives;
    if !drives.contains(&call.drive) {
        drives.insert(0, call.drive.clone());
    }
    let script = Script {
        script: call.script,
        drive: Some(call.drive),
        drives,
        write: call.write,
    };
    start(&node, Arc::new(super::NoPush), script, true).await
}

async fn start(
    node: &AtomicNode,
    pusher: Arc<dyn LocalWritePusher>,
    call: Script,
    for_page: bool,
) -> Result<Ran, String> {
    let turn = Turn::take()?;
    let applied = Arc::new(Mutex::new(Vec::new()));
    let handle = tokio::runtime::Handle::current();
    let script_node = node.clone();
    let script_applied = applied.clone();
    let script = tokio::task::spawn_blocking(move || {
        // On a stack sized for the shell's depth limit, and off the runtime's
        // async threads: the shell's futures are not `Send`.
        crate::shell::on_stack(|| {
            handle.block_on(run_script(&script_node, script_applied, &call, for_page))
        })
    });
    // What the script wrote was queued with each commit. It is sent on
    // whether the script ended well, failed or outlived its caller.
    let db = node.db().clone();
    let finished = tokio::spawn(async move {
        let _turn = turn;
        let ran = script.await;
        let responses = std::mem::take(&mut *applied.lock().unwrap_or_else(|e| e.into_inner()));
        let mut changed: Vec<String> = Vec::new();
        let mut commits: Vec<String> = Vec::new();
        for response in &responses {
            pusher.push(response).await;
            if for_page {
                commits.push(commit_json(&db, &response.commit).await?);
            }
            let subject = response.commit.subject.to_string();
            if !changed.contains(&subject) {
                changed.push(subject);
            }
        }
        if !commits.is_empty() {
            db.flush().map_err(|e| e.to_string())?;
        }
        let mut ran = ran.map_err(|_| "The script stopped unexpectedly.".to_string())???;
        ran.changed = changed;
        ran.commits = commits;
        Ok::<Ran, String>(ran)
    });
    let most = Duration::from_millis(MAX_MILLIS.unsigned_abs()).saturating_add(GRACE);
    match tokio::time::timeout(most, finished).await {
        Ok(joined) => joined.map_err(|_| "The script stopped unexpectedly.".to_string())?,
        Err(_) => Err("The script did not stop in time and was left behind. Try again in a moment, with a smaller script.".into()),
    }
}

async fn commit_json(db: &Db, commit: &Commit) -> Result<String, String> {
    let resource = commit.into_resource(db).await.map_err(|e| e.to_string())?;
    resource
        .to_json_ad(Some(&db.get_server_url()))
        .map_err(|e| e.to_string())
}

async fn run_script(
    node: &AtomicNode,
    applied: Arc<Mutex<Vec<CommitResponse>>>,
    call: &Script,
    for_page: bool,
) -> Result<Ran, String> {
    let db = node.db();
    let signer = node
        .agent()
        .ok_or("There is no agent on this device to run a script as.")?;
    let agent = signer.subject.to_string();
    let origin = db
        .get_base_domain()
        .unwrap_or_else(|| "http://localhost".to_string());
    let gate = Gate {
        db,
        for_page,
        deletes: Mutex::default(),
        applied,
    };
    // A script's commit lands together with its outbox entry, so an applied
    // write cannot stay on the device unqueued.
    let local = if for_page {
        db.clone()
    } else {
        db.for_local_write(signer.clone())
    };
    // A device holds copies of drives that servers host, as a browser does.
    let mut backend = DbBackend::new(&local, &agent, &origin)
        .as_replica()
        .with_drive(call.drive.clone())
        .with_drives(call.drives.clone())
        .with_commit_gate(&gate);
    if for_page {
        backend = backend.with_only_drives(&call.drives);
    }
    if call.write {
        backend = backend.with_signer(signer);
    }

    let files = SCRATCH
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
        .filter(|(owner, _)| *owner == agent)
        .map(|(_, files)| files)
        .unwrap_or_else(|| Files::new(SCRATCH_BYTES, SCRATCH_FILES));
    let limits = Limits {
        max_script_bytes: SCRIPT_BYTES,
        max_millis: MAX_MILLIS,
        max_files_bytes: SCRATCH_BYTES,
        max_files: SCRATCH_FILES,
        ..Limits::default()
    };
    let mut shell = Shell::new(ShellHost { backend }, limits)
        .with_files(files)
        .with_variable("DRIVE", call.drive.as_deref().unwrap_or_default())
        .with_variable("DRIVES", &call.drives.join(" "))
        .with_variable("AGENT", &agent);
    let result = shell.run(&expand_refs(db, &call.script)).await;
    let files = shell.into_files();
    *SCRATCH.lock().unwrap_or_else(|e| e.into_inner()) = Some((agent, files));

    Ok(Ran {
        stdout: result.stdout,
        stderr: result.stderr,
        output: result.output,
        exit_code: result.exit_code,
        truncated: result.truncated,
        changed: Vec::new(),
        commits: Vec::new(),
        deletes: gate.deletes.into_inner().unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::DbEvent, host::test_support::Device, urls, Subject, Value};

    /// Counts what it is asked to send on.
    #[derive(Default)]
    struct Pushed(Mutex<Vec<String>>);

    #[async_trait::async_trait]
    impl LocalWritePusher for Pushed {
        async fn push(&self, response: &CommitResponse) {
            self.0
                .lock()
                .unwrap()
                .push(response.commit.subject.to_string());
        }
    }

    /// The tests share the one turn of a process, so they run one at a time.
    static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    async fn sh(device: &Device, pusher: &Arc<Pushed>, script: &str, write: bool) -> Ran {
        run(
            &device.node,
            pusher.clone(),
            Script {
                script: script.to_string(),
                drive: Some(device.drive.clone()),
                drives: vec![device.drive.clone()],
                write,
            },
        )
        .await
        .unwrap()
    }

    /// A resource of someone else, as a sync delivers it: no parent, and
    /// rights only for `owner`.
    async fn foreign(device: &Device, subject: &str, owner: &str) {
        let mut authored = crate::Resource::new(subject.to_string());
        for property in [urls::READ, urls::WRITE] {
            authored
                .set_unsafe(property.into(), Value::ResourceArray(vec![owner.into()]))
                .unwrap();
        }
        authored
            .set_unsafe(urls::NAME.into(), Value::String("Not mine".into()))
            .unwrap();
        let state = authored.build_state_doc().unwrap().export_snapshot();
        crate::sync::ws_apply::apply_state_update(&device.store, subject, &state)
            .await
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_script_writes_as_the_agent_and_the_write_is_shown_queued_and_pushed() {
        let _turn = ONE_AT_A_TIME.lock().await;
        let device = Device::new().await;
        let pusher = Arc::new(Pushed::default());
        let mut events = device.store.subscribe_events();

        let ran = sh(
            &device,
            &pusher,
            "id=$(create --class folder name=Fennec | jq -r '.\"@id\"')\n\
             set $id name=Fennecs >/dev/null\n\
             cat $id | jq -r .name\n\
             echo $AGENT",
            true,
        )
        .await;
        assert_eq!(ran.exit_code, 0, "{}", ran.output);
        let agent = device.node.agent().unwrap().subject.to_string();
        assert_eq!(ran.output, format!("Fennecs\n{agent}\n"));
        let [created] = ran.changed.as_slice() else {
            panic!("one resource changed: {:?}", ran.changed)
        };

        // In the store, under the drive, signed by the device's agent.
        let subject = Subject::from(created.as_str());
        let resource = device.store.get_resource(&subject).await.unwrap();
        assert_eq!(resource.get(urls::NAME).unwrap().to_string(), "Fennecs");
        // Stamped as a new resource is everywhere (a table lists its rows by it).
        assert!(resource.get(urls::CREATED_AT).is_ok());
        assert_eq!(
            resource.get(urls::PARENT).unwrap().to_string(),
            device.drive
        );
        // The open screens hear of it: the store's own change event.
        let mut heard = false;
        while let Ok(event) = events.try_recv() {
            if let DbEvent::Changed {
                subject: changed, ..
            } = event
            {
                heard |= changed.pure_id() == subject.pure_id();
            }
        }
        assert!(heard, "a change event for the new resource");
        // And it leaves the device on the normal path: queued, then pushed
        // (the genesis and the edit).
        assert!(device.node.outbox().has_pending(&subject.pure_id()));
        assert_eq!(pusher.0.lock().unwrap().len(), 2);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_script_writes_only_where_the_agent_has_the_right() {
        let _turn = ONE_AT_A_TIME.lock().await;
        let device = Device::new().await;
        let pusher = Arc::new(Pushed::default());
        let other = crate::agents::Agent::new(Some("Other")).unwrap();
        let theirs = "did:ad:someoneelses";
        foreign(&device, theirs, &other.subject.to_string()).await;

        let write = sh(&device, &pusher, &format!("set {theirs} name=Mine"), true).await;
        assert_ne!(write.exit_code, 0, "{}", write.output);
        assert!(write.output.contains("may not write"), "{}", write.output);
        // Nor a new resource inside it.
        let inside = sh(
            &device,
            &pusher,
            &format!("create --class folder --parent {theirs} name=Squat"),
            true,
        )
        .await;
        assert!(inside.output.contains("may not write"), "{}", inside.output);
        assert!(inside.changed.is_empty());
        let kept = device.store.get_resource(&theirs.into()).await.unwrap();
        assert_eq!(kept.get(urls::NAME).unwrap().to_string(), "Not mine");
        assert!(pusher.0.lock().unwrap().is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_script_cannot_delete_share_or_write_when_it_may_only_read() {
        let _turn = ONE_AT_A_TIME.lock().await;
        let device = Device::new().await;
        let pusher = Arc::new(Pushed::default());
        let made = sh(&device, &pusher, "create --class folder name=Kept", true).await;
        let subject = made.changed[0].clone();
        let other = crate::agents::Agent::new(Some("Other")).unwrap().subject;

        let deleted = sh(&device, &pusher, &format!("destroy {subject}"), true).await;
        assert!(
            deleted.output.contains("cannot delete"),
            "{}",
            deleted.output
        );
        let shared = sh(
            &device,
            &pusher,
            &format!("share {subject} --read {other}"),
            true,
        )
        .await;
        assert!(
            shared.output.contains("cannot change the grants"),
            "{}",
            shared.output
        );
        let pages = format!("set {subject} '{}={{}}'", crate::website::DESIGN);
        let pages = sh(&device, &pusher, &pages, true).await;
        assert!(pages.output.contains("update_website"), "{}", pages.output);
        let read_only = sh(&device, &pusher, &format!("set {subject} name=No"), false).await;
        assert_ne!(read_only.exit_code, 0, "{}", read_only.output);

        let kept = device
            .store
            .get_resource(&subject.as_str().into())
            .await
            .unwrap();
        assert_eq!(kept.get(urls::NAME).unwrap().to_string(), "Kept");
        assert!(kept.get(urls::READ).is_err());
        // Only the create was pushed.
        assert_eq!(pusher.0.lock().unwrap().len(), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_limits_hold_and_one_script_runs_at_a_time() {
        let _turn = ONE_AT_A_TIME.lock().await;
        let device = Device::new().await;
        let pusher = Arc::new(Pushed::default());

        let long = format!("echo {}", "a".repeat(SCRIPT_BYTES));
        let refused = sh(&device, &pusher, &long, false).await;
        assert_ne!(refused.exit_code, 0);
        assert!(refused.output.len() < 1_000, "{}", refused.output);

        let much = sh(
            &device,
            &pusher,
            "for i in $(echo {1..3000}); do echo line-$i-0123456789; done",
            false,
        )
        .await;
        assert!(much.truncated);
        assert!(much.output.len() < 20_000);

        // A second script while one runs is told so at once.
        let turn = Turn::take().unwrap();
        let second = run(
            &device.node,
            pusher.clone(),
            Script {
                script: "echo hi".into(),
                drive: None,
                drives: Vec::new(),
                write: false,
            },
        )
        .await;
        assert!(second.unwrap_err().contains("still running"));
        drop(turn);
        assert_eq!(sh(&device, &pusher, "echo hi", false).await.output, "hi\n");
    }

    fn page_script(device: &Device, script: &str) -> PageScript {
        PageScript {
            script: script.to_string(),
            agent: device.node.agent().unwrap().subject.to_string(),
            drive: device.drive.clone(),
            drives: Vec::new(),
            write: true,
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_script_for_the_page_returns_its_commits_and_queues_nothing() {
        let _turn = ONE_AT_A_TIME.lock().await;
        let mut device = Device::new().await;
        let announced = Arc::new(Mutex::new(Vec::new()));
        let heard = announced.clone();
        // How a server tells its clients.
        device.store.set_handle_commit(Box::new(move |response| {
            heard
                .lock()
                .unwrap()
                .push(response.commit.signature.clone().unwrap());
        }));

        let ran = run_for_page(
            &device.store,
            page_script(
                &device,
                "id=$(create --class folder name=Fennec | jq -r '.\"@id\"')\n\
                 set $id name=Fennecs >/dev/null\n\
                 cat $id | jq -r .name; echo oops >&2",
            ),
        )
        .await
        .unwrap();
        assert_eq!(
            (ran.exit_code, ran.stdout.as_str(), ran.stderr.as_str()),
            (0, "Fennecs\n", "oops\n"),
        );

        // The signed commits, in order: another store takes them as they are.
        let elsewhere = Db::init_redb(None).await.unwrap();
        let commits: Vec<serde_json::Value> = ran
            .commits
            .iter()
            .map(|json| serde_json::from_str(json).unwrap())
            .collect();
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0][urls::IS_GENESIS], true);
        let agent = device.node.agent().unwrap().subject.to_string();
        for (commit, json) in commits.iter().zip(&ran.commits) {
            assert_eq!(commit[urls::SIGNER], agent);
            assert_eq!(commit[urls::SUBJECT], ran.changed[0]);
            let commit = Commit::from_json_ad(json).unwrap();
            elsewhere
                .apply_commit(commit, &crate::host::own_commit_opts())
                .await
                .unwrap();
        }
        let subject = Subject::from(ran.changed[0].as_str());
        for store in [&device.store, &elsewhere] {
            let made = store.get_resource(&subject).await.unwrap();
            assert_eq!(made.get(urls::NAME).unwrap().to_string(), "Fennecs");
        }
        // This node is the server: told to its clients once, queued nowhere.
        assert_eq!(announced.lock().unwrap().len(), 2);
        assert!(!device.node.outbox().has_pending(&subject.pure_id()));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_script_for_the_page_runs_only_as_the_agent_of_the_node() {
        let _turn = ONE_AT_A_TIME.lock().await;
        let device = Device::new().await;
        let own = device.node.agent().unwrap();
        for stranger in [
            crate::agents::Agent::new(None).unwrap().subject.to_string(),
            "https://example.com/agent".into(),
            String::new(),
        ] {
            let mut call = page_script(&device, "create --class folder name=No");
            call.agent = stranger;
            let refused = run_for_page(&device.store, call).await.unwrap_err();
            assert!(refused.contains("not signed in as"), "{refused}");
        }
        // Both spellings of the same agent.
        for prefix in ["atomic:agent:", "did:ad:agent:"] {
            let mut call = page_script(&device, "echo hi");
            call.agent = format!("{prefix}{}", own.public_key);
            let ran = run_for_page(&device.store, call).await.unwrap();
            assert_eq!(ran.output, "hi\n");
        }
        let call = page_script(&device, "ls");
        device.store.clear_default_agent();
        assert!(run_for_page(&device.store, call).await.is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_script_for_the_page_keeps_the_refusals() {
        let _turn = ONE_AT_A_TIME.lock().await;
        let device = Device::new().await;
        let sh = |script: String, write: bool| {
            let mut call = page_script(&device, &script);
            call.write = write;
            async { run_for_page(&device.store, call).await.unwrap() }
        };
        let made = sh("create --class folder name=Kept".into(), true).await;
        let subject = made.changed[0].clone();
        let other = crate::agents::Agent::new(None).unwrap().subject;

        for (script, write, said) in [
            (
                format!("share {subject} --read {other}"),
                true,
                "open_share_settings",
            ),
            (
                format!("set {} parent={subject}", device.drive),
                true,
                "move a drive",
            ),
            (format!("set {subject} name=No"), false, "read-only"),
            ("create --class folder name=No".into(), false, "read-only"),
        ] {
            let ran = sh(script.clone(), write).await;
            assert_ne!(ran.exit_code, 0, "{script}");
            assert!(ran.stderr.contains(said), "{script}: {}", ran.stderr);
            assert!(ran.commits.is_empty(), "{script}");
        }
        let deleted = sh(format!("destroy {subject}"), false).await;
        assert!(deleted.stderr.contains("read-only"), "{}", deleted.stderr);
        assert!(deleted.deletes.is_empty());

        // Handed back for the page to ask about, in one go; nothing is gone.
        let other = sh("create --class folder name=Other".into(), true).await;
        let other = other.changed[0].clone();
        let deleted = sh(
            format!("for s in {subject} {other}; do destroy \"$s\"; done; ls | wc -l"),
            true,
        )
        .await;
        assert_eq!(deleted.exit_code, 0, "{}", deleted.stderr);
        assert_eq!(deleted.deletes, [subject, other]);
        assert!(deleted.commits.is_empty());
        assert!(deleted.stdout.contains("\"toDelete\":true"));

        let names = sh("ls | jq -r .name".into(), false).await;
        assert!(names.stdout.contains("Kept"), "{}", names.stdout);
        assert!(!names.stdout.contains("No\n"), "{}", names.stdout);
    }

    /// The node holds a copy of a drive that the page shows from elsewhere.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_script_for_the_page_stays_in_the_drives_it_names() {
        let _turn = ONE_AT_A_TIME.lock().await;
        let device = Device::new().await;
        let hosted = device.store.create_drive("Hosted").await.unwrap();
        let old = device
            .store
            .create_resource(urls::FOLDER, &hosted, "Old copy", None)
            .await
            .unwrap();
        let mine = device
            .store
            .create_resource(urls::FOLDER, &device.drive, "Mine", None)
            .await
            .unwrap();
        let sh = |script: String, drives: Vec<String>| {
            let mut call = page_script(&device, &script);
            call.drives = drives;
            async { run_for_page(&device.store, call).await.unwrap() }
        };

        for script in [
            format!("cat {old}"),
            format!("cat {hosted}"),
            format!("log {old}"),
            format!("ls {hosted}"),
            format!("query --class folder --drive {hosted}"),
            format!("query --class folder --parent {old}"),
            format!("search copy --parent {hosted}"),
            format!("tasks --drive {hosted}"),
            format!("set {old} name=Changed"),
            format!("create --class folder --parent {old} name=New"),
            format!("create --class folder --parent {hosted} name=New"),
            format!("set {mine} parent={old}"),
        ] {
            let ran = sh(script.clone(), Vec::new()).await;
            assert_ne!(ran.exit_code, 0, "{script}: {}", ran.output);
            assert!(
                ran.stderr.contains("not in a drive that scripts can use"),
                "{script}: {}",
                ran.output
            );
            assert_eq!(ran.stdout, "", "{script}");
            assert!(ran.commits.is_empty(), "{script}");
        }

        // What has no drive of its own to be behind on.
        for script in [
            format!("cat {}", urls::FOLDER),
            "cat $AGENT".to_string(),
            format!("cat {mine}"),
        ] {
            let ran = sh(script.clone(), Vec::new()).await;
            assert_eq!(ran.exit_code, 0, "{script}: {}", ran.output);
        }

        // Named by the page, so shown from this node.
        let ran = sh(format!("cat {old} | jq -r .name"), vec![hosted.clone()]).await;
        assert_eq!(ran.output, "Old copy\n");
    }

    #[test]
    fn the_description_names_no_command_a_script_is_refused() {
        let text = description(true);
        assert!(text.contains("create --class"));
        for refused in ["destroy SUBJECT", "share SUBJECT", "call INTERFACE"] {
            assert!(!text.contains(refused), "{refused}");
        }
    }
}
