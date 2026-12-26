//! A small shell for AI agents, built into the library so it runs wherever
//! Atomic runs: in the server, in the browser (WASM) and on phones. See
//! `planning/agent-shell.md`.
//!
//! The grammar is bash's, so a model writes what it would write in bash:
//! pipes, `;`, `&&`, `||`, variables, `$(...)`, quoting, loops, `if`, `case`,
//! functions and redirects. There is no operating system underneath:
//!
//! - every command is a builtin: the text tools in [`text`] (`grep`, `head`,
//!   `sort`, `sed`, ...), `jq` ([`jq`], the `jaq` crates) and whatever the
//!   [`Host`] adds (the data verbs, see [`crate::verbs`]);
//! - files are an in-memory scratch space ([`Files`]) that belongs to the
//!   [`Shell`] value; nothing touches the real file system, and there are no
//!   processes, no network and no environment variables;
//! - a script runs within [`Limits`]: a time and step budget, a loop cap and
//!   bounded buffers. Going over ends the script with a message on stderr.
//!
//! ```
//! # use atomic_lib::shell::{Shell, NoHost, Limits};
//! # tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(async {
//! let mut shell = Shell::new(NoHost, Limits::default());
//! let result = shell.run("for n in 3 1 2; do echo $n; done | sort | head -2").await;
//! assert_eq!(result.stdout, "1\n2\n");
//! assert_eq!(result.exit_code, 0);
//! # });
//! ```

mod arith;
mod glob;
mod interp;
pub mod jq;
mod memory;
pub mod parse;
mod pattern;
pub mod text;

use std::collections::BTreeMap;

pub use interp::Shell;
pub use memory::{counted, held, Counted, MAX_HELD_BYTES};

/// How deep a script may nest, counted the same way everywhere something
/// recurses: commands in commands (`$(...)`, `( )`, `{ }`, `if`, loops,
/// `case`, function bodies and calls), `${a:-${b:-...}}`, `[[ ! ( ... ) ]]`,
/// `test`, arithmetic, and a `jq` program. One level past it is an error
/// with a non-zero exit code, never a stack overflow: [`STACK_BYTES`] is
/// sized so that the deepest script the limit allows fits several times over
/// (`hardening::the_deepest_script_fits_the_stack_with_room` measures it).
///
/// WASM has one small stack (1 MiB by default) and no way to ask for
/// another, so the limit is lower there.
#[cfg(not(target_arch = "wasm32"))]
pub const MAX_DEPTH: usize = 200;
#[cfg(target_arch = "wasm32")]
pub const MAX_DEPTH: usize = 40;

/// The stack a script runs on when the caller uses [`on_stack`]. Reserved
/// address space, not memory: only the pages a script touches are committed.
#[cfg(not(target_arch = "wasm32"))]
pub const STACK_BYTES: usize = 64 << 20;

/// Runs `run` on a thread of its own with a stack of [`STACK_BYTES`], and
/// waits for it. Build the [`Shell`] and run the script inside: the depth
/// limit is chosen for this stack, not for whatever the calling thread has
/// left (a tokio worker has 2 MiB). A panic comes back as an error instead of
/// unwinding into the caller.
///
/// WASM has no threads; there the caller's stack is all there is, and
/// `on_stack` only calls `run`.
#[cfg(not(target_arch = "wasm32"))]
pub fn on_stack<R: Send>(run: impl FnOnce() -> R + Send) -> Result<R, String> {
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .name("shell".into())
            .stack_size(STACK_BYTES)
            .spawn_scoped(scope, run)
            .map_err(|e| format!("could not start a thread for the script: {e}"))?
            .join()
            .map_err(|_| "the script stopped unexpectedly".to_string())
    })
}

#[cfg(target_arch = "wasm32")]
pub fn on_stack<R>(run: impl FnOnce() -> R) -> Result<R, String> {
    Ok(run())
}

/// What a command says when it stops because the script's time is up.
pub(crate) const TIMED_OUT: &str = "stopped: the script's time is up";

/// The script's deadline, for whatever loops inside one command. Reading
/// the time costs little but not nothing, so [`Clock::late`] looks only
/// every 64th call; once late, always late.
pub struct Clock {
    now: fn() -> i64,
    deadline: i64,
    calls: std::cell::Cell<u32>,
    late: std::cell::Cell<bool>,
    /// What the thread held when the script started, and whether the
    /// script was stopped for holding too much rather than for its time.
    meter: memory::Meter,
    heavy: std::cell::Cell<bool>,
}

impl Clock {
    pub(crate) fn new(now: fn() -> i64, deadline: i64) -> Self {
        Self {
            now,
            deadline,
            calls: std::cell::Cell::new(0),
            late: std::cell::Cell::new(false),
            meter: memory::Meter::start(),
            heavy: std::cell::Cell::new(false),
        }
    }

    /// Whether the script was stopped because it held too much memory
    /// ([`MAX_HELD_BYTES`]): it is "late" from then on, so that every loop
    /// that reads the clock ends.
    pub fn heavy(&self) -> bool {
        self.heavy.get()
    }

    /// Looks at what the script holds; cheap, so every clock read does.
    fn weigh(&self) {
        if !self.late.get() && self.meter.over() {
            self.heavy.set(true);
            self.late.set(true);
        }
    }

    /// A clock that is never late, for a caller without a deadline.
    pub fn unlimited() -> Self {
        Self::new(|| 0, i64::MAX)
    }

    /// A clock that is late once `now` is past `deadline`, for a test of
    /// something that has to end in time.
    pub fn until(now: fn() -> i64, deadline: i64) -> Self {
        Self::new(now, deadline)
    }

    /// Milliseconds until the deadline; negative when it has passed.
    pub fn left(&self) -> i64 {
        self.deadline.saturating_sub((self.now)())
    }

    /// Whether the deadline has passed, read now.
    pub fn late_now(&self) -> bool {
        self.weigh();
        if !self.late.get() && (self.now)() > self.deadline {
            self.late.set(true);
        }
        self.late.get()
    }

    /// Whether the deadline has passed, read every 64th call: for a loop
    /// whose turns are short.
    pub fn late(&self) -> bool {
        let calls = self.calls.get().wrapping_add(1);
        self.calls.set(calls);
        if calls.is_multiple_of(64) {
            return self.late_now();
        }
        self.weigh();
        self.late.get()
    }
}

/// The error for one level too many.
pub(crate) fn too_deep() -> String {
    format!("nested too deeply: more than {MAX_DEPTH} levels")
}

/// What a script may use. The defaults suit one tool call of a model.
#[derive(Debug, Clone)]
pub struct Limits {
    /// The longest script, in bytes.
    pub max_script_bytes: usize,
    /// Commands a script may run.
    pub max_steps: u64,
    /// Loop iterations, over all loops of a script.
    pub max_loop_iterations: u64,
    /// Wall-clock time, checked before every command.
    pub max_millis: i64,
    /// What [`ShellResult::output`] holds at most; the rest is cut with a notice.
    pub max_output_bytes: usize,
    /// The largest pipe buffer, variable or file.
    pub max_buffer_bytes: usize,
    /// All scratch files together.
    pub max_files_bytes: usize,
    /// How many scratch files.
    pub max_files: usize,
    /// Nested function calls.
    pub max_call_depth: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_script_bytes: 256 * 1024,
            max_steps: 20_000,
            max_loop_iterations: 10_000,
            max_millis: 20_000,
            max_output_bytes: 16_000,
            max_buffer_bytes: 4 * 1024 * 1024,
            max_files_bytes: 4 * 1024 * 1024,
            max_files: 64,
            max_call_depth: 32,
        }
    }
}

/// What a script printed and how it ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellResult {
    /// Everything written to stdout, uncut.
    pub stdout: String,
    /// Everything written to stderr, uncut.
    pub stderr: String,
    /// Stdout and stderr in the order they were written, as a terminal shows
    /// them, cut to [`Limits::max_output_bytes`] with a notice.
    pub output: String,
    pub exit_code: i32,
    /// Whether `output` was cut.
    pub truncated: bool,
}

/// The commands a shell has besides its own: the data verbs. `NoHost` has none.
#[async_trait::async_trait(?Send)]
pub trait Host {
    /// Whether `name` is one of this host's commands.
    fn has(&self, name: &str) -> bool;

    /// Runs a command and returns its exit code. Only called when `has(name)`.
    /// `clock` is the script's deadline: a command that loops reads it.
    async fn run(
        &self,
        name: &str,
        args: &[String],
        stdin: &mut Stdin,
        out: &mut Output,
        clock: &Clock,
    ) -> i32;

    /// What the shell calls: [`Host::run`], with the script's scratch files
    /// for a command that takes the names of files.
    async fn run_with_files(
        &self,
        name: &str,
        args: &[String],
        stdin: &mut Stdin,
        _files: &Files,
        out: &mut Output,
        clock: &Clock,
    ) -> i32 {
        self.run(name, args, stdin, out, clock).await
    }

    /// Lines for `help`: the host's commands, one per line.
    fn overview(&self) -> String {
        String::new()
    }
}

/// A shell with the text commands only.
pub struct NoHost;

#[async_trait::async_trait(?Send)]
impl Host for NoHost {
    fn has(&self, _name: &str) -> bool {
        false
    }

    async fn run(&self, _: &str, _: &[String], _: &mut Stdin, _: &mut Output, _: &Clock) -> i32 {
        127
    }
}

/// What a command reads: text, consumed from the front. A `while read` loop
/// and the commands inside it share one.
#[derive(Debug, Default)]
pub struct Stdin {
    data: String,
    pos: usize,
}

impl Stdin {
    pub fn new(data: String) -> Self {
        Self { data, pos: 0 }
    }

    pub fn empty() -> Self {
        Self::default()
    }

    /// Everything that is left.
    pub fn read_all(&mut self) -> String {
        let rest = self.data[self.pos..].to_string();
        self.pos = self.data.len();
        rest
    }

    /// The next line without its newline, and whether a newline ended it.
    /// `None` at the end.
    pub fn read_line(&mut self) -> Option<(String, bool)> {
        self.read_until('\n')
    }

    /// Like `read_line`, for another delimiter.
    pub fn read_until(&mut self, delimiter: char) -> Option<(String, bool)> {
        if self.pos >= self.data.len() {
            return None;
        }
        let rest = &self.data[self.pos..];
        match rest.split_once(delimiter) {
            Some((line, after)) => {
                let line = line.to_string();
                self.pos = self.data.len().saturating_sub(after.len());
                Some((line, true))
            }
            None => {
                let line = rest.to_string();
                self.pos = self.data.len();
                Some((line, false))
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.pos >= self.data.len()
    }

    /// The bytes that are left to read.
    pub fn len(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }
}

/// What a command writes: stdout and stderr chunks in the order they were
/// written. It stops taking text at its limit and remembers that it did.
#[derive(Debug)]
pub struct Output {
    chunks: Vec<(bool, String)>,
    bytes: usize,
    limit: usize,
    overflow: bool,
}

impl Output {
    pub fn new(limit: usize) -> Self {
        Self {
            chunks: Vec::new(),
            bytes: 0,
            limit,
            overflow: false,
        }
    }

    fn push(&mut self, is_err: bool, text: &str) {
        if text.is_empty() {
            return;
        }
        let total = self.bytes.saturating_add(text.len());
        if total > self.limit {
            self.overflow = true;
            return;
        }
        self.bytes = total;
        match self.chunks.last_mut() {
            Some((last, chunk)) if *last == is_err => chunk.push_str(text),
            _ => self.chunks.push((is_err, text.to_string())),
        }
    }

    /// Writes to stdout.
    pub fn out(&mut self, text: &str) {
        self.push(false, text);
    }

    /// Writes a line to stdout.
    pub fn line(&mut self, text: &str) {
        self.push(false, text);
        self.push(false, "\n");
    }

    /// Writes to stderr.
    pub fn err(&mut self, text: &str) {
        self.push(true, text);
    }

    /// Writes a line to stderr.
    pub fn err_line(&mut self, text: &str) {
        self.push(true, text);
        self.push(true, "\n");
    }

    /// Whether text was dropped because the limit was reached.
    pub fn overflowed(&self) -> bool {
        self.overflow
    }

    pub fn limit(&self) -> usize {
        self.limit
    }

    /// The bytes written so far, both streams.
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// How much more fits.
    pub fn room(&self) -> usize {
        self.limit.saturating_sub(self.bytes)
    }

    pub fn stdout(&self) -> String {
        self.stream(false)
    }

    pub fn stderr(&self) -> String {
        self.stream(true)
    }

    fn stream(&self, is_err: bool) -> String {
        self.chunks
            .iter()
            .filter(|(e, _)| *e == is_err)
            .map(|(_, text)| text.as_str())
            .collect()
    }

    /// Both streams, interleaved as written.
    pub fn combined(&self) -> String {
        self.chunks.iter().map(|(_, text)| text.as_str()).collect()
    }

    pub(crate) fn into_chunks(self) -> (Vec<(bool, String)>, bool) {
        (self.chunks, self.overflow)
    }

    pub(crate) fn mark_overflow(&mut self) {
        self.overflow = true;
    }
}

/// The longest path of a scratch file or the working directory.
const MAX_PATH_BYTES: usize = 1024;

/// The scratch file space: paths to text, in memory. `/dev/null` is the only
/// device. Relative paths are under the working directory, `/work` at first.
#[derive(Debug, Clone)]
pub struct Files {
    map: BTreeMap<String, String>,
    pub(crate) cwd: String,
    max_bytes: usize,
    max_files: usize,
}

impl Files {
    pub fn new(max_bytes: usize, max_files: usize) -> Self {
        Self {
            map: BTreeMap::new(),
            cwd: "/work".into(),
            max_bytes,
            max_files,
        }
    }

    /// An absolute path without `.`, `..` or doubled slashes.
    pub fn resolve(&self, path: &str) -> String {
        let joined = if path.starts_with('/') {
            path.to_string()
        } else if let Some(rest) = path.strip_prefix("~/") {
            format!("/work/{rest}")
        } else {
            format!("{}/{}", self.cwd, path)
        };
        let mut parts: Vec<&str> = Vec::new();
        for part in joined.split('/') {
            match part {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                other => parts.push(other),
            }
        }
        format!("/{}", parts.join("/"))
    }

    pub fn exists(&self, path: &str) -> bool {
        let path = self.resolve(path);
        path == "/dev/null" || self.map.contains_key(&path)
    }

    /// Whether files live under `path` (the scratch space has no real directories).
    pub fn is_dir(&self, path: &str) -> bool {
        let path = self.resolve(path);
        if path == "/" || path == "/tmp" || path == "/work" || path == self.cwd {
            return true;
        }
        let prefix = format!("{path}/");
        self.map.keys().any(|k| k.starts_with(&prefix))
    }

    pub fn read(&self, path: &str) -> Result<String, String> {
        self.get(path).map(str::to_string)
    }

    /// A file's text, without copying it.
    pub fn get(&self, path: &str) -> Result<&str, String> {
        let resolved = self.resolve(path);
        if resolved == "/dev/null" {
            return Ok("");
        }
        self.map.get(&resolved).map(String::as_str).ok_or_else(|| {
            if self.is_dir(path) {
                format!("{path}: Is a directory")
            } else {
                format!("{path}: No such file or directory")
            }
        })
    }

    /// How many bytes a file holds.
    pub fn size(&self, path: &str) -> Result<usize, String> {
        self.get(path).map(str::len)
    }

    pub fn write(&mut self, path: &str, text: &str, append: bool) -> Result<(), String> {
        let resolved = self.resolve(path);
        if resolved == "/dev/null" {
            return Ok(());
        }
        if resolved.starts_with("/dev/") || resolved.starts_with("/proc/") || resolved == "/" {
            return Err(format!("{path}: Permission denied"));
        }
        // A name is memory too, and it is not part of the byte budget.
        if resolved.len() > MAX_PATH_BYTES {
            let start: String = path.chars().take(40).collect();
            return Err(format!(
                "{start}...: File name too long (the most is {MAX_PATH_BYTES} bytes)"
            ));
        }
        let existing = self.map.get(&resolved).map_or(0, String::len);
        let others = self.bytes().saturating_sub(existing);
        let new_len = if append {
            existing.saturating_add(text.len())
        } else {
            text.len()
        };
        if others.saturating_add(new_len) > self.max_bytes {
            return Err(format!(
                "{path}: No space left: the scratch files may hold {} bytes together",
                self.max_bytes
            ));
        }
        if existing == 0 && !self.map.contains_key(&resolved) && self.map.len() >= self.max_files {
            return Err(format!(
                "{path}: No space left: at most {} scratch files",
                self.max_files
            ));
        }
        let entry = self.map.entry(resolved).or_default();
        if !append {
            entry.clear();
        }
        entry.push_str(text);
        Ok(())
    }

    pub fn remove(&mut self, path: &str) -> bool {
        let resolved = self.resolve(path);
        self.map.remove(&resolved).is_some()
    }

    /// Removes every file under a directory; returns how many.
    pub fn remove_dir(&mut self, path: &str) -> usize {
        let prefix = format!("{}/", self.resolve(path));
        let before = self.map.len();
        self.map.retain(|k, _| !k.starts_with(&prefix));
        before.saturating_sub(self.map.len())
    }

    /// All paths, sorted.
    pub fn paths(&self) -> impl Iterator<Item = &String> {
        self.map.keys()
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    /// The bytes all files hold together.
    pub fn bytes(&self) -> usize {
        self.map
            .values()
            .fold(0usize, |sum, text| sum.saturating_add(text.len()))
    }

    /// Changes the working directory. `false` when the path is too long to
    /// be one.
    pub(crate) fn change_dir(&mut self, path: &str) -> bool {
        let resolved = self.resolve(path);
        if resolved.len() > MAX_PATH_BYTES {
            return false;
        }
        self.cwd = resolved;
        true
    }
}

/// Cuts `text` to `max` bytes (on a character boundary) with a notice that
/// says how much is missing and what to do about it.
pub fn truncate_output(text: &str, max: usize) -> (String, bool) {
    if text.len() <= max {
        return (text.to_string(), false);
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end = end.saturating_sub(1);
    }
    let (kept, cut) = text.split_at(end);
    (
        format!(
            "{kept}\n[output truncated: {} more bytes. Narrow it down with jq, grep, head or wc, or write it to a file and read parts of it.]\n",
            cut.len()
        ),
        true,
    )
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod hardening;
#[cfg(test)]
mod pace;
