//! `atomic-cli call <interface> <function>`: run an app's export through the
//! signed `POST /host/call`, the same request the data browser sends. The
//! server bounds the app by this agent's rights. `--list` reads the exports a
//! drive's apps declare from `GET /host/exports`.

use std::io::Read;

use atomic_lib::errors::AtomicResult;
use serde_json::{json, Map, Value};

use crate::{
    print::{emit, out, OutputFormat},
    remote::Remote,
};

/// The JSON body of `POST /host/call`.
pub fn call_body(drive: &str, interface: &str, function: &str, args: Map<String, Value>) -> Value {
    json!({
        "drive": drive,
        "interface": interface,
        "function": function,
        "args": args,
    })
}

/// The arguments: `--json` (an object, or `-` for stdin) with `--arg k=v` on
/// top. A value that parses as JSON (`3`, `true`, `[1]`) is taken as such,
/// anything else as a string.
pub fn build_args(
    json_arg: Option<&str>,
    pairs: &[String],
    stdin: impl FnOnce() -> std::io::Result<String>,
) -> AtomicResult<Map<String, Value>> {
    let mut args = match json_arg {
        None => Map::new(),
        Some(text) => {
            let text = if text == "-" {
                stdin().map_err(|e| format!("Could not read the arguments from stdin: {e}"))?
            } else {
                text.to_string()
            };
            match serde_json::from_str(&text) {
                Ok(Value::Object(object)) => object,
                Ok(_) => return Err("--json must be a JSON object, like '{\"amount\": 3}'".into()),
                Err(e) => return Err(format!("--json is not valid JSON: {e}").into()),
            }
        }
    };
    for pair in pairs {
        let (key, value) = pair
            .split_once('=')
            .ok_or_else(|| format!("Cannot read --arg '{pair}'. Write it as key=value"))?;
        let value = serde_json::from_str(value).unwrap_or_else(|_| Value::String(value.into()));
        args.insert(key.to_string(), value);
    }
    Ok(args)
}

pub async fn call(
    remote: &Remote,
    drive: &str,
    interface: &str,
    function: &str,
    args: Map<String, Value>,
) -> AtomicResult<()> {
    let body = call_body(drive, interface, function, args).to_string();
    let answer = remote
        .post(
            "/host/call",
            body.as_bytes(),
            &format!("{interface} {function}"),
        )
        .await
        .map_err(|e| {
            format!(
                "{e}\nSee what the drive's apps offer with: atomic-cli call --list --drive {drive}"
            )
        })?;
    out(&answer.get("result").unwrap_or(&Value::Null).to_string());
    Ok(())
}

pub async fn list(remote: &Remote, drive: &str, format: OutputFormat) -> AtomicResult<()> {
    let mut url = url::Url::parse(&format!("{}/host/exports", remote.server))
        .map_err(|e| format!("Invalid server URL: {e}"))?;
    url.query_pairs_mut().append_pair("drive", drive);
    let answer = remote
        .get(url.as_str(), &format!("the exports of {drive}"))
        .await?;
    let exports = answer
        .get("exports")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    emit(&exports, format, false, |export| {
        format!(
            "{} {}  ({})  {}",
            export["interface"].as_str().unwrap_or_default(),
            export["function"].as_str().unwrap_or_default(),
            export["effect"].as_str().unwrap_or_default(),
            export["description"].as_str().unwrap_or_default(),
        )
    });
    Ok(())
}

pub fn read_stdin() -> std::io::Result<String> {
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text)?;
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_the_call_body() {
        let args = build_args(
            Some(r#"{"by": 1, "note": "x"}"#),
            &["by=3".into(), "tag=a b".into()],
            || unreachable!(),
        )
        .unwrap();
        let body = call_body(
            "did:ad:drive",
            "atomic:example/counter@1",
            "increment",
            args,
        );
        assert_eq!(
            body,
            json!({
                "drive": "did:ad:drive",
                "interface": "atomic:example/counter@1",
                "function": "increment",
                "args": {"by": 3, "note": "x", "tag": "a b"},
            })
        );
    }

    #[test]
    fn reads_json_from_stdin() {
        let args = build_args(Some("-"), &[], || Ok(r#"{"by": 2}"#.into())).unwrap();
        assert_eq!(Value::Object(args), json!({"by": 2}));
    }

    #[test]
    fn refuses_bad_arguments() {
        assert!(build_args(Some("[1]"), &[], || unreachable!()).is_err());
        assert!(build_args(Some("{"), &[], || unreachable!()).is_err());
        assert!(build_args(None, &["novalue".into()], || unreachable!()).is_err());
    }
}
