//! The agent shell for the app's assistant (`planning/agent-shell.md`): one
//! script, run in `atomic_lib`'s shell against this database as the
//! signed-in agent.
//!
//! Reads go through the rights check for that agent and never leave the
//! database. A write is a commit signed with the agent's key and checked
//! here as a server would check it. What a script wrote is saved in this
//! database when the call returns. The tab owns syncing, so the commits are
//! handed back: its store shows them and its outbox sends them on.
//!
//! There is no counting allocator in the browser, so the shell's memory
//! limit does not apply; its per-value limits and the deadline do.

use std::cell::RefCell;

use atomic_lib::{
    agents::{Agent, HeldKey, KeyHolder},
    errors::AtomicResult,
    shell::{Files, Limits, Shell},
    verbs::{
        change_of, expand_refs, CommitGate, DbBackend, ShellHost, WEBSITE_REFUSED,
        WEB_SHARING_REFUSED,
    },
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

thread_local! {
    /// The scratch files of the last agent that ran a script, kept between
    /// calls. Another agent starts empty.
    static SCRATCH: RefCell<Option<(String, Files)>> = const { RefCell::new(None) };
}

/// The tab's signing function as the holder of the agent's key.
fn key_holder(sign: js_sys::Function) -> KeyHolder {
    std::rc::Rc::new(move |message: Vec<u8>| {
        let sign = sign.clone();
        Box::pin(async move {
            let failed = |e: JsValue| format!("Signing failed: {e:?}");
            let message = js_sys::Uint8Array::from(message.as_slice());
            let promise = sign.call1(&JsValue::NULL, &message).map_err(failed)?;
            let signature =
                wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&promise))
                    .await
                    .map_err(failed)?;
            Ok(js_sys::Uint8Array::new(&signature).to_vec())
        })
    })
}

/// Refuses a commit that changes a grant (that stays with the person, in the
/// app), and keeps for the tab what the script wants deleted and the commits
/// that were applied, as JSON-AD. The tab asks the person before it deletes.
struct Gate<'a> {
    db: &'a Db,
    origin: String,
    pending: RefCell<Option<String>>,
    applied: RefCell<Vec<String>>,
    deletes: RefCell<Vec<String>>,
}

#[atomic_lib::verbs::async_trait(?Send)]
impl CommitGate for Gate<'_> {
    fn deletes_later(&self, subject: &str) -> bool {
        self.deletes.borrow_mut().push(subject.to_string());
        true
    }

    async fn before(&self, commit: &Commit) -> AtomicResult<()> {
        let change = change_of(self.db, commit).await?;
        if change.shares {
            return Err(WEB_SHARING_REFUSED.into());
        }
        if change.touches(atomic_lib::website::DESIGN) {
            return Err(WEBSITE_REFUSED.into());
        }
        let json = commit
            .clone()
            .into_resource(self.db)
            .await?
            .to_json_ad(Some(&self.origin))?;
        *self.pending.borrow_mut() = Some(json);
        Ok(())
    }

    fn applied(&self, _response: &atomic_lib::commit::CommitResponse) {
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
    /// What the script asked to delete. Nothing of it is deleted yet.
    deletes: Vec<String>,
}

#[wasm_bindgen]
impl ClientDb {
    /// Runs `script` in the agent shell as `agent` and returns
    /// `{ stdout, stderr, output, exitCode, truncated, commits, deletes }` as JSON.
    ///
    /// `sign` is how the script signs what it writes: a function from the
    /// message (`Uint8Array`) to a promise of the agent's raw Ed25519
    /// signature, so the key itself stays where it is (a non-extractable
    /// WebCrypto key). Without it the script may only read. `drive` is
    /// `$DRIVE`, where commands work unless told otherwise; `drives` is
    /// `$DRIVES`, separated by spaces.
    #[wasm_bindgen(js_name = "sh")]
    pub async fn sh(
        &self,
        script: &str,
        agent: &str,
        sign: Option<js_sys::Function>,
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
            deletes: RefCell::new(Vec::new()),
        };
        let mut backend = DbBackend::new(db, agent, &origin)
            .as_replica()
            .with_drive(drive.clone())
            .with_drives(
                drives
                    .iter()
                    .flat_map(|drives| drives.split_whitespace())
                    .map(str::to_string)
                    .collect(),
            )
            .with_commit_gate(&gate);
        let mut _held = None;
        if let Some(sign) = sign {
            let public_key = atomic_lib::identifiers::agent_public_key(agent)
                .ok_or_else(|| JsError::new("The agent is not a did:ad:agent"))?;
            let mut signer = Agent::new_from_public_key(public_key).map_err(to_js_err)?;
            // Spelled as the tab spells it, so the commits name the same signer.
            signer.subject = atomic_lib::Subject::from_raw(agent, None);
            _held = Some(HeldKey::install(public_key, key_holder(sign)));
            backend = backend.with_signer(signer);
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
        let result = shell.run(&expand_refs(db, script)).await;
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
            deletes: gate.deletes.take(),
        })
        .map_err(to_js_err)
    }
}
