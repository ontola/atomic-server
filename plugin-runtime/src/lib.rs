//! The component that runs Atomic plugins.
//!
//! One instance per run, one binary for every plugin: the script arrives as a
//! string rather than as its own compiled artifact, so a plugin can move from
//! the browser to the server without being rebuilt.
//!
//! The determinism rules here mirror `plugin-sandbox.ts` in the browser
//! exactly. A plugin is run on a fixture, on a sample, and then unattended on
//! the server; if `Date.now()` or `Math.random()` answered differently in the
//! two placements, none of those checks would mean anything.

wit_bindgen::generate!({
    path: "wit",
    world: "plugin-runtime",
});

use crate::atomic::plugin_runtime::host;
use rquickjs::{Context, Function, Module, Runtime};

struct Component;

/// Installed before the plugin's own source: the host functions under their
/// JavaScript names, the clock and the timers.
const PRELUDE: &str = include_str!("prelude.js");

/// The web platform APIs a bundled module expects (`URL`, `TextEncoder`,
/// `structuredClone`, ...), after the prelude; see [`native`].
const WEB: &str = include_str!("web.js");

/// 32 bits from the system's generator, for `crypto.getRandomValues` in a run
/// on the real clock. `RandomState` is keyed from the system's entropy once
/// and gives each new state a different key, so hashing nothing under it is a
/// keyed pseudo-random function; no dependency needed for that.
fn entropy() -> u32 {
    use std::hash::{BuildHasher, Hasher};
    let value = std::collections::hash_map::RandomState::new()
        .build_hasher()
        .finish();
    (value ^ (value >> 32)) as u32
}

/// What `web.js` gives its web shape: URLs by the `url` crate (WHATWG, with
/// its `quirks` module for the parts as JavaScript reads and sets them),
/// queries by its `form_urlencoded`, SHA-256 by `sha2`, UTF-8 by the standard
/// library. Bytes cross as arrays of numbers.
fn native<'js>(ctx: &rquickjs::Ctx<'js>) -> rquickjs::Result<rquickjs::Object<'js>> {
    use url::{form_urlencoded, quirks, Url};

    /// In the order of `PARTS` in `web.js`.
    fn parts(url: &Url) -> Vec<String> {
        vec![
            quirks::href(url).into(),
            quirks::origin(url),
            quirks::protocol(url).into(),
            quirks::username(url).into(),
            quirks::password(url).into(),
            quirks::host(url).into(),
            quirks::hostname(url).into(),
            quirks::port(url).into(),
            quirks::pathname(url).into(),
            quirks::search(url).into(),
            quirks::hash(url).into(),
        ]
    }

    let object = rquickjs::Object::new(ctx.clone())?;
    object.set(
        "urlParse",
        Function::new(ctx.clone(), |input: String, base: Option<String>| {
            let base = match base {
                Some(base) => Some(Url::parse(&base).ok()?),
                None => None,
            };
            Url::options()
                .base_url(base.as_ref())
                .parse(&input)
                .ok()
                .map(|url| parts(&url))
        })?,
    )?;
    object.set(
        "urlSet",
        Function::new(ctx.clone(), |href: String, part: String, value: String| {
            let mut url = Url::parse(&href).ok()?;
            let value = value.as_str();
            match part.as_str() {
                "href" => quirks::set_href(&mut url, value).ok()?,
                "protocol" => quirks::set_protocol(&mut url, value).ok()?,
                "username" => quirks::set_username(&mut url, value).ok()?,
                "password" => quirks::set_password(&mut url, value).ok()?,
                "host" => quirks::set_host(&mut url, value).ok()?,
                "hostname" => quirks::set_hostname(&mut url, value).ok()?,
                "port" => quirks::set_port(&mut url, value).ok()?,
                "pathname" => quirks::set_pathname(&mut url, value),
                "search" => quirks::set_search(&mut url, value),
                "hash" => quirks::set_hash(&mut url, value),
                // `origin` is read-only.
                _ => return None,
            }
            Some(parts(&url))
        })?,
    )?;
    object.set(
        "queryParse",
        Function::new(ctx.clone(), |query: String| -> Vec<Vec<String>> {
            form_urlencoded::parse(query.as_bytes())
                .map(|(name, value)| vec![name.into_owned(), value.into_owned()])
                .collect()
        })?,
    )?;
    object.set(
        "querySerialize",
        Function::new(ctx.clone(), |pairs: Vec<Vec<String>>| {
            form_urlencoded::Serializer::new(String::new())
                .extend_pairs(
                    pairs
                        .iter()
                        .filter_map(|pair| Some((pair.first()?, pair.get(1)?))),
                )
                .finish()
        })?,
    )?;
    object.set(
        "sha256",
        Function::new(ctx.clone(), |bytes: Vec<u8>| -> Vec<u8> {
            use sha2::Digest;
            sha2::Sha256::digest(&bytes).to_vec()
        })?,
    )?;
    object.set(
        "utf8Encode",
        Function::new(ctx.clone(), |text: String| text.into_bytes())?,
    )?;
    object.set(
        "utf8Decode",
        Function::new(ctx.clone(), |bytes: Vec<u8>, fatal: bool| {
            if fatal {
                String::from_utf8(bytes).ok()
            } else {
                Some(String::from_utf8_lossy(&bytes).into_owned())
            }
        })?,
    )?;
    Ok(object)
}

impl Guest for Component {
    fn run(source: String, input: String) -> Result<String, String> {
        let runtime = Runtime::new().map_err(|e| e.to_string())?;
        let context = Context::full(&runtime).map_err(|e| e.to_string())?;

        context.with(|ctx| {
            let globals = ctx.globals();

            globals
                .set("__inputJson", input)
                .map_err(|e| e.to_string())?;

            // Host imports are handed to JS as ordinary functions. Each returns
            // `{ok}` or `{error}` as JSON: a WIT `result` has no JS equivalent,
            // and a thrown string loses which call failed.
            globals
                .set(
                    "__hostAction",
                    Function::new(ctx.clone(), |request: String| {
                        encode(host::invoke_action(&request))
                    })
                    .map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;

            globals
                .set(
                    "__hostAbi",
                    Function::new(
                        ctx.clone(),
                        |function: String, args: String| match host::abi(&function, &args) {
                            Ok(value) => encode(Ok(value)),
                            Err(e) => format!(
                                "{{\"error\":{{\"code\":{},\"message\":{}}}}}",
                                serde_json_string(&e.code),
                                serde_json_string(&e.message)
                            ),
                        },
                    )
                    .map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;

            globals
                .set(
                    "__hostEntropy",
                    Function::new(ctx.clone(), entropy).map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;

            globals
                .set("__atomicNative", native(&ctx).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;

            ctx.eval::<(), _>(PRELUDE)
                .map_err(|e| describe(&ctx, e, "runtime prelude"))?;
            ctx.eval::<(), _>(WEB)
                .map_err(|e| describe(&ctx, e, "runtime web APIs"))?;

            // Evaluated as a module, not a script. The browser placement
            // imports the source as an ES module, so `export function run`
            // is the shape every plugin is written in — including the starter.
            // Evaluating it as a script made that a syntax error, which meant
            // no plugin at all could run server-side.
            let (module, promise) = Module::declare(ctx.clone(), "plugin", source)
                .map_err(|e| describe(&ctx, e, "plugin source"))?
                .eval()
                .map_err(|e| describe(&ctx, e, "plugin source"))?;

            // A module body may await; finish it before reaching for `run`.
            settle::<()>(&ctx, &promise, "plugin source")?;

            if ctx
                .eval::<bool, _>("__atomic.describe === true")
                .unwrap_or(false)
            {
                let manifest: rquickjs::Value = module
                    .get("manifest")
                    .unwrap_or_else(|_| rquickjs::Value::new_null(ctx.clone()));
                globals
                    .set("__manifest", manifest)
                    .map_err(|e| e.to_string())?;
                return ctx
                    .eval::<String, _>("JSON.stringify(__manifest ?? null)")
                    .map_err(|e| describe(&ctx, e, "manifest"));
            }

            let run: Function = module
                .get("run")
                .map_err(|_| "the plugin does not export a run() function".to_string())?;

            globals.set("__run", run).map_err(|e| e.to_string())?;

            // `run` returns the verdict; the host parses and validates it, so
            // anything shaped wrong is reported in the preview rather than here.
            let promise = ctx
                .eval::<rquickjs::Promise, _>(
                    "(async () => JSON.stringify((await __run(__atomic)) ?? null))()",
                )
                .map_err(|e| describe(&ctx, e, "run()"))?;
            settle::<String>(&ctx, &promise, "run()")
        })
    }
}

/// Drives a promise to its end: `run` may be async.
///
/// `finish` runs the pending promise jobs. When none are left and the promise
/// has not settled, the next timer fires (`setTimeout`, `sleep`; waiting for
/// it happens in the host). With no timer either, nothing can ever settle the
/// promise, and that is reported instead of waiting forever.
fn settle<'js, T: rquickjs::FromJs<'js>>(
    ctx: &rquickjs::Ctx<'js>,
    promise: &rquickjs::Promise<'js>,
    during: &str,
) -> Result<T, String> {
    loop {
        match promise.finish::<T>() {
            Ok(value) => return Ok(value),
            Err(rquickjs::Error::WouldBlock) => {
                let fired = ctx
                    .eval::<bool, _>("__atomicNextTimer()")
                    .map_err(|e| describe(ctx, e, "a timer"))?;
                if !fired {
                    return Err(format!(
                        "{during}: the promise never settled. Nothing is left that could settle it: no pending job and no timer. A host call returns its value at once, so there is nothing else to wait for."
                    ));
                }
            }
            Err(e) => return Err(describe(ctx, e, during)),
        }
    }
}

fn encode(result: Result<String, String>) -> String {
    match result {
        Ok(value) => format!("{{\"ok\":{}}}", serde_json_string(&value)),
        Err(error) => format!("{{\"error\":{}}}", serde_json_string(&error)),
    }
}

/// Minimal JSON string escaping. Pulling in serde here would add weight to a
/// component whose whole appeal is being small.
fn serde_json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');

    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }

    out.push('"');
    out
}

/// A JS error with its message and stack.
///
/// The plugin author is usually an LLM reading this back to fix its own code,
/// so "Error" alone is worthless — the line and the stack are the whole point.
fn describe(ctx: &rquickjs::Ctx<'_>, error: rquickjs::Error, during: &str) -> String {
    if let rquickjs::Error::Exception = error {
        let exception = ctx.catch();

        if let Some(exception) = exception.as_exception() {
            let message = exception.message().unwrap_or_default();
            let stack = exception.stack().unwrap_or_default();

            return if stack.is_empty() {
                format!("{during}: {message}")
            } else {
                format!("{during}: {message}\n{stack}")
            };
        }
    }

    format!("{during}: {error}")
}

export!(Component);
