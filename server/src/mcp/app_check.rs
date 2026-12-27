//! Whether an app opens, and what comes of using it: its module runs in the
//! embedded JavaScript runtime, in a small stand-in for a web page
//! (`plugin-runtime/src/check.js`), with no data and nothing it can change.
//! The browser checks an app in a real frame (`AppVerifierContext.tsx`); a
//! server has none, so this one says less, and says so.

use serde_json::{json, Value};

#[cfg(feature = "wasm-plugins")]
const NOT_A_BROWSER: &str = "The check ran on the server, in a small stand-in for a web page and without data. It is not a real browser: it says whether the code runs, not how the app looks or whether it does what it should.";

/// The app threw, or drew nothing: something for its author to fix.
pub fn is_broken(check: &Value) -> bool {
    matches!(check["verdict"].as_str(), Some("broken" | "blank"))
}

/// Whether a report of [`try_steps`] says that the app did not do it.
pub fn has_failed(report: &str) -> bool {
    serde_json::from_str::<Value>(report).is_ok_and(|report| report["tried"] == "failed")
}

/// The store client an app gets, and what answers it while it is checked.
#[cfg(feature = "wasm-plugins")]
const CLIENT: &str = include_str!(concat!(env!("ATOMIC_ASSETS_DIR"), "/view-client.js"));
#[cfg(feature = "wasm-plugins")]
const ANSWERS: &str = include_str!(concat!(env!("ATOMIC_ASSETS_DIR"), "/check-answers.js"));
/// The form of the host, for a page without a host around it.
#[cfg(feature = "wasm-plugins")]
const FORM: &str = include_str!(concat!(env!("ATOMIC_ASSETS_DIR"), "/check-form.js"));

/// Opens `source`. `page` has the app's subject and what is known of its
/// table; `left` is what remains of the script's time, in milliseconds.
#[cfg(feature = "wasm-plugins")]
pub async fn check(source: String, mut page: Value, left: i64) -> Value {
    /// For a second run, in milliseconds: the script may have more to do.
    const ENOUGH: i64 = 4000;

    // Nobody is there to fill in a form: an example of each field is saved.
    page["client"] = json!(format!(
        "{CLIENT}\nisCheck = true;\n{FORM}\ndrawForm = checkForm({{ send, fillsIn: true }});"
    ));
    let verdict_of = |ran: Result<String, String>| match ran {
        Ok(verdict) => serde_json::from_str(&verdict)
            .unwrap_or_else(|e| could_not_tell(&format!("The check gave no verdict: {e}"))),
        Err(why) => could_not_tell(&why),
    };
    let began = std::time::Instant::now();
    let mut verdict: Value = verdict_of(run(source.clone(), page.clone(), left).await);
    // Once more with rows, as `checkEmptyAndFilled` in the browser: an app that
    // only fails with rows opens today and not tomorrow.
    let left = left - i64::try_from(began.elapsed().as_millis()).unwrap_or(i64::MAX);
    if verdict["verdict"] == "ok" && page["data"].is_object() && left > ENOUGH {
        page["filled"] = json!(true);
        let filled = verdict_of(run(source, page, left).await);
        let message = filled["message"].as_str().unwrap_or_default();
        if filled["unknownColumn"] == true {
            // Which columns there are is not made up.
            verdict = filled;
        } else if filled["verdict"] == "broken" && filled["aboutExample"] != true {
            let at = filled["line"]
                .as_u64()
                .map_or_else(String::new, |line| format!(" (line {line})"));
            verdict["withRows"] = json!(format!("With rows in its tables the app does NOT work: {message}{at}. The rows are made up from the columns (\"Example 1\", 1, a date). Fix this, unless the app itself always writes something else in that column."));
        }
    }
    verdict["note"] = json!(NOT_A_BROWSER);
    verdict
}

/// Takes `steps` in the app as a person would, and reports as `try_app` of the
/// assistant in the app does: the same code takes the steps (`appTrySteps.js`)
/// and does them (`checkDriver.js`). The report is JSON as text, with its
/// fields in the order they read best.
#[cfg(feature = "wasm-plugins")]
pub async fn try_steps(source: String, mut page: Value, steps: Value, left: i64) -> String {
    const DRIVER: &str = include_str!(concat!(env!("ATOMIC_ASSETS_DIR"), "/check-driver.js"));
    const TAKER: &str = include_str!(concat!(env!("ATOMIC_ASSETS_DIR"), "/app-try-steps.js"));
    /// As `checkClient` in `appCheck.ts`, with the clock of the page.
    const DRIVE: &str = "isCheck = true;
drawForm = checkForm({ send, fillsIn: false });
onListed = list => post({ type: '__atomic_check_listed', ...list });
onRefused = (call, message) =>
  post({ type: '__atomic_check_refused', call, message });
driveCheck({
  listen: listener => hostListeners.add(listener),
  post,
  isWaiting: () => pending.size > 0,
  clock: globalThis.__checkClock,
  onStaged: listener => (onStaged = listener),
  nameOf: property => columnNames.get(property) ?? property,
});";
    /// What the runtime needs to start, and to put the report together.
    const AROUND: i64 = 2500;

    let most = (left - AROUND).min(6000);
    if most < 1000 {
        return no_try(NO_TIME);
    }
    page["client"] = json!(format!("{CLIENT}\n{DRIVER}\n{FORM}\n{DRIVE}"));
    page["taker"] = json!(TAKER);
    page["steps"] = steps;
    page["most"] = json!(most);
    page["words"] = json!({
        "tooLate": format!("the try was stopped, as it may take {} seconds at most", most / 1000),
        "note": "The rows in `saved` were only in this try and are gone: nothing went into the drive, so there is nothing to clean up. The app ran on the server, in a small stand-in for a web page: this says what the app does, not how it looks.",
        "limit": "This is a limit of the check, not a fault in the app. Open the app (app open APP), or ask the person to, and look there.",
        "next": "Do not say it works yet. Is the app wrong? Fix it with app update and try again. Is only the label or text in your step wrong? Change the step. If you stop here, tell the user what does not work.",
    });
    run(source, page, left)
        .await
        .unwrap_or_else(|why| no_try(&why))
}

#[cfg(feature = "wasm-plugins")]
const NO_TIME: &str = "There was no time left to run the app, or others were first. Do it again in a moment, in a script of its own.";

/// Runs `source` in the page of `input.check` and returns what comes out, or
/// why nothing did, which is never the app's fault for sure.
#[cfg(feature = "wasm-plugins")]
async fn run(source: String, mut page: Value, left: i64) -> Result<String, String> {
    use std::time::Duration;

    use crate::plugins::{js_runtime::embedded_runtime, run_places::WithoutHost};

    /// An app opens in a fraction of a second. This is for one that does not.
    const MOST: Duration = Duration::from_secs(5);

    // A try ends itself, with a report on what it did by then.
    let (place, most) = match page["most"].as_u64() {
        Some(most) => (WithoutHost::Try, Duration::from_millis(most + 2000)),
        None => (WithoutHost::Check, MOST),
    };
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
            .run_without_host(place, &source, &input, most)
            .await
            .map_err(|e| e.to_string())
    });
    let stop = running.abort_handle();
    let left = Duration::from_millis(u64::try_from(left).unwrap_or(0).saturating_sub(200));

    match tokio::time::timeout(left, running).await {
        Err(_) => {
            stop.abort();
            Err(NO_TIME.into())
        }
        Ok(Err(e)) => Err(format!("The check failed: {e}")),
        // No runtime in this server, one that does not start, or a server that
        // runs as many plugins as it can.
        Ok(Ok(Err(e))) => Err(format!("This server could not check the app: {e}")),
        // Out of time, fuel or memory.
        Ok(Ok(Ok(Err(e)))) => Err(format!(
            "The check did not get to an answer, as with an endless loop: {e}"
        )),
        Ok(Ok(Ok(Ok(answer)))) => Ok(answer),
    }
}

#[cfg(not(feature = "wasm-plugins"))]
const NO_RUNTIME: &str = "This server cannot check apps: it was built without the plugin runtime. Open the app to see it.";

#[cfg(not(feature = "wasm-plugins"))]
pub async fn check(_source: String, _page: Value, _left: i64) -> Value {
    could_not_tell(NO_RUNTIME)
}

#[cfg(not(feature = "wasm-plugins"))]
pub async fn try_steps(_source: String, _page: Value, _steps: Value, _left: i64) -> String {
    no_try(NO_RUNTIME)
}

fn could_not_tell(why: &str) -> Value {
    json!({"verdict": "could not tell", "message": why})
}

fn no_try(why: &str) -> String {
    json!({"tried": "unknown", "steps": [], "error": why}).to_string()
}

/// An example of the steps, in every message about them.
const STEPS: &str =
    r#"[{"type":"Oma","into":"Name"},{"press":"Save"},{"reopen":true},{"see":"Oma"}]"#;

/// The steps of `app try`, as `try_app` takes them, or what is wrong with them.
pub fn steps_of(text: &str) -> Result<Value, String> {
    let wrong = |what: String| {
        format!("{what} A step has one of: press, type (with into), key, drag (with to), wait (in seconds), see, reopen. Example: '{STEPS}'")
    };
    if text.trim().is_empty() {
        return Err(wrong(
            "app try needs steps, after the app or on stdin.".into(),
        ));
    }
    let given: Value = serde_json::from_str(text)
        .map_err(|e| wrong(format!("the steps are not valid JSON: {e}.")))?;
    let given = given
        .as_array()
        .filter(|steps| !steps.is_empty())
        .ok_or_else(|| wrong("the steps are a JSON list with at least one step in it.".into()))?;
    let mut steps = Vec::with_capacity(given.len());
    for (at, step) in given.iter().enumerate() {
        let wrong = |what: String| wrong(format!("step {}: {what}", at + 1));
        let step = step
            .as_object()
            .ok_or_else(|| wrong("it is not an object that says what to do.".into()))?;
        let mut taken = serde_json::Map::new();
        for (key, value) in step {
            let value = match (key.as_str(), value) {
                ("press" | "type" | "text" | "into" | "key" | "drag" | "to" | "see", value)
                // The other names `appTrySteps.js` knows them by.
                | (
                    "click" | "tap" | "fill" | "enter" | "select" | "choose" | "value" | "expect"
                    | "assert",
                    value,
                ) => match value {
                    Value::String(_) => value.clone(),
                    Value::Number(_) | Value::Bool(_) => json!(value.to_string()),
                    _ => return Err(wrong(format!("\"{key}\" takes text, not {value}."))),
                },
                ("reopen" | "reload", Value::Bool(_)) => value.clone(),
                ("reopen" | "reload", _) => {
                    return Err(wrong(format!("\"{key}\" takes true.")))
                }
                ("wait", value) => value
                    .as_f64()
                    .or_else(|| value.as_str()?.parse().ok())
                    .filter(|seconds| *seconds >= 0.0)
                    .map(|seconds| json!(seconds))
                    .ok_or_else(|| {
                        wrong(format!("\"wait\" takes a number of seconds, not {value}."))
                    })?,
                _ => return Err(wrong(format!("there is no \"{key}\"."))),
            };
            taken.insert(key.clone(), value);
        }
        steps.push(Value::Object(taken));
    }
    Ok(Value::Array(steps))
}
