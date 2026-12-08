//! `jq`, run by the `jaq` crates (a maintained jq clone in pure Rust).
//!
//! A jq program is model-written like the rest of the script, so it runs
//! with the same limits as the shell:
//!
//! - Nothing reaches outside. `env` and `$ENV` are empty, `halt` is an error
//!   (the library would end the process), `debug` and `stderr` are no-ops,
//!   and `input`/`inputs` only see what was piped in.
//! - Every loop pays from a step budget: `range`, `repeat`, `recurse`,
//!   `while` and `until` are redefined to count, and a program may not define
//!   its own functions (`def`), which is how a loop without a budget would be
//!   written.
//! - Input and output are capped, and input nesting is capped so a parser
//!   or printer that recurses cannot run out of stack. On native targets the
//!   program runs on its own thread with a large stack for the same reason.
//!
//! What this does not bound is memory inside one program: a value doubled in
//! a `reduce` grows until the step budget ends it. See `planning/agent-shell.md`.

use std::cell::Cell;

use jaq_core::load::{self, Arena, File, Loader};
use jaq_core::native::{self, bome, v, Filter};
use jaq_core::{data, Compiler, Ctx, DataT, Error, RunPtr, Vars};
use jaq_json::{read, write, Val};

use super::{Files, Output, Stdin};

/// Loop steps one jq program may take.
const FUEL: u64 = 200_000;
/// How deep the JSON read by `jq` may nest.
const MAX_NESTING: usize = 256;
/// Stack for the thread a program runs on (native only). Reserved, not used:
/// a deep value is dropped and printed recursively.
#[cfg(not(target_arch = "wasm32"))]
const STACK_BYTES: usize = 512 << 20;

pub const USAGE: &str = "jq [-r] [-c] [-s] [-n] [-e] [-S] [-R] [-j] [--arg NAME VALUE] [--argjson NAME JSON] [--slurpfile NAME FILE] [--rawfile NAME FILE] FILTER [FILE...]  (jq 1.7 language; no `def`, `env` is empty)";

type D = data::JustLut<Val>;

thread_local! {
    static FUEL_LEFT: Cell<u64> = const { Cell::new(0) };
}

fn tick() -> Result<(), Error<Val>> {
    let left = FUEL_LEFT.with(|fuel| {
        let left = fuel.get();
        fuel.set(left.saturating_sub(1));
        left
    });
    if left == 0 {
        return Err(Error::str(
            "step budget exceeded: this jq program loops too long. Narrow the input first.",
        ));
    }
    Ok(())
}

/// The native functions this module adds: the step counter and the clock.
fn own<D: for<'a> DataT<V<'a> = Val>>() -> Box<[Filter<RunPtr<D>>]> {
    Box::new([
        ("_tick", v(0), |cv| bome(tick().map(|()| cv.1))),
        ("_now", v(0), |_| {
            bome(Ok(Val::from(crate::utils::now() as f64 / 1000.0)))
        }),
    ])
}

fn own_funs<D: for<'a> DataT<V<'a> = Val>>() -> impl Iterator<Item = native::Fun<D>> {
    own().into_vec().into_iter().map(native::run)
}

/// `range` counts every value it yields. It replaces the native one, so it
/// comes before every definition that uses it.
const RANGE: &str = "def range($from; $to; $by): _range($from; $to; $by) | _tick;";

/// The loops, placed where the library defines its own.
const LOOPS: &str = r#"
def repeat(f): def rec: _tick | (f, rec); rec;
def recurse(f): def rec: _tick | (., (f | rec)); rec;
def while(cond; update): def rec: _tick | if cond then ., (update | rec) else empty end; rec;
def until(cond; update): def rec: _tick | if cond then . else update | rec end; rec;
"#;

/// What would reach outside, placed after the core definitions.
const OUTSIDE: &str = r#"
def debug: .;
def debug(msgs): .;
def stderr: .;
def halt: error("halt is not available here");
def halt($code): error("halt is not available here");
def halt_error: error(.);
def halt_error($code): error(.);
def env: {};
def now: _now;
def inputs: $__inputs[];
def input: $__inputs[0];
def input_line_number: 0;
"#;

/// Formats jq has and the library leaves to its command line tool.
const FORMATS: &str = r#"
def @csv: map(if isstring then "\"" + gsub("\""; "\"\"") + "\"" elif . == null then "" else tostring end) | join(",");
def @tsv: map(if isstring then gsub("\\\\"; "\\\\") | gsub("\t"; "\\t") | gsub("\n"; "\\n") | gsub("\r"; "\\r") elif . == null then "" else tostring end) | join("\t");
"#;

fn overridden(name: &str, arity: usize) -> bool {
    matches!(
        (name, arity),
        ("repeat", 1)
            | ("recurse", 1)
            | ("while", 2)
            | ("until", 2)
            | ("debug", _)
            | ("stderr", 0)
            | ("halt", _)
            | ("halt_error", _)
    )
}

/// One `jq` call with everything it reads, so it can move to another thread.
struct Job {
    program: String,
    input: String,
    raw_output: bool,
    join_output: bool,
    compact: bool,
    slurp: bool,
    null_input: bool,
    exit_status: bool,
    sort_keys: bool,
    raw_input: bool,
    indent: String,
    /// `(name, value, is_json)`.
    named: Vec<(String, String, bool)>,
    positional: Vec<(String, bool)>,
    limit: usize,
}

#[derive(Default)]
struct Done {
    stdout: String,
    stderr: String,
    status: i32,
}

/// Runs `jq` with its arguments. Returns the exit status.
pub fn run(
    args: &[String],
    stdin: &mut Stdin,
    files: &Files,
    out: &mut Output,
    limit: usize,
) -> i32 {
    let job = match job(args, stdin, files, limit) {
        Ok(job) => job,
        Err(message) => {
            out.err_line(&format!("jq: {message}"));
            return 2;
        }
    };
    let done = on_big_stack(job);
    if !done.stdout.is_empty() {
        out.out(&done.stdout);
    }
    if !done.stderr.is_empty() {
        out.err(&done.stderr);
    }
    done.status
}

#[cfg(not(target_arch = "wasm32"))]
fn on_big_stack(job: Job) -> Done {
    let failed = |why: &str| Done {
        stderr: format!("jq: {why}\n"),
        status: 5,
        ..Done::default()
    };
    match std::thread::Builder::new()
        .name("shell-jq".into())
        .stack_size(STACK_BYTES)
        .spawn(move || execute(job))
    {
        Ok(handle) => handle
            .join()
            .unwrap_or_else(|_| failed("the program failed")),
        Err(_) => failed("could not start"),
    }
}

#[cfg(target_arch = "wasm32")]
fn on_big_stack(job: Job) -> Done {
    execute(job)
}

fn job(args: &[String], stdin: &mut Stdin, files: &Files, limit: usize) -> Result<Job, String> {
    let mut job = Job {
        program: String::new(),
        input: String::new(),
        raw_output: false,
        join_output: false,
        compact: false,
        slurp: false,
        null_input: false,
        exit_status: false,
        sort_keys: false,
        raw_input: false,
        indent: "  ".into(),
        named: Vec::new(),
        positional: Vec::new(),
        limit,
    };
    let mut program = None;
    let mut paths: Vec<&String> = Vec::new();
    let mut rest_positional: Option<bool> = None;
    let mut iter = args.iter();
    let mut flags_done = false;
    while let Some(arg) = iter.next() {
        let mut value = |what: &str| {
            iter.next()
                .cloned()
                .ok_or_else(|| format!("{arg} needs {what}. Usage: {USAGE}"))
        };
        if flags_done || !arg.starts_with('-') || arg == "-" {
            if program.is_none() {
                program = Some(arg.clone());
            } else if let Some(is_json) = rest_positional {
                job.positional.push((arg.clone(), is_json));
            } else if arg != "-" {
                paths.push(arg);
            }
            continue;
        }
        match arg.as_str() {
            "--" => flags_done = true,
            "--arg" => {
                let name = value("a name and a value")?;
                job.named.push((name, value("a name and a value")?, false));
            }
            "--argjson" => {
                let name = value("a name and JSON")?;
                job.named.push((name, value("a name and JSON")?, true));
            }
            "--slurpfile" | "--rawfile" => {
                let name = value("a name and a file")?;
                let path = value("a name and a file")?;
                let text = files.read(&path).map_err(|e| e.to_string())?;
                if arg == "--rawfile" {
                    job.named.push((name, text, false));
                } else {
                    check_nesting(&text)?;
                    let mut items = Vec::new();
                    for item in
                        serde_json::Deserializer::from_str(&text).into_iter::<serde_json::Value>()
                    {
                        items.push(item.map_err(|e| format!("{path}: {e}"))?);
                    }
                    job.named
                        .push((name, serde_json::Value::Array(items).to_string(), true));
                }
            }
            "--args" => rest_positional = Some(false),
            "--jsonargs" => rest_positional = Some(true),
            "--tab" => job.indent = "\t".into(),
            "--indent" => {
                let width: usize = value("a number")?
                    .parse()
                    .map_err(|_| "--indent needs a number")?;
                job.indent = " ".repeat(width.min(8));
                job.compact = width == 0;
            }
            "--raw-output" => job.raw_output = true,
            "--join-output" => (job.raw_output, job.join_output) = (true, true),
            "--compact-output" => job.compact = true,
            "--slurp" => job.slurp = true,
            "--null-input" => job.null_input = true,
            "--exit-status" => job.exit_status = true,
            "--sort-keys" => job.sort_keys = true,
            "--raw-input" => job.raw_input = true,
            "--ascii-output" | "--monochrome-output" | "--color-output" | "--unbuffered" => {}
            long if long.starts_with("--") => {
                return Err(format!("unknown option {long}. Usage: {USAGE}"));
            }
            short => {
                for flag in short[1..].chars() {
                    match flag {
                        'r' => job.raw_output = true,
                        'j' => (job.raw_output, job.join_output) = (true, true),
                        'c' => job.compact = true,
                        's' => job.slurp = true,
                        'n' => job.null_input = true,
                        'e' => job.exit_status = true,
                        'S' => job.sort_keys = true,
                        'R' => job.raw_input = true,
                        'a' | 'M' | 'C' => {}
                        other => return Err(format!("unknown option -{other}. Usage: {USAGE}")),
                    }
                }
            }
        }
    }
    job.program = program.ok_or_else(|| format!("no filter given. Usage: {USAGE}"))?;
    if paths.is_empty() {
        job.input = stdin.read_all();
    } else {
        for path in paths {
            let text = files.read(path)?;
            job.input.push_str(&text);
            if !text.ends_with('\n') {
                job.input.push('\n');
            }
        }
    }
    Ok(job)
}

/// Refuses JSON that nests deeper than a recursive reader can take.
fn check_nesting(text: &str) -> Result<(), String> {
    let (mut depth, mut in_string, mut escaped) = (0usize, false, false);
    for byte in text.bytes() {
        if in_string {
            match byte {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'[' | b'{' => {
                depth += 1;
                if depth > MAX_NESTING {
                    return Err(format!("the input nests deeper than {MAX_NESTING} levels"));
                }
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    Ok(())
}

fn defines_function(program: &str) -> bool {
    let bytes = program.as_bytes();
    let mut at = 0;
    while let Some(found) = program[at..].find("def") {
        let start = at + found;
        let end = start + 3;
        let before = start == 0
            || !(bytes[start - 1].is_ascii_alphanumeric()
                || matches!(bytes[start - 1], b'_' | b'$' | b'.' | b'@'));
        let after = bytes.get(end).is_some_and(|b| b.is_ascii_whitespace());
        if before && after {
            let rest = program[end..].trim_start();
            let name_len = rest
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':'))
                .count();
            let name = rest[..name_len].trim_end_matches(':');
            let next = rest[name.len()..].trim_start().bytes().next();
            if !name.is_empty() && matches!(next, Some(b':' | b'(')) {
                return true;
            }
        }
        at = end;
    }
    false
}

fn to_val(json: &str) -> Result<Val, String> {
    check_nesting(json)?;
    read::parse_single(json.as_bytes()).map_err(|e| e.to_string())
}

fn execute(job: Job) -> Done {
    let mut done = Done::default();
    match execute_into(&job, &mut done) {
        Ok(status) => done.status = status,
        Err((status, message)) => {
            done.stderr.push_str(&format!("jq: {message}\n"));
            done.status = status;
        }
    }
    done
}

type Failure = (i32, String);

fn execute_into(job: &Job, done: &mut Done) -> Result<i32, Failure> {
    if defines_function(&job.program) {
        return Err((
            3,
            "`def` is not available here: write the filter inline (reduce, map, select, group_by and friends all work).".into(),
        ));
    }

    // Variables: the named ones, then `$ENV`, `$ARGS`, `$__inputs`.
    let mut names: Vec<String> = Vec::new();
    let mut values: Vec<Val> = Vec::new();
    let mut named_json = serde_json::Map::new();
    for (name, value, is_json) in &job.named {
        let val = if *is_json {
            let parsed: serde_json::Value =
                serde_json::from_str(value).map_err(|e| (2, format!("--argjson {name}: {e}")))?;
            named_json.insert(name.clone(), parsed);
            to_val(value).map_err(|e| (2, format!("--argjson {name}: {e}")))?
        } else {
            named_json.insert(name.clone(), serde_json::Value::String(value.clone()));
            Val::from(value.clone())
        };
        names.push(format!("${name}"));
        values.push(val);
    }
    let mut positional = Vec::new();
    for (value, is_json) in &job.positional {
        positional.push(if *is_json {
            serde_json::from_str(value).map_err(|e| (2, format!("--jsonargs: {e}")))?
        } else {
            serde_json::Value::String(value.clone())
        });
    }
    let args = serde_json::json!({ "positional": positional, "named": named_json });
    names.push("$ENV".into());
    values.push(to_val("{}").map_err(|e| (2, e))?);
    names.push("$ARGS".into());
    values.push(to_val(&args.to_string()).map_err(|e| (2, e))?);

    // Inputs.
    let mut inputs: Vec<Val> = Vec::new();
    if job.raw_input {
        if job.slurp {
            inputs.push(Val::from(job.input.clone()));
        } else {
            inputs.extend(job.input.lines().map(|line| Val::from(line.to_string())));
        }
    } else {
        check_nesting(&job.input).map_err(|e| (2, e))?;
        for item in read::parse_many(job.input.as_bytes()) {
            inputs.push(item.map_err(|e| (2, format!("the input is not JSON: {e}")))?);
        }
        if job.slurp {
            inputs = vec![inputs.into_iter().collect()];
        }
    }
    names.push("$__inputs".into());
    let run_on: Vec<Val> = if job.null_input {
        values.push(inputs.into_iter().collect());
        vec![Val::Null]
    } else {
        values.push(Val::Null);
        inputs
    };

    // Definitions and native functions, with the unsafe ones replaced.
    let parsed =
        |source: &'static str| load::parse(source, |p| p.defs()).expect("the overrides parse");
    let mut defs = parsed(RANGE);
    let mut loops = Some(parsed(LOOPS));
    for def in jaq_core::defs() {
        if overridden(def.name, def.args.len()) {
            defs.extend(loops.take().into_iter().flatten());
        } else {
            defs.push(def);
        }
    }
    defs.extend(parsed(OUTSIDE));
    defs.extend(
        jaq_std::defs()
            .chain(jaq_json::defs())
            .filter(|def| !overridden(def.name, def.args.len())),
    );
    defs.extend(parsed(FORMATS));
    let natives = jaq_core::funs::<D>()
        .chain(jaq_std::funs::<D>())
        .chain(jaq_json::funs::<D>())
        .filter_map(|(name, arity, native)| match name {
            "env" | "now" | "halt" | "debug_empty" | "stderr_empty" | "input" | "inputs" => None,
            "range" => Some(("_range", arity, native)),
            _ => Some((name, arity, native)),
        });
    let own = own_funs::<D>();

    let arena = Arena::default();
    let loader = Loader::new(defs);
    let file = File {
        code: job.program.as_str(),
        path: (),
    };
    let modules = loader
        .load(&arena, file)
        .map_err(|errors| (3, load_errors(errors)))?;
    let filter = Compiler::default()
        .with_funs(natives.chain(own))
        .with_global_vars(names.iter().map(String::as_str))
        .compile(modules)
        .map_err(|errors| {
            let mut lines = Vec::new();
            for (_, undefined) in errors {
                for (name, kind) in undefined {
                    lines.push(format!("{} `{name}` is not defined", kind.as_str()));
                }
            }
            (3, lines.join("; "))
        })?;

    FUEL_LEFT.with(|fuel| fuel.set(FUEL));
    let pp = write::Pp {
        indent: (!job.compact).then(|| job.indent.clone()),
        sort_keys: job.sort_keys,
        sep_space: !job.compact,
        ..Default::default()
    };
    let mut last: Option<bool> = None;
    let mut buffer: Vec<u8> = Vec::new();
    for input in run_on {
        let ctx = Ctx::<D>::new(&filter.lut, Vars::new(values.clone()));
        for result in filter.id.run((ctx, input)) {
            let value = match result {
                Ok(value) => value,
                Err(exn) => {
                    flush(&mut buffer, done);
                    return match exn.get_err() {
                        Ok(error) => Err((5, format!("error: {error}"))),
                        Err(_) => Err((5, "the program stopped".into())),
                    };
                }
            };
            last = Some(!matches!(value, Val::Null | Val::Bool(false)));
            match &value {
                Val::TStr(text) | Val::BStr(text) if job.raw_output => {
                    buffer.extend_from_slice(text)
                }
                other => {
                    if write::write(&mut buffer, &pp, 0, other).is_err() {
                        return Err((5, "could not write the result".into()));
                    }
                }
            }
            if !job.join_output {
                buffer.push(b'\n');
            }
            if buffer.len() > job.limit {
                buffer.clear();
                return Err((
                    5,
                    format!(
                        "the output is larger than {} bytes. Select less.",
                        job.limit
                    ),
                ));
            }
        }
    }
    flush(&mut buffer, done);
    Ok(match (job.exit_status, last) {
        (false, _) | (true, Some(true)) => 0,
        (true, Some(false)) => 1,
        (true, None) => 4,
    })
}

fn flush(buffer: &mut Vec<u8>, done: &mut Done) {
    done.stdout.push_str(&String::from_utf8_lossy(buffer));
    buffer.clear();
}

fn load_errors(errors: load::Errors<&str, ()>) -> String {
    let near = |rest: &str| -> String {
        let shown: String = rest.chars().take(30).collect();
        if shown.is_empty() {
            "the end of the filter".into()
        } else {
            format!("`{shown}`")
        }
    };
    let mut lines = Vec::new();
    for (_, error) in errors {
        match error {
            load::Error::Io(items) => lines.extend(
                items
                    .into_iter()
                    .map(|(path, why)| format!("{path}: {why}")),
            ),
            load::Error::Lex(items) => lines.extend(items.into_iter().map(|(expected, rest)| {
                format!(
                    "syntax error: expected {} at {}",
                    expected.as_str(),
                    near(rest)
                )
            })),
            load::Error::Parse(items) => {
                lines.extend(items.into_iter().map(|(expected, found)| {
                    format!(
                        "syntax error: expected {} at {}",
                        expected.as_str(),
                        near(found)
                    )
                }))
            }
        }
    }
    lines.join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jq_with(args: &[&str], input: &str, files: &Files) -> (String, String, i32) {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let mut out = Output::new(1 << 20);
        let status = run(
            &args,
            &mut Stdin::new(input.into()),
            files,
            &mut out,
            1 << 20,
        );
        (out.stdout(), out.stderr(), status)
    }

    fn jq(args: &[&str], input: &str) -> String {
        let (stdout, stderr, status) = jq_with(args, input, &Files::new(1 << 20, 8));
        assert_eq!(status, 0, "jq {args:?} failed: {stderr}");
        stdout
    }

    fn jq_err(args: &[&str], input: &str) -> (String, i32) {
        let (_, stderr, status) = jq_with(args, input, &Files::new(1 << 20, 8));
        (stderr, status)
    }

    #[test]
    fn selects_and_formats() {
        let rows = "{\"name\":\"a\",\"n\":1}\n{\"name\":\"b\",\"n\":2}\n";
        assert_eq!(jq(&["-r", ".name"], rows), "a\nb\n");
        assert_eq!(
            jq(&["-c", "select(.n > 1)"], rows),
            "{\"name\":\"b\",\"n\":2}\n"
        );
        assert_eq!(jq(&["-s", "map(.n) | add"], rows), "3\n");
        assert_eq!(
            jq(&["-s", "-c", "group_by(.name) | map(length)"], rows),
            "[1,1]\n"
        );
        assert_eq!(jq(&["."], "{\"a\":[1]}"), "{\n  \"a\": [\n    1\n  ]\n}\n");
        assert_eq!(
            jq(&["-S", "-c", "."], "{\"b\":1,\"a\":2}"),
            "{\"a\":2,\"b\":1}\n"
        );
        assert_eq!(jq(&["-rc", ".[]"], "[\"x\",1]"), "x\n1\n");
        assert_eq!(jq(&["-j", ".[]"], "[\"x\",\"y\"]"), "xy");
        assert_eq!(
            jq(&["-r", "@csv"], "[\"a\",1,\"q\\\"q\"]"),
            "\"a\",1,\"q\"\"q\"\n"
        );
        assert_eq!(jq(&["-r", "@tsv"], "[\"a\\tb\",1,null]"), "a\\tb\t1\t\n");
        assert_eq!(jq(&["-r", "@base64d"], "\"aGk=\""), "hi\n");
        assert_eq!(
            jq(&["-r", "\"\\(.a) is \\(.b)\""], "{\"a\":1,\"b\":\"x\"}"),
            "1 is x\n"
        );
        assert_eq!(
            jq(
                &["-r", "[.[] | ascii_upcase] | join(\"-\")"],
                "[\"a\",\"b\"]"
            ),
            "A-B\n"
        );
        assert_eq!(
            jq(&["-c", "[.[] | test(\"^a\")]"], "[\"ab\",\"ba\"]"),
            "[true,false]\n"
        );
    }

    #[test]
    fn arguments_and_inputs() {
        assert_eq!(jq(&["-n", "--arg", "x", "1", "$x"], ""), "\"1\"\n");
        assert_eq!(
            jq(&["-n", "--argjson", "x", "{\"a\":1}", "$x.a"], ""),
            "1\n"
        );
        assert_eq!(jq(&["-n", "-c", "[inputs]"], "1 2 3"), "[1,2,3]\n");
        assert_eq!(jq(&["-R", "."], "a\nb\n"), "\"a\"\n\"b\"\n");
        assert_eq!(jq(&["-Rs", "length"], "a\nb\n"), "4\n");
        assert_eq!(
            jq(&["-n", "-c", "$ARGS.positional", "--args", "a", "b"], ""),
            "[\"a\",\"b\"]\n"
        );
        assert_eq!(jq(&["-n", "-c", "[range(3)]"], ""), "[0,1,2]\n");
        assert_eq!(jq(&["-n", "[limit(3; repeat(1))] | length"], ""), "3\n");
        assert_eq!(
            jq(&["-c", "[.. | numbers]"], "{\"a\":[1,{\"b\":2}]}"),
            "[1,2]\n"
        );

        let mut files = Files::new(1 << 20, 8);
        files
            .write("/tmp/a.json", "{\"k\":1}\n{\"k\":2}\n", false)
            .unwrap();
        let (stdout, _, status) = jq_with(&["-c", ".k", "/tmp/a.json"], "", &files);
        assert_eq!((stdout.as_str(), status), ("1\n2\n", 0));
        let (stdout, _, _) = jq_with(
            &[
                "-n",
                "-c",
                "--slurpfile",
                "rows",
                "/tmp/a.json",
                "$rows | map(.k)",
            ],
            "",
            &files,
        );
        assert_eq!(stdout, "[1,2]\n");
        let (_, stderr, status) = jq_with(&[".", "/etc/passwd"], "", &files);
        assert_ne!(status, 0);
        assert!(stderr.contains("/etc/passwd"), "{stderr}");
    }

    #[test]
    fn exit_status_follows_the_last_value() {
        let files = Files::new(1 << 20, 8);
        assert_eq!(jq_with(&["-e", ".a"], "{\"a\":1}", &files).2, 0);
        assert_eq!(jq_with(&["-e", ".a"], "{\"a\":null}", &files).2, 1);
        assert_eq!(jq_with(&["-e", "empty"], "{}", &files).2, 4);
    }

    #[test]
    fn errors_say_what_is_wrong() {
        let (stderr, status) = jq_err(&[".a |"], "{}");
        assert_eq!(status, 3);
        assert!(stderr.starts_with("jq: syntax error"), "{stderr}");
        let (stderr, status) = jq_err(&["nosuchfilter"], "{}");
        assert_eq!(status, 3);
        assert!(stderr.contains("nosuchfilter"), "{stderr}");
        let (stderr, status) = jq_err(&["."], "{not json");
        assert_eq!(status, 2);
        assert!(stderr.contains("not JSON"), "{stderr}");
        let (stderr, status) = jq_err(&[".a.b"], "{\"a\":\"text\"}");
        assert_eq!(status, 5);
        assert!(stderr.contains("error"), "{stderr}");
        let (stderr, status) = jq_err(&["error(\"boom\")"], "1");
        assert_eq!(status, 5);
        assert!(stderr.contains("boom"), "{stderr}");
        assert_eq!(jq_err(&[], "").1, 2);
        assert_eq!(jq_err(&["--frob", "."], "").1, 2);
    }

    #[test]
    fn the_environment_is_not_readable() {
        std::env::set_var("ATOMIC_SHELL_JQ_PROBE", "leaks");
        assert_eq!(jq(&["-n", "-c", "env"], ""), "{}\n");
        assert_eq!(jq(&["-n", "-c", "$ENV"], ""), "{}\n");
        assert_eq!(jq(&["-n", "env.ATOMIC_SHELL_JQ_PROBE"], ""), "null\n");
        assert_eq!(jq(&["-n", "$ENV.PATH"], ""), "null\n");
    }

    #[test]
    fn halt_and_debug_do_not_reach_the_process() {
        let (stderr, status) = jq_err(&["-n", "halt"], "");
        assert_eq!(status, 5);
        assert!(stderr.contains("halt"), "{stderr}");
        assert_eq!(jq_err(&["-n", "\"x\" | halt_error"], "").1, 5);
        assert_eq!(jq(&["-n", "1 | debug | stderr"], ""), "1\n");
        assert!(jq(&["-n", "now > 1600000000"], "").starts_with("true"));
    }

    #[test]
    fn loops_end_at_the_step_budget() {
        for program in [
            "repeat(1) | empty",
            "[repeat(1)] | length",
            "last(range(0; 1; 0))",
            "[range(1000000000)] | length",
            "1 | until(false; . + 1)",
            "[1 | while(true; . + 1)] | length",
            "last(recurse(. + 1))",
            "[limit(100000000; repeat(1))] | length",
        ] {
            let (stderr, status) = jq_err(&["-n", program], "");
            assert_eq!(status, 5, "{program}: {stderr}");
            assert!(stderr.contains("step budget"), "{program}: {stderr}");
        }
    }

    #[test]
    fn own_functions_are_refused() {
        for program in [
            "def f: f; f",
            "def f(x): x; f(1)",
            "1 | def loop: loop; loop",
        ] {
            let (stderr, status) = jq_err(&["-n", program], "");
            assert_eq!(status, 3, "{program}");
            assert!(stderr.contains("`def` is not available"), "{stderr}");
        }
        // The word in data or as a key is fine.
        assert_eq!(jq(&["-r", ".def"], "{\"def\":\"x\"}"), "x\n");
        assert_eq!(
            jq(&["-n", "-r", "\"def is a word\""], ""),
            "def is a word\n"
        );
        assert_eq!(
            jq(&["-c", "{default: .a}"], "{\"a\":1}"),
            "{\"default\":1}\n"
        );
    }

    #[test]
    fn deep_values_do_not_overflow_the_stack() {
        let deep = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
        let (stderr, status) = jq_err(&["."], &deep);
        assert_eq!(status, 2);
        assert!(stderr.contains("nests deeper"), "{stderr}");
        // Built inside the program: bounded by the step budget, and the big
        // stack takes what that allows.
        let (_, _, status) = jq_with(
            &["-n", "reduce range(150000) as $i (0; [.]) | 1"],
            "",
            &Files::new(1 << 20, 8),
        );
        assert_eq!(status, 0);
    }

    #[test]
    fn output_is_capped() {
        let args: Vec<String> = ["-n", "range(100000) | \"0123456789\""]
            .iter()
            .map(|a| a.to_string())
            .collect();
        let mut out = Output::new(1 << 20);
        let status = run(
            &args,
            &mut Stdin::empty(),
            &Files::new(1 << 20, 8),
            &mut out,
            10_000,
        );
        assert_eq!(status, 5);
        assert!(
            out.stderr().contains("larger than 10000 bytes"),
            "{}",
            out.stderr()
        );
        assert!(out.stdout().is_empty());
    }
}
