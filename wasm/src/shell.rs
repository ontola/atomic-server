//! The agent shell for the app's assistant (`planning/agent-shell.md`): one
//! script, run in `atomic_lib`'s shell against this database as the
//! signed-in agent.
//!
//! Reads go through the rights check for that agent and never leave the
//! database. A write is a commit signed with the agent's key and checked
//! here as a server would check it. The tab owns syncing, so the commits a
//! script made are handed back: the tab takes each one into its store and
//! sends it on through its outbox, like an edit made in the app.
//!
//! There is no counting allocator in the browser, so the shell's memory
//! limit does not apply; its per-value limits and the deadline do.

use std::cell::RefCell;

use atomic_lib::{
    agents::Agent,
    errors::AtomicResult,
    shell::{Files, Limits, Shell},
    verbs::{changes_sharing, CommitGate, DbBackend, ShellHost},
    Commit, Db, Storelike,
};
use wasm_bindgen::prelude::*;

use crate::{to_js_err, ClientDb};

/// One script's time, `jq` included: the database's worker answers nothing
/// else while a script runs.
const MAX_MILLIS: i64 = 10_000;
const SCRIPT_BYTES: usize = 64 * 1024;
const SCRATCH_BYTES: usize = 512 * 1024;
const SCRATCH_FILES: usize = 32;

const SHARING_REFUSED: &str = "A script cannot change who has access to data. \
     Open the share settings for the person instead (open_share_settings).";

thread_local! {
    /// The scratch files of the last agent that ran a script, kept between
    /// calls. Another agent starts empty.
    static SCRATCH: RefCell<Option<(String, Files)>> = const { RefCell::new(None) };
}

/// Refuses a commit that changes who has access, and keeps the commits that
/// were applied, as JSON-AD, for the tab.
struct Gate<'a> {
    db: &'a Db,
    origin: String,
    pending: RefCell<Option<String>>,
    applied: RefCell<Vec<String>>,
}

#[atomic_lib::verbs::async_trait(?Send)]
impl CommitGate for Gate<'_> {
    async fn before(&self, commit: &Commit) -> AtomicResult<()> {
        if changes_sharing(self.db, commit).await? {
            return Err(SHARING_REFUSED.into());
        }
        let json = commit
            .clone()
            .into_resource(self.db)
            .await?
            .to_json_ad(Some(&self.origin))?;
        *self.pending.borrow_mut() = Some(json);
        Ok(())
    }

    fn applied(&self) {
        if let Some(json) = self.pending.borrow_mut().take() {
            self.applied.borrow_mut().push(json);
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Ran {
    stdout: String,
    stderr: String,
    /// Both streams in the order they were written, cut to the output limit.
    output: String,
    exit_code: i32,
    truncated: bool,
    /// The commits the script made, in order, as JSON-AD.
    commits: Vec<String>,
}

#[wasm_bindgen]
impl ClientDb {
    /// Runs `script` in the agent shell as `agent` and returns
    /// `{ stdout, stderr, output, exitCode, truncated, commits }` as JSON.
    ///
    /// Without `private_key` the script may only read. `drive` is `$DRIVE`,
    /// where commands work unless told otherwise; `drives` is `$DRIVES`,
    /// separated by spaces.
    #[wasm_bindgen(js_name = "sh")]
    pub async fn sh(
        &self,
        script: &str,
        agent: &str,
        private_key: Option<String>,
        drive: Option<String>,
        drives: Option<String>,
    ) -> Result<String, JsError> {
        let db = self.db();
        let origin = db.get_server_url();
        let gate = Gate {
            db,
            origin: origin.clone(),
            pending: RefCell::new(None),
            applied: RefCell::new(Vec::new()),
        };
        let mut backend = DbBackend::new(db, agent, &origin)
            .as_replica()
            .with_drive(drive.clone())
            .with_commit_gate(&gate);
        if let Some(key) = private_key {
            backend = backend
                .with_signer(Agent::from_private_key_and_subject(&key, agent).map_err(to_js_err)?);
        }

        let files = SCRATCH
            .with(|kept| kept.borrow_mut().take())
            .filter(|(owner, _)| owner == agent)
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
            .with_variable("DRIVE", drive.as_deref().unwrap_or_default())
            .with_variable("DRIVES", drives.as_deref().unwrap_or_default())
            .with_variable("AGENT", agent);
        let result = shell.run(script).await;
        let files = shell.into_files();
        SCRATCH.with(|kept| *kept.borrow_mut() = Some((agent.to_string(), files)));

        let commits = gate.applied.take();
        if !commits.is_empty() {
            db.flush().map_err(to_js_err)?;
        }
        serde_json::to_string(&Ran {
            stdout: result.stdout,
            stderr: result.stderr,
            output: result.output,
            exit_code: result.exit_code,
            truncated: result.truncated,
            commits,
        })
        .map_err(to_js_err)
    }
}
