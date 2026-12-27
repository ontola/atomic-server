//! The agent shell through the wasm boundary: what the app's assistant calls.
//!
//! `atomic_lib` tests the shell and the verbs natively. Here: that a script
//! runs in a wasm build at all (jq on the caller's stack, the lower nesting
//! limit), that it reads and writes this database as the agent it was given,
//! and that the commits it made come back for the tab to sync.
//!
//! Run with `wasm-pack test --node --test shell`.

#![cfg(target_arch = "wasm32")]

use atomic_lib::{agents::Agent, urls, Db, Resource, Storelike, Value};
use atomic_wasm::ClientDb;
use serde_json::Value as Json;
use wasm_bindgen::{prelude::Closure, JsCast};
use wasm_bindgen_test::*;

wasm_bindgen_test_configure!(run_in_node_experimental);

struct World {
    db: ClientDb,
    owner: Agent,
    drive: String,
}

/// A database holding one drive that `owner` made.
async fn world() -> World {
    let db = ClientDb::new_in_memory(None).await.expect("in-memory db");
    db.populate().await.expect("populate");
    let owner = Agent::new(Some("owner")).unwrap();

    // Signed against a second store, applied through the binding.
    let signing = Db::init_redb(None).await.unwrap();
    signing.populate().await.unwrap();
    let mut drive = Resource::new_instance(urls::DRIVE, &signing).await.unwrap();
    drive
        .set(urls::NAME.into(), Value::String("Work".into()), &signing)
        .await
        .unwrap();
    let commit = drive.sign_genesis_pending(&owner, &signing).await.unwrap();
    let subject = commit.subject.to_string();
    let json = commit
        .into_resource(&signing)
        .await
        .unwrap()
        .to_json_ad(None)
        .unwrap();
    db.apply_peer_commit(&json).await.expect("the drive");

    World {
        db,
        owner,
        drive: subject,
    }
}

/// The tab's side of signing: a function that holds the key.
fn signer(agent: &Agent) -> js_sys::Function {
    let key = agent.private_key.clone().unwrap();
    Closure::<dyn Fn(js_sys::Uint8Array) -> js_sys::Promise<js_sys::Uint8Array>>::new(
        move |message: js_sys::Uint8Array| {
            let signature = atomic_lib::agents::sign_message(&message.to_vec(), &key).unwrap();
            let bytes = atomic_lib::agents::decode_base64(&signature).unwrap();
            js_sys::Promise::resolve(&js_sys::Uint8Array::from(bytes.as_slice()))
        },
    )
    .into_js_value()
    .unchecked_into()
}

async fn sh_signed(
    world: &World,
    agent: &Agent,
    sign: Option<js_sys::Function>,
    script: &str,
) -> Json {
    let ran = world
        .db
        .sh(
            script,
            agent.subject.as_str(),
            sign,
            Some(world.drive.clone()),
            Some(world.drive.clone()),
        )
        .await
        .expect("the call itself");
    serde_json::from_str(&ran).unwrap()
}

async fn sh(world: &World, agent: &Agent, write: bool, script: &str) -> Json {
    sh_signed(world, agent, write.then(|| signer(agent)), script).await
}

fn commits(ran: &Json) -> Vec<Json> {
    ran["commits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| serde_json::from_str(c.as_str().unwrap()).unwrap())
        .collect()
}

#[wasm_bindgen_test]
async fn a_jq_pipeline_runs() {
    let w = world().await;
    let ran = sh(
        &w,
        &w.owner,
        false,
        r#"echo '{"a":[3,1,2]}' | jq -c '.a | sort | map(. * 2)' | tr -d '[]'; echo "$AGENT" | wc -l"#,
    )
    .await;
    assert_eq!(ran["exitCode"], 0, "{ran}");
    assert_eq!(ran["stdout"], "2,4,6\n1\n");
    assert_eq!(ran["commits"].as_array().unwrap().len(), 0);
}

#[wasm_bindgen_test]
async fn nesting_past_the_wasm_limit_is_an_error_not_a_crash() {
    let w = world().await;
    let deep = format!("echo {}x{}", "$(echo ".repeat(41), ")".repeat(41));
    let ran = sh(&w, &w.owner, false, &deep).await;
    assert_ne!(ran["exitCode"], 0, "{ran}");
    assert!(
        ran["stderr"]
            .as_str()
            .unwrap()
            .contains("nested too deeply: more than 40 levels"),
        "{ran}"
    );

    let fine = format!("echo {}x{}", "$(echo ".repeat(20), ")".repeat(20));
    let ran = sh(&w, &w.owner, false, &fine).await;
    assert_eq!(ran["stdout"], "x\n", "{ran}");
}

#[wasm_bindgen_test]
async fn a_script_creates_edits_and_reads_as_the_agent() {
    let w = world().await;
    let ran = sh(
        &w,
        &w.owner,
        true,
        r#"id=$(create --class folder name=Plans | jq -r '.["@id"]')
set "$id" description="first quarter" > /dev/null
cat "$id" | jq -r '.name + ": " + .description'
ls | jq -r .name"#,
    )
    .await;
    assert_eq!(ran["exitCode"], 0, "{ran}");
    assert_eq!(ran["stdout"], "Plans: first quarter\nPlans\n");

    // The tab gets both commits, in order, signed by the agent.
    let made = commits(&ran);
    assert_eq!(made.len(), 2, "{ran}");
    assert_eq!(made[0][urls::IS_GENESIS], true);
    assert_eq!(made[0][urls::SUBJECT], made[1][urls::SUBJECT]);
    for commit in &made {
        assert_eq!(commit[urls::SIGNER], w.owner.subject.as_str());
        assert!(commit[urls::SIGNATURE].is_string());
        assert!(commit[urls::LORO_UPDATE].is_string());
    }

    // The next script sees what the first one wrote.
    let ran = sh(
        &w,
        &w.owner,
        false,
        "query --class folder | jq -r .description",
    )
    .await;
    assert_eq!(ran["stdout"], "first quarter\n", "{ran}");
}

#[wasm_bindgen_test]
async fn a_script_stays_inside_the_agents_rights() {
    let w = world().await;
    let made = sh(
        &w,
        &w.owner,
        true,
        r#"create --class folder name=Private | jq -r '.["@id"]'"#,
    )
    .await;
    let folder = made["stdout"].as_str().unwrap().trim().to_string();

    // Without a key nothing is written.
    let ran = sh(&w, &w.owner, false, &format!("set {folder} name=Other")).await;
    assert_ne!(ran["exitCode"], 0, "{ran}");
    assert_eq!(ran["commits"].as_array().unwrap().len(), 0);

    // Another agent reads and writes nothing here.
    let stranger = Agent::new(Some("stranger")).unwrap();
    for script in [
        format!("cat {folder}"),
        format!("set {folder} name=Taken"),
        format!("destroy {folder}"),
        "ls".to_string(),
    ] {
        let ran = sh(&w, &stranger, true, &script).await;
        assert_ne!(ran["exitCode"], 0, "`{script}` {ran}");
        assert!(
            !ran["output"].as_str().unwrap().contains("Private"),
            "{ran}"
        );
        assert_eq!(ran["commits"].as_array().unwrap().len(), 0, "{ran}");
    }

    // A signature from another key than the agent's is not used.
    let ran = sh_signed(
        &w,
        &w.owner,
        Some(signer(&stranger)),
        &format!("set {folder} name=Forged"),
    )
    .await;
    assert_ne!(ran["exitCode"], 0, "{ran}");
    assert!(
        ran["stderr"].as_str().unwrap().contains("another key"),
        "{ran}"
    );
    assert_eq!(ran["commits"].as_array().unwrap().len(), 0);

    // Deleting asks the person, so it is handed back and nothing is gone.
    let script = format!("destroy {folder}; cat {folder} | jq -r .name");
    let ran = sh(&w, &w.owner, true, &script).await;
    assert_eq!(ran["exitCode"], 0, "{ran}");
    assert_eq!(ran["deletes"], serde_json::json!([folder]), "{ran}");
    assert_eq!(ran["commits"].as_array().unwrap().len(), 0, "{ran}");
    assert!(ran["output"].as_str().unwrap().contains("Private"), "{ran}");
    let ran = sh(&w, &w.owner, false, &format!("destroy {folder}")).await;
    assert_ne!(ran["exitCode"], 0, "{ran}");
    assert!(ran["deletes"].as_array().unwrap().is_empty(), "{ran}");

    // Who has access is not a script's to change.
    let ran = sh(
        &w,
        &w.owner,
        true,
        &format!("share {folder} --read {}", stranger.subject),
    )
    .await;
    assert_ne!(ran["exitCode"], 0, "{ran}");
    assert!(
        ran["stderr"]
            .as_str()
            .unwrap()
            .contains("cannot change the grants"),
        "{ran}"
    );
    assert_eq!(ran["commits"].as_array().unwrap().len(), 0);

    // The pages of a website change with the tools that check them.
    let pages = format!("set {folder} '{}={{}}'", atomic_lib::website::DESIGN);
    let ran = sh(&w, &w.owner, true, &pages).await;
    assert_ne!(ran["exitCode"], 0, "{ran}");
    assert!(
        ran["stderr"].as_str().unwrap().contains("update_website"),
        "{ran}"
    );
    assert_eq!(ran["commits"].as_array().unwrap().len(), 0);

    let ran = sh(&w, &w.owner, false, &format!("cat {folder} | jq -r .name")).await;
    assert_eq!(ran["stdout"], "Private\n", "{ran}");
}

#[wasm_bindgen_test]
async fn scratch_files_are_kept_for_the_same_agent_only() {
    let w = world().await;
    sh(&w, &w.owner, false, "echo kept > note").await;
    let ran = sh(&w, &w.owner, false, "cat note").await;
    assert_eq!(ran["stdout"], "kept\n", "{ran}");

    let other = Agent::new(Some("other")).unwrap();
    let ran = sh(&w, &other, false, "cat note").await;
    assert_ne!(ran["exitCode"], 0, "{ran}");
}

#[wasm_bindgen_test]
async fn a_runaway_script_is_stopped() {
    let w = world().await;
    let ran = sh(&w, &w.owner, false, "while true; do :; done").await;
    assert_eq!(ran["exitCode"], 124, "{ran}");
}
