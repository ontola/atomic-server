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
use rquickjs::{promise::PromiseState, qjs, Context, Function, Module, Runtime};

struct Component;

/// Installed before the plugin's own source: the host functions under their
/// JavaScript names, the clock and the timers.
const PRELUDE: &str = include_str!("prelude.js");

/// The web platform APIs a bundled module expects (`URL`, `TextEncoder`,
/// `structuredClone`, ...), after the prelude; see [`native`].
const WEB: &str = include_str!("web.js");

/// The page of a check (`input.check`), and the names a browser has that it
/// lacks (written by `tools/browser-names.mjs`).
const CHECK: &str = include_str!("check.js");
/// Follows a try (`input.check.steps`): somebody uses the app in that page.
const TRY: &str = include_str!("try.js");
const BROWSER_NAMES: &str = include_str!("browser-names.txt");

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

/// Gives a new context what every run has: its input, the host functions, the
/// clock and the web platform.
fn prepare(ctx: &rquickjs::Ctx<'_>, input: &str) -> Result<(), String> {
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

    let started = std::time::Instant::now();
    globals
        .set(
            "__hostNow",
            Function::new(ctx.clone(), move || started.elapsed().as_millis() as f64)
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
        .set("__atomicNative", native(ctx).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;

    ctx.eval::<(), _>(PRELUDE)
        .map_err(|e| describe(ctx, e, "runtime prelude"))?;
    ctx.eval::<(), _>(WEB)
        .map_err(|e| describe(ctx, e, "runtime web APIs"))?;
    Ok(())
}

impl Guest for Component {
    fn run(source: String, input: String) -> Result<String, String> {
        let runtime = Runtime::new().map_err(|e| e.to_string())?;
        // A check asks what the app left unhandled; without its page nobody listens.
        runtime.set_host_promise_rejection_tracker(Some(Box::new(
            |ctx, promise, reason, is_handled| {
                let _ = ctx
                    .globals()
                    .get::<_, rquickjs::Object>("__check")
                    .and_then(|page| page.get::<_, Function>("rejection"))
                    .and_then(|note| note.call::<_, ()>((promise, reason, is_handled)));
            },
        )));
        let context = Context::full(&runtime).map_err(|e| e.to_string())?;
        let tries = context.with(|ctx| {
            prepare(&ctx, &input)?;
            ctx.eval::<bool, _>("__atomic.check?.steps !== undefined")
                .map_err(|e| e.to_string())
        })?;
        if tries {
            return try_app(&runtime, &context, &source, &input);
        }

        context.with(|ctx| {
            let globals = ctx.globals();

            if ctx
                .eval::<bool, _>("__atomic.check !== undefined")
                .unwrap_or(false)
            {
                return check(&ctx, source);
            }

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

/// A module by its name, evaluated to the end.
fn module<'js>(
    ctx: &rquickjs::Ctx<'js>,
    name: &str,
    code: String,
) -> Result<Module<'js, rquickjs::module::Evaluated>, String> {
    let (module, promise) = Module::declare(ctx.clone(), name, code)
        .and_then(|m| m.eval())
        .map_err(|e| describe(ctx, e, "the check"))?;
    settle::<()>(ctx, &promise, name)?;
    Ok(module)
}

/// Code that came with `input.check`.
fn of_input(ctx: &rquickjs::Ctx<'_>, name: &str) -> Result<String, String> {
    ctx.eval::<String, _>(format!("__atomic.check.{name}"))
        .map_err(|e| describe(ctx, e, "the check"))
}

/// Opens an app and returns the verdict as JSON.
fn check(ctx: &rquickjs::Ctx<'_>, source: String) -> Result<String, String> {
    if let Some(verdict) = open(ctx, source, || ())? {
        return Ok(verdict);
    }
    let page: rquickjs::Object = ctx.globals().get("__check").map_err(|e| e.to_string())?;

    // What the view started without waiting for it: its pending jobs, and the
    // timers of its first moments (a first drawing in an animation frame).
    for _ in 0..100 {
        while run_job(ctx) {}
        match ctx.eval::<bool, _>("__check.fire(200)") {
            Ok(true) => {}
            Ok(false) => break,
            Err(e) => return judged(ctx, &page, e, "view"),
        }
    }

    said(ctx, &page, "finished")
}

/// What the app threw, judged. `phase` as `judge` in `check.js` takes it.
fn judged<'js>(
    ctx: &rquickjs::Ctx<'js>,
    page: &rquickjs::Object<'js>,
    error: rquickjs::Error,
    phase: &str,
) -> Result<String, String> {
    if !matches!(error, rquickjs::Error::Exception) {
        return Err(format!("the check: {error}"));
    }
    let thrown = ctx.catch();
    page.get::<_, Function>("judge")
        .and_then(|judge| judge.call((thrown, phase)))
        .map_err(|e| describe(ctx, e, "the check"))
}

fn said<'js>(
    ctx: &rquickjs::Ctx<'js>,
    page: &rquickjs::Object<'js>,
    verdict: &str,
) -> Result<String, String> {
    page.get::<_, Function>(verdict)
        .and_then(|say| say.call(()))
        .map_err(|e| describe(ctx, e, "the check"))
}

/// Opens an app's `view` in the stand-in page of `check.js`. Returns the
/// verdict as JSON when it does not get to the end of it. `Err` is a fault of
/// the check itself, never of the app.
///
/// `input.check` brings the two modules the browser owns: the store client an
/// app gets (`client`) and the answers it gets while it is checked
/// (`answers`), so neither exists twice. `starts` is called when the page is
/// there and the app's own code is next.
fn open(
    ctx: &rquickjs::Ctx<'_>,
    source: String,
    starts: impl FnOnce(),
) -> Result<Option<String>, String> {
    let ours = |e: rquickjs::Error| describe(ctx, e, "the check");
    let globals = ctx.globals();
    globals
        .set("__browserNames", BROWSER_NAMES)
        .map_err(|e| e.to_string())?;
    let mut options = rquickjs::context::EvalOptions::default();
    options.filename = Some("check".into());
    ctx.eval_with_options::<(), _>(CHECK, options)
        .map_err(ours)?;

    let answers = module(ctx, "answers", of_input(ctx, "answers")?)?;
    let host: Function = answers.get("checkHost").map_err(ours)?;
    let no_data: String = answers.get("CHECK_NO_DATA_MESSAGE").map_err(ours)?;
    let about_example: Function = answers.get("isAboutExample").map_err(ours)?;
    let unknown_column: Function = answers.get("isUnknownColumn").map_err(ours)?;
    globals.set("__checkHost", host).map_err(ours)?;
    let store: rquickjs::Value = module(ctx, "store", of_input(ctx, "client")?)?
        .get("store")
        .map_err(ours)?;

    let page: rquickjs::Object = globals.get("__check").map_err(ours)?;
    let begin: Function = page.get("begin").map_err(ours)?;
    begin
        .call::<_, ()>((source.as_str(), no_data, about_example, unknown_column))
        .map_err(ours)?;

    let judged = |error, phase: &str| judged(ctx, &page, error, phase);
    let said = |verdict: &str| said(ctx, &page, verdict);
    // To the end of a promise of the app's; `Some` when that is the verdict.
    let finish = |promise: &rquickjs::Promise<'_>, phase: &str| -> Result<Option<String>, String> {
        loop {
            match finish_jobs::<rquickjs::Value>(promise) {
                Ok(_) => return Ok(None),
                Err(rquickjs::Error::WouldBlock) => {
                    match ctx.eval::<bool, _>("__atomicNextTimer()") {
                        Ok(true) => {}
                        Ok(false) => return said("stuck").map(Some),
                        Err(e) => return judged(e, phase).map(Some),
                    }
                }
                Err(e) => return judged(e, phase).map(Some),
            }
        }
    };

    starts();
    let declared = match Module::declare(ctx.clone(), "plugin", source) {
        Ok(declared) => declared,
        Err(e) => return judged(e, "parse").map(Some),
    };
    let (app, promise) = match declared.eval() {
        Ok(evaluated) => evaluated,
        Err(e) => return judged(e, "load").map(Some),
    };
    if let Some(verdict) = finish(&promise, "load")? {
        return Ok(Some(verdict));
    }
    let Ok(view) = app.get::<_, Function>("view") else {
        return said("noView").map(Some);
    };

    globals.set("__checkView", view).map_err(ours)?;
    globals.set("__checkStore", store).map_err(ours)?;
    let promise = match ctx.eval::<rquickjs::Promise, _>(
        "(async () => { await __checkView({ root: __check.root, store: __checkStore }) })()",
    ) {
        Ok(promise) => promise,
        Err(e) => return judged(e, "view").map(Some),
    };
    finish(&promise, "view")
}

/// How long the app may work at one thing, and all of a try together when the
/// caller does not say (`input.check.most`), in milliseconds. One server does
/// one try at a time, so an endless loop has to make place for others.
///
/// Time alone says little: a busy server may leave the app standing for longer
/// than this, and a large app has much to do. So it also has to have done
/// [`WORK`]: calls and turns of a loop, which are as many on every machine.
/// Atomic Education takes six million to make a course of 41 rows, and an
/// empty loop does more than a hundred million in this time.
const BUSY: u128 = 700;
const WORK: u64 = 10_000_000;
const MOST: u128 = 6000;
/// QuickJS asks whether to go on once in so many calls and turns of a loop
/// (`JS_INTERRUPT_COUNTER_INIT`).
const ASKED_EVERY: u64 = 10_000;
/// What a waiting job counts for at least: an endless chain of `await` makes
/// few calls.
const JOB: u64 = 400;
const STILL_BUSY: &str = "the app did not stop working on this, as with an endless loop";

/// Ends work of the app that does not end by itself.
#[derive(Clone)]
struct Watch {
    started: std::time::Instant,
    most: std::rc::Rc<std::cell::Cell<u128>>,
    /// When the work that is going on began.
    since: std::rc::Rc<std::cell::Cell<std::time::Instant>>,
    /// How much was done of it.
    work: std::rc::Rc<std::cell::Cell<u64>>,
    stopped: std::rc::Rc<std::cell::Cell<bool>>,
    /// Whether what runs now is the runtime's own, which ends by itself.
    ours: std::rc::Rc<std::cell::Cell<bool>>,
}

impl Watch {
    fn over(&self) -> bool {
        self.started.elapsed().as_millis() > self.most.get()
    }
    fn begin(&self) {
        self.since.set(std::time::Instant::now());
        self.work.set(0);
    }
    fn did(&self, work: u64) {
        self.work.set(self.work.get() + work);
    }
    fn over_since(&self, most: u128) -> bool {
        self.since.get().elapsed().as_millis() > most || self.over()
    }
    fn busy(&self) -> bool {
        self.over() || (self.work.get() >= WORK && self.over_since(BUSY))
    }
}

/// Takes the steps of `input.check.steps` in an app, and returns the report of
/// `appTrySteps.js` as JSON. `try.js` says what is to be done next, in `desk`;
/// each time the app is opened it gets a context of its own.
fn try_app(runtime: &Runtime, desk: &Context, source: &str, input: &str) -> Result<String, String> {
    let ours = |ctx: &rquickjs::Ctx<'_>, e| describe(ctx, e, "the try");
    let most = desk.with(|ctx| -> Result<_, String> {
        let globals = ctx.globals();
        let answers = module(&ctx, "answers", of_input(&ctx, "answers")?)?;
        let taker = module(&ctx, "steps", of_input(&ctx, "taker")?)?;
        for (from, name, global) in [
            (&answers, "checkHost", "__checkHost"),
            (&answers, "CHECK_NO_DATA_MESSAGE", "__checkNoData"),
            (&taker, "TrySteps", "TrySteps"),
            (&taker, "neverSeen", "neverSeen"),
            (&taker, "notSeenNote", "notSeenNote"),
        ] {
            from.get::<_, rquickjs::Value>(name)
                .and_then(|value| globals.set(global, value))
                .map_err(|e| ours(&ctx, e))?;
        }
        ctx.eval::<(), _>(TRY).map_err(|e| ours(&ctx, e))?;
        ctx.eval::<Option<f64>, _>("__atomic.check.most")
            .map_err(|e| ours(&ctx, e))
    })?;

    let now = std::time::Instant::now();
    let watch = Watch {
        started: now,
        most: std::rc::Rc::new(std::cell::Cell::new(most.map_or(MOST, |most| most as u128))),
        since: std::rc::Rc::new(std::cell::Cell::new(now)),
        work: Default::default(),
        stopped: Default::default(),
        ours: Default::default(),
    };
    let watching = watch.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || {
        watching.did(ASKED_EVERY);
        let busy = !watching.ours.get() && watching.busy();
        if busy {
            watching.stopped.set(true);
        }
        busy
    })));
    // Tells the desk that the app goes no further.
    let tell = |what: &str| {
        watch.stopped.set(false);
        watch.begin();
        desk.with(|ctx| ctx.eval::<(), _>(what).map_err(|e| ours(&ctx, e)))
    };

    let mut page = None;
    let mut opened = 0;
    let mut late = false;
    let mut silent = false;
    loop {
        watch.begin();
        let turn = desk.with(|ctx| {
            // Only the report is left after a silence, and an app that never
            // ends would keep it waiting.
            let enough = || match silent {
                true => watch.over_since(20),
                false => watch.busy(),
            };
            while !enough() && run_job(&ctx) {
                watch.did(JOB);
            }
            match ctx.eval::<String, _>("__try.turn()") {
                // The app was stopped in the middle of a timer.
                Err(_) if watch.stopped.get() => {
                    ctx.catch();
                    Ok("on".to_string())
                }
                turn => turn.map_err(|e| ours(&ctx, e)),
            }
        })?;
        match turn.as_str() {
            "open" => {
                opened += 1;
                page = Some(open_page(runtime, desk, source, input, opened, &watch)?);
            }
            "on" => {}
            report => {
                drop(page);
                return Ok(report.to_string());
            }
        }
        if watch.over() {
            if late {
                return Err("the try did not end".into());
            }
            // A moment more, for the report.
            late = true;
            watch.most.set(watch.most.get() + 1000);
            tell("__try.stop()")?;
        } else if watch.busy() || watch.stopped.get() {
            silent = true;
            tell(&format!("__try.silent('{STILL_BUSY}')"))?;
        }
    }
}

/// Opens the app in a page of its own, for the `nth` time in a try.
fn open_page(
    runtime: &Runtime,
    desk: &Context,
    source: &str,
    input: &str,
    nth: usize,
    watch: &Watch,
) -> Result<Context, String> {
    let hears = desk.with(|ctx| {
        ctx.eval::<rquickjs::Object, _>("__try.newPage()")
            .map(|page| rquickjs::Persistent::save(&ctx, page))
            .map_err(|e| describe(&ctx, e, "the try"))
    })?;
    // Until the app's own code runs. Stopping halfway leaves no page to go on in.
    watch.ours.set(true);
    let context = Context::full(runtime).map_err(|e| e.to_string())?;
    context.with(|ctx| {
        let ours = |e| describe(&ctx, e, "the try");
        // Chance is the same in every try, and other in each opening: apps
        // make ids of it.
        prepare(&ctx, &input.replacen('{', &format!("{{\"seed\":{nth},"), 1))?;
        let hears = hears.restore(&ctx).map_err(ours)?;
        ctx.globals().set("__desk", hears.clone()).map_err(ours)?;
        let starts = || {
            watch.ours.set(false);
            watch.begin();
        };
        let verdict = match open(&ctx, source.to_string(), starts) {
            _ if watch.stopped.get() => Some(format!(
                "{{\"verdict\":\"could not tell\",\"message\":\"{STILL_BUSY}\"}}"
            )),
            verdict => verdict?,
        };
        let page: rquickjs::Object = ctx.globals().get("__check").map_err(ours)?;
        watch.stopped.set(false);
        watch.begin();
        hears
            .get::<_, Function>("opened")
            .and_then(|opened| opened.call::<_, ()>((page, verdict)))
            .map_err(ours)
    })?;
    Ok(context)
}

/// Runs one waiting job of any context of the runtime. False when none waits.
///
/// One at a time, so that a [`Watch`] can stop an endless chain of `await`
/// between two jobs; `Ctx::drain_jobs` only stops when nothing is left. A job
/// that throws (a callback of `queueMicrotask`, or one that was interrupted)
/// counts as run, and what it threw is dropped.
fn run_job(ctx: &rquickjs::Ctx<'_>) -> bool {
    let mut ran_in = std::ptr::null_mut();
    // SAFETY: a `Ctx` only exists while its runtime is alive and locked, and
    // `ran_in` is written before the call returns.
    let ran = unsafe {
        let runtime = qjs::JS_GetRuntime(ctx.as_raw().as_ptr());
        qjs::JS_ExecutePendingJob(runtime, &mut ran_in)
    };
    if ran < 0 {
        ctx.catch();
    }
    ran != 0
}

/// Runs waiting jobs until the promise settles, or `Error::WouldBlock` when no
/// job is left.
///
/// Not `Promise::finish`: that gives up at the first job that throws, whoever's
/// it is, and marks a rejection as handled, so that a try would no longer hear
/// of what an app rejected while it opened.
fn finish_jobs<'js, T: rquickjs::FromJs<'js>>(
    promise: &rquickjs::Promise<'js>,
) -> rquickjs::Result<T> {
    let ctx = promise.ctx();
    while promise.state() == PromiseState::Pending {
        if !run_job(ctx) {
            return Err(rquickjs::Error::WouldBlock);
        }
    }
    if promise.state() == PromiseState::Rejected {
        // SAFETY: both pointers belong to the live context of the promise, and
        // `JS_PromiseResult` returns a reference that `from_raw` takes over.
        let reason = unsafe {
            let reason = qjs::JS_PromiseResult(ctx.as_raw().as_ptr(), promise.as_raw());
            rquickjs::Value::from_raw(ctx.clone(), reason)
        };
        return Err(ctx.throw(reason));
    }
    promise.result().unwrap_or(Err(rquickjs::Error::WouldBlock))
}

/// Drives a promise to its end: `run` may be async.
///
/// `finish_jobs` runs the pending promise jobs. When none are left and the promise
/// has not settled, the next timer fires (`setTimeout`, `sleep`; waiting for
/// it happens in the host). With no timer either, nothing can ever settle the
/// promise, and that is reported instead of waiting forever.
fn settle<'js, T: rquickjs::FromJs<'js>>(
    ctx: &rquickjs::Ctx<'js>,
    promise: &rquickjs::Promise<'js>,
    during: &str,
) -> Result<T, String> {
    loop {
        match finish_jobs::<T>(promise) {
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
