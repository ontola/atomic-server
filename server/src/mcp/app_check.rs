//! Whether an app opens: its module runs in the embedded JavaScript runtime,
//! in a small stand-in for a web page (`plugin-runtime/src/check.js`), with no
//! data and nothing it can change. The browser checks an app in a real frame
//! (`AppVerifierContext.tsx`); a server has none, so this one says less, and
//! says so.

use serde_json::{json, Value};

#[cfg(feature = "wasm-plugins")]
const NOT_A_BROWSER: &str = "The check ran on the server, in a small stand-in for a web page and without data. It is not a real browser: it says whether the code runs, not how the app looks or whether it does what it should.";

/// The app threw, or drew nothing: something for its author to fix.
pub fn is_broken(check: &Value) -> bool {
    matches!(check["verdict"].as_str(), Some("broken" | "blank"))
}

/// Opens `source`. `page` has the app's subject and what is known of its
/// table; `left` is what remains of the script's time, in milliseconds.
#[cfg(feature = "wasm-plugins")]
pub async fn check(source: String, page: Value, left: i64) -> Value {
    use std::time::Duration;

    use crate::plugins::{js_runtime::embedded_runtime, run_places::WithoutHost};

    /// An app opens in a fraction of a second. This is for one that does not.
    const MOST: Duration = Duration::from_secs(5);
    const CLIENT: &str = include_str!(concat!(env!("ATOMIC_ASSETS_DIR"), "/view-client.js"));
    const ANSWERS: &str = include_str!(concat!(env!("ATOMIC_ASSETS_DIR"), "/check-answers.js"));

    let mut page = page;
    page["client"] = json!(CLIENT);
    page["answers"] = json!(ANSWERS);
    let input = json!({
        "trigger": {"kind": "manual", "at": atomic_lib::utils::now()},
        "check": page,
    })
    .to_string();
    // Not on the script's own thread: its memory is counted, and compiling
    // the runtime, once per process, takes more than a script may hold.
    let running = tokio::spawn(async move {
        let runtime = tokio::task::spawn_blocking(embedded_runtime)
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        runtime
            .run_without_host(WithoutHost::Check, &source, &input, MOST)
            .await
            .map_err(|e| e.to_string())
    });
    let stop = running.abort_handle();
    let left = Duration::from_millis(u64::try_from(left).unwrap_or(0).saturating_sub(200));

    let mut verdict = match tokio::time::timeout(left, running).await {
        Err(_) => {
            stop.abort();
            could_not_tell(
                "There was no time left to check it. Run app check again, in a script of its own.",
            )
        }
        Ok(Err(e)) => could_not_tell(&format!("The check failed: {e}")),
        // No runtime in this server, one that does not start, or a server that
        // runs as many plugins as it can.
        Ok(Ok(Err(e))) => could_not_tell(&format!("This server could not check the app: {e}")),
        // Out of time, fuel or memory.
        Ok(Ok(Ok(Err(e)))) => could_not_tell(&format!(
            "The check did not get to an answer, as with an endless loop: {e}"
        )),
        Ok(Ok(Ok(Ok(verdict)))) => serde_json::from_str(&verdict)
            .unwrap_or_else(|e| could_not_tell(&format!("The check gave no verdict: {e}"))),
    };
    verdict["note"] = json!(NOT_A_BROWSER);
    verdict
}

#[cfg(not(feature = "wasm-plugins"))]
pub async fn check(_source: String, _page: Value, _left: i64) -> Value {
    could_not_tell("This server cannot check apps: it was built without the plugin runtime. Open the app to see it.")
}

fn could_not_tell(why: &str) -> Value {
    json!({"verdict": "could not tell", "message": why})
}
