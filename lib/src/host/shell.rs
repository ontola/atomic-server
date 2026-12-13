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
        changes_sharing, expand_refs, tool_description, CommitGate, DbBackend, LocalStore,
        ShellHost,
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
    /// Stdout and stderr in the order they were written, cut to the output
    /// limit with a notice.
    pub output: String,
    pub exit_code: i32,
    pub truncated: bool,
    /// The resources the script created or changed.
    pub changed: Vec<String>,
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
/// applying each commit returned, for the outbox and the pusher.
struct Gate<'a> {
    db: &'a Db,
    applied: Arc<Mutex<Vec<CommitResponse>>>,
}

#[async_trait::async_trait(?Send)]
impl CommitGate for Gate<'_> {
    async fn before(&self, commit: &Commit) -> AtomicResult<()> {
        if commit.destroy == Some(true) {
            return Err(DESTROY_REFUSED.into());
        }
        if changes_sharing(self.db, commit).await? {
            return Err(SHARING_REFUSED.into());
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
    let turn = Turn::take()?;
    let applied = Arc::new(Mutex::new(Vec::new()));
    let handle = tokio::runtime::Handle::current();
    let script_node = node.clone();
    let script_applied = applied.clone();
    let script = tokio::task::spawn_blocking(move || {
        // On a stack sized for the shell's depth limit, and off the runtime's
        // async threads: the shell's futures are not `Send`.
        crate::shell::on_stack(|| handle.block_on(run_script(&script_node, script_applied, &call)))
    });
    // What the script wrote is queued and sent on whether it ended well,
    // failed or outlived its caller: a commit that is applied but not queued
    // would never leave the device.
    let node = node.clone();
    let finished = tokio::spawn(async move {
        let _turn = turn;
        let ran = script.await;
        let responses = std::mem::take(&mut *applied.lock().unwrap_or_else(|e| e.into_inner()));
        let mut changed: Vec<String> = Vec::new();
        for response in &responses {
            if let Err(e) = node.outbox().mark_dirty(response).await {
                tracing::warn!("[shell] could not queue a script's commit: {e}");
            }
            pusher.push(response).await;
            let subject = response.commit.subject.to_string();
            if !changed.contains(&subject) {
                changed.push(subject);
            }
        }
        let mut ran = ran.map_err(|_| "The script stopped unexpectedly.".to_string())???;
        ran.changed = changed;
        Ok::<Ran, String>(ran)
    });
    let most = Duration::from_millis(MAX_MILLIS.unsigned_abs()).saturating_add(GRACE);
    match tokio::time::timeout(most, finished).await {
        Ok(joined) => joined.map_err(|_| "The script stopped unexpectedly.".to_string())?,
        Err(_) => Err("The script did not stop in time and was left behind. Try again in a moment, with a smaller script.".into()),
    }
}

async fn run_script(
    node: &AtomicNode,
    applied: Arc<Mutex<Vec<CommitResponse>>>,
    call: &Script,
) -> Result<Ran, String> {
    let db = node.db();
    let signer = node
        .agent()
        .ok_or("There is no agent on this device to run a script as.")?;
    let agent = signer.subject.to_string();
    let origin = db
        .get_base_domain()
        .unwrap_or_else(|| "http://localhost".to_string());
    let gate = Gate { db, applied };
    // A device holds copies of drives that servers host, as a browser does.
    let mut backend = DbBackend::new(db, &agent, &origin)
        .as_replica()
        .with_drive(call.drive.clone())
        .with_commit_gate(&gate);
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
        output: result.output,
        exit_code: result.exit_code,
        truncated: result.truncated,
        changed: Vec::new(),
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

    #[test]
    fn the_description_names_no_command_a_script_is_refused() {
        let text = description(true);
        assert!(text.contains("create --class"));
        for refused in ["destroy SUBJECT", "share SUBJECT", "call INTERFACE"] {
            assert!(!text.contains(refused), "{refused}");
        }
    }
}
