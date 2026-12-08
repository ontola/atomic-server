//! `call INTERFACE FUNCTION`: run an app's export, bounded by the agent's
//! rights. `call --list` shows what the apps in a drive declare.

use serde_json::{json, Map, Value};

use super::{emit, Backend, Cx, Format};
use crate::errors::AtomicResult;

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
    stdin: impl FnOnce() -> AtomicResult<String>,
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

pub async fn call<B: Backend>(
    cx: Cx<'_, B>,
    drive: &str,
    interface: &str,
    function: &str,
    args: Map<String, Value>,
) -> AtomicResult<()> {
    let p = cx.b.prefix();
    let result =
        cx.b.call_export(drive, interface, function, args)
            .await
            .map_err(|e| {
                format!("{e}\nSee what the drive's apps offer with: {p}call --list --drive {drive}")
            })?;
    cx.io.line(&result.to_string());
    Ok(())
}

pub async fn list_exports<B: Backend>(
    cx: Cx<'_, B>,
    drive: &str,
    format: Format,
) -> AtomicResult<()> {
    let exports = cx.b.exports(drive).await?;
    emit(cx.io, &exports, format, false, |export| {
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
